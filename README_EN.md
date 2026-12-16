# GPU Sentinel

[简体中文](README.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [MIT license](LICENSE)

GPU Sentinel watches **existing AutoDL instances** on the original host. When a stopped instance has enough idle GPUs, it can notify you via Bark, ServerChan or a webhook. Starting an instance always requires a manual decision. No new rentals, migration, automatic starts or shutdowns.

**Optional market alerts:** Open 算力市场, choose a region or all public regions, check GPU models or 全部型号 (all GPUs), then click 开启监控. A personal or sub-account can be bound without an instance. Market alerts cover pay-as-you-go listings and link to the marketplace, never to a power-on action. Preferences are off by default and saved per account. The main pause button pauses both monitors.

**Dashboard** · Check the original host and review a start request for an existing instance.

![Demo dashboard with one instance ready for review and three separate market listings](docs/implementation-desktop.png)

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

The demo uses in-memory data, never loads saved accounts, and disables account binding and notification delivery. Stop with Ctrl+C to discard demo settings. No npm install required.

## Monitor real instances

1. **Local:** copy `.env.example` to a new `.env.local`, keep the loopback defaults, set `GPU_PROVIDER=managed` and run `node --env-file=.env.local src/server.js`. Visit <http://127.0.0.1:8787>. Use only on a trusted computer. [Windows shortcuts](docs/windows.md).
2. **For mobile approvals:** use [Docker Compose and an HTTPS reverse proxy](docs/deployment.md) on a separate always-on host. Copy `.env.server.example` to `.env.server` only on first install. Set your actual HTTPS origin, a unique admin password (12+ characters), and separate session and vault secrets (32+ characters each). Keep `LOCAL_ADMIN_BYPASS=false`. Back up your vault key separately. Never expose port 8787 to the internet.
3. **Accounts:** under 账号管理, choose a personal or sub-account and use your own authorized AutoDL session, not your login password. Verify, select instances and save. Only the active account is polled. All its visible instances are listed, but unselected ones are read-only. [Provider instructions](docs/providers.md).
4. **Notifications:** configure `NOTIFICATION_CHANNELS` and the matching keys in the private environment file on the monitoring host, restart and test under 通知与安全. [Notification guide](docs/notifications.md).

Checks default to every 10 seconds. Reminders are throttled independently for each machine for at least five minutes, including failed attempts. Multiple eligible instances in a single check are grouped. Approval links expire ten minutes after creation and are invalidated by restart or account switching.

**Availability is not a reservation. A confirmed start can incur charges.** Ordinary instances rely on unofficial web endpoints and check the first page of filtered host inventory. Sessions expire and available hosts may be missed. Pro mode checks instance status, not GPU inventory. GPU Sentinel is not affiliated with AutoDL.

Normal startup can restore an existing active account even with the mock provider. Use the isolated demo above for testing. Never share environment files, session headers, account stores or real approval links. See [Troubleshooting](docs/faq.md) and [Contributing](CONTRIBUTING.md).
