# GPU Sentinel

[简体中文](README.md) · [v1.0.0 changelog](CHANGELOG.md) · [Security](SECURITY.md) · [MIT license](LICENSE)

GPU Sentinel watches the original host of **existing AutoDL instances** and can also look for **new machines on the AutoDL marketplace**. You can pause either monitor or choose separate notification channels (Bark, ServerChan or webhook). The app never places rental orders, migrates instances or automatically starts or stops them.

**Upgrading from an older version?** Accounts previously monitoring selected instances may start monitoring more machines. [Check the migration steps before starting v1.0.0](#upgrading-to-v100).

**Optional market alerts:** Open 算力市场, choose a region or all public regions, check GPU models or 全部型号 (all GPUs), then click 开启监控. A personal or sub-account can be bound without an instance. Preferences are off by default and saved per account.

Click a 去租用 row to open AutoDL’s rental form for that host, or 空闲 N ↗ to pick the directly linkable host with the most available cards for that model. The number shown is an aggregate, not a single host’s capacity. The form defaults to **one GPU, pay as you go**. Review the account, host, card count, image and price on AutoDL before confirming. Demo hosts have no rental links. [Two-host example](docs/rental-desktop.png) · [Mobile view](docs/rental-mobile.png) · [Market guide in Chinese](docs/market.md).

Market alerts link to the best eligible host **in that notification**, not necessarily the latest leader on the dashboard. If no direct link is available, they open the AutoDL marketplace. On a phone, sign in to AutoDL in the browser that opens the link. Unlike remote approvals for existing instances, this works without exposing GPU Sentinel to the internet.

**Dashboard** · Check instance states, original-host availability and alert history. All screenshots use fictional data.

![Dashboard showing instance status, availability, alerts and start confirmation](docs/implementation-desktop.png)

**Marketplace** · Four GPU models are selected in this demo. Three hosts have idle GPUs. Each listing shows the region, available GPU count and price per GPU-hour.

![Simulated availability for RTX 5090, RTX 4090D and H800, with no idle RTX 4090 cards](docs/market-desktop.png)

Mobile previews: [Dashboard and start confirmation](docs/implementation-mobile.png) · [Marketplace](docs/market-mobile.png) · [Notifications and safety](docs/notifications-mobile.png)

## Try it without credentials

Use Node.js 22 or 24. From the extracted repository, run:

```sh
npm run demo
```

Visit <http://127.0.0.1:8788>. The UI is in Chinese. Try either workflow:

- **Market alerts:** Open 算力市场, keep 全部地区 (all regions), select RTX 5090, RTX 4090, RTX 4090D and H800, then click 开启监控 to reproduce the simulated listings above.
- **Existing instances:** On 监控台, click 查看确认 (review) next to 训练机 A, then choose 确认开机 (start) or 暂不开机 (decline).

The demo uses in-memory data, never loads saved accounts and never sends notifications. Account management, notification settings and rental links are only available outside the demo. Stop with Ctrl+C to discard demo settings. No npm install required.

## Monitor real instances

1. **Local:** copy `.env.example` to a new `.env.local`, keep the loopback defaults, set `GPU_PROVIDER=managed` and run `node --env-file=.env.local src/server.js`. Visit <http://127.0.0.1:8787>. Use only on a trusted computer. [Windows shortcuts](docs/windows.md).
2. **For mobile approvals:** use [Docker Compose and an HTTPS reverse proxy](docs/deployment.md) on a separate always-on host. Copy `.env.server.example` to `.env.server` only on first install. Set your actual HTTPS origin, a unique admin password (12+ characters), and separate session and vault secrets (32+ characters each). Keep `LOCAL_ADMIN_BYPASS=false`. Back up your vault key separately. Never expose port 8787 to the internet.
3. **Accounts:** under 账号管理, choose a personal or sub-account and use your own authorized AutoDL session, not your login password. Verify, review the selected instances and save. You can save multiple accounts, but only one is active at a time. Select 启用 to switch accounts. [Provider instructions](docs/providers.md).
4. **Notifications:** configure `NOTIFICATION_CHANNELS` and the matching keys in the private environment file on the monitoring host, restart and test under 通知与安全. [Notification guide](docs/notifications.md).

By default, monitoring covers all visible instances of the active account, including future additions. Dashboard switches and marketplace subscriptions are saved per account. Turning off an instance keeps its status visible but stops inventory checks and alerts for it, and invalidates its pending start links.

**Approving a start:** Select 查看确认, check the instance and hourly price, then choose 确认开机. GPU Sentinel rechecks availability and price. For ordinary AutoDL instances, it compares the last price it reads before submission with the price you approved. A detected price change invalidates the old approval. Return to the dashboard and review a new quote if the instance is still available. This does not reserve inventory or lock AutoDL’s price. Check AutoDL for actual charges.

Approval links expire ten minutes after creation. Restarting or switching accounts invalidates them. Opening the link alone does not start an instance.

## Notifications and controls

**Optional Bark fallback:** Leave `BARK_FALLBACK_PROXY` blank or set it to `http://127.0.0.1:PORT` with your local HTTP proxy port. Use the latest Node.js 24 release for best results. Bark tries a direct connection first, then the optional proxy on eligible connection failures. If no message was submitted due to a connection failure, it retries the sequence once after two seconds. Certificate errors, HTTP errors and uncertain delivery do not trigger a retry. Other channels and AutoDL do not use this proxy.

**Pause independently:** 暂停实例监控 on the dashboard pauses only instance checks. 暂停市场监控 on the marketplace page or the dashboard’s market row pauses only market checks. Resume either in place without resetting notification limits. Restarting clears temporary pauses by default. To start with instance checks and any enabled market subscription paused, set `GPU_SENTINEL_START_PAUSED=true` in the active environment file. To keep market checks off across restarts, click 关闭监控 on 算力市场.

**Alert settings:** Under 通知与安全 → 空卡通知, choose repeating alerts or one successful alert per continuous availability period. Both respect the per-host minimum interval (default five minutes, configurable from 1 to 1,440 minutes), including failed attempts. Set quiet hours in Beijing time (UTC+8) and choose channels for each monitor. Uncheck 跟随已启用渠道 and clear the group to silence that monitor. These settings apply across accounts. Test messages still go to all enabled channels. [Settings preview](docs/notifications-desktop.png)

Checks default to every 10 seconds. Select a host’s alert status to see its last successful alert and next eligible time, or to mute it for 30 minutes, one hour or three hours without pausing checks. Instances on the same physical host share a timer. Marketplace alerts have their own timer for that host. Switching accounts does not reset these timers or mutes.

In one-alert mode, only a successful scan from the same account can end an availability period. For the marketplace, the region and model filters must also match. A failed scan or an empty list under different filters does not count as a loss of availability.

**Session expiry:** The dashboard flags an expired AutoDL session. Both monitors share one login, so the service attempts one alert per continuous expiry, subject to quiet hours and channel selection. Sign in to AutoDL again and select 更新登录 on the saved account under 账号管理. Signing in to GPU Sentinel does not renew the AutoDL session.

Ordinary instances use unofficial web endpoints. Matching inventory queries share a paginated scan, up to 100 pages per group. Pro mode checks instance status, not GPU inventory. GPU Sentinel is not affiliated with AutoDL.

## Upgrading to v1.0.0

For accounts bound through the old web interface, **a nonempty selection now defaults to all visible and future instances**, including previously unchecked ones. Marketplace-only accounts stay marketplace-only.

1. Back up the account store, its encryption key and your private configuration. Set `GPU_SENTINEL_START_PAUSED=true` before the first normal start. See [Windows upgrades](docs/windows.md#5-升级与回退) or [Docker upgrades and rollback](docs/deployment.md#6-升级与备份).
2. Check the active account. The list may be empty until the first scan. To exclude instances before the first inventory scan, use 更新登录 to verify the account and save your selection before resuming. To review the list without automatic instance alerts, temporarily silence the instance channel group, resume instance checks and turn off unwanted rows.
3. Restore the desired alert channels and resume the marketplace separately if needed. Remove the startup pause setting if you want future restarts to resume monitoring automatically.

Normal startup can restore an existing active account even with the mock provider. Use the isolated demo above for testing. Never share environment files, session headers, account stores or real approval links. See [Troubleshooting](docs/faq.md) and [Contributing](CONTRIBUTING.md).
