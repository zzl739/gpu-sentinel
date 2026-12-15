# 部署指南：Docker Compose / 1Panel

推荐在一台持续在线的 Linux 主机运行 GPU 哨兵。宿主机不需要 GPU；不要把哨兵部署在它要监控的那台 AutoDL 实例上，否则关机时监控也会停止。

准备 Docker Engine 和 Compose v2、一个手机能访问的域名，以及签发到该域名的 HTTPS 证书。以下以 `/home/gpusentinel` 和 `gpu.example.com` 为例；必须替换域名。示例用 `sudo` 执行 Docker 命令，已获得 Docker 操作权限的账户可省略。

只想看效果？在本机项目目录执行 `npm run demo`，打开 <http://127.0.0.1:8788>。这个独立演示不会恢复账号、绑定真实凭证或发送通知。要在 Windows 上实际监控，请看 [Windows 本机运行](windows.md)。已有旧版部署，请先读[升级与备份](#6-升级与备份)。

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
| `POLL_INTERVAL_SECONDS` / `NOTIFICATION_MIN_INTERVAL_SECONDS` | 默认分别为 10 秒和 300 秒，可以调大。慢请求不会叠加轮询；自动通知按机器分别限频，重启后仍沿用该机器的记录。 |

保持 `GPU_PROVIDER=managed`、`LOCAL_ADMIN_BYPASS=false`、`HOST=0.0.0.0`、`PORT=8787`、`ACCOUNT_STORE_PATH=/data/accounts.json`。容器内监听所有接口是为了接收端口转发，并不意味着要开放宿主机的 8787。普通实例的 AutoDL 网页凭证在之后通过 HTTPS 登录界面绑定，不写进这个文件。

程序会拒绝示例域名 `gpu.example.com` 和旧模板中的 `replace-with-…` 占位值，未用的通知密钥必须留空。Docker Compose 用服务的 `env_file` 读取 `.env.server`；直接运行 Node.js 时程序不会自动加载这个文件。不要分享 `docker compose config` 或 `docker inspect` 的完整输出，里面可能有实际密码和密钥。

## 3. 启动容器

在项目目录中执行：

```bash
sudo docker compose config --quiet
sudo docker compose up -d --build
sudo docker compose ps
curl -fsS http://127.0.0.1:8787/api/health
```

`config --quiet` 成功时通常没有输出，只验证编排配置，不验证应用密码。待容器启动后，最后一条命令应返回 `{"ok":true,"provider":"managed"}`。这是进程健康检查，不代表已经绑定 AutoDL 或成功推送通知；容器反复重启时，先查看 `sudo docker compose logs --tail=80 gpu-sentinel`。

用 **1Panel** 时，可在「容器 → 编排 → 创建编排」选「路径选择」，指向 `/home/gpusentinel/docker-compose.yml`，让面板和源码、环境文件使用同一目录。仓库的 Compose 文件使用 `build:` 从源码构建，不依赖名为 `gpu-sentinel:local` 的远程镜像。若你的 1Panel 版本创建编排时强制预拉镜像，可用上面的终端命令启动，然后在 1Panel 的「容器」列表查看状态和日志。不要用面板和终端以不同项目名各启动一份。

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

若 OpenResty 自身运行在独立的桥接网络容器内，它的 `127.0.0.1` 不是宿主机。出现 502 时，先确认网络模式；可让两个容器加入受控的共享 Docker 网络，再用该网络中解析得到的 `http://gpu-sentinel:8787` 代理，不用把应用端口改成公网绑定。代理层若还有 CDN 或负载均衡，按可信代理链配置协议和客户端地址，不直接信任浏览器提交的转发头。

用手机蜂窝网络测试 `https://gpu.example.com/`：应看到只输入密码的登录页。登录后浏览器使用 `Secure`、`HttpOnly`、`SameSite=Strict` 的 Cookie 保持会话。未登录请求 `https://gpu.example.com/api/dashboard` 应返回 401；如果返回 426，请检查域名、HTTPS 和代理的协议头。面板的 HTTPS 证书不等于该应用域名已经配置证书。

## 5. 绑定 AutoDL，验证手机推送

1. 登录哨兵的 HTTPS 页面，按 [普通实例接入步骤](providers.md#普通实例用网页绑定) 验证主账号或子账号，再勾选实例。到「监控台」核对账号下的实例、运行状态、GPU 型号和卡数。未勾选的实例标为「未监控」。
2. 在「通知与安全 → 通知渠道」点「发送测试通知」，在手机上确认收到。测试通知不带开机链接，也不会启动实例。
3. 等选中的关机实例**原机器**满足空闲卡数时，再测试实际通知链接。用手机打开，按提示登录，核对目标和价格。只想验证链接时，不要点「确认开机」。

渠道组合、按机器限频和链接有效期请看[通知指南](notifications.md)。

## 6. 升级与备份

**从旧版本升级到 v0.2.0：** 先备份数据和配置，再对照新模板逐项补齐；不要直接把模板覆盖到 `.env.server`。新增的启动检查要求真实的 HTTPS 站点、关闭本机免登录、管理员密码及两个独立密钥。旧配置若使用 `APP_KEY` 代替管理员密码，请单独设置 `ADMIN_PASSWORD`；不用的 `APP_KEY` 可清空，若保留则需独立且至少 32 个字符。删除所有 `replace-with-…` 占位值（包括未用的 Server酱）。若旧数据使用了不符合新要求的账户加密密钥，不要直接换掉原密钥；先保留可恢复的旧环境，在隔离的空数据卷中重新绑定后再切换。

账户数据在命名卷 `gpu-sentinel-data` 中。以本模板部署时，账户凭据用 `ACCOUNT_VAULT_KEY` 派生的密钥加密，卷内 `/data/accounts.json` 也包含选中的实例和激活账户。备份数据卷和配置，**另外安全保管原加密密钥**；如果曾用 Linux 自动生成的密钥加密旧记录，也要保留原 `master.key`。恢复时须同时具备原数据与对应密钥，仅有加密的 JSON 不够。不要在 Git 或普通网盘上备份明文配置。

更新已部署的源码时，保留 `.env.server` 和数据卷。在同一个编排项目下执行：

```bash
cd /home/gpusentinel
sudo docker compose up -d --build
sudo docker compose ps
sudo docker compose logs --tail=80 gpu-sentinel
curl -fsS http://127.0.0.1:8787/api/health
```

只改了 `.env.server` 时，运行 `sudo docker compose up -d` 让 Compose 应用变更。只运行 `docker compose build` 或重启旧容器不会用新镜像替换旧容器。**不要用 [`docker compose down -v`](https://docs.docker.com/reference/cli/docker/compose/down/) 升级**，它会移除该编排声明的命名卷；在 1Panel 删除编排时也不要勾选删除数据卷。

升级后核对 HTTPS 登录、已绑定账户和测试推送。服务会尝试恢复上次激活的账户，但上次的确认链接和活动时间线不会恢复。

更多问题请看 [FAQ：登录、库存、手机推送和容器排查](faq.md)。

参考文档：[Docker Compose 启动和重建](https://docs.docker.com/reference/cli/docker/compose/up/) · [Compose 网络](https://docs.docker.com/compose/how-tos/networking/) · [Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/) · [Nginx 代理请求头](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header)
