import https from 'node:https';

export class BarkTransportError extends Error {}
// The only retryable error: no request body was handed to the socket.
export class BarkConnectError extends BarkTransportError {}

const connectFailures = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH',
  'EHOSTUNREACH', 'ETIMEDOUT', 'ERR_TLS_HANDSHAKE_TIMEOUT'
]);

export function localBarkProxy(value) {
  if (!value) return '';
  // Avoid accepting credentials, a remote proxy, or an unrelated URL pasted here.
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/.test(value) || !URL.canParse(value)) {
    throw new Error('BARK_FALLBACK_PROXY 仅支持 http://127.0.0.1:端口 或 http://[::1]:端口');
  }
  return new URL(value).href;
}

function createAgent(proxy) {
  if (!proxy) return new https.Agent({ keepAlive: false });
  // Older Node versions silently ignore proxyEnv. Never retry directly in that case.
  let supported = false;
  const agent = new https.Agent({
    keepAlive: false,
    proxyEnv: { get HTTPS_PROXY() { supported = true; return proxy; } }
  });
  if (!supported) throw new BarkTransportError('当前 Node.js 不支持 Bark 本机代理，请升级到最新版 Node.js 24');
  return agent;
}

// Do not queue any part of the POST until the certificate has been verified.
// A timeout after req.end() is ambiguous: Bark may already have delivered it.
async function attempt(url, options, proxy, request) {
  const agent = createAgent(proxy);
  let sent = false;
  try {
    return await new Promise((resolve, reject) => {
      const req = request(url, {
        agent, method: 'POST', rejectUnauthorized: true, signal: options.signal,
        headers: { ...options.headers, 'content-length': Buffer.byteLength(options.body) }
      }, async res => {
        try {
          let text = '';
          res.setEncoding('utf8');
          for await (const chunk of res) {
            text += chunk;
            if (text.length > 65536) throw new Error('Response too large');
          }
          const status = res.statusCode;
          resolve({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text) });
        } catch (error) { reject(error); }
      });
      const timer = setTimeout(() => {
        // A proxy still negotiating CONNECT may not have assigned a socket yet.
        // In that case destroy() alone can delay the request's error indefinitely.
        const timeout = Object.assign(new Error(), { code: 'ETIMEDOUT' });
        req.destroy(timeout);
        reject(timeout);
      }, proxy ? 8000 : 4000);
      req.once('error', reject);
      req.once('close', () => clearTimeout(timer));
      req.once('socket', socket => {
        function send() {
          clearTimeout(timer);
          if (req.destroyed || options.signal.aborted) return;
          if (!socket.authorized) return req.destroy(new Error('TLS verification failed'));
          sent = true;
          req.end(options.body);
        }
        if (socket.authorized) send();
        else socket.once('secureConnect', send);
      });
    });
  } catch (error) {
    if (!sent && !options.signal.aborted && connectFailures.has(error.code)) return null;
    throw new BarkTransportError(proxy ? 'Bark 直连失败，本机代理也未收到成功响应' :
      sent ? 'Bark 响应中断，发送结果未知，未重复推送' : 'Bark 安全连接失败，请检查网络和服务地址');
  } finally {
    agent.destroy();
  }
}

export async function postBarkWithFallback(url, options, fallback, request = https.request) {
  const proxy = localBarkProxy(fallback);
  options.signal.throwIfAborted();
  const response = await attempt(url, options, '', request);
  if (response) return response;
  if (!proxy) throw new BarkConnectError('无法连接 Bark 推送服务，请检查网络和服务地址');
  options.signal.throwIfAborted();
  const viaProxy = await attempt(url, options, proxy, request);
  if (!viaProxy) throw new BarkConnectError('Bark 直连和本机代理均未能建立连接');
  return viaProxy;
}
