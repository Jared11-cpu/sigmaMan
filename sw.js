const VERSION = '20261206-p3';
const SCOPE = new URL(self.registration.scope);
const CACHE_PREFIX = 'run-study-log-shell:' + SCOPE.href + ':';
const CACHE_NAME = CACHE_PREFIX + 'sigmaman-v' + VERSION;
const NAVIGATION_TIMEOUT_MS = 4000;
const SHELL_FILES = new Set([
  'index.html',
  'film.html',
  'style.css',
  'desktop.css',
  'redesign.css',
  'pixel-progress.css',
  'cockpit-core.css',
  'cockpit-pages.css',
  'film.css',
  'cockpit-theme.js',
  'pixel-progress.js',
  'shared/score.js',
  'app.js',
  'film.js',
  'mobile-sync-pwa.js',
  'mobile-ux.js',
  'mobile-charts.js',
  'logo.svg',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png'
]);

function shellUrl(file) {
  return new URL(file, SCOPE).href;
}

function isShellResponse(file, response) {
  if (response.status !== 200 || response.redirected) return false;
  // The server's SPA fallback can return index.html with status 200 for a missing asset.
  const isHtml = /\btext\/html\b/i.test(response.headers.get('Content-Type') || '');
  return isHtml === file.endsWith('.html');
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const entries = await Promise.all([...SHELL_FILES].map(async file => {
      const url = shellUrl(file);
      const response = await fetch(url, { cache: 'reload' });
      if (!isShellResponse(file, response)) throw new Error('Invalid PWA shell response for ' + file);
      return [url, response];
    }));
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(entries.map(([url, response]) => cache.put(url, response)));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const oldVersions = keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
    await Promise.all(oldVersions.map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function serveNavigation(request, file) {
  let response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS);
  try {
    response = await fetch(request, { cache: 'no-cache', signal: controller.signal });
    if (response.status < 500) return response;
  } catch {
    // Use the document stored with this shell version.
  } finally {
    clearTimeout(timer);
  }

  const fallback = file === 'film.html' ? 'film.html' : 'index.html';
  try {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(shellUrl(fallback));
    if (cached) return cached;
  } catch {
    // A blocked cache must not hide the original server response.
  }
  return response || new Response('页面暂时无法连接，请联网后重试。', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

async function serveShellAsset(request, file) {
  const key = shellUrl(file);
  const cache = await caches.open(CACHE_NAME).catch(() => null);
  const cached = cache ? await cache.match(key).catch(() => null) : null;
  if (cached) return { response: cached };

  const response = await fetch(request);
  const write = cache && isShellResponse(file, response)
    ? cache.put(key, response.clone())
    : undefined;
  return { response, write };
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const file = url.pathname.slice(SCOPE.pathname.length);
  if (/^(?:api|uploads)(?:\/|$)/.test(file)) return;

  if (request.mode === 'navigate') {
    event.respondWith(serveNavigation(request, file));
    return;
  }

  // The release query and the canonical URL share one entry. Other versions go to the network.
  if (!SHELL_FILES.has(file) || (url.search && url.search !== '?v=' + VERSION)) return;
  if (request.headers.has('Range')) return;
  const result = serveShellAsset(request, file);
  event.respondWith(result.then(({ response }) => response));
  event.waitUntil(result.then(({ write }) => write).catch(() => {}));
});
