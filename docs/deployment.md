# 部署指南：Docker Compose / 1Panel

推荐在一台持续在线的 Linux 主机运行 GPU 哨兵。宿主机不需要 GPU；不要把哨兵部署在它要监控的那台 AutoDL 实例上，否则关机时监控也会停止。

准备 Docker Engine 和 Compose v2、一个手机能访问的域名，以及签发到该域名的 HTTPS 证书。以下以 `/home/gpusentinel` 和 `gpu.example.com` 为例；请替换域名。示例用 `sudo` 执行 Docker 命令，已获得 Docker 操作权限的账户可省略。

## 1. 放置源码

将有权读取的仓库源码放到 `/home/gpusentinel`。可用 Git 克隆，也可在自己的电脑将源码打包后上传到服务器；私有仓库需要授权，不要把访问令牌写进克隆 URL 或部署文档。若用 1Panel 上传，请保留隐藏的 `.env.server.example`。

确认以下文件在同一层，解压后不要再套一层目录：

```text
/home/gpusentinel/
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
umask 077
if [ ! -e .env.server ]; then cp .env.server.example .env.server; fi
chmod 600 .env.server
openssl rand -hex 32
openssl rand -hex 32
```

在服务器上编辑 `.env.server`。若现有文件归 root 所有，用 `sudoedit .env.server`，不要放宽权限。两次生成的随机值分别用作会话密钥和账户加密密钥，不要在截图、日志或聊天里分享。

| 配置项 | 怎么填 |
| --- | --- |
| `PUBLIC_BASE_URL` | `https://gpu.example.com`，填手机实际访问的完整域名，不加尾部斜杠 |
| `ADMIN_PASSWORD` | 独立的强密码，至少 12 个字符；不用 AutoDL 登录密码 |
| `ADMIN_SESSION_SECRET` | 第一个随机值，至少 32 个字符；更换后现有管理员会话会失效 |
| `ACCOUNT_VAULT_KEY` | 第二个随机值，至少 32 个字符；备份后长期保留，不要在普通升级时更换 |
| `SERVERCHAN_SENDKEY` | 可选，填 [Server酱 Turbo 的 SendKey](https://sct.ftqq.com/docs/getting-started/sendkey/)（`SCT` 开头）；不使用就留空，不要保留示例值 |
| `WEBHOOK_URL` | 可选，你控制的 HTTPS Webhook 地址；不使用就留空 |

保持 `GPU_PROVIDER=managed`、`LOCAL_ADMIN_BYPASS=false`、`HOST=0.0.0.0`、`PORT=8787`、`ACCOUNT_STORE_PATH=/data/accounts.json`。容器内监听所有接口是为了接收端口转发，并不意味着要开放宿主机的 8787。普通实例的 AutoDL 网页凭证在之后通过 HTTPS 登录界面绑定，不写进这个文件。

**先替换所有密码和密钥占位符，再对外启用站点。** Docker Compose 用服务的 `env_file` 读取 `.env.server`；直接运行 Node.js 时程序不会自动加载这个文件。不要分享 `docker compose config` 或 `docker inspect` 的完整输出，里面可能有实际密码和密钥。

## 3. 启动容器

在项目目录中执行：

```bash
sudo docker compose config --quiet
sudo docker compose up -d --build
sudo docker compose ps
curl -fsS http://127.0.0.1:8787/api/health
```

正确启动时，最后一条命令返回 `{"ok":true,"provider":"managed"}`。这是进程健康检查，不代表已经绑定 AutoDL 或成功推送通知。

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

## 5. 绑定 AutoDL，验证微信推送

1. 登录哨兵的 HTTPS 页面，按 [普通实例接入步骤](providers.md#普通实例用网页绑定) 验证自己的子账户并选择实例。面板此时应出现已选择的监控目标。
2. 到「通知渠道」点「发送测试通知」，在手机上确认收到。测试通知**不带开机链接**，也不会启动实例。如果配置了两个渠道，页面显示的 `成功数/配置渠道数` 能区分部分成功。
3. 等关机实例的**原机器**满足空闲卡数时，再测试实际通知链接。先用手机打开，登录后检查目标和价格；若只想验证链接，不要点「确认开机」。

绑定、切换账户时的首次检测不推送。如果当时已经有卡，用页面「查看确认」查看状态，不必为测试通知主动关闭正在运行的实例。持续可用不会反复发消息，确认链接过期也不会单独触发新的推送。链接还会随服务重启或切换账户失效，不要把链接贴到公开工单。

通用 Webhook 接收 JSON：可用事件 `gpu.available` 包含 `event`、`title`、`description`、`approvalUrl`、`target`，测试事件 `notification.test` 不包含确认链接或实例信息。只把带实例信息的通知交给你信任的接收端。

## 6. 升级与备份

账户数据在命名卷 `gpu-sentinel-data` 中。以本模板部署时，账户凭据用 `ACCOUNT_VAULT_KEY` 派生的密钥加密，卷内 `/data/accounts.json` 也包含选中的实例和激活账户。备份数据卷和配置，**另外安全保管原加密密钥**；如果曾用 Linux 自动生成的密钥加密旧记录，也要保留原 `master.key`。恢复时须同时具备原数据与对应密钥，仅有加密的 JSON 不够。不要在 Git 或普通网盘上备份明文配置。

更新已部署的源码时，保留 `.env.server` 和数据卷。在同一个编排项目下执行：

```bash
cd /home/gpusentinel
sudo docker compose up -d --build
sudo docker compose ps
sudo docker compose logs --tail=80 gpu-sentinel
curl -fsS http://127.0.0.1:8787/api/health
```

只改了 `.env.server` 时，运行 `sudo docker compose up -d` 让 Compose 应用变更。只运行 `docker compose build` 或重启旧容器不会用新镜像替换旧容器。**不要用 `docker compose down -v` 升级**，它会移除该编排声明的命名卷；在 1Panel 删除编排时也不要勾选删除数据卷。

升级后核对 HTTPS 登录、已绑定账户和测试推送。服务会尝试恢复上次激活的账户，但上次的确认链接和活动时间线不会恢复。

## 常见问题

| 现象 | 优先检查 |
| --- | --- |
| 1Panel 尝试拉取 `gpu-sentinel:local` 后超时 | 检查是否仍在用旧 Compose 文件。使用本仓库的 `build:` 配置，从项目目录运行 `sudo docker compose up -d --build`。 |
| 构建在 `node:22-alpine` 处超时 | 这是基础镜像。先在服务器测试 `sudo docker pull node:22-alpine`，确认 Docker 能访问镜像源后再构建。 |
| 域名打不开、报证书名称错误 | 分别检查 DNS 指向和 1Panel 网站的 443 证书绑定，再检查代理目标。仅修改 DNS 不会自动绑定证书。 |
| 502，但是本机健康检查正常 | 核对反代是否能访问宿主机回环；在桥接容器里不能用它自己的 `127.0.0.1` 回源。 |
| 登录后仍报 426 | 确认是用 HTTPS 打开的应用域名，并且终止 TLS 的代理正确传递 `X-Forwarded-Proto: https`。 |
| 新版没有显示，或改配置无效 | 用 `sudo docker compose ps` 确认容器是否重建、端口和代理是否指向这一套编排；源码更新用 `up -d --build`。 |
| 微信收到通知，手机却打不开 | 检查消息里的域名是不是 `127.0.0.1`、内网地址或旧域名；修正 `PUBLIC_BASE_URL`，应用配置后再用新通知验证。旧链接不会被重写。 |
| 收不到通知 | 排查 Turbo SendKey、Server酱接收渠道与额度、容器出网，然后点击「发送测试通知」。测试成功但没有可用通知时，再检查实例状态及是否发生可用性变化。 |
| AutoDL 提示登录超时或无访问权限 | 用相同子账户确认 AutoDL 网页上仍可访问实例；在哨兵中点「更新登录」，重新验证并选择实例。若关机后才报错，还需区分库存查询权限或网页接口变更。 |

参考文档：[Docker Compose 启动和重建](https://docs.docker.com/reference/cli/docker/compose/up/) · [Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/) · [1Panel 反向代理与 HTTPS](https://awesome.1panel.cn/archives/openresty-nginx-1panel-intro)
