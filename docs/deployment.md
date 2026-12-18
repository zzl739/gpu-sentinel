# 部署指南：Docker Compose / 1Panel

推荐在一台持续在线的 Linux 主机运行 GPU 哨兵。宿主机不需要 GPU；不要把哨兵部署在它要监控的那台 AutoDL 实例上，否则关机时监控也会停止。

准备 Docker Engine 和 Compose v2、一个手机能访问的域名，以及签发到该域名的 HTTPS 证书。以下以 `/home/gpusentinel` 和 `gpu.example.com` 为例；必须替换域名。示例用 `sudo` 执行 Docker 命令，已获得 Docker 操作权限的账户可省略。

只想看效果？在本机项目目录执行 `npm run demo`，打开 <http://127.0.0.1:8788>。这个独立演示不会恢复账号、绑定真实凭证或发送通知。要在 Windows 上实际监控，请看 [Windows 本机运行](windows.md)。已有旧版部署，请先读[升级与备份](#6-升级与备份)。

以下 Bash 命令在 **1Panel → 终端** 或 SSH 登录后的服务器上执行，不是在本地 PowerShell、AutoDL 实例或应用容器里执行。每条确认成功再继续；`cd` 失败时先检查目录。Windows 的 `.env.local` 不会同步到服务器，两个服务独立运行，同时开启可能重复通知。

## 1. 放置源码

在 GitHub 下载所需版本的源码压缩包，在 1Panel「文件」中上传并解压到 `/home/gpusentinel`，保留隐藏的 `.env.server.example` 和 `.dockerignore`。也可使用已有权限的 Git 客户端克隆仓库；不要把访问令牌写进克隆 URL。不要上传开发机的 `.env.local`、账号库或日志。

确认以下文件在同一层，解压后不要再套一层目录：

```text
/home/gpusentinel/
├── .dockerignore
├── .env.server.example
├── docker-compose.yml
├── Dockerfile
├── package.json
├── config/
├── public/
└── src/
```

在终端核对文件和 Docker 版本：

```bash
cd /home/gpusentinel
sudo ls -l .dockerignore .env.server.example docker-compose.yml Dockerfile package.json src/server.js public/index.html config/default.json
sudo docker version
sudo docker compose version
```

若找不到文件，在 1Panel「文件」开启隐藏文件显示并检查解压层级。若不是首次安装，先确认既有编排的文件路径、项目名称和数据卷，不能另起一个同名容器。

## 2. 配置管理员和通知

从示例创建新文件。若文件已存在，保留原配置，尤其是加密密钥：

```bash
cd /home/gpusentinel
if ! sudo test -e .env.server; then sudo install -m 600 .env.server.example .env.server; fi
sudo chmod 600 .env.server
openssl rand -hex 32
openssl rand -hex 32
sudoedit .env.server
```

在服务器上编辑 `.env.server`。初次部署时，两次生成的随机值分别用作会话密钥和账户加密密钥，不要在截图、日志或聊天里分享。**管理员密码、会话密钥、账户加密密钥必须各不相同。**

| 配置项 | 怎么填 |
| --- | --- |
| `PUBLIC_BASE_URL` | 填手机实际访问的 HTTPS 站点地址，只有协议、域名和可选端口；不要填本机地址、示例域名、账号密码、子路径、查询参数或 `#/monitor` |
| `ADMIN_PASSWORD` | 独立的强密码，至少 12 个字符；不用 AutoDL 登录密码 |
| `ADMIN_SESSION_SECRET` | 第一个随机值，至少 32 个字符；更换后现有管理员会话会失效 |
| `ACCOUNT_VAULT_KEY` | 第二个随机值，至少 32 个字符；备份后长期保留，不要在普通升级时更换 |
| 通知渠道（可选） | 按 [Bark、Server酱和 Webhook 配置](notifications.md) 填写需要的渠道；未配置时仍可在网页确认开机 |
| `POLL_INTERVAL_SECONDS` / `NOTIFICATION_MIN_INTERVAL_SECONDS` | 检测间隔默认 10 秒，同机提醒间隔默认 300 秒，均可调大。首次保存[网页通知设置](notifications.md#在网页调整自动提醒)后，提醒间隔改用网页值，检测间隔仍由环境变量决定。 |
| `GPU_SENTINEL_START_PAUSED` | 可选。维护或恢复时，在文件中加一行 `GPU_SENTINEL_START_PAUSED=true`，启动时先暂停实例监控以及已启用的市场监控。核对后在网页分别继续；要让以后重启自动监控，改回 `false` 并重新创建容器。 |
| `BARK_FALLBACK_PROXY` | 默认留空。只有**容器自身**能通过回环地址访问可信 HTTP 代理、且 Node 支持代理时才适用。不可照抄 Windows 或宿主机的代理端口；标准镜像不含代理服务。具体限制见[通知指南](notifications.md)。 |

保持 `GPU_PROVIDER=managed`、`LOCAL_ADMIN_BYPASS=false`、`HOST=0.0.0.0`、`PORT=8787`、`ACCOUNT_STORE_PATH=/data/accounts.json`。容器内监听所有接口是为了接收端口转发，并不意味着要开放宿主机的 8787。普通实例的 AutoDL 网页凭证在之后通过 HTTPS 登录界面绑定，不写进这个文件。

程序会拒绝示例域名 `gpu.example.com` 和旧模板中的 `replace-with-…` 占位值，未用的通知密钥必须留空。Docker Compose 用服务的 `env_file` 读取 `.env.server`；直接运行 Node.js 时程序不会自动加载这个文件。不要分享 `docker compose config` 或 `docker inspect` 的完整输出，里面可能有实际密码和密钥。

## 3. 启动容器

**终端方式（推荐）**：在项目目录中执行。首次构建需要取得 `node:22-alpine` 基础镜像，不需要在宿主机安装 Node.js。

```bash
sudo docker compose config --quiet
sudo docker compose up -d --build
sudo docker compose ps
curl -fsS http://127.0.0.1:8787/api/health
```

`config --quiet` 成功时通常没有输出，只验证编排配置，不验证应用密码。待容器启动后，最后一条命令应返回 `{"ok":true,"provider":"managed"}`。这是进程健康检查，不代表已经绑定 AutoDL 或成功推送通知；容器反复重启时，先查看 `sudo docker compose logs --tail=80 gpu-sentinel`。

**1Panel 编排方式（二选一）**：在「容器 → 编排 → 创建编排」选「路径选择」，指向 `/home/gpusentinel/docker-compose.yml`，名称建议用 `gpusentinel`。确认使用该目录作为构建上下文，创建后在「容器」查看 `gpu-sentinel` 的状态和日志。仓库用 `build:` 从源码构建，不依赖远程镜像 `gpu-sentinel:local`。若日志仍在拉取它，先检查是否选了旧编排文件；若面板强制预拉镜像且尚未创建容器，可用上面的终端方式。不要用面板和终端以不同项目名各启动一份。

## 4. 配置域名与 HTTPS

1. 在 DNS 中将实际子域名指向服务器。若有 AAAA 记录，确认 IPv6 也能到达同一代理；不要保留指向旧机器的记录。
2. 在 1Panel「网站」创建反向代理网站，域名填真实子域名。与应用同宿主机且能访问宿主机回环的代理，目标填 `http://127.0.0.1:8787`，代理路径为 `/`。
3. 在站点启用 HTTPS，绑定覆盖该子域名且受手机信任的证书。配置 HTTP 跳转 HTTPS。云安全组和防火墙开放站点所需的 443（需要 HTTP 跳转或相应证书验证时开放 80），**不要开放 8787 到公网**。
4. 确认反向代理覆盖客户端传入的转发头。应用依靠 `X-Forwarded-Proto` 识别 HTTPS，用 `X-Forwarded-For` 区分登录限流地址。以下是 Nginx/OpenResty 直接面对用户时的头部配置示例，在现有代理的 `location` 中检查或调整，不重复添加同名指令：

```nginx
proxy_pass http://127.0.0.1:8787;
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For $remote_addr;
```

监控台用 `GET /api/dashboard/events` 接收 SSE 更新提示，再通过已授权的面板接口读取数据。请让反向代理转发该长连接，不缓存或缓冲事件流。断开时页面回退到轮询，不影响服务端的库存检测。

若 OpenResty 自身运行在独立的桥接网络容器内，它的 `127.0.0.1` 不是宿主机。出现 502 时，先确认网络模式；可让两个容器加入受控的共享 Docker 网络，再用该网络中解析得到的 `http://gpu-sentinel:8787` 代理，不用把应用端口改成公网绑定。代理层若还有 CDN 或负载均衡，按可信代理链配置协议和客户端地址，不直接信任浏览器提交的转发头。

用手机蜂窝网络测试 `https://gpu.example.com/`：应看到只输入密码的登录页。登录后浏览器使用 `Secure`、`HttpOnly`、`SameSite=Strict` 的 Cookie 保持会话。未登录请求 `https://gpu.example.com/api/dashboard` 应返回 401；如果返回 426，请检查域名、HTTPS 和代理的协议头。面板的 HTTPS 证书不等于该应用域名已经配置证书。

将下方示例域名改为真实域名，从未登录的终端依次检查，预期为 `200`、`401`。第二条只输出状态码。若也返回 200，先暂停公网访问并检查反向代理、缓存和登录配置，不要绑定真实账号。

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://gpu.example.com/api/health
curl -sS -o /dev/null -w '%{http_code}\n' https://gpu.example.com/api/dashboard
```

## 5. 绑定 AutoDL，验证手机推送

1. 登录哨兵的 HTTPS 页面，按 [普通实例接入步骤](providers.md#普通实例用网页绑定) 验证主账号或子账号，再勾选实例。到「监控台」核对账号下的实例、运行状态、GPU 型号和卡数。未勾选的实例标为「未监控」。
2. 在「通知与安全 → 通知渠道」点「发送测试通知」，在手机上确认收到。测试通知不带开机链接，也不会启动实例。
3. 等选中的关机实例**原机器**满足空闲卡数时，再测试实际通知链接。用手机打开，按提示登录，核对目标和价格。只想验证链接时，不要点「确认开机」。
4. 也可在「算力市场」选择地区和型号，点「开启监控」，核对更新时间和可租机器。没有实例时，验证账号后可选择「仅绑定账号，去监控市场」。市场提醒不创建实例；实例、市场分别暂停和继续。启动暂停只影响启动时的轮询，并非禁止手动操作或启用新监控。

渠道组合、按机器限频和链接有效期请看[通知指南](notifications.md)。

## 6. 升级与备份

**升级到 v1.0.0 的监控范围变化：** 旧版网页账号只要原来选了至少一个实例，升级后默认监控全部可见实例和以后新增的实例，包括原先未勾选的机器。仅绑定市场的账号保持不变。

**先安排短暂停机。** 重建容器会使旧确认链接失效；先处理待确认项，等开机操作完成。临时暂停不会跨重启保留。建议在备份后、重建前用 `sudoedit .env.server` 设置 `GPU_SENTINEL_START_PAUSED=true`，先核对旧账号再恢复轮询。

**从 v0.2.0 之前的旧版升级**，还要对照新模板补齐安全配置；不要直接把模板覆盖到 `.env.server`。启动检查要求真实的 HTTPS 站点、关闭本机免登录、管理员密码及两个独立密钥。旧配置若使用 `APP_KEY` 代替管理员密码，请单独设置 `ADMIN_PASSWORD`；不用的 `APP_KEY` 可清空，若保留则需独立且至少 32 个字符。删除所有 `replace-with-…` 占位值（包括未用的 Server酱）。若旧数据使用了不符合新要求的账户加密密钥，不要直接换掉原密钥；先保留可恢复的旧环境，在隔离的空数据卷中重新绑定后再切换。

账户数据在命名卷 `gpu-sentinel-data` 中。以本模板部署时，账户凭据用 `ACCOUNT_VAULT_KEY` 派生的密钥加密，卷内 `/data/accounts.json` 也包含选中的实例和激活账户。备份数据卷和配置，**另外安全保管原加密密钥**；如果曾用 Linux 自动生成的密钥加密旧记录，也要保留原 `master.key`。恢复时须同时具备原数据与对应密钥，仅有加密的 JSON 不够。不要在 Git 或普通网盘上备份明文配置。

### 6.1 确认部署位置并备份

以下示例适用于本指南的固定目录和命名卷。先看容器实际使用的项目名、工作目录和挂载点，确认 `/data` 对应 `gpu-sentinel-data`。若 1Panel 项目名不同，请在原编排中操作，或在下方每条 `sudo docker compose` 后加 `-p 实际项目名`。若挂载不同，按实际存储位置备份，不能直接使用此示例。

```bash
cd /home/gpusentinel
sudo docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}' gpu-sentinel
sudo docker inspect -f '{{range .Mounts}}{{.Name}} {{.Destination}}{{println}}{{end}}' gpu-sentinel
sudo docker compose ps
```

先保留当前版本的源码。以下命令将配置和容器内数据另存到一个新建的私有目录；不向终端输出密钥。逐行执行，**若目录创建失败或变量为空，请立即停止**。记下备份路径，确保不在站点目录或 Git 仓库中。

```bash
backup_dir=$(sudo mktemp -d /var/backups/gpu-sentinel.XXXXXXXX)
echo "${backup_dir:?}"
sudo install -m 600 .env.server "${backup_dir:?}/.env.server"
sudo docker compose stop gpu-sentinel
sudo docker cp gpu-sentinel:/data "${backup_dir:?}/data"
sudo ls -la "${backup_dir:?}/data"
```

已保存过账号时，应看到 `accounts.json`。若缺失，先查明是否使用了其他挂载或路径，不要继续升级。备份失败且尚未更换代码和配置时，可用 `sudo docker compose start gpu-sentinel` 恢复原容器。将备份妥善加密保管。

### 6.2 替换源码、重建并验证

把新源码先解压到独立目录，核对第 1 节文件，再用 1Panel 更新原目录中的应用源码、构建文件和示例文件。保留自己的 `.env.server`、定制编排设置和数据卷。按新模板补齐配置后，在原项目下执行：

```bash
cd /home/gpusentinel
sudo docker compose config --quiet
sudo docker compose up -d --build --force-recreate gpu-sentinel
sudo docker compose ps
sudo docker compose logs --tail=80 gpu-sentinel
sudo docker compose exec -T gpu-sentinel node -p "require('./package.json').version"
curl -fsS http://127.0.0.1:8787/api/health
```

只改了 `.env.server` 时，运行 `sudo docker compose up -d` 让 Compose 应用变更。只运行 `docker compose build` 或重启旧容器不会用新镜像替换旧容器。**不要用 [`docker compose down -v`](https://docs.docker.com/reference/cli/docker/compose/down/) 升级**，它会移除该编排声明的命名卷；在 1Panel 删除编排时也不要勾选删除数据卷。

容器内版本号应与目标版本的 `package.json` 一致（本版为 `1.0.0`）；若同一版本内有多次更新，可比较 `sudo sha256sum public/app.js` 与 `sudo docker compose exec -T gpu-sentinel sha256sum /app/public/app.js` 的哈希。两者相同但浏览器仍为旧版时，再检查站点反向代理目标与缓存。

服务会尝试恢复上次激活的账号，不恢复旧确认链接和活动日志。暂停启动后可能还没有实例列表，请先按[升级时核对旧账号](providers.md#升级时核对旧账号)检查监控范围和通知设置，再分别继续实例和市场监控。复查第 4、5 节的 HTTPS 登录及测试推送。下次要自动监控时，移除启动暂停配置，并在合适的维护时间执行 `sudo docker compose up -d` 使新配置生效。

### 6.3 失败时如何恢复

1. 容器反复重启时先看上面日志。检查示例值、密钥长度及重复、站点地址、`LOCAL_ADMIN_BYPASS=false`；若提示账号解密失败，核对旧密钥和数据卷，不要重置密钥、覆盖账号库或反复绑定。
2. 仅程序升级异常时，停止新版，用保留的旧源码、旧编排和原配置重建，仍挂载原数据卷；无须还原账号文件。恢复配置前先另存当前文件，防止覆盖升级期间的新改动。
3. 只有数据损坏、丢失或格式不兼容时，才恢复备份数据。先停止相关容器，再备份当前卷。建议通过 1Panel 新建空卷、将备份 `data/` **内的文件**恢复到新卷根目录，确认容器的 `node` 用户可读写；把编排底部的 `volumes.gpu-sentinel-data.name` 改为新卷名，并配套恢复原密钥。原卷保留不删。按第 6.2 节重建，再检查挂载、账号和通知。

更多问题请看 [FAQ：登录、库存、手机推送和容器排查](faq.md)。

参考文档：[Docker Compose 启动和重建](https://docs.docker.com/reference/cli/docker/compose/up/) · [Compose 网络](https://docs.docker.com/compose/how-tos/networking/) · [Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/) · [Nginx 代理请求头](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header)
