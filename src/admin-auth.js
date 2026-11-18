import crypto from 'node:crypto';

function digest(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
}

function safeEqual(left, right) {
  return crypto.timingSafeEqual(digest(left), digest(right));
}

export class AdminAuth {
  constructor({ password, sessionSecret, ttlMs = 12 * 60 * 60 * 1000, clock = () => Date.now(), maxFailures = 5, windowMs = 15 * 60 * 1000 } = {}) {
    this.password = String(password || '');
    this.sessionSecret = String(sessionSecret || '');
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.failures = new Map();
  }

  get configured() {
    return this.password.length >= 12 && this.sessionSecret.length >= 32;
  }

  login(password, ip = '') {
    if (!this.configured) throw Object.assign(new Error('服务器尚未配置管理员密码或会话密钥'), { statusCode: 503 });
    const now = this.clock();
    const record = this.failures.get(ip) || { count: 0, startedAt: now };
    if (now - record.startedAt >= this.windowMs) {
      record.count = 0;
      record.startedAt = now;
    }
    if (record.count >= this.maxFailures) {
      throw Object.assign(new Error('登录失败次数过多，请 15 分钟后再试'), { statusCode: 429 });
    }
    if (!safeEqual(password, this.password)) {
      record.count += 1;
      this.failures.set(ip, record);
      throw Object.assign(new Error('管理员密码错误'), { statusCode: 401 });
    }
    this.failures.delete(ip);
    const expiresAt = now + this.ttlMs;
    const nonce = crypto.randomBytes(24).toString('base64url');
    const payload = `${nonce}.${expiresAt}`;
    const signature = crypto.createHmac('sha256', this.sessionSecret).update(payload).digest('base64url');
    return { token: `${payload}.${signature}`, expiresAt };
  }

  verify(token) {
    if (!this.configured || !token) return false;
    const parts = String(token).split('.');
    if (parts.length !== 3) return false;
    const payload = `${parts[0]}.${parts[1]}`;
    const signature = crypto.createHmac('sha256', this.sessionSecret).update(payload).digest('base64url');
    if (!safeEqual(parts[2], signature)) return false;
    const expiresAt = Number(parts[1]);
    return Number.isFinite(expiresAt) && expiresAt > this.clock();
  }
}
