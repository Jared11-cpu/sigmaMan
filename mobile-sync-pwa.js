(function (global) {
  'use strict';

  const document = global.document;
  const DB_NAME = 'sigmaman-mobile-mirror';
  const STORE_NAME = 'entries';
  let databasePromise;
  let lastStamp = 0;
  const pendingWrites = new Map();

  function openMirrorDb() {
    if (global.location.protocol === 'file:' || !global.indexedDB) {
      return Promise.reject(new Error('IndexedDB unavailable'));
    }
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        const request = global.indexedDB.open(DB_NAME, 1);
        let failed = false;
        function fail() {
          failed = true;
          reject(request.error || new Error('IndexedDB could not open'));
        }
        request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
        request.onerror = fail;
        request.onblocked = () => {
          failed = true;
          reject(new Error('IndexedDB open blocked'));
        };
        request.onsuccess = () => {
          const db = request.result;
          if (failed) {
            db.close();
            return;
          }
          db.onversionchange = () => {
            db.close();
            databasePromise = undefined;
          };
          resolve(db);
        };
      }).catch(error => {
        databasePromise = undefined;
        throw error;
      });
    }
    return databasePromise;
  }

  async function mirrorTransaction(key, entry) {
    const db = await openMirrorDb();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, entry ? 'readwrite' : 'readonly');
      const store = transaction.objectStore(STORE_NAME);
      const request = entry ? store.put(entry, key) : store.get(key);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function readFallback(key) {
    try {
      const entry = JSON.parse(global.localStorage.getItem(key) || 'null');
      return entry && Number.isSafeInteger(entry.stamp) && Object.prototype.hasOwnProperty.call(entry, 'value') ? entry : null;
    } catch {
      return null;
    }
  }

  // A queue or one complete draft (including media) is committed as one record.
  function createMirror(namespace) {
    const prefix = 'sigmaman:mirror:' + encodeURIComponent(namespace) + ':';
    return {
      async read(name) {
        const key = prefix + name;
        await pendingWrites.get(key);
        const primary = await mirrorTransaction(key).catch(() => null);
        const fallback = readFallback(key);
        const latest = !primary || (fallback && fallback.stamp >= primary.stamp) ? fallback : primary;
        return latest?.value;
      },
      write(name, value) {
        const key = prefix + name;
        if (value === undefined) return Promise.resolve(null);
        let snapshot;
        try {
          snapshot = typeof global.structuredClone === 'function'
            ? global.structuredClone(value)
            : JSON.parse(JSON.stringify(value));
        } catch {
          return Promise.resolve(null);
        }
        lastStamp = Math.max(Date.now() * 1000, lastStamp + 1);
        const entry = { stamp: lastStamp, value: snapshot };
        const write = Promise.resolve(pendingWrites.get(key)).then(async () => {
          try {
            await mirrorTransaction(key, entry);
            return 'indexeddb';
          } catch {
            try {
              global.localStorage.setItem(key, JSON.stringify(entry));
              return 'localStorage';
            } catch {
              return null;
            }
          }
        });
        pendingWrites.set(key, write);
        write.then(() => {
          if (pendingWrites.get(key) === write) pendingWrites.delete(key);
        });
        return write;
      }
    };
  }

  // The optional reader keeps the deadline active while the response body is consumed.
  async function fetchWithTimeout(input, options = {}, timeoutMs = 10000, readResponse = response => response) {
    const controller = new global.AbortController();
    const callerSignal = options.signal || input?.signal;
    const abortFromCaller = () => controller.abort(callerSignal.reason);
    if (callerSignal?.aborted) abortFromCaller();
    else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = global.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await global.fetch(input, { ...options, signal: controller.signal });
      return await readResponse(response);
    } finally {
      global.clearTimeout(timer);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  function createSyncScheduler({
    sync, getPending = () => 0, onState = () => {}, baseDelayMs = 2000, maxDelayMs = 60000
  }) {
    let stopped = false;
    let inFlight = null;
    let wakeAgain = false;
    let timer = null;
    let failures = 0;
    let serverOffline = false;

    const canRun = () => !stopped && !document.hidden && global.navigator.onLine !== false;
    const refresh = () => onState({
      pending: getPending(),
      syncing: Boolean(inFlight),
      offline: global.navigator.onLine === false || serverOffline,
      onClick: runNow
    });

    function clearRetry() {
      global.clearTimeout(timer);
      timer = null;
    }

    function requestRetry() {
      if (!canRun() || inFlight || timer !== null) return;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, failures - 1));
      timer = global.setTimeout(() => {
        timer = null;
        run();
      }, delay);
    }

    function run() {
      if (!canRun() || inFlight) return inFlight;
      clearRetry();
      let retry = false;
      inFlight = Promise.resolve().then(sync).then(result => {
        retry = Boolean(result?.retry);
        serverOffline = Boolean(result?.offline);
      }).catch(() => {
        retry = true;
        serverOffline = true;
      }).finally(() => {
        inFlight = null;
        if (stopped) return;
        failures = retry ? Math.min(30, failures + 1) : 0;
        refresh();
        if (wakeAgain) {
          wakeAgain = false;
          run();
        } else if (retry) {
          requestRetry();
        }
      });
      refresh();
      return inFlight;
    }

    function runNow() {
      failures = 0;
      if (canRun() && inFlight) wakeAgain = true;
      return run();
    }

    function availabilityChanged() {
      if (canRun()) runNow();
      else {
        clearRetry();
        refresh();
      }
    }

    global.addEventListener('online', availabilityChanged);
    global.addEventListener('offline', availabilityChanged);
    document.addEventListener('visibilitychange', availabilityChanged);
    return {
      runNow, requestRetry, refresh,
      destroy() {
        stopped = true;
        clearRetry();
        global.removeEventListener('online', availabilityChanged);
        global.removeEventListener('offline', availabilityChanged);
        document.removeEventListener('visibilitychange', availabilityChanged);
      }
    };
  }

  const badgeCallbacks = new WeakMap();
  function updateSyncBadge({ pending = 0, syncing = false, offline = false, onClick } = {}) {
    const count = Math.max(0, Math.trunc(Number(pending)) || 0);
    const state = syncing ? 'syncing' : offline ? 'offline' : count ? 'pending' : 'synced';
    let message = { syncing: '同步中', offline: '离线', pending: '待同步', synced: '已同步' }[state];
    if (count) message += ' · ' + count + ' 项';
    document.querySelectorAll('.cp-sync-pill').forEach(badge => {
      badge.dataset.state = state;
      if (badge.textContent !== message) badge.textContent = message;
      badge.classList.remove('is-synced', 'is-pending', 'is-local', 'is-failed');
      badge.classList.add(offline && !syncing ? 'is-local' : syncing ? 'is-pending' : 'is-' + state);
      const button = badge.tagName === 'BUTTON';
      const interactive = typeof onClick === 'function';
      if (button) badge.disabled = syncing || !interactive;
      else if (interactive) {
        badge.setAttribute('role', 'button');
        badge.tabIndex = 0;
        badge.setAttribute('aria-disabled', String(syncing));
      }
      const previous = badgeCallbacks.get(badge);
      if (previous) {
        badge.removeEventListener('click', previous.click);
        badge.removeEventListener('keydown', previous.keydown);
        badgeCallbacks.delete(badge);
      }
      if (!button && !interactive && previous) {
        badge.removeAttribute('role');
        badge.removeAttribute('tabindex');
        badge.removeAttribute('aria-disabled');
      }
      if (!interactive) return;
      const click = () => { if (!syncing) onClick(); };
      const keydown = event => {
        if (button || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        click();
      };
      badgeCallbacks.set(badge, { click, keydown });
      badge.addEventListener('click', click);
      if (!button) badge.addEventListener('keydown', keydown);
    });
  }

  function createCanvasController({ selector, draw, frameIntervalMs = 33, resizeDelayMs = 120 }) {
    const elements = new Set();
    const visible = new Set();
    let frame = null;
    let lastDraw = -Infinity;
    let resizeTimer = null;
    let animated = true;
    let needsPaint = false;

    function renderFrame(timestamp) {
      frame = null;
      if (document.hidden || !visible.size) return;
      if (needsPaint || timestamp - lastDraw + 1 >= frameIntervalMs) {
        needsPaint = false;
        lastDraw = timestamp;
        draw([...visible], timestamp, animated);
      }
      scheduleFrame();
    }

    function scheduleFrame() {
      if (!document.hidden && visible.size && (animated || needsPaint)) {
        if (frame === null) frame = global.requestAnimationFrame(renderFrame);
      } else if (frame !== null) {
        global.cancelAnimationFrame(frame);
        frame = null;
      }
    }

    function redraw() {
      needsPaint = true;
      scheduleFrame();
    }

    const observer = typeof global.IntersectionObserver === 'function'
      ? new global.IntersectionObserver(entries => {
          let changed = false;
          for (const { target, isIntersecting, intersectionRatio } of entries) {
            if (!elements.has(target)) continue;
            const isVisible = isIntersecting && intersectionRatio > 0;
            if (isVisible === visible.has(target)) continue;
            if (isVisible) visible.add(target);
            else visible.delete(target);
            changed = true;
          }
          if (changed) redraw();
        })
      : null;

    function measureVisibility() {
      visible.clear();
      if (!document.hidden) {
        for (const element of elements) {
          const rect = element.getBoundingClientRect();
          if (rect.width && rect.height && rect.bottom > 0 && rect.right > 0 &&
              rect.top < global.innerHeight && rect.left < global.innerWidth) {
            visible.add(element);
          }
        }
      }
      redraw();
    }

    function refresh() {
      const current = new Set(document.querySelectorAll(selector));
      for (const element of elements) {
        if (current.has(element)) continue;
        observer?.unobserve(element);
        elements.delete(element);
        visible.delete(element);
      }
      for (const element of current) {
        if (elements.has(element)) continue;
        elements.add(element);
        observer?.observe(element);
      }
      if (observer) redraw();
      else measureVisibility();
    }

    function layoutChanged() {
      global.clearTimeout(resizeTimer);
      resizeTimer = global.setTimeout(refresh, resizeDelayMs);
    }

    function visibilityChanged() {
      if (observer) redraw();
      else measureVisibility();
    }

    global.addEventListener('resize', layoutChanged, { passive: true });
    if (!observer) global.addEventListener('scroll', layoutChanged, { passive: true, capture: true });
    document.addEventListener('visibilitychange', visibilityChanged);
    return {
      refresh,
      redraw,
      setAnimated(value) {
        if (animated === Boolean(value)) return;
        animated = Boolean(value);
        redraw();
      },
      destroy() {
        observer?.disconnect();
        elements.clear();
        visible.clear();
        scheduleFrame();
        global.clearTimeout(resizeTimer);
        global.removeEventListener('resize', layoutChanged);
        if (!observer) global.removeEventListener('scroll', layoutChanged, true);
        document.removeEventListener('visibilitychange', visibilityChanged);
      }
    };
  }

  let installEvent = null;
  function installChanged() {
    global.dispatchEvent(new global.Event('sigma:installchange'));
  }

  if (global.location.protocol !== 'file:' && global.self === global.top) {
    global.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      installEvent = event;
      installChanged();
    });
    global.addEventListener('appinstalled', () => {
      installEvent = null;
      installChanged();
    });
  }

  async function promptInstall() {
    const event = installEvent;
    if (!event) return null;
    installEvent = null;
    try {
      await event.prompt();
      return (await event.userChoice).outcome;
    } catch {
      return null;
    } finally {
      installChanged();
    }
  }

  global.sigmaMobileSync = Object.freeze({
    createMirror,
    fetchWithTimeout,
    createSyncScheduler,
    updateSyncBadge,
    createCanvasController,
    canInstall: () => Boolean(installEvent),
    promptInstall
  });
})(window);
