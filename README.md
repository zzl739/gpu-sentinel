# GPU 哨兵 · GPU Sentinel

[English](README_EN.md) · [Windows](docs/windows.md) · [Docker / 1Panel](docs/deployment.md) · [账号接入](docs/providers.md) · [通知设置](docs/notifications.md) · [常见问题](docs/faq.md)

关掉 AutoDL 实例后，原机器的 GPU 可能被别人占用。GPU 哨兵在你的电脑或服务器上定期查询**原机器**，空卡数满足需求时通知你，由你决定是否开机。

也可以单独订阅 AutoDL **算力市场**的空卡提醒。市场只读，不会自动租用；开机确认只适用于自己已勾选的实例。**收到提醒不代表已预留 GPU。确认开机后可能开始计费。**

**监控台** · 查看已有实例的运行状态，确认原机器是否有空卡。

![模拟监控台：1 个实例可确认开机，另有 3 台市场机器可租](docs/implementation-desktop.png)

**算力市场** · 演示中勾选了 4 个型号，3 台机器有空卡。列表按机器显示地区、可租卡数和每卡时单价。

![算力市场模拟数据：RTX 5090、RTX 4090D 和 H800 有空卡，RTX 4090 暂无空卡](docs/market-desktop.png)

手机预览：[监控台与开机确认](docs/implementation-mobile.png) · [算力市场](docs/market-mobile.png) · [通知与安全](docs/notifications-mobile.png)

## 先试用，不用填密钥

安装 Node.js 22 或 24。下载并解压源码，在包含 `package.json` 的目录打开终端。项目没有第三方运行依赖，不需要 `npm install`。

```bash
npm run demo
```

打开 <http://127.0.0.1:8788>，可以试两种操作：

- **市场空卡提醒**：进入「算力市场」，保留「全部地区」，勾选 RTX 5090、RTX 4090、RTX 4090D 和 H800，点「开启监控」即可看到上图中的模拟结果。
- **已有实例开机**：在「监控台」找到「训练机 A」，点「查看确认」，再试「确认开机」或「暂不开机」。

演示只操作内存中的模拟数据，不读取已保存账号、不绑定真实账号，也不发通知。按 Ctrl+C 退出，演示设置随之清除。若 PowerShell 不允许执行 npm 脚本，可直接运行 `node src/server.js --demo`。

## 监控自己的实例

| 需求 | 从这里开始 |
| --- | --- |
| 电脑常开，手机收通知，电脑确认开机 | [Windows 本机运行与桌面快捷方式](docs/windows.md)，使用 `.env.local` 和 8787 端口 |
| 电脑关机后也要监控，手机直接确认 | [Docker Compose / 1Panel](docs/deployment.md)，使用 `.env.server`、HTTPS 和管理员登录 |
| Linux / macOS 本机前台运行 | 将 [本机模板](.env.example) 另存为 `.env.local`，设置 `GPU_PROVIDER=managed`，执行 `node --env-file=.env.local src/server.js`，打开 <http://127.0.0.1:8787> |

1. **绑定账号。** 在「账号管理」选择主账号或子账号，按[接入指南](docs/providers.md)填写本人 AutoDL 网页会话，验证后勾选实例并保存。不要填写 AutoDL 登录密码。
2. **核对监控范围。** 可以保存多个账号，同时只监控当前激活的一个。监控台展示当前账号的所有可见实例，包括 GPU 型号、卡数、地区和运行状态。未勾选的实例只读，不查库存、不提醒、不能在哨兵中开机。
3. **选通知渠道。** 在服务所在机器的私有配置中设置 [Bark、Server酱或 Webhook](docs/notifications.md)，重启后在「通知与安全」发送测试通知。不配置推送也能在网页查看结果。
4. **确认开机。** 只有点击「确认开机」后，哨兵才重新核对可用性和价格并提交请求。确认项生成后 10 分钟内有效；重启或切换账号会使旧链接失效。手机远程确认需要可访问的 HTTPS 站点，仅监听本机时请在电脑上确认。

## 订阅算力市场空卡

1. 已绑定主账号或子账号可直接打开「算力市场」。尚未租机时，验证账号后选「仅绑定账号，去监控市场」，不必选择实例。
2. 选择地区（默认全部公开地区），勾选需要的 GPU 型号或「全部型号」，点「开启监控」。全选也包含后续新增的 GPU，不包含 CPU。只看按量计费，单台至少可租 1 卡才提醒。
3. 在「可租机器」查看地区、型号、单机可租卡数及参考单价。修改已启用的筛选后点「保存更改」。关闭市场监控不影响已有实例；「监控台」的暂停按钮会暂停两类监控。

市场默认关闭，按已保存的账号分别记住设置。只轮询当前账号，实例是否关机不影响市场提醒。[通知规则和限制](docs/notifications.md#算力市场提醒)

## 提醒规则与限制

- 默认每 **10 秒**检测一次；上轮未结束时跳过本轮。普通实例只在已关机时查询原机器，不会把其他机器上的空卡算进来。
- **每台机器单独计时**：A 机刚提醒过，B 机新出现空卡仍会立即提醒。同轮多个目标合并通知。同一机器至少隔 5 分钟再尝试推送，失败也计入间隔；到时仍有卡才再次提醒。
- 普通实例依赖非官方网页接口，可能因会话过期、权限或平台变更而失效。实例列表支持翻页，库存查询只看筛选后的第一页，可能漏报。Pro 模式只根据实例状态判断能否提交请求，不能证明有空卡。
- 活动日志和开机确认项仅保存在内存里。正式服务会恢复上次激活的账号；单独设置 `GPU_PROVIDER=mock` 不能代替隔离演示。

## 已经在用旧版？

升级前先[备份账号库并核对新配置要求](docs/deployment.md#6-升级与备份)。请勿用模板覆盖真实配置或随意更换加密密钥。不要把 `.env.local`、`.env.server`、账号库、Cookie、推送地址或确认链接放进 Git、截图或 Issue。

[更新记录](CHANGELOG.md) · [安全与隐私](SECURITY.md) · [贡献指南与测试](CONTRIBUTING.md) · [MIT 许可](LICENSE)

GPU 哨兵是独立项目，与 AutoDL 无隶属关系。工作流参考了 [autodl-gpu-monitor](https://github.com/Jiayi-Fu/autodl-gpu-monitor)、[runpodctl](https://github.com/runpod/runpodctl) 和 [Linux-server-Telegram-bot](https://github.com/Made-By-Adem/Linux-server-Telegram-bot)。
