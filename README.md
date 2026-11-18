# GPU 哨兵

GPU 哨兵是一个自托管工具，用来监控**自己账户下已经关机的 AutoDL 实例**。原机器有足够空闲 GPU 时，可以通过 Server酱或 Webhook 收到通知；打开手机链接，输入管理员密码后，再决定是否开机。

它不会抢租新实例、迁移机器、自动开机或自动关机。真实开机由 AutoDL 执行，可能开始计费。

![GPU 哨兵桌面总览（模拟数据）](docs/implementation-desktop.png)

[移动端总览](docs/implementation-mobile.png) · [手机确认开机界面](docs/implementation-mobile-approval.png)

## 先在本地试用

需要 Node.js 20 或更高版本，无需安装 npm 依赖。已有源码时，在项目根目录打开一个未配置真实云服务凭证的终端：

**Windows PowerShell**

```powershell
$env:GPU_PROVIDER = 'mock'
$env:ACCOUNT_STORE_PATH = Join-Path ([IO.Path]::GetTempPath()) ("gpu-sentinel-demo-" + [guid]::NewGuid().ToString("N") + "/accounts.json")
node src/server.js
```

**Linux / macOS**

```bash
demo_dir="$(mktemp -d)"
GPU_PROVIDER=mock ACCOUNT_STORE_PATH="$demo_dir/accounts.json" node src/server.js
```

打开 <http://127.0.0.1:8787>。在一个可用目标上点「查看确认 → 确认开机」，只会生成模拟实例编号，不会请求 AutoDL。上面的临时账户路径用来防止程序恢复先前保存的真实账户。按 Ctrl+C 停止试用；不要在试用页面填入真实账户凭证。

## 部署到服务器

- [Docker Compose / 1Panel 部署指南](docs/deployment.md)：适合长期监控和手机开机，覆盖管理员登录、HTTPS、通知、升级备份和排查。
- [AutoDL 接入与其他提供商](docs/providers.md)：普通实例子账户、Pro API、通用 HTTP 网关，以及各模式的限制。

推荐用 Docker Compose 部署。默认服务端口映射到宿主机的 `127.0.0.1:8787`，由 HTTPS 反向代理对外提供访问。上线前替换管理员密码和独立密钥，保持 `LOCAL_ADMIN_BYPASS=false`。

## 监控和通知怎么工作

1. **选实例**：绑定 AutoDL 子账户，只监控勾选的实例。可以保存多个账户，但同一时间只监控当前激活的账户。
2. **等空闲**：默认每 30 秒轮询。普通实例处于关机状态时，才查询原机器的空闲卡数；同地区其他机器有卡也不会触发。
3. **收通知**：在启用通知的检测中，目标首次出现且可用，或从不可用变为可用时，才尝试推送。持续可用不会每 30 秒重复提醒；手动绑定或切换账户时的首次检测只生成确认项，不推送。
4. **决定是否开机**：确认链接有效期 10 分钟。线上需要管理员登录；确认时重新核对适配器返回的状态和价格，随后才提交开机请求。发现空闲不代表预留了 GPU，最终以 AutoDL 的结果为准。

普通容器实例使用**非官方网页接口兼容模式**，登录会话过期或平台变更后可能失效。Pro 模式读取的是实例状态，**不代表实际有空闲 GPU**。活动时间线和确认链接只在进程内保存，不是持久审计记录。

## 开发与验证

```bash
npm test
npm run check
```

后端和提供商适配器在 `src/`，网页在 `public/`，模拟目标在 [config/default.json](config/default.json)，测试在 `tests/`。

这个项目与 AutoDL 无隶属关系。工作流参考了 [autodl-gpu-monitor](https://github.com/Jiayi-Fu/autodl-gpu-monitor)、[runpodctl](https://github.com/runpod/runpodctl) 和 [Linux-server-Telegram-bot](https://github.com/Made-By-Adem/Linux-server-Telegram-bot)。仓库目前未指定开源许可证。
