'use strict';

// ============================================================================
// FileUpdate 1.0.22 引擎回归：P2-6（损坏 ZIP/RAR/7Z 状态语义）与 P2-1
// （重打包归档内 Unicode 名称/编码）。
//
// 覆盖：
//   1. 目录内同时有正常文件与文本冒充的 corrupt.zip/.rar/.7z：
//      state=completed_with_warnings、failed=0、warningCount>=3、不生成损坏输出。
//   2. 有效 ZIP/RAR/7Z 内含中文/空格/Emoji 名称：
//      重打包后 ZIP 条目名必须是 UTF-8 且通用标志位 bit 11 置位；
//      RAR/7Z 解压后名称/内容必须保持（RAR5 默认 UTF-8，7z 存 UTF-16）。
//
// 运行：node scripts/test-archive-unicode-1.0.22.js
// 可用 FU_ENGINE_PATH 指向其他引擎二进制（默认 engine/build/FileUpdateCore.exe）。
// ============================================================================
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = path.join(ROOT, 'test', 'runtime', 'archive-1.0.22');
const ENGINE = process.env.FU_ENGINE_PATH
  ? path.resolve(process.env.FU_ENGINE_PATH)
  : path.join(ROOT, 'engine', 'build', 'FileUpdateCore.exe');
const SEVEN = path.join(ROOT, 'engine', 'tools', '7z.exe');
const RAR = path.join(ROOT, 'engine', 'tools', 'Rar.exe');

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
    console.log(`PASS  ${title}${detail ? `  -> ${detail}` : ''}  (${Date.now() - started} ms)`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${title}  -> ${error.message || error}`);
  }
}

// ---------------------------------------------------------------------------
// 最小 ZIP 中央目录解析（与 web-regression 同源，独立脚本可单跑）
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
    const compSize = buffer.readUInt32LE(offset + 20);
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

    entries.push({ name: nameBytes.toString('utf8'), nameBytes, flags, method, content });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function findEntry(entries, name) {
  return entries.find((entry) => entry.name === name) || null;
}

async function main() {
  if (!fs.existsSync(ENGINE)) {
    throw new Error(`找不到引擎：${ENGINE}（请先运行 scripts/build-engine.ps1，或设置 FU_ENGINE_PATH）`);
  }
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });

  const dataDir = path.join(RUNTIME, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'),
    JSON.stringify({ autoStartWatch: false, webEnabled: false }), 'utf8');

  const child = spawn(ENGINE, ['--data-dir', dataDir], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const logs = [];
  let nextId = 1;
  const pending = new Map();
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });

  function rpc(cmd, extra = {}, timeoutMs = 180000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout: ${cmd}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, cmd, ...extra })}\n`);
    });
  }

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.type === 'event') {
      if (message.event === 'ready') readyResolve(message.data);
      if (message.event === 'log') logs.push(message.data);
      return;
    }
    if (message.type !== 'response') return;
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(message.id);
    if (message.ok) item.resolve(message.data);
    else item.reject(new Error(message.error));
  });
  child.stderr.on('data', (data) => process.stderr.write(`[engine stderr] ${data}`));

  async function waitForJob(id, timeoutMs = 120000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const state = await rpc('get_state');
      if (state.activeJob && state.activeJob.id === id) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      const item = (state.history || []).find((entry) => entry.id === id);
      if (item) return item;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`job timeout: ${id}`);
  }

  async function runJob(mode, source, output) {
    const response = await rpc('start_job', { mode, source, output });
    return waitForJob(response.job.id);
  }

  try {
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('引擎 ready 超时')), 15000))]);
    try { await rpc('stop_watch'); } catch { /* ignore */ }
    await rpc('update_config', {
      config: {
        autoStartWatch: false,
        includeArchives: true,
        preserveTimestamps: false,
        skipExisting: false,
        fileWorkers: 2,
        archiveWorkers: 1,
        minFreeSpaceMb: 0,
      },
    });

    // ---------------- P2-6 损坏归档 ----------------
    const corruptSource = path.join(RUNTIME, 'corrupt-source');
    const corruptOutput = path.join(RUNTIME, 'corrupt-output');
    fs.mkdirSync(corruptSource, { recursive: true });
    fs.writeFileSync(path.join(corruptSource, 'good.txt'), '正常文件', 'utf8');
    for (const ext of ['.zip', '.rar', '.7z']) {
      fs.writeFileSync(path.join(corruptSource, `corrupt${ext}`), Buffer.from('这不是压缩包，只是文本', 'utf8'));
    }

    await check('P2-6 损坏 ZIP/RAR/7Z 计为跳过+警告，任务 completed_with_warnings', async () => {
      const job = await runJob('directory', corruptSource, corruptOutput);
      assertEq(job.state, 'completed_with_warnings', `state（message=${job.message}）`);
      assertEq(job.failed, 0, '损坏归档不应计为 failed');
      assertEq(job.skipped, 3, '三个损坏归档应全部 skipped');
      assert(job.warningCount >= 3, `warningCount=${job.warningCount}`);
      assert(job.warnings.length >= 3, 'warnings 明细不足');
      assert(/损坏|跳过/.test(job.message), `message=${job.message}`);
      assertEq(fs.readFileSync(path.join(corruptOutput, 'good.txt'), 'utf8'), '正常文件');
      for (const ext of ['.zip', '.rar', '.7z']) {
        assert(!fs.existsSync(path.join(corruptOutput, `corrupt${ext}`)) ||
               fs.statSync(path.join(corruptOutput, `corrupt${ext}`)).size === 0,
          `不应生成损坏输出 corrupt${ext}`);
      }
      return `${job.completedFiles} completed / ${job.skipped} skipped / ${job.failed} failed / ${job.warningCount} warnings`;
    });

    await check('P2-6 文件头有效但数据损坏（截断 ZIP）→ failed>0 仍为 completed_with_warnings', async () => {
      // 先造一个有效 ZIP，再截断到只剩文件头：7z 能识别文件头但无法解压。
      const seedDir = path.join(RUNTIME, 'truncate-seed');
      fs.mkdirSync(seedDir, { recursive: true });
      fs.writeFileSync(path.join(seedDir, 'seed.txt'), 'seed', 'utf8');
      const seedZip = path.join(RUNTIME, 'seed.zip');
      execFileSync(SEVEN, ['a', '-tzip', '-mx0', '-y', seedZip, '.'], { cwd: seedDir, stdio: 'ignore' });
      const fullZip = fs.readFileSync(seedZip);
      const truncatedSource = path.join(RUNTIME, 'truncated-source');
      const truncatedOutput = path.join(RUNTIME, 'truncated-output');
      fs.mkdirSync(truncatedSource, { recursive: true });
      fs.writeFileSync(path.join(truncatedSource, 'truncated.zip'), fullZip.subarray(0, 64));

      const job = await runJob('directory', truncatedSource, truncatedOutput);
      assertEq(job.state, 'completed_with_warnings', `state（message=${job.message}）`);
      assert(job.failed >= 1, `截断 ZIP 应计为 failed，实际 failed=${job.failed}`);
      assert(/失败/.test(job.message), `message 应说明失败数，实际=${job.message}`);
      return `${job.failed} failed / ${job.warningCount} warnings: ${job.message}`;
    });

    // ---------------- P2-1 重打包 Unicode ----------------
    const unicodeSource = path.join(RUNTIME, 'unicode-source');
    fs.mkdirSync(path.join(unicodeSource, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(unicodeSource, '中文.txt'), '压缩包内中文', 'utf8');
    fs.writeFileSync(path.join(unicodeSource, '带 空格.txt'), 'space-name', 'utf8');
    fs.writeFileSync(path.join(unicodeSource, 'emoji-😀.txt'), 'emoji-content', 'utf8');
    fs.writeFileSync(path.join(unicodeSource, 'sub', '嵌套中文.txt'), 'nested', 'utf8');

    const fixtures = path.join(RUNTIME, 'archives');
    fs.mkdirSync(fixtures, { recursive: true });
    execFileSync(SEVEN, ['a', '-tzip', '-mx0', '-y', '-mcu=on', path.join(fixtures, 'good.zip'), '.'], { cwd: unicodeSource, stdio: 'ignore' });
    execFileSync(SEVEN, ['a', '-t7z', '-mx0', '-y', path.join(fixtures, 'good.7z'), '.'], { cwd: unicodeSource, stdio: 'ignore' });
    execFileSync(RAR, ['a', '-m0', '-r', '-y', '-ep1', path.join(fixtures, 'good.rar'), '*'], { cwd: unicodeSource, stdio: 'ignore' });

    const archiveOutput = path.join(RUNTIME, 'archive-output');

    await check('P2-1 重打包 ZIP 内中文/空格/Emoji 名称为 UTF-8 且置 bit 11', async () => {
      const job = await runJob('directory', fixtures, archiveOutput);
      assertEq(job.state, 'completed', `state（message=${job.message}, failed=${job.failed}）`);
      assertEq(job.failed, 0, '重打包不应失败');
      const zipPath = path.join(archiveOutput, 'good.zip');
      assert(fs.existsSync(zipPath), '缺少重打包 good.zip');
      const entries = parseZip(fs.readFileSync(zipPath)).filter((entry) => !entry.name.endsWith('/'));
      const expected = new Map([
        ['中文.txt', '压缩包内中文'],
        ['带 空格.txt', 'space-name'],
        ['emoji-😀.txt', 'emoji-content'],
        ['sub/嵌套中文.txt', 'nested'],
      ]);
      for (const [name, content] of expected) {
        const entry = findEntry(entries, name);
        assert(entry, `重打包 ZIP 缺少 ${name}，实际：${entries.map((item) => item.name).join(' | ')}`);
        assertEq(entry.nameBytes.toString('hex'), Buffer.from(name, 'utf8').toString('hex'), `${name} 名称字节`);
        assert((entry.flags & 0x800) !== 0, `${name} 缺少 UTF-8 标志位（flags=0x${entry.flags.toString(16)}）`);
        assertEq(entry.content.toString('utf8'), content, `${name} 内容`);
      }
      return `${entries.length} entries, flags=0x${findEntry(entries, '中文.txt').flags.toString(16)}`;
    });

    await check('P2-1 重打包 RAR/7Z 解压后中文/Emoji 名称与内容保持', async () => {
      assert(fs.existsSync(path.join(archiveOutput, 'good.rar')), '缺少重打包 good.rar');
      assert(fs.existsSync(path.join(archiveOutput, 'good.7z')), '缺少重打包 good.7z');
      for (const name of ['good.rar', 'good.7z']) {
        const verify = path.join(RUNTIME, `verify-${name.replace('.', '-')}`);
        fs.rmSync(verify, { recursive: true, force: true });
        execFileSync(SEVEN, ['x', '-y', `-o${verify}`, path.join(archiveOutput, name)], { stdio: 'ignore' });
        for (const [file, content] of [
          ['中文.txt', '压缩包内中文'],
          ['带 空格.txt', 'space-name'],
          ['emoji-😀.txt', 'emoji-content'],
          [path.join('sub', '嵌套中文.txt'), 'nested'],
        ]) {
          const full = path.join(verify, file);
          assert(fs.existsSync(full), `${name} 解压缺少 ${file}`);
          assertEq(fs.readFileSync(full, 'utf8'), content, `${name} 的 ${file} 内容`);
        }
      }
      return 'rar/7z names preserved';
    });
  } finally {
    try { await rpc('shutdown', {}, 5000); } catch { /* ignore */ }
    setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 500);
  }

  const total = 4;
  console.log(`\n=== archive status/unicode 1.0.22: ${total - failed}/${total} passed ===`);
  if (failed) {
    console.error('recent logs:', logs.slice(-20));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 2;
});
