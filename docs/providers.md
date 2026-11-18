# AutoDL 接入与其他提供商

| `GPU_PROVIDER` | 用途 | 「可用」的含义 |
| --- | --- | --- |
| `mock` | 默认本地试用，不连接云平台 | 模拟目标可操作 |
| `managed` | Docker 默认，通过网页管理 AutoDL 普通实例的子账户 | 选中的实例已关机，且原机器返回的空闲卡数足够 |
| `autodl-standard` | 普通实例的单账户环境变量模式 | 同上 |
| `autodl-pro` | AutoDL 官方容器实例 Pro API | 实例已关机，可提交开机请求；并不代表 GPU 已有库存 |
| `http` | 自有内部网关 | 由网关提供 `available` 和 `price` |

## 普通实例：用网页绑定

这是 Docker 部署的推荐方式。完成 [HTTPS 和管理员配置](deployment.md) 后：

1. 在 AutoDL 网页登录**有权操作目标实例的子账户**，打开「容器实例」。浏览器开发者工具进入「网络」并刷新页面，找到成功返回实例列表的 `POST /api/v1/sub_user/instance` 请求。
2. 在这个请求的**请求标头**里读取完整的 `Authorization` 和 `Cookie` 值。使用同一条请求，不要从 Cookie 存储列表里单独挑一个条目，也不要把完整请求、会话值或包含 SSH 信息的响应粘贴到工单或聊天。
3. 在哨兵的「AutoDL 子账号」面板填写一个本地显示名称和这两项，点击「验证当前账号」。勾选实例，点击「开始监控所选实例」，这一步才保存凭证和选择。验证成功后需在 10 分钟内完成选择。
4. 「已保存的子账户」里可切换当前监控账户或更新登录。凭证过期时，重新登录 AutoDL，选择「更新登录」后验证并重新选择实例。当前只轮询一个已激活账户，不是并行多账户监控。

普通实例使用非官方网页接口，可能随 AutoDL 权限或接口变动而失效。服务识别 `stopped` 和 `shutdown`；按地区、所需卡数（以及已知时的 GPU 型号）查库存，并只匹配原机器的 `machine_id`。实例列表和库存查询目前各只读取第一页，找不到原机器不一定等于整片区域无卡。开机仅向原实例提交 GPU 模式请求，不创建新实例。

如原机器或地区字段没能正确识别，可在服务端私有环境文件中用 `AUTODL_STANDARD_OVERRIDES` 补充信息，再重新创建容器。键是你自己的实例 UUID，以下都是示例值；价格通常由接口提供，除非确认需要修正，否则不要覆盖：

```dotenv
AUTODL_STANDARD_OVERRIDES='{"example-instance-id":{"name":"示例实例","machineId":"example-machine-id","gpuType":"RTX 5090","regionSigns":["west-B"],"gpuAmount":1}}'
```

需要无人值守初始化且已有合适的密钥管理方案时，可用 `GPU_PROVIDER=autodl-standard`，通过受保护的环境变量注入 `AUTODL_WEB_AUTHORIZATION`、`AUTODL_WEB_COOKIE` 和必填的 `AUTODL_STANDARD_INSTANCE_UUIDS`（用英文逗号分隔）。已有的激活账户会在启动时恢复并覆盖所选的环境变量提供商；切到单账户或 Pro 模式时，请用独立的账户存储路径或数据卷，不要删除现有账户库来测试。

## AutoDL Pro：官方 API

按 [AutoDL 容器实例 Pro API](https://autodl.com/docs/instance_pro_api/) 的要求完成认证，在 AutoDL 控制台「账号 → 设置 → 开发者 Token」获取 Token。通过私有环境配置设置：

- `GPU_PROVIDER=autodl-pro`
- `AUTODL_TOKEN`：开发者 Token，不放进源码或 Git。
- `AUTODL_INSTANCE_UUIDS`：用英文逗号分隔的白名单。建议始终设置，留空会纳入 Token 可查询的所有 Pro 实例。
- `AUTODL_INSTANCE_OVERRIDES`：可选 JSON，按实例 UUID 补充 `name`、`model`、`region`、`price`。当前没有实时价格来源，未配置时界面会以 `0` 显示。**这不是免费或报价保证**，请在官方控制台核对计费。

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
