# AutoDL 接入与其他提供商

| `GPU_PROVIDER` | 用途 | 「可用」的含义 |
| --- | --- | --- |
| `mock` | 模拟提供商；安全试用请用 `npm run demo` | 模拟目标可操作 |
| `managed` | Docker 默认，通过网页绑定 AutoDL 普通实例的主账号或子账号 | 选中的实例已关机，且原机器返回的空闲卡数足够 |
| `autodl-standard` | 普通实例的单账户环境变量模式 | 同上 |
| `autodl-pro` | AutoDL 官方容器实例 Pro API | 实例已关机，可提交开机请求；并不代表 GPU 已有库存 |
| `http` | 自有内部网关 | 由网关提供 `available` 和 `price` |

`npm run demo` 是隔离演示；常规启动时仅设置 `GPU_PROVIDER=mock` 不保证隔离，服务仍可能恢复已保存的激活账号或使用配置好的通知渠道。

## 普通实例：用网页绑定

推荐用 `GPU_PROVIDER=managed`。先按 [Windows 本机运行](windows.md) 或 [Docker / 1Panel 部署](deployment.md) 打开哨兵。不要在演示版、他人托管的网站或不可信的 HTTP 页面输入凭证。

1. 在 AutoDL 网页登录自己有权操作的账号，打开「容器实例」。按 F12，进入「网络 → Fetch/XHR」，输入 `instance` 筛选，刷新列表。不要只筛选 `/api/v1/instance`，否则看不到子账号请求。
2. 找到返回当前实例列表的 POST 请求，在「标头」中核对完整路径。主账号是 `/api/v1/instance`，子账号是 `/api/v1/sub_user/instance`。不要选算力市场的 `machine/list`。
3. 在哨兵「账号管理 → 新增 AutoDL 账号」选对应类型，填写方便识别的账号名称。按下表从**同一个请求的请求标头**复制值，不带标头名、冒号或换行。
4. 点「验证账号」。验证后凭证输入框会清空，这是正常现象。**10 分钟内**勾选实例后点「开始监控所选实例」，或点「仅绑定账号，去监控市场」保存登录而不监控任何实例。后者也适用于尚未租机的账号。
5. 已经监控实例时直接进入[「算力市场」订阅](market.md)即可，不需要更新登录。更新登录时若改用「仅绑定账号」，会清空该账号原来的实例勾选。

| 字段 | 填什么 |
| --- | --- |
| `Authorization` | 必填。复制完整值，保留原有前缀；不是 AutoDL 登录密码 |
| `Cookie` | 主账号的请求没有时可留空；子账号必填。复制完整标头值，不要从浏览器 Cookie 存储列表中挑单个条目 |
| `AppVersion` | 原请求中有才填 |

以上标头可代表你的登录会话。不要把它们、完整请求、包含 SSH 信息的响应或可用的开机链接发到工单和聊天。

### 切换账号与修改监控范围

「已保存的账号 → 启用」会切换当前账号，并使旧确认链接失效。可以保存多个账号，但同一时间只监控一个。需要重新勾选实例或凭证过期时，选择「更新登录」，用同一账号的最新标头验证、重新勾选并保存。更新时不能更改账号类型；要换类型，请新增账号。旧版未标记类型的账号按子账号处理。

### 监控台怎么看

- **账号实例**：展示当前账号可见的实例、GPU 型号和卡数、地域及运行状态。未勾选的实例只读显示为「未监控」，不查询空卡、不提醒，也不提供开机确认。
- **空卡判断**：只有已勾选且状态为 `stopped` 或 `shutdown` 的普通实例才查库存。程序按地区、所需卡数和已知的 GPU 类型查询按量计费机器，要求原 `machine_id` 匹配且空闲数不少于需求。同地区同型号的其他机器有卡不算。
- **型号显示**：若没有可用于过滤的 GPU 类型，会用 `snapshot_gpu_alias_name` 显示型号。这个快照名称不用于筛选库存；两者都没有时显示 `GPU`。
- **查询范围**：账号实例按页获取，每页请求 100 条，最多 100 页，按实例 UUID 去重。库存查询只取符合条件的第一页，最多 100 条。原机器没出现在这一页时可能漏报，并不说明整个地区无卡。
- **开机边界**：普通实例依赖非官方网页接口，权限、登录会话或平台变更可能影响查询。仅向原实例提交开机请求，不创建新实例。是否成功和实际费用以 AutoDL 控制台为准。

如原机器或地区字段没能正确识别，可在服务端私有环境文件中用 `AUTODL_STANDARD_OVERRIDES` 补充信息，再重新创建容器。键是你自己的实例 UUID，以下都是示例值；价格通常由接口提供，除非确认需要修正，否则不要覆盖：

```dotenv
AUTODL_STANDARD_OVERRIDES='{"example-instance-id":{"name":"示例实例","machineId":"example-machine-id","gpuType":"RTX 5090","regionSigns":["west-B"],"gpuAmount":1}}'
```

需要无人值守初始化且已有合适的密钥管理方案时，可用 `GPU_PROVIDER=autodl-standard`，设置 `AUTODL_STANDARD_ACCOUNT_TYPE=main` 或 `sub`（默认为 `sub`），通过受保护的环境变量注入 `AUTODL_WEB_AUTHORIZATION`、`AUTODL_WEB_COOKIE`、`AUTODL_WEB_APP_VERSION`（如果有）和必填的 `AUTODL_STANDARD_INSTANCE_UUIDS`（用英文逗号分隔）。已有的激活账户会在启动时恢复并覆盖所选的环境变量提供商；切到单账户或 Pro 模式时，请用独立的账户存储路径或数据卷，不要删除现有账户库来测试。

## AutoDL Pro：官方 API

按 [AutoDL 容器实例 Pro API](https://autodl.com/docs/instance_pro_api/) 的要求完成认证，在 AutoDL 控制台「账号 → 设置 → 开发者 Token」获取 Token。通过私有环境配置设置：

- `GPU_PROVIDER=autodl-pro`
- `AUTODL_TOKEN`：开发者 Token，不放进源码或 Git。
- `AUTODL_INSTANCE_UUIDS`：用英文逗号分隔的白名单。建议始终设置，留空会纳入 Token 可查询的所有 Pro 实例。
- `AUTODL_INSTANCE_OVERRIDES`：可选 JSON，按实例 UUID 补充 `name`、`model`、`region`、`price`。当前没有实时价格来源，未配置价格时监控台显示「以控制台为准」。部分通知可能显示零值，**不代表免费**，请在官方控制台核对计费。

适配器调用 Pro 列表和开机接口。它依据 `stopped` 判断能否提交请求，不提前查询精确 GPU 库存，库存与开机结果以 AutoDL 为准。

## 通用 HTTP 网关

设置 `GPU_PROVIDER=http`、`GPU_PROVIDER_BASE_URL`、`GPU_PROVIDER_TOKEN`。服务使用 `Authorization: Bearer <token>` 请求你的网关：

- `GET /availability` 返回如下结构，`price` 为数字、`available` 为布尔值。
- `POST /targets/:id/start` 接收 `{"confirmed":true}`。网关应校验令牌、验证实例授权，并在执行前再次核对是否仍可开机。

```json
{
  "targets": [{
    "id": "example-target",
    "name": "research-4090",
    "provider": "internal",
    "model": "RTX 4090",
    "region": "example-region",
    "price": 2.8,
    "available": true
  }]
}
```

优先使用受限的 HTTPS 网关。不要把公网第三方 URL 当作内部网关，也不要对外分享带实际凭证、实例标识或开机链接的请求日志。
