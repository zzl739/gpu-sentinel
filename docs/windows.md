# Windows 本机使用与桌面快捷方式

本机版适合电脑开着、在电脑上确认开机的场景。关机、睡眠或退出 Windows 登录后，不能依靠它持续监控。需要全天监控或在手机上确认开机，请看 [Docker / 1Panel 部署指南](deployment.md)。

## 1. 准备环境

安装支持 `--env-file` 的 Node.js（最低 20.6，推荐 22 或更高版本），将源码解压到长期保留的目录。打开包含 `package.json` 的文件夹，在此打开 PowerShell。无需管理员权限或 `npm install`。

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

如使用 Bark，在 `.env.local` 中设置 `NOTIFICATION_CHANNELS=bark`，在 `BARK_DEVICE_KEY=` 后填写自己的设备密钥。其他通知配置见 [部署指南](deployment.md)。不用的密钥留空。保存为 UTF-8 文本，确认文件没有额外的 `.txt` 后缀。环境文件含明文密钥，不要上传或截图分享。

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

首次使用，在「账号管理」内按 [AutoDL 接入说明](providers.md) 验证账号并选择监控实例。返回「监控台」核对 GPU 型号和运行状态。若已配置通知，在「通知与安全」中点击「发送测试通知」。本机 Bark 提醒不会附带仅本机可访问的确认链接。

## 常见问题

- **改完配置没有生效**：先停止，再重新启动。Windows 中已有的同名环境变量可能优先于文件中的值。
- **启动后页面没有打开**：检查项目根目录下的 `gpu-sentinel-start.log`。确认端口没有被其他程序占用、服务已停止后，可运行 `node --env-file=.env.local src/server.js` 在前台查看错误，用 Ctrl+C 退出。不要直接分享原始日志。
- **停止快捷方式提示无法确认服务**：检查是否由同一 Windows 用户、同一 Node.js 路径和对应启动脚本启动。前台手动启动的服务请在原终端按 Ctrl+C，不要批量结束 Node.js 进程。
- **删除快捷方式会删除账号吗？** 不会。默认账号库是 `%LOCALAPPDATA%\GPU-Sentinel\accounts.json`，登录凭证默认由当前 Windows 用户加密保护。需要移除账号时请从「账号管理」中操作。
