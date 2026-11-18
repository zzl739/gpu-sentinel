# GPU 哨兵

一个默认“只监控、不自动开机”的 GPU 云资源监管 MVP。它轮询目标库存，在 GPU 从不可用变为可用时发送通知，并生成 10 分钟有效的一次性手机确认链接。用户点击“确认开机”后，服务端会再次核对库存与价格，再调用云厂商适配器。

## 安全边界

- 默认仅监听 `127.0.0.1`，不会直接暴露到公网。
- 默认使用模拟提供商，不会产生真实费用。
- 开机必须使用一次性确认令牌；令牌处理后不能重放。
- 开机前重新检查库存与小时单价；价格变化会终止操作。
- 不实现自动关机，避免误停其他用户任务。
- 生产部署应放在 HTTPS 反向代理后，配置访问控制、密钥轮换和持久化审计存储。

## 本地启动

要求 Node.js 20 或更高版本，无第三方依赖。

```powershell
node src/server.js
```

访问 <http://127.0.0.1:8787>。仓库默认展示模拟数据，点击“确认开机”只会创建模拟实例编号。

源代码位于 `src/`，网页位于 `public/`，模拟目标定义在 `config/default.json`。运行 `npm test` 可检查账户存储、权限控制、库存判断和开机确认流程。

## 通知

在启动进程前设置以下任一环境变量（`.env.example` 是字段清单，服务不会自行读取 `.env`）：

- `SERVERCHAN_SENDKEY`：Server酱 SendKey，通知正文包含手机确认链接。
- `WEBHOOK_URL`：接收 JSON 的通用 Webhook。字段包括 `event`、`title`、`description`、`approvalUrl` 和 `target`。
- `PUBLIC_BASE_URL`：手机能访问到的 HTTPS 地址。不能保留为 `127.0.0.1`，否则手机打不开确认链接。

PowerShell 示例：

```powershell
$env:SERVERCHAN_SENDKEY='你的 SendKey'
$env:PUBLIC_BASE_URL='https://你的安全访问域名'
node src/server.js
```

也可由 Docker Compose 或 systemd 注入环境变量。

## Docker / 1Panel（Linux 多子账户模式）

服务器首次启动不需要在 `.env.server` 中填写 AutoDL 的 `Authorization`、`Cookie` 或实例 UUID。复制 `.env.server.example` 为 `.env.server`，只需至少修改：

```dotenv
PUBLIC_BASE_URL=https://你的域名
ADMIN_PASSWORD=一段至少12位的强管理员密码
ADMIN_SESSION_SECRET=用 openssl rand -base64 32 生成
LOCAL_ADMIN_BYPASS=false
ACCOUNT_VAULT_KEY=用 openssl rand -base64 32 另行生成
SERVERCHAN_SENDKEY=你的Server酱SendKey
```

保持 `GPU_PROVIDER=managed` 和 `LOCAL_ADMIN_BYPASS=false`。启动后通过 HTTPS 打开网页，页面首先只显示管理员密码登录框；登录后才加载监控数据和多子账户管理。手机开机确认链接也会先要求登录，再返回对应确认页面。管理员会话保存在 `HttpOnly`、`SameSite=Strict` Cookie 中，不会把密码写入浏览器存储。可保存多个子账户，但同一时刻只有一个账户处于激活监控状态，可在网页中随时切换。

账户资料保存在 Docker 命名卷 `gpu-sentinel-data` 的 `/data/accounts.json`，凭据使用 `ACCOUNT_VAULT_KEY` 派生的 AES-256-GCM 密钥加密。重建容器不会丢失；删除该数据卷或更换 `ACCOUNT_VAULT_KEY` 都会导致账户资料无法恢复。远程管理入口拒绝 HTTP，必须由 1Panel 反向代理提供 HTTPS 并传递 `X-Forwarded-Proto`。

```bash
cp -n .env.server.example .env.server
chmod 600 .env.server
# 首次部署请先编辑 .env.server，填写上面的密码、密钥和外部地址，再启动服务。
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8787/api/health
```

## 接入真实云厂商

### AutoDL 普通容器实例

普通容器实例没有公开的开发者 API。本项目提供一个明确标记为“非官方兼容”的最小网页接口适配器，只执行三类操作：读取账户实例、在实例关机时检查原机器空闲卡数、用户手机确认后请求 GPU 模式开机。它不会购买新实例、切换机器或自动关机。

判断流程：

1. `POST /api/v1/sub_user/instance` 读取所选实例的状态、原 `machine_id`、GPU 型号和地区。
2. 对关机状态（包括 `stopped` 和 `shutdown`）查询库存，运行中的实例只显示当前状态。
3. 关机时通过 `POST /api/v1/sub_user/user/machine/list` 查询同地区、同 GPU 型号和卡数，并要求返回的 `machine_id` 与原机器完全一致。
4. 只有原机器空闲卡数满足需求才发通知。
5. 手机确认时再次完成上述检查，然后调用 `POST /api/v1/sub_user/instance/power_on`，固定使用 `{ "payload": "gpu" }`。

PowerShell 示例：

```powershell
$env:GPU_PROVIDER='autodl-standard'
$env:AUTODL_WEB_AUTHORIZATION='你当前网页登录请求中的 Authorization'
$env:AUTODL_WEB_COOKIE='同一请求中的完整 Cookie'
$env:AUTODL_STANDARD_INSTANCE_UUIDS='你的普通实例 UUID'
$env:AUTODL_STANDARD_OVERRIDES='{"你的普通实例 UUID":{"name":"F22机","gpuType":"RTX 5090","regionSigns":["west-B","west-C"],"gpuAmount":1}}'
$env:PUBLIC_BASE_URL='https://手机可安全访问的域名'
$env:SERVERCHAN_SENDKEY='你的 Server酱 SendKey'
node src/server.js
```

在自己的 AutoDL 子账户中打开“容器实例”，按 F12 进入“网络”并刷新页面。在成功的 `/api/v1/sub_user/instance` 请求标头中找到 Authorization 和 Cookie。网页登录授权过期时，在哨兵的子账户列表选择“更新登录”，重新验证并选择实例。

如果自动发现不到 `machine_id`、GPU 型号或地区标识，可在 `AUTODL_STANDARD_OVERRIDES` 中补充 `machineId`、`gpuType` 和 `regionSigns`。运行日志不要输出完整接口响应，因为实例响应可能包含 SSH 登录信息。

### AutoDL（官方 Pro API）

当前已内置 AutoDL 官方“容器实例 Pro API”适配器。官方文档要求个人实名认证或企业认证，开发者 Token 位于：AutoDL 控制台 → 账号 → 设置 → 开发者 Token。

PowerShell 启动示例：

```powershell
$env:GPU_PROVIDER='autodl-pro'
$env:AUTODL_TOKEN='在本机设置的开发者 Token'
$env:AUTODL_INSTANCE_UUIDS='pro-xxxxxxxxxxxx'
$env:AUTODL_INSTANCE_OVERRIDES='{"pro-xxxxxxxxxxxx":{"name":"结石分割训练","model":"RTX 4090D","price":1.88}}'
$env:PUBLIC_BASE_URL='https://手机可安全访问的域名'
$env:SERVERCHAN_SENDKEY='你的 SendKey'
node src/server.js
```

`AUTODL_INSTANCE_UUIDS` 是允许操作的实例白名单；建议始终填写，多个 UUID 用英文逗号分隔。`AUTODL_INSTANCE_OVERRIDES` 只补充界面名称、GPU 型号和当前小时单价，不参与鉴权。程序使用以下官方接口：

- `POST /api/v1/dev/instance/pro/list`：读取 Pro 实例及状态。
- `POST /api/v1/dev/instance/pro/power_on`：手机确认后，以 GPU 模式开机。

AutoDL Pro API 没有公开的“开机前精确库存”查询接口，因此界面使用“可确认开机”，表示实例当前已关机、允许提交开机请求；最终是否有卡由 AutoDL 的 `power_on` 响应决定。企业弹性部署另有 GPU 库存接口，但它不等同于普通实例或 Pro 实例开机。

不要把 Token 写入 `config/default.json`、README 或提交到 Git。生产环境应由 systemd、Docker Secret 或受保护的环境变量注入。

### 通用内部网关

项目把云厂商能力隔离在 `src/providers.js`。将 `GPU_PROVIDER=http` 后，适配器期望一个内部网关提供：

```text
GET  {GPU_PROVIDER_BASE_URL}/availability
POST {GPU_PROVIDER_BASE_URL}/targets/:id/start
Authorization: Bearer {GPU_PROVIDER_TOKEN}
```

查询响应：

```json
{
  "targets": [
    {
      "id": "instance-template-id",
      "name": "research-4090",
      "provider": "your-provider",
      "model": "RTX 4090",
      "region": "region-a",
      "price": 2.8,
      "available": true
    }
  ]
}
```

建议为 AutoDL、RunPod、阿里云或腾讯云分别新增适配器，不要把浏览器 Cookie 或账号密码提交到仓库。优先使用官方 API；若平台没有稳定公开 API，应把非官方接口封装在独立网关并限制权限。

## 检查

```powershell
node --test
node --check src/server.js
node --check public/app.js
```

## 开源实现参考

- [Jiayi-Fu/autodl-gpu-monitor](https://github.com/Jiayi-Fu/autodl-gpu-monitor)：AutoDL 库存轮询、监控/购买双模式和 Server酱通知。
- [runpod/runpodctl](https://github.com/runpod/runpodctl)：RunPod 官方 CLI 的 GPU、数据中心可用性与实例管理命令。
- [Made-By-Adem/Linux-server-Telegram-bot](https://github.com/MadeByAdem/Linux-server-Telegram-bot)：手机端通知、交互式确认、REST API 与审计思路。

本项目没有复制这些仓库的代码；它只参考了工作流，并把费用动作改成强制人工确认。
