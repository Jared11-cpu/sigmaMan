# 在阿里云 ECS 部署 sigmaMan

公网开放 Nginx 的 TCP 80 和 443。SSH 22 限制到管理网段。Node.js 的 3000 端口只供本机代理访问。准备一个已解析到 ECS 的域名、Node.js 24 或 Docker Compose v2，以及 Nginx 和 Certbot。

## 配置房间

在部署目录将 server/.env.example 复制为 server/.env 并将文件权限设为 600。把 NODE_ENV 改为 production。分别运行两次 openssl rand -hex 24 生成独立的随机口令，将结果填入不同字段。每个口令至少 16 字符。

- SIGMAMAN_ROOM_PASSCODE 是成员邀请码。SIGMAMAN_OWNER_PASSCODE 由房主保管。
- 生产环境只接受 DEFAULT_ROOM_CODE 指定的房间。已有数据库应沿用原房间代号。
- 同源部署将 CORS_ORIGIN 留空。修改口令后重启服务，已有会话会失效。首次升级也要求重新登录。

## 启动后端

直接部署时用专用非 root 用户，并保持 HOST=127.0.0.1。确认该用户可以读取配置，以及写入 server/data 和 server/uploads。在 server 目录运行 npm ci --omit=dev，然后用 PM2 启动 src/server.js 并设置开机自启。

Docker Compose 从仓库根目录启动。镜像内应用以 UID/GID 1000 运行。创建数据与上传目录并分配给该账号，建议目录权限 0700。已有数据目录和文件也须允许该账号读写，调整权限前先备份。运行 docker compose up -d --build 和 docker compose ps，然后请求 http://127.0.0.1:3000/api/health 验证健康状态。

## HTTPS 与 PWA

将 nginx.conf.example 安装到 Nginx 的 conf.d，把 sigma.example.com 改为实际域名。运行 sudo nginx -t 后重载 Nginx。运行 sudo certbot --nginx --redirect -d 实际域名，接着运行 sudo certbot renew --dry-run 验证续期。

公网登录和手机 PWA 安装都使用 HTTPS。Nginx 将受保护的 API 和照片交给 Node.js 校验。入口和 Service Worker 每次重验证，带构建版本的静态文件可缓存一年。每次发布都更新前端资源版本号，并通过 HTTPS 检查 manifest、图标和 Service Worker。断网检查应用外壳能否打开，重连后检查待同步操作和冲突提示。

## 备份与恢复

导入和清空尝试在数据库同级的 backups/ 创建 SQLite 恢复点，并在同一写入事务中记录操作者、时间与操作。自动恢复点和审计都在当前主机，需另做异地备份。

先用 umask 077 限制备份权限，再使用 sqlite3 的 .backup 命令创建数据库一致性副本。SQLite 使用 WAL，在线备份应通过 .backup 读取完整数据库状态。归档 server/uploads，与数据库副本成对加密并复制到独立账户或独立区域的存储。设置保留策略、定期校验 SQLite 的 PRAGMA integrity_check 并验证照片归档可解压。

旧浏览器数据由房主通过应用导入。恢复整套部署时，先在隔离环境验证配套数据库和照片，随后停止后端、备份当前数据、恢复配套副本及权限，再启动并检查登录、记录和照片。若恢复过旧数据库，轮换口令后再重新开放公网访问。
