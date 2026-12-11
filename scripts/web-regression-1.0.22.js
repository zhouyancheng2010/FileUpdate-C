'use strict';

// ============================================================================
// FileUpdate 1.0.22 Web 回归：P1-1（下载 ZIP 非 ASCII 名）/ P2-2（lanUrl 选
// 物理局域网）/ P3-1（/api/health 最小公开字段）。
//
// 不依赖 Electron、不接触已安装服务、不修改产品源码：
//   - 用 Module._load 钩子只替换 require('electron')
//   - 用假引擎模拟 start_job（真实复制 source -> output），其余走真实 WebServer
//   - 生成 ZIP 使用产品同款 7z.exe，并直接解析 ZIP 中央目录校验名称字节、
//     UTF-8 标志位与文件内容
//
// 运行：node scripts/web-regression-1.0.22.js
// 环境变量：FU_WEB_TEST_PORT / FU_WEB_LAN_PORT 可改端口。
// ============================================================================
const Module = require('module');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return { app: { getVersion: () => require(path.join(ROOT, 'package.json')).version, isPackaged: true } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { WebServer } = require(path.join(ROOT, 'src', 'main', 'web-server'));

const RUNTIME = path.join(ROOT, 'test', 'runtime', 'web-regression-1.0.22');
const PORT = Number(process.env.FU_WEB_TEST_PORT) || 9608;
const LAN_PORT = Number(process.env.FU_WEB_LAN_PORT) || 9609;
const TOKEN = 'web-regression-1.0.22-token';
const SEVEN = path.join(ROOT, 'engine', 'tools', '7z.exe');

const results = [];
let failed = 0;

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function assertEq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`ASSERT FAILED: ${message || ''} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

async function check(title, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ title, ok: true, detail: detail || '' });
    console.log(`PASS  ${title}${detail ? `  -> ${detail}` : ''}  (${Date.now() - started} ms)`);
  } catch (error) {
    failed += 1;
    results.push({ title, ok: false, detail: String(error.message || error) });
    console.error(`FAIL  ${title}  -> ${error.message || error}`);
  }
}

// ---------------------------------------------------------------------------
// 假引擎：目录任务真实复制文件，保证下载 ZIP 里有内容可校验。
// ---------------------------------------------------------------------------
function copyTree(source, output) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    fs.mkdirSync(output, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      copyTree(path.join(source, name), path.join(output, name));
    }
    return;
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(source, output);
}

class FakeEngine extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
    this.seq = 0;
  }

  async rpc(command, payload = {}) {
    if (command === 'get_state') {
      return {
        activeJob: null,
        watch: null,
        history: [...this.jobs.values()],
        config: { sourceDir: '', outputDir: '', fileWorkers: 4, includeArchives: true },
      };
    }
    if (command === 'start_job') {
      this.seq += 1;
      const id = `job-${this.seq}`;
      if (payload.mode === 'directory') copyTree(payload.source, payload.output);
      const job = {
        id,
        state: 'completed',
        mode: payload.mode,
        source: payload.source,
        output: payload.output,
        completedFiles: 1,
        failed: 0,
        skipped: 0,
        warnings: 0,
      };
      this.jobs.set(id, job);
      return { job };
    }
    if (command === 'get_logs') return { logs: [] };
    if (command === 'update_config') return {};
    throw new Error(`unexpected rpc: ${command}`);
  }
}

// ---------------------------------------------------------------------------
// 最小 HTTP 客户端（带令牌请求头）
// ---------------------------------------------------------------------------
async function api(port, pathname, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      'x-fileupdate-token': TOKEN,
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    throw new Error(`HTTP ${response.status}: ${body.error || 'request failed'}`);
  }
  return body;
}

function multipartBody(files) {
  const boundary = `----fureg${Date.now()}${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const file of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${file.name}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
      'utf8'));
    chunks.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(chunks) };
}

async function upload(port, files) {
  const { boundary, body } = multipartBody(files);
  const response = await fetch(`http://127.0.0.1:${port}/api/upload`, {
    method: 'POST',
    headers: {
      'x-fileupdate-token': TOKEN,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
    },
    body,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`上传失败 HTTP ${response.status}: ${data.error || ''}`);
  return data;
}

// ---------------------------------------------------------------------------
// ZIP 中央目录解析：校验名称原始字节、UTF-8 标志位与内容
// ---------------------------------------------------------------------------
function parseZip(buffer) {
  let eocd = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65558); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) throw new Error('ZIP 缺少 EOCD');
  const total = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < total; index += 1) {
    assertEq(buffer.readUInt32LE(offset), 0x02014b50, '中央目录签名');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compSize = buffer.readUInt32LE(offset + 20);
    const uncompSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLen);

    assertEq(buffer.readUInt32LE(localOffset), 0x04034b50, `本地头签名：${nameBytes.toString('utf8')}`);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = compressed;
    else if (method === 8) content = zlib.inflateRawSync(compressed);
    else throw new Error(`不支持的压缩方法 ${method}`);

    entries.push({
      nameBytes,
      name: nameBytes.toString('utf8'),
      flags,
      method,
      crc,
      content,
      uncompSize,
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function findEntry(entries, name) {
  return entries.find((entry) => entry.name === name) || null;
}

// ---------------------------------------------------------------------------
// 局域网地址推断：与产品实现的评分规则同源，仅用于断言
// ---------------------------------------------------------------------------
function ipv4ToNumber(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts.reduce((acc, part) => acc * 256 + part, 0);
}

function inCidr(address, base, bits) {
  const value = ipv4ToNumber(address);
  const network = ipv4ToNumber(base);
  if (value === null || network === null) return false;
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return (value & mask) === (network & mask);
}

function interfaceCandidates() {
  const list = [];
  for (const [name, items] of Object.entries(os.networkInterfaces())) {
    for (const item of items || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      list.push({ name, address: item.address });
    }
  }
  return list;
}

function isTailscale(address) {
  return inCidr(address, '100.64.0.0', 10);
}

function isVirtualName(name) {
  return /(loopback|tailscale|zerotier|hamachi|vmware|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|podman|npcap|bluetooth|teredo|isatap|tap|tun|wireguard|openvpn|\bvpn\b|ppp|虚拟)/i.test(name);
}

function expectedPhysicalAddress() {
  const ranked = interfaceCandidates()
    .filter((item) => !isTailscale(item.address) && !isVirtualName(item.name))
    .map((item) => {
      let score = 0;
      if (inCidr(item.address, '192.168.0.0', 16)) score += 400;
      else if (inCidr(item.address, '10.0.0.0', 8)) score += 300;
      else if (inCidr(item.address, '172.16.0.0', 12)) score += 280;
      else if (!inCidr(item.address, '169.254.0.0', 16)) score += 100;
      if (/(ethernet|wi-?fi|wlan|wireless|以太网|无线|本地连接|局域网)/i.test(item.name)) score += 40;
      return { ...item, score };
    })
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || left.address.localeCompare(right.address));
  return ranked[0] || null;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });
  const config = {
    webPort: PORT,
    webBind: '127.0.0.1',
    webToken: TOKEN,
    webAllowPathJobs: false,
    webMaxUploadMb: 64,
    resolved7z: SEVEN,
  };
  const engine = new FakeEngine();
  const server = new WebServer({
    engine,
    root: ROOT,
    dataDir: path.join(RUNTIME, 'data'),
    getConfig: () => config,
    onStatus: () => {},
  });

  let lanServer = null;
  try {
    await server.start(config);
    const version = require(path.join(ROOT, 'package.json')).version;

    await check('P3-1 /api/health 无令牌可用且只暴露最小字段', async () => {
      const response = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      assertEq(response.status, 200);
      const raw = await response.text();
      const body = JSON.parse(raw);
      assertEq(body.ok, true);
      assertEq(body.version, version);
      assertEq(body.info.bind, '127.0.0.1');
      assertEq(body.info.port, PORT);
      assert(!raw.includes(TOKEN), 'health 泄露 token');
      for (const field of ['token', 'tokenRequired', 'auth', 'allowPathJobs', 'maxUploadMb', 'lanUrl', 'url']) {
        assert(!(field in body), `health 顶层暴露 ${field}`);
        assert(!body.info || !(field in body.info), `health.info 暴露 ${field}`);
      }
      const denied = await fetch(`http://127.0.0.1:${PORT}/api/state`);
      assertEq(denied.status, 401);
      return `version=${body.version}`;
    });

    await check('P1-1 上传中文/空格/Emoji 名 → 下载 ZIP 名称与内容保持 UTF-8', async () => {
      const files = [
        { name: 'dir/中文 文件.txt', data: '中文内容-utf8' },
        { name: 'emoji-😀.txt', data: 'emoji-content' },
        { name: 'space name .txt', data: 'space-content' },
        { name: 'dir/sub/中文.txt', data: 'nested-中文' },
      ];
      const uploaded = await upload(PORT, files);
      const status = await api(PORT, `/api/upload/${uploaded.uploadId}/status`);
      assertEq(status.job.state, 'completed');
      assertEq(status.downloadUrl, `/api/upload/${uploaded.uploadId}/download`);

      const response = await fetch(`http://127.0.0.1:${PORT}${status.downloadUrl}`, {
        headers: { 'x-fileupdate-token': TOKEN },
      });
      assertEq(response.status, 200);
      const buffer = Buffer.from(await response.arrayBuffer());
      const entries = parseZip(buffer);
      const names = entries.map((entry) => entry.name).filter((name) => !name.endsWith('/'));
      for (const file of files) {
        const entry = findEntry(entries, file.name);
        assert(entry, `ZIP 缺少条目 ${file.name}，实际：${names.join(' | ')}`);
        assertEq(entry.content.toString('utf8'), file.data, `${file.name} 内容`);
        const expectedBytes = Buffer.from(file.name, 'utf8');
        assertEq(entry.nameBytes.toString('hex'), expectedBytes.toString('hex'), `${file.name} 名称原始字节`);
        if (/[^\x20-\x7e]/.test(file.name)) {
          assert((entry.flags & 0x800) !== 0, `${file.name} 缺少 UTF-8 标志位 bit 11（flags=0x${entry.flags.toString(16)}）`);
        }
        assert(!entry.name.includes('ä') && !entry.name.includes('æ'), `${file.name} 出现双重编码`);
      }
      return `zip ${buffer.length} bytes, ${names.length} files: ${names.join(' | ')}`;
    });

    await check('上传名 ../../中文.txt 仍被清洗到 uploads/<id>/source 内', async () => {
      const uploaded = await upload(PORT, [{ name: '../../中文-穿越.txt', data: 'x' }]);
      const base = path.join(RUNTIME, 'data', 'web-uploads', uploaded.uploadId);
      const escaped = path.join(RUNTIME, 'data', '中文-穿越.txt');
      assert(!fs.existsSync(escaped), '目录穿越写出了 uploads 根');
      const sourceRoot = path.join(base, 'source');
      const found = fs.readdirSync(sourceRoot, { recursive: true })
        .some((name) => String(name).includes('中文-穿越.txt'));
      assert(found, '清洗后的文件名未落在 source 内');
      return 'no traversal';
    });

    await check('上传后仍可重复下载且 ZIP 条目稳定', async () => {
      const uploaded = await upload(PORT, [{ name: '重复/中文重复.txt', data: 'repeat' }]);
      const first = await fetch(`http://127.0.0.1:${PORT}/api/upload/${uploaded.uploadId}/download`, {
        headers: { 'x-fileupdate-token': TOKEN },
      });
      const second = await fetch(`http://127.0.0.1:${PORT}/api/upload/${uploaded.uploadId}/download`, {
        headers: { 'x-fileupdate-token': TOKEN },
      });
      assertEq(first.status, 200);
      assertEq(second.status, 200);
      const firstBuffer = Buffer.from(await first.arrayBuffer());
      const secondBuffer = Buffer.from(await second.arrayBuffer());
      assertEq(firstBuffer.equals(secondBuffer), true, '两次下载内容不一致');
      const entry = findEntry(parseZip(firstBuffer), '重复/中文重复.txt');
      assert(entry, '重复下载缺少中文条目');
      assertEq(entry.content.toString('utf8'), 'repeat');
      return `${firstBuffer.length} bytes stable`;
    });

    await check('P2-2 0.0.0.0 绑定时 lanUrl 优先物理 LAN，Tailscale 单独暴露', async () => {
      const lanConfig = { ...config, webPort: LAN_PORT, webBind: '0.0.0.0' };
      lanServer = new WebServer({
        engine: new FakeEngine(),
        root: ROOT,
        dataDir: path.join(RUNTIME, 'data-lan'),
        getConfig: () => lanConfig,
        onStatus: () => {},
      });
      const info = await lanServer.start(lanConfig);
      const healthResponse = await fetch(`http://127.0.0.1:${LAN_PORT}/api/health`);
      const health = await healthResponse.json();
      assertEq(health.info.lanExposed, true);
      assert(health.info.warning.length > 0, '0.0.0.0 缺少明文 HTTP 警告');
      assert(!JSON.stringify(health).includes(TOKEN), 'health 泄露 token');

      const lanHost = new URL(info.lanUrl.split('#')[0]).hostname;
      const expected = expectedPhysicalAddress();
      const tailscale = interfaceCandidates().find((item) => isTailscale(item.address));
      if (expected) {
        assertEq(lanHost, expected.address, 'lanUrl 未选择物理 LAN');
        assert(!isTailscale(lanHost), 'lanUrl 仍是 Tailscale 地址');
      } else if (tailscale) {
        assertEq(lanHost, tailscale.address, '仅有 Tailscale 时应回退 Tailscale');
      }
      if (tailscale) {
        assertEq(info.tailscaleAddress, tailscale.address);
        assert(info.tailscaleUrl.includes(tailscale.address), 'tailscaleUrl 缺失');
      }
      assertEq(info.lanAddresses.length > 0, true, 'lanAddresses 为空');
      const embedded = info.lanAddresses.find((item) => item.address === lanHost);
      assert(embedded && embedded.kind !== 'tailscale', 'lanUrl 指向 Tailscale/未知网卡');
      // 从回环仍然访问（不因选择物理 LAN 破坏 localhost 访问）。
      const state = await api(LAN_PORT, '/api/state');
      assertEq(new URL(state.web.lanUrl).hostname, lanHost);
      return `lanUrl=${info.lanUrl.split('#')[0]} tailscale=${info.tailscaleUrl.split('#')[0] || 'none'}`;
    });
  } finally {
    if (lanServer) await lanServer.stop().catch(() => {});
    await server.stop().catch(() => {});
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n=== web regression 1.0.22: ${passed}/${results.length} passed ===`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 2;
});
