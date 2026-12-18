// EventSource dispatches an event only when there is a data line. Keep its
// value empty: clients fetch fresh state through the authenticated dashboard.
const UPDATE = 'event: update\ndata:\n\n';
const HEARTBEAT = ': keep-alive\n\n';

export class DashboardStreams {
  constructor(monitor, adminAuth, { heartbeatMs = 15_000, updateMs = 100 } = {}) {
    this.monitor = monitor;
    this.adminAuth = adminAuth;
    this.heartbeatMs = heartbeatMs;
    this.updateMs = updateMs;
    this.clients = new Set();
  }

  // Only called after the same authorization as GET /api/dashboard. Local
  // bypass and API-key requests share one quota and have no expiring cookie.
  open(res, token) {
    if (this.stopped || this.clients.size >= 64) return false;
    let count = 0;
    for (const client of this.clients) {
      if (client.token === token && ++count >= 8) return false;
    }
    if (!this.clients.size) {
      this.unsubscribe = this.monitor.subscribe(() => {
        // Collapse bursts without delaying a steady stream of updates forever.
        if (this.pending) return;
        this.pending = setTimeout(() => {
          this.pending = null;
          this.broadcast(UPDATE);
        }, this.updateMs).unref();
      });
      this.heartbeat = setInterval(() => this.broadcast(HEARTBEAT), this.heartbeatMs).unref();
    }
    const client = { res, token };
    this.clients.add(client);
    res.once('close', () => this.remove(client));
    res.once('error', () => this.remove(client));
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin'
    });
    this.write(client, UPDATE);
    return true;
  }

  write(client, message) {
    const { res, token } = client;
    if (res.destroyed || res.writableEnded || (token && !this.adminAuth.verify(token))) {
      return this.remove(client);
    }
    // A stalled client can reconnect for a fresh snapshot; never queue events.
    if (!res.write(message)) {
      res.destroy();
      this.remove(client);
    }
  }

  broadcast(message) {
    for (const client of this.clients) this.write(client, message);
  }

  remove(client) {
    if (!this.clients.delete(client)) return;
    if (!client.res.destroyed && !client.res.writableEnded) client.res.end();
    if (this.clients.size) return;
    this.unsubscribe();
    clearInterval(this.heartbeat);
    clearTimeout(this.pending);
    this.pending = null;
  }

  logout(token) {
    if (!token) return;
    for (const client of this.clients) {
      if (client.token === token) this.remove(client);
    }
  }

  stop() {
    this.stopped = true;
    for (const client of this.clients) this.remove(client);
  }
}
