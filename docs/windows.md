# Windows 本机使用与桌面快捷方式

本机版适合电脑开着、在电脑上确认开机的场景。关机、睡眠或退出 Windows 登录后，不能依靠它持续监控。需要全天监控或在手机上确认开机，请看 [Docker / 1Panel 部署指南](deployment.md)。

| 入口 | 地址 | 读取的配置 |
| --- | --- | --- |
| 隔离演示 | <http://127.0.0.1:8788> | 模拟数据，不加载真实账号和推送密钥 |
| Windows 快捷方式 | <http://127.0.0.1:8787> | 项目根目录的 `.env.local`，默认账号库在当前 Windows 用户目录 |
| 服务器 | 自己的 HTTPS 域名 | 服务器上的 `.env.server` 和 Docker 数据卷 |

电脑和服务器**不会同步账号、通知设置或限频记录**。若两端都在监控同一台机器，可能收到两份提醒。已有本机旧版时，先看[升级与回退](#5-升级与回退)。

## 1. 准备环境

安装支持 `--env-file` 的 Node.js（最低 20.6，推荐 22 或更高版本），将源码解压到长期保留的目录。打开包含 `package.json` 的文件夹，在此打开 PowerShell。无需管理员权限或 `npm install`。

先验证 Node.js 和目录，后四项应均为 `True`，否则请检查是否多套了一层解压目录、遗漏隐藏文件或只下载了部分源码：

```powershell
node --version
Test-Path -LiteralPath .env.example
Test-Path -LiteralPath .\src\server.js
Test-Path -LiteralPath .\scripts\start-local.mjs
Test-Path -LiteralPath .\scripts\WindowsShortcut.cs
```

只想试用时，执行 `node src/server.js --demo`，打开 <http://127.0.0.1:8788>。演示不恢复真实账号，不发送通知。用 Ctrl+C 退出。**不要把日常配置中的 `GPU_PROVIDER=mock` 当成隔离演示**：普通启动会尝试恢复已保存的账号。

## 2. 配置真实监控

在项目根目录中执行以下命令。已有 `.env.local` 时只打开，不覆盖。

```powershell
if (-not (Test-Path -LiteralPath .env.local)) {
    Copy-Item -LiteralPath .env.example -Destination .env.local
}
notepad .env.local
```

把 `GPU_PROVIDER` 改为 `managed`，确认以下配置各保留一行：

```dotenv
GPU_PROVIDER=managed
HOST=127.0.0.1
PORT=8787
PUBLIC_BASE_URL=http://127.0.0.1:8787
LOCAL_ADMIN_BYPASS=true
```

本机免登录仅适合自己独占、可信的电脑。不要把这个端口映射到公网或通过隧道开放。快捷方式固定使用本机 8787 端口。

如使用 Bark，在 `.env.local` 中设置 `NOTIFICATION_CHANNELS=bark`，在 `BARK_DEVICE_KEY=` 后填写自己的设备密钥。其他通知配置见 [通知指南](notifications.md)。不用的密钥留空。保存为 UTF-8 文本，确认文件没有额外的 `.txt` 后缀。环境文件含明文密钥，不要上传或截图分享。

两个可选设置，**默认不需要填写**：

- `BARK_FALLBACK_PROXY`：仅当本机已有可信 HTTP 代理且 Bark 直连不稳定时填写，例如 `http://127.0.0.1:端口`，端口换成自己的。也支持 `http://[::1]:端口`，不接受用户名、密码、路径或远程代理。推荐用最新版 Node.js 24。仅当确认消息尚未提交且连接失败时，才会在 2 秒后重试一轮。[代理与重试规则](notifications.md#bark-本机备用代理可选)
- `GPU_SENTINEL_START_PAUSED=true`：适合升级、恢复账号后先核对设置。非演示启动时，在首次轮询前暂停实例监控及启动时已开启的市场监控；不是禁用所有网络请求。分别在「监控台」和「算力市场」点继续。保留该值会在每次启动时暂停；下次要自动监控就先把该行删掉或改为 `false`。

## 3. 启动与停止

在项目根目录运行一次：

```powershell
.\scripts\install-shortcuts.ps1
```

安装器会定位当前 Node.js 和项目目录，仅创建两个快捷方式，不启动服务、不写入密钥。也可传入 `-Destination '已有文件夹路径'` 指定其他位置。重复执行不会覆盖原快捷方式；如果迁移了项目或换了 Node.js 安装位置，先核对、移走旧的同名快捷方式，再重新安装。

| 快捷方式 | 作用 |
| --- | --- |
| 启动 GPU 哨兵 | 启动后台服务并打开 <http://127.0.0.1:8787>。已运行时只打开页面。关闭浏览器不会结束监控。 |
| 停止 GPU 哨兵 | 核对本机服务和进程后停止监控，不会关闭 AutoDL 实例。已有开机确认链接会失效。 |

如果系统策略不允许运行 PowerShell 脚本，无需更改策略。也可以直接用以下 Node.js 命令，不安装快捷方式：

```powershell
# 启动并打开网页
node scripts/start-local.mjs
```

用 `node scripts/stop-local.mjs --check-only` 可以只核对服务。确定要停止时，再执行 `node scripts/stop-local.mjs`。

## 4. 验证服务、账号与通知

启动后，在 PowerShell 中检查后台进程。若只想启动而不弹出网页，用 `node scripts/start-local.mjs --no-browser`。

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8787/api/health
node scripts/stop-local.mjs --check-only
```

1. 按上面的本机配置，第一条应显示 `ok=True`、`provider=managed`，第二条应报告已匹配的进程编号且不停止服务。健康检查不验证 AutoDL 登录和通知。
2. 在「账号管理」按 [AutoDL 接入说明](providers.md) 验证账号。新账号默认全选，点「开始监控所选实例」后，到「监控台」核对型号、运行状态和检测时间。可直接用每行开关调整，重启后选择不变，新增机器自动加入。
3. 如果只想找可租机器，点「仅绑定账号，去监控市场」；已有实例监控时直接进入「算力市场」，不用重新绑定。选地区与型号，点击「开启监控」。实例和市场可以分别暂停。市场提醒不会自动租用。
4. 配置过推送后，到「通知与安全」点击「发送测试通知」，在手机上核对送达。测试不启动实例。仅本机访问时，Bark 的实例提醒不会附上手机打不开的本机确认链接。

## 5. 升级与回退

**升级到 v1.0.0 前请注意：** 旧版网页账号只要原来选了至少一个实例，升级后默认监控全部可见实例和以后新增的实例。仅绑定市场的账号不变。若想先检查范围，按下面第 3 步暂停启动。

1. 先处理需要保留的开机确认。**停止服务或重启会使旧确认链接失效，并清空活动日志。** 在旧版目录用停止快捷方式或 `node scripts/stop-local.mjs`，再运行 `node scripts/stop-local.mjs --check-only`，应提示未运行。前台启动的服务请在原终端按 Ctrl+C。
2. 保留旧版目录。将 `.env.local`、默认的 `%LOCALAPPDATA%\GPU-Sentinel\accounts.json`（若存在）及自定义密钥分别备份至受保护的位置；如改过 `ACCOUNT_STORE_PATH`，以实际路径为准。默认凭证受原 Windows 用户保护，复制账号文件到另一台电脑不等于迁移成功。
3. 将新版本解压到**新的空目录**，只在尚无 `.env.local` 时复制自己的旧配置，逐项对照新模板。不要把示例覆盖到真实配置。建议在新版 `.env.local` 里设置 `GPU_SENTINEL_START_PAUSED=true`，再用 `node scripts/start-local.mjs --no-browser` 启动。
4. 打开 <http://127.0.0.1:8787>，按[升级时核对旧账号](providers.md#升级时核对旧账号)检查实例范围、市场订阅和通知渠道。暂停启动时可能还没有实例列表。分别继续监控后按第 4 节验证；不需要下次也暂停时，移除启动暂停配置。检查通过后，移走旧快捷方式再安装新版。
5. 若升级失败，先停止新版，保留当前账号文件副本，用原 Windows 用户、旧版目录和原配置重新启动。两个版本默认共用一个账号库；只有确认数据受损且服务均已停止时，才用匹配的备份恢复原账号文件，注意恢复会丢失备份之后的改动。

## 常见问题

- **改完配置没有生效**：先停止，再重新启动。Windows 中已有的同名环境变量可能优先于文件中的值。
- **启动后页面没有打开**：检查项目根目录下的 `gpu-sentinel-start.log`。确认端口没有被其他程序占用、服务已停止后，可运行 `node --env-file=.env.local src/server.js` 在前台查看错误，用 Ctrl+C 退出。不要直接分享原始日志。
- **停止快捷方式提示无法确认服务**：检查是否由同一 Windows 用户、同一 Node.js 路径和对应启动脚本启动。前台手动启动的服务请在原终端按 Ctrl+C，不要批量结束 Node.js 进程。
- **删除快捷方式会删除账号吗？** 不会。默认账号库是 `%LOCALAPPDATA%\GPU-Sentinel\accounts.json`，登录凭证默认由当前 Windows 用户加密保护。需要移除账号时请从「账号管理」中操作。
