# 通知与手机确认开机

通知是可选项。不填推送密钥时，仍可在「监控台」查看空卡和确认开机。只在自己控制的设备或服务器配置这些值，不要把密钥、完整推送 URL 或确认链接贴进 GitHub。

## 1. 选择接收渠道

修改**实际运行服务的配置**：Windows 启动脚本读取项目根目录的 `.env.local`，Docker Compose 读取 `.env.server`。两端不会同步；网页只显示是否启用，不保存通知密钥。不要编辑示例文件来存放真实值。

| 用途 | 在私有配置文件中填写 |
| --- | --- |
| iPhone / Bark | `NOTIFICATION_CHANNELS=bark`，填写 `BARK_DEVICE_KEY` |
| 微信 / Server酱 Turbo | `NOTIFICATION_CHANNELS=serverchan`，填写 `SERVERCHAN_SENDKEY` |
| 自建接收服务 | `NOTIFICATION_CHANNELS=webhook`，填写 `WEBHOOK_URL` |
| 多渠道 | 用英文逗号分隔，例如 `NOTIFICATION_CHANNELS=bark,serverchan`。留空时使用所有已配置的渠道 |

只用 Bark 时，`WEBHOOK_URL` 和 `SERVERCHAN_SENDKEY` 可以留空。不需要删除想保留的其他真实密钥，但要删除旧模板中的占位值。

- **Bark**：允许 App 发送通知。在 App 的推送示例地址中找到设备密钥。若格式为 `https://api.day.app/<设备密钥>/<内容>`，只把中间的设备密钥填入 `BARK_DEVICE_KEY`。默认 `BARK_BASE_URL=https://api.day.app`；自建时填可信 HTTPS 服务地址，不带密钥、参数或末尾的 `/push`。程序使用 [Bark 的 JSON 接口](https://github.com/Finb/bark-server/blob/master/docs/API_V2.md)。
- **Server酱**：在服务端完成微信接收渠道绑定，将 [Turbo SendKey](https://sct.ftqq.com/docs/getting-started/sendkey/) 的值填入 `SERVERCHAN_SENDKEY`，不是完整请求地址。测试和实际通知都可能占用对方额度，限额以服务商为准。
- **Webhook**：只填自己控制的 HTTPS 接收端。请求包含实例信息和确认链接，不要用公开请求收集站调试。

## 2. 应用配置并验证

- Windows：停止后重新启动本机服务，详见 [Windows 指南](windows.md)。
- Docker：在项目目录运行 `sudo docker compose up -d`。重建容器会使原确认链接失效。
- 在「通知与安全 → 通知渠道」查看状态，点「发送测试通知」。例如 `1/2` 表示两个已启用渠道中只有一个请求成功。仍应在手机上确认送达。

「已启用」表示配置存在且渠道被选中，不表示密钥有效。测试通知不启动实例、不带开机链接，也不占用自动提醒间隔。隔离演示模式不发送通知。

## 3. 什么情况下会提醒？

默认每 10 秒检查一次。上轮还没结束就跳过本次轮询。普通实例必须已勾选、已关机，且**原机器**有足够空卡。绑定或切换账号时的首次检查通常只生成确认项，后续轮询才发通知。

每台机器独立计算至少 5 分钟的间隔，按**发送尝试**计时，失败也会占用间隔。没有机器 ID 时按实例计算。例如：

| 时间 | 检测结果 | 发送内容 |
| --- | --- | --- |
| 10:00 | A 机有空卡 | A |
| 10:01 | A 仍有卡，B 首次有卡 | 仅 B，不等 A 的 5 分钟 |
| 10:05 | A 持续有卡 | A 到期后首次检测再提醒 |
| 10:06 | B 已没卡 | 不补发 B |

同一轮到期的多个实例合并为一条，每个已启用渠道各发送一次。限频记录保存在账号库中，重启服务不会立刻重置。需要降低频率时调大 `POLL_INTERVAL_SECONDS` 和 `NOTIFICATION_MIN_INTERVAL_SECONDS`，单位为秒，最低分别为 10 和 300。

## 4. 在手机上决定是否开机

1. 按 [部署指南](deployment.md) 配置手机可访问的 HTTPS 域名和 `PUBLIC_BASE_URL`。仅在电脑上监听 `127.0.0.1` 时，Bark 仍可推送，但不会附上本机确认链接；Server酱中的本机地址也无法从手机访问。
2. 单个可用实例的手机通知指向确认页；合并通知打开监控台，需在目标实例旁点「查看确认」。未登录时先输入**哨兵管理员密码**。
3. 核对实例、型号和价格。打开链接本身不会开机；点「确认开机」后才重新检查可用性和价格，条件变化时不提交请求。实际库存和计费以 AutoDL 为准。
4. 「暂不开机」仅处理当前确认项，不停止监控。实例持续可用时，后续仍可能收到提醒。

确认链接从**生成时**起有效 10 分钟；同一实例的重复提醒可能复用原链接，不会自动延长有效期。处理成功、重启服务或切换账号后，旧链接失效。收到通知不代表已预留 GPU。

## Webhook 数据格式

接收端应处理 JSON POST 并返回 2xx。不要记录含有完整确认链接的请求体。

- `notification.test`：包含 `event`、`title`、`description`，不含实例和确认链接。
- `gpu.available`：另含 `target` 和 `approvalUrl`。多实例时还有 `items` 数组，每项含这两个字段；顶层仍指向第一台。多实例接收端应遍历 `items`，避免重复处理第一台。

收不到通知、链接打不开或需要修改监控范围时，见[常见问题](faq.md)。
