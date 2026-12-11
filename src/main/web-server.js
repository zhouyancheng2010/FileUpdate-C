'use strict';

// ============================================================================
// WebServer：浏览器控制台
//
// 本地模式：运行在 Electron 主进程，关闭应用即停止。
// 服务模式：由 Windows 服务启动 `FileUpdate.exe --web-only` 托管，
//           关闭桌面窗口后仍继续监听。
//
// 职责仅限传输与调度：
//   - 静态页面 /api/health /api/state /api/events(SSE)
//   - 上传、下载、路径任务
//   - token 鉴权、localhost/局域网绑定
// 真正的文件处理始终由 C++ 引擎完成。
// ============================================================================
const { app } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Busboy = require('busboy');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

// ---------------------------------------------------------------------------
// 安全策略
//
// 1. 普通 API 只认 x-fileupdate-token 请求头。
// 2. EventSource 与浏览器直接下载无法设置自定义请求头，因此这两条路径
//    额外接受短时 HMAC 票据 ?ticket=（Web 页面使用）；仅为兼容旧脚本保留
//    ?token=，详见 handle()。
// 3. 同一来源连续认证失败会按指数退避临时封禁，降低令牌爆破速率。
// 4. 0.0.0.0 监听意味着 HTTP 明文暴露到局域网，publicInfo()/健康检查会
//    返回明确警告，Web 页面顶部展示红色提示条。
// ---------------------------------------------------------------------------
const AUTH_FAILURE_LIMIT = 5;
const AUTH_FAILURE_WINDOW_MS = 60 * 1000;
const AUTH_BLOCK_BASE_MS = 60 * 1000;
const AUTH_BLOCK_MAX_MS = 15 * 60 * 1000;
const AUTH_STATE_TTL_MS = 30 * 60 * 1000;
const MAX_AUTH_CLIENTS = 2048;

// 1.0.23：Web 下载包会直接启动 7z.exe（SYSTEM 身份时）。引擎已按基线 +
// 7z.dll + 工具目录 ACL 校验；Web 进程侧再做一次哈希复核，防止配置在
// 两次检查之间被替换。基线必须与 engine/src/config.cpp 保持一致。
const SEVEN_ZIP_SHA256 = '83967f1b02b43c4efeda302795722c809e0e81b8307de73558d10484d5676a7d';
const SEVEN_ZIP_DLL_SHA256 = '69fd4df057985c40e510e2fac182881c7f85e90aa13ec703f763a8fdb2ce61f8';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assertTrustedSevenZip(seven) {
  const exe = path.resolve(String(seven || ''));
  if (!fs.existsSync(exe) || !fs.statSync(exe).isFile()) {
    throw new Error('7-Zip 未就绪，无法生成下载包');
  }
  if (sha256File(exe) !== SEVEN_ZIP_SHA256) {
    throw new Error('7-Zip 主程序未通过内置 SHA-256 基线校验，拒绝执行');
  }
  const dll = path.join(path.dirname(exe), '7z.dll');
  if (!fs.existsSync(dll) || sha256File(dll) !== SEVEN_ZIP_DLL_SHA256) {
    throw new Error('7z.dll 未通过内置 SHA-256 基线校验，拒绝执行');
  }
  return exe;
}

// 票据有效期；仅在建立 SSE 连接 / 触发下载时使用，过期后页面会重新申请。
const TICKET_TTL_MS = 2 * 60 * 1000;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'X-DNS-Prefetch-Control': 'off',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'",
};

function sameToken(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function lanWarning(bind) {
  if (bind !== '0.0.0.0') return '';
  return 'Web 控制台正在 0.0.0.0 上以 HTTP 明文监听：同一局域网（或被端口映射到的网络）内任何主机都可以访问，令牌在传输中不加密。请仅在可信网络使用，不要直接映射到公网，并优先通过 HTTPS 反向代理访问。';
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (error) {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeRelative(raw) {
  let value = String(raw || '').replace(/\\/g, '/');
  value = value.replace(/^[A-Za-z]:/, '');
  const parts = value.split('/').filter((part) => part && part !== '.' && part !== '..');
  if (!parts.length) return '';
  return parts.map((part) => part.replace(/[<>:"|?*\x00-\x1f]/g, '_')).join('/');
}

function safeJoin(root, relative) {
  const normalized = path.normalize(path.join(root, relative));
  const rootWithSep = path.normalize(root + path.sep);
  if (normalized !== root && !normalized.startsWith(rootWithSep)) return null;
  return normalized;
}

// ---------------------------------------------------------------------------
// 局域网地址选择
//
// os.networkInterfaces() 的返回顺序不代表“用户理解的局域网”。同时存在
// 物理网卡（192.168/10/172.16）与 Tailscale（100.64.0.0/10）时，原先取
// 第一个非回环地址会把 Tailscale 地址当成 lanUrl，普通局域网客户端不可达。
// 这里按“私网 + 物理网卡名 + 非虚拟”打分，Tailscale/虚拟网卡单独暴露。
// ---------------------------------------------------------------------------
function ipv4ToNumber(address) {
  const parts = String(address || '').split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function ipv4InCidr(address, base, bits) {
  const value = ipv4ToNumber(address);
  const network = ipv4ToNumber(base);
  if (value === null || network === null) return false;
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return (value & mask) === (network & mask);
}

const PHYSICAL_IFACE_HINT = /(ethernet|wi-?fi|wlan|wireless|以太网|无线|本地连接|局域网)/i;
const VIRTUAL_IFACE_HINT =
  /(loopback|tailscale|zerotier|hamachi|vmware|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|podman|npcap|bluetooth|teredo|isatap|tap|tun|wireguard|openvpn|\bvpn\b|ppp|虚拟)/i;

function describeLanInterfaces() {
  const candidates = [];
  for (const [name, items] of Object.entries(os.networkInterfaces())) {
    for (const item of items || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const address = item.address;
      const tailscale = ipv4InCidr(address, '100.64.0.0', 10);
      const virtual = VIRTUAL_IFACE_HINT.test(name);
      const linkLocal = ipv4InCidr(address, '169.254.0.0', 16);
      let score = 0;
      if (ipv4InCidr(address, '192.168.0.0', 16)) score += 400;
      else if (ipv4InCidr(address, '10.0.0.0', 8)) score += 300;
      else if (ipv4InCidr(address, '172.16.0.0', 12)) score += 280;
      else if (!tailscale) score += 100;
      if (PHYSICAL_IFACE_HINT.test(name)) score += 40;
      if (virtual) score -= 150;
      if (tailscale) score -= 500;
      if (linkLocal) score -= 800;
      candidates.push({
        name,
        address,
        netmask: item.netmask || '',
        tailscale,
        virtual,
        score,
      });
    }
  }
  // 同分时按地址排序，保证 /api/health 和页面展示稳定可复现。
  candidates.sort((left, right) => right.score - left.score || left.address.localeCompare(right.address));
  return candidates;
}

function pickLanAddresses() {
  const candidates = describeLanInterfaces();
  // 没有物理/私网地址时（例如只装了 Tailscale），仍返回 Tailscale 地址，
  // 保证“局域网访问”链接可用；同时单独给出 tailscaleUrl 供识别。
  const preferred = candidates.find((item) => item.score > 0) || candidates[0] || null;
  const tailscale = candidates.find((item) => item.tailscale) || null;
  return { candidates, preferred, tailscale };
}

class WebServer {
  constructor({ engine, root, dataDir, getConfig, onStatus }) {
    this.engine = engine;
    this.root = root;
    this.dataDir = dataDir;
    this.getConfig = getConfig;
    this.onStatus = onStatus || (() => {});
    this.server = null;
    this.info = null;
    this.clients = new Set();
    this.heartbeat = null;
    this.cleanupTimer = null;
    this.uploadJobs = new Map();
    this.ticketSecret = crypto.randomBytes(32);
    this.authFailures = new Map();
    this.engineListener = (name, data) => {
      // 运行时切换 webAllowPathJobs 必须立即生效（P2-1）：以引擎广播的最新
      // 配置为准，而不是启动时的快照。
      if (name === 'config' && this.info && data &&
          typeof data.webAllowPathJobs === 'boolean') {
        this.info.allowPathJobs = data.webAllowPathJobs;
      }
      this.broadcast(name, data);
    };
    this.engine.on('event', this.engineListener);
  }

  getInfo() {
    return this.info;
  }

  isRunning() {
    return Boolean(this.server && this.server.listening);
  }

  matches(config) {
    if (!this.info || !this.isRunning()) return false;
    const requestedPort = Number(this.info.requestedPort || this.info.port);
    return Number(config.webPort) === requestedPort &&
      String(config.webBind || '127.0.0.1') === this.info.bind &&
      String(config.webToken || '') === this.info.token &&
      // webAllowPathJobs 运行中切换时重启服务，使 info/UI 与授权状态一致
      // （请求处理本身还以引擎最新配置为准，见 allowPathJobsNow）。
      Boolean(config.webAllowPathJobs) === Boolean(this.info.allowPathJobs);
  }

  uploadRoot() {
    return path.join(this.dataDir, 'web-uploads');
  }

  async start(config) {
    if (this.isRunning() && this.matches(config)) return this.info;
    await this.stop();
    const requestedPort = Number(config.webPort) || 980;
    let port = requestedPort;
    // 0.0.0.0 只能来自桌面端显式选择的“局域网”选项；任何其他值都回退到回环。
    const bind = config.webBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const lanExposed = bind === '0.0.0.0';
    if (lanExposed && config.webAllowLan === false) {
      throw new Error('已禁用局域网访问（webAllowLan=false），拒绝绑定 0.0.0.0');
    }
    let token = String(config.webToken || '').trim();
    if (!token) {
      token = crypto.randomBytes(16).toString('hex');
      this.engine.rpc('update_config', { config: { webToken: token } }).catch(() => {});
    }
    // 非回环绑定必须启用令牌，绝不以禁用鉴权的状态暴露到局域网。
    if (lanExposed && !token) throw new Error('局域网绑定必须启用访问令牌');
    if (lanExposed) console.warn(`[WebServer] ${lanWarning(bind)}`);
    // 每次启动轮换票据密钥并清空失败计数，旧票据立即失效。
    this.ticketSecret = crypto.randomBytes(32);
    this.authFailures.clear();
    fs.mkdirSync(this.uploadRoot(), { recursive: true });
    this.server = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = http.createServer((req, res) => {
        this.handle(req, res).catch((error) => {
          if (!res.headersSent) json(res, 500, { ok: false, error: String(error.message || error) });
          else res.end();
        });
      });
      candidate.keepAliveTimeout = 65000;
      candidate.headersTimeout = 66000;
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            candidate.removeListener('listening', onListening);
            reject(error);
          };
          const onListening = () => {
            candidate.removeListener('error', onError);
            resolve();
          };
          candidate.once('error', onError);
          candidate.once('listening', onListening);
          candidate.listen(port, bind);
        });
        this.server = candidate;
        break;
      } catch (error) {
        try { candidate.close(); } catch { /* ignore */ }
        if (error.code !== 'EADDRINUSE' || attempt === 9) throw error;
        port += 1;
      }
    }
    this.server.on('error', (error) => {
      this.onStatus({ running: false, error: String(error.message || error) });
    });
    const lan = bind === '0.0.0.0' ? pickLanAddresses() : { candidates: [], preferred: null, tailscale: null };
    const host = bind === '0.0.0.0' && lan.preferred ? lan.preferred.address : '127.0.0.1';
    // 令牌放在 fragment，不会发送到服务器/代理日志；Web 页面读取后改用请求头。
    const query = token ? `#token=${encodeURIComponent(token)}` : '';
    const lanUrl = bind === '0.0.0.0' ? `http://${host}:${port}/${query}` : '';
    const tailscaleUrl = bind === '0.0.0.0' && lan.tailscale
      ? `http://${lan.tailscale.address}:${port}/${query}`
      : '';
    this.info = {
      running: true,
      bind,
      port,
      requestedPort,
      token,
      url: `http://${host}:${port}/${query}`,
      localUrl: `http://127.0.0.1:${port}/${query}`,
      lanUrl,
      tailscaleUrl,
      lanAddress: lan.preferred ? lan.preferred.address : '',
      tailscaleAddress: lan.tailscale ? lan.tailscale.address : '',
      lanAddresses: lan.candidates.map((item) => ({
        name: item.name,
        address: item.address,
        kind: item.tailscale ? 'tailscale' : item.virtual ? 'virtual' : 'lan',
      })),
      allowPathJobs: Boolean(config.webAllowPathJobs),
      maxUploadMb: Number(config.webMaxUploadMb) || 8192,
      lanExposed,
      https: false,
      warning: lanWarning(bind),
      ticketTtlSeconds: Math.round(TICKET_TTL_MS / 1000),
      startedAt: Date.now(),
    };
    this.cleanupUploads();
    this.cleanupTimer = setInterval(() => this.cleanupUploads(), 60 * 60 * 1000);
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        try { client.write(': keep-alive\n\n'); } catch { /* ignore */ }
      }
    }, 20000);
    this.onStatus(this.info);
    return this.info;
  }

  async stop() {
    clearInterval(this.heartbeat);
    clearInterval(this.cleanupTimer);
    this.heartbeat = null;
    this.cleanupTimer = null;
    for (const client of this.clients) {
      try { client.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.authFailures.clear();
    if (this.server) {
      const server = this.server;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          resolve();
        }, 2500);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
      });
      this.server = null;
    }
    this.info = null;
    this.onStatus({ running: false });
  }

  async dispose() {
    await this.stop().catch(() => {});
    this.engine.removeListener('event', this.engineListener);
  }

  broadcast(name, data) {
    if (!this.clients.size) return;
    const payload = `data: ${JSON.stringify({ name, data, time: Date.now() })}\n\n`;
    for (const client of this.clients) {
      try { client.write(payload); } catch { /* ignore */ }
    }
  }

  expectedToken() {
    return (this.info && this.info.token) || '';
  }

  // 路径任务开关以“引擎最新配置”为准；配置尚未到达时退回启动快照。
  allowPathJobsNow() {
    let config = null;
    try {
      config = this.getConfig ? this.getConfig() : null;
    } catch {
      config = null;
    }
    if (config && typeof config.webAllowPathJobs === 'boolean') {
      return config.webAllowPathJobs;
    }
    return Boolean(this.info && this.info.allowPathJobs);
  }

  updateAllowPathJobs(value) {
    if (this.info && typeof value === 'boolean') this.info.allowPathJobs = value;
  }

  publicInfo() {
    if (!this.info) return { running: false, lanExposed: false, warning: '' };
    return {
      ...this.info,
      token: '',
      url: this.info.url.split('#')[0],
      localUrl: this.info.localUrl.split('#')[0],
      lanUrl: this.info.lanUrl ? this.info.lanUrl.split('#')[0] : '',
      tailscaleUrl: this.info.tailscaleUrl ? this.info.tailscaleUrl.split('#')[0] : '',
      lanAddresses: this.info.lanAddresses || [],
      lanExposed: this.info.bind === '0.0.0.0',
      https: false,
      warning: this.info.warning || lanWarning(this.info.bind),
      // 便于前端/脚本了解鉴权通道：普通 API 仅请求头；两个流式端点允许票据。
      auth: {
        mode: 'header',
        header: 'x-fileupdate-token',
        queryTokenEndpoints: ['/api/events', '/api/upload/:id/download'],
        ticketTtlSeconds: Math.round(TICKET_TTL_MS / 1000),
        ticketEndpoint: '/api/ticket',
      },
    };
  }

  // 普通 API 只允许请求头。allowQueryToken/allowQueryTicket 仅供
  // EventSource 与下载端点使用（浏览器无法为它们设置自定义请求头）。
  authorized(req, url, options = {}) {
    const expected = this.expectedToken();
    if (!expected) return true;
    if (sameToken(req.headers['x-fileupdate-token'], expected)) return true;
    if (!options.allowQueryToken) return false;
    if (sameToken(url.searchParams.get('token'), expected)) return true;
    if (options.allowQueryTicket) {
      return this.verifyTicket(
        url.searchParams.get('ticket') || '',
        options.ticketScope || '',
        options.ticketClaims || null,
      );
    }
    return false;
  }

  // ------------------------------------------------------------------
  // 短时票据：HMAC-SHA256 签名，绑定用途（events/download）与上传 ID。
  // 票据在 URL 中出现，但有效期仅 2 分钟且不可用于普通 API。
  // ------------------------------------------------------------------
  issueTicket(scope, claims = {}) {
    const payload = { s: scope, e: Date.now() + TICKET_TTL_MS, ...claims };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = crypto.createHmac('sha256', this.ticketSecret).update(body).digest('base64url');
    return `${body}.${signature}`;
  }

  verifyTicket(ticket, scope, claims) {
    if (typeof ticket !== 'string' || !ticket) return false;
    const separator = ticket.indexOf('.');
    if (separator <= 0 || separator !== ticket.lastIndexOf('.')) return false;
    const body = ticket.slice(0, separator);
    const signature = ticket.slice(separator + 1);
    const expected = crypto.createHmac('sha256', this.ticketSecret).update(body).digest('base64url');
    if (!sameToken(signature, expected)) return false;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return false;
    }
    if (!payload || payload.s !== scope) return false;
    if (!Number.isFinite(payload.e) || payload.e < Date.now()) return false;
    for (const [key, value] of Object.entries(claims || {})) {
      if (payload[key] !== value) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------
  // 失败认证限流：按来源 IP 计数，超过阈值后指数退避封禁。
  // ------------------------------------------------------------------
  clientKey(req) {
    return req.socket.remoteAddress || 'unknown';
  }

  authBlockRemaining(key) {
    const entry = this.authFailures.get(key);
    if (!entry || !entry.blockedUntil) return 0;
    const remaining = entry.blockedUntil - Date.now();
    return remaining > 0 ? remaining : 0;
  }

  noteAuthFailure(key) {
    const now = Date.now();
    let entry = this.authFailures.get(key);
    if (!entry || now - entry.windowStart > AUTH_FAILURE_WINDOW_MS) {
      entry = {
        count: 0,
        windowStart: now,
        blockedUntil: 0,
        strikes: entry ? entry.strikes : 0,
        last: now,
      };
    }
    entry.count += 1;
    entry.last = now;
    if (entry.count >= AUTH_FAILURE_LIMIT) {
      entry.strikes += 1;
      const blockMs = Math.min(AUTH_BLOCK_MAX_MS, AUTH_BLOCK_BASE_MS * (2 ** (entry.strikes - 1)));
      entry.blockedUntil = now + blockMs;
      entry.count = 0;
      entry.windowStart = now;
    }
    this.authFailures.set(key, entry);
    this.pruneAuthFailures(now);
  }

  noteAuthSuccess(key) {
    this.authFailures.delete(key);
  }

  pruneAuthFailures(now = Date.now()) {
    for (const [key, entry] of this.authFailures) {
      if (entry.blockedUntil && entry.blockedUntil > now) continue;
      if (now - (entry.last || 0) > AUTH_STATE_TTL_MS) this.authFailures.delete(key);
    }
    if (this.authFailures.size <= MAX_AUTH_CLIENTS) return;
    const ordered = [...this.authFailures.entries()].sort((left, right) => (left[1].last || 0) - (right[1].last || 0));
    for (const [key] of ordered.slice(0, this.authFailures.size - MAX_AUTH_CLIENTS)) {
      this.authFailures.delete(key);
    }
  }

  async handle(req, res) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      return json(res, 400, { ok: false, error: 'bad request' });
    }
    if (!url.pathname.startsWith('/api/')) return this.serveStatic(req, res, url);
    // 健康检查保持公开，桌面端/服务管理器依赖它探测进程存活。
    if (url.pathname === '/api/health') return this.handleApi(req, res, url);

    const client = this.clientKey(req);
    const blockMs = this.authBlockRemaining(client);
    if (blockMs > 0) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(blockMs / 1000))));
      return json(res, 429, { ok: false, error: '认证失败次数过多，请稍后再试' });
    }

    // 审计例外（已记录）：EventSource 与浏览器直接下载无法附加自定义请求头，
    // 因此这两条路径接受 ?ticket=（短时票据，Web 页面优先使用）与旧版
    // ?token=（脚本兼容）。其余 /api/* 只接受 x-fileupdate-token，
    // URL 中的 token 会被忽略并返回 401。
    const downloadMatch = url.pathname.match(/^\/api\/upload\/([a-f0-9]+)\/download$/);
    const queryAuth = Boolean(downloadMatch) || url.pathname === '/api/events';
    const ok = this.authorized(req, url, {
      allowQueryToken: queryAuth,
      allowQueryTicket: queryAuth,
      ticketScope: downloadMatch ? 'download' : 'events',
      ticketClaims: downloadMatch ? { u: downloadMatch[1] } : null,
    });
    if (!ok) {
      this.noteAuthFailure(client);
      return json(res, 401, { ok: false, error: '访问令牌无效' });
    }
    this.noteAuthSuccess(client);
    return this.handleApi(req, res, url);
  }

  serveStatic(req, res, url) {
    let relative = decodeURIComponent(url.pathname);
    if (relative === '/' || relative === '') relative = '/index.html';
    if (relative.includes('\0')) return json(res, 400, { ok: false, error: 'bad path' });
    const webRoot = path.join(this.root, 'src', 'web');
    const target = safeJoin(webRoot, relative.replace(/^\/+/, ''));
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return json(res, 404, { ok: false, error: 'not found' });
    }
    const ext = path.extname(target).toLowerCase();
    const data = fs.readFileSync(target);
    // 页面/脚本不缓存，避免升级后浏览器继续使用旧的令牌处理逻辑。
    const noStore = ext === '.html' || ext === '.js';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': noStore ? 'no-store' : 'public, max-age=3600',
    });
    res.end(data);
  }

  async handleApi(req, res, url) {
    if (url.pathname === '/api/health' && req.method === 'GET') {
      // 健康检查保持公开（桌面端/服务管理器靠它探测存活），但不再返回
      // 鉴权模式、令牌开关、路径任务开关、票据 TTL 等元数据；局域网地址
      // 等运维信息只在带令牌的 /api/state 中返回（web 字段）。
      const info = this.info;
      const health = {
        ok: true,
        app: 'FileUpdate Web',
        version: app.getVersion(),
        running: true,
      };
      if (info) {
        health.info = {
          bind: info.bind,
          port: info.port,
          lanExposed: info.lanExposed,
          warning: info.warning || lanWarning(info.bind),
          startedAt: info.startedAt,
        };
      }
      return json(res, 200, health);
    }
    // 申请短时票据（需要正常请求头鉴权）。仅允许 events 与 download 两种用途。
    if (url.pathname === '/api/ticket' && req.method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      const scope = String(body.scope || '');
      if (scope === 'events') {
        return json(res, 200, {
          ok: true,
          ticket: this.issueTicket('events'),
          expiresIn: Math.round(TICKET_TTL_MS / 1000),
        });
      }
      if (scope === 'download' && /^[a-f0-9]{16}$/.test(String(body.uploadId || ''))) {
        return json(res, 200, {
          ok: true,
          ticket: this.issueTicket('download', { u: body.uploadId }),
          expiresIn: Math.round(TICKET_TTL_MS / 1000),
        });
      }
      return json(res, 400, { ok: false, error: '票据用途无效' });
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      const state = await this.engine.rpc('get_state', {}, 20000);
      return json(res, 200, { ok: true, state: this.publicState(state), web: this.publicInfo() });
    }
    if (url.pathname === '/api/logs' && req.method === 'GET') {
      const limit = Math.min(3000, Math.max(1, Number(url.searchParams.get('limit')) || 300));
      const data = await this.engine.rpc('get_logs', { limit }, 15000);
      return json(res, 200, { ok: true, logs: data.logs || [] });
    }
    if (url.pathname === '/api/history' && req.method === 'GET') {
      const state = await this.engine.rpc('get_state', {}, 20000);
      return json(res, 200, { ok: true, history: state.history || [] });
    }
    if (url.pathname === '/api/path-job' && req.method === 'POST') {
      if (!this.allowPathJobsNow()) return json(res, 403, { ok: false, error: 'Web 路径任务已在桌面端关闭' });
      const body = await readBody(req);
      if (!body.source || !body.output) return json(res, 400, { ok: false, error: '请填写源路径与输出路径' });
      try {
        const job = await this.engine.rpc('start_job', {
          mode: 'directory',
          origin: 'web',
          source: body.source,
          output: body.output,
          resetResume: Boolean(body.resetResume),
          options: { includeArchives: body.includeArchives !== false },
        }, 30000);
        return json(res, 200, { ok: true, job: job.job });
      } catch (error) {
        return json(res, 400, { ok: false, error: String(error.message || error) });
      }
    }
    if (url.pathname === '/api/inplace' && req.method === 'POST') {
      // 1.0.23 P0-1：原地任务与路径任务共用 webAllowPathJobs 授权；normal 用户
      // 只拿到 token 时，必须无法在开关关闭的情况下驱动 SYSTEM 覆盖文件。
      // confirm 只是防误触，不能代替授权。
      if (!this.allowPathJobsNow()) {
        return json(res, 403, { ok: false, error: 'Web 原地任务需要管理员先开启 Web 路径任务权限' });
      }
      if (!this.isLoopback(req)) return json(res, 403, { ok: false, error: '原地下载只允许本机调用' });
      const body = await readBody(req);
      if (!body.path || typeof body.path !== 'string') {
        return json(res, 400, { ok: false, error: '缺少路径' });
      }
      if (body.confirm !== 'REPLACE') return json(res, 400, { ok: false, error: '缺少确认标记' });
      try {
        const job = await this.engine.rpc('start_job', {
          mode: 'inplace',
          origin: 'web',
          source: body.path,
          output: body.path,
        }, 30000);
        return json(res, 200, { ok: true, job: job.job });
      } catch (error) {
        return json(res, 400, { ok: false, error: String(error.message || error) });
      }
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      return this.handleUpload(req, res);
    }
    const uploadStatus = url.pathname.match(/^\/api\/upload\/([a-f0-9]+)\/status$/);
    if (uploadStatus && req.method === 'GET') {
      return this.uploadStatus(req, res, uploadStatus[1]);
    }
    const uploadDownload = url.pathname.match(/^\/api\/upload\/([a-f0-9]+)\/download$/);
    if (uploadDownload && req.method === 'GET') {
      return this.uploadDownload(req, res, uploadDownload[1], url);
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      return this.events(req, res, url);
    }
    return json(res, 404, { ok: false, error: 'API 不存在' });
  }

  publicState(state) {
    return {
      activeJob: state.activeJob || null,
      watch: state.watch || null,
      history: state.history || [],
      config: {
        sourceDir: state.config ? state.config.sourceDir : '',
        outputDir: state.config ? state.config.outputDir : '',
        fileWorkers: state.config ? state.config.fileWorkers : 0,
        includeArchives: state.config ? state.config.includeArchives : true,
      },
    };
  }

  isLoopback(req) {
    const address = req.socket.remoteAddress || '';
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }

  eventPayload(name, data) {
    return `data: ${JSON.stringify({ name, data, time: Date.now() })}\n\n`;
  }

  events(req, res, url) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(this.eventPayload('hello', { web: true, time: Date.now() }));
    this.clients.add(res);
    req.on('close', () => this.clients.delete(res));
  }

  async handleUpload(req, res) {
    const maxBytes = (Number(this.info.maxUploadMb) || 8192) * 1024 * 1024;
    const uploadId = crypto.randomBytes(8).toString('hex');
    const base = path.join(this.uploadRoot(), uploadId);
    const sourceRoot = path.join(base, 'source');
    const outputRoot = path.join(base, 'output');
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.mkdirSync(outputRoot, { recursive: true });
    let total = 0;
    let fileCount = 0;
    const writes = [];

    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: maxBytes, files: 100000, fields: 50 },
      preservePath: true,
      // 浏览器按 UTF-8 发送 multipart 文件名；busboy 默认按 latin1 解码，
      // 会把“中文 文件.txt”变成“ä¸­æ–‡ æ–‡ä»¶.txt”并一路写入输出文件与
      // 下载 ZIP（双重编码）。必须显式声明 UTF-8。
      defParamCharset: 'utf8',
    });

    busboy.on('file', (_field, stream, info) => {
      const relative = sanitizeRelative(info.filename);
      if (!relative) {
        stream.resume();
        return;
      }
      const target = safeJoin(sourceRoot, relative);
      if (!target) {
        stream.resume();
        return;
      }
      fileCount += 1;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const output = fs.createWriteStream(target);
      stream.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          stream.unpipe(output);
          output.destroy(new Error('上传超过大小限制'));
          req.destroy();
        }
      });
      stream.pipe(output);
      writes.push(new Promise((resolve, reject) => {
        stream.on('limit', () => reject(new Error('单个文件超过大小限制')));
        output.on('finish', resolve);
        output.on('error', reject);
        stream.on('error', reject);
      }));
    });

    busboy.on('error', (error) => {
      if (!res.headersSent) json(res, 400, { ok: false, error: String(error.message || error) });
    });

    busboy.on('finish', async () => {
      try {
        await Promise.all(writes);
        if (!fileCount) {
          return json(res, 400, { ok: false, error: '没有收到文件' });
        }
        const job = await this.engine.rpc('start_job', {
          mode: 'directory',
          origin: 'web-upload',
          source: sourceRoot,
          output: outputRoot,
          options: { includeArchives: true },
        }, 30000);
        this.uploadJobs.set(uploadId, {
          id: uploadId,
          jobId: job.job.id,
          base,
          sourceRoot,
          outputRoot,
          createdAt: Date.now(),
          fileCount,
          bytes: total,
          downloaded: false,
        });
        return json(res, 200, {
          ok: true,
          uploadId,
          jobId: job.job.id,
          fileCount,
          bytes: total,
          statusUrl: `/api/upload/${uploadId}/status`,
        });
      } catch (error) {
        try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
        return json(res, 400, { ok: false, error: String(error.message || error) });
      }
    });

    req.pipe(busboy);
  }

  async jobState(jobId) {
    const state = await this.engine.rpc('get_state', {}, 20000);
    if (state.activeJob && state.activeJob.id === jobId) return state.activeJob;
    return (state.history || []).find((item) => item.id === jobId) || null;
  }

  async uploadStatus(req, res, uploadId) {
    const item = this.uploadJobs.get(uploadId);
    if (!item) return json(res, 404, { ok: false, error: '上传任务不存在或已清理' });
    const job = await this.jobState(item.jobId);
    const done = job && ['completed', 'error', 'cancelled'].includes(job.state);
    json(res, 200, {
      ok: true,
      uploadId,
      job: job || { id: item.jobId, state: 'queued' },
      downloaded: item.downloaded,
      downloadUrl: done && job.state === 'completed' ? `/api/upload/${uploadId}/download` : '',
      fileCount: item.fileCount,
      bytes: item.bytes,
    });
  }

  runSevenZip(seven, args, cwd) {
    return new Promise((resolve, reject) => {
      const child = spawn(seven, args, { cwd, windowsHide: true });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0 || code === 1) resolve();
        else reject(new Error(stderr || `7-Zip 退出码 ${code}`));
      });
    });
  }

  async buildDownloadZip(seven, outputRoot, zipPath) {
    const baseArgs = ['a', '-tzip', '-mx0', '-y'];
    // -mcu=on：要求 7-Zip 用 UTF-8 写入 ZIP 条目名并置通用标志位 bit 11，
    // 否则中文名会按 GBK 写入且不置标志，非中文系统解压乱码。
    // 旧版 7-Zip 不认识该开关会直接失败，此时退化为原命令，保证下载可用。
    try {
      await this.runSevenZip(seven, [...baseArgs, '-mcu=on', zipPath, '.'], outputRoot);
    } catch (error) {
      if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
      console.warn(`[WebServer] 7-Zip 不支持 -mcu=on，下载包名称可能不是 UTF-8：${error.message}`);
      await this.runSevenZip(seven, [...baseArgs, zipPath, '.'], outputRoot);
    }
  }

  async uploadDownload(req, res, uploadId, url) {
    const item = this.uploadJobs.get(uploadId);
    if (!item) return json(res, 404, { ok: false, error: '上传任务不存在或已清理' });
    const job = await this.jobState(item.jobId);
    if (!job || job.state !== 'completed') return json(res, 409, { ok: false, error: '任务尚未完成' });
    const config = this.getConfig() || {};
    const seven = config.resolved7z || config.archiveTool;
    if (!seven || !fs.existsSync(seven)) return json(res, 500, { ok: false, error: '7-Zip 未就绪，无法生成下载包' });
    let trustedSeven = '';
    try {
      trustedSeven = assertTrustedSevenZip(seven);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error.message || error) });
    }
    const zipPath = path.join(item.base, `FileUpdate-${uploadId}.zip`);
    if (!fs.existsSync(zipPath)) {
      await this.buildDownloadZip(trustedSeven, item.outputRoot, zipPath);
    }
    item.downloaded = true;
    const stat = fs.statSync(zipPath);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="FileUpdate-${uploadId}.zip"`,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(zipPath).pipe(res);
  }

  cleanupUploads() {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const root = this.uploadRoot();
    if (!fs.existsSync(root)) return;
    for (const name of fs.readdirSync(root)) {
      const child = path.join(root, name);
      try {
        const stat = fs.statSync(child);
        if (stat.isDirectory() && stat.mtimeMs < cutoff) {
          fs.rmSync(child, { recursive: true, force: true });
          this.uploadJobs.delete(name);
        }
      } catch {
        // ignore
      }
    }
  }
}

module.exports = { WebServer };
