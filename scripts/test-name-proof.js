'use strict';

// 诊断脚本：同一个 C++ 引擎 exe，只改文件名，验证绿盾是否按进程名放行。
// 这不是产品功能，不会把 java.exe 打进安装包。

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const proof = path.join(root, 'test', 'name-proof');
const source = path.join(proof, 'source');
const engine = path.join(root, 'engine', 'build', 'FileUpdateCore.exe');

function prepareSource() {
  fs.mkdirSync(source, { recursive: true });
  if (fs.readdirSync(source).length > 0) return;
  const real = 'I:\\桌面\\Source_File';
  if (!fs.existsSync(real)) {
    throw new Error(`请把测试文件放到 ${source}，或保留 ${real}`);
  }
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(real);
  const wanted = [
    files.find((file) => /\.stp$/i.test(file)),
    files.find((file) => /\.pdf$/i.test(file)),
    files.find((file) => /\.dxf$/i.test(file)),
  ].filter(Boolean);
  for (const file of wanted) {
    fs.copyFileSync(file, path.join(source, path.basename(file)));
  }
  if (!wanted.length) throw new Error('没有找到 PDF/DXF/STEP 样本');
}

function run(label, exeName) {
  const exe = path.join(proof, exeName);
  const output = path.join(proof, `out-${label}`);
  const data = path.join(proof, `data-${label}`);
  fs.rmSync(output, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.copyFileSync(engine, exe);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'test-real.js')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      FU_REAL_SOURCE: source,
      FU_REAL_OUTPUT: output,
      FU_REAL_DATA: data,
      FU_ENGINE_PATH: exe,
      FU_TRUSTED_READER: '0',
    },
  });
  const lines = `${result.stdout || ''}\n${result.stderr || ''}`.split(/\r?\n/);
  const summary = lines.filter((line) => /source:|state=|STEP:|PDF:|DXF:|zips=/.test(line));
  return { label, exeName, summary, code: result.status };
}

prepareSource();
if (!fs.existsSync(engine)) {
  console.error('请先运行 npm run build:engine');
  process.exit(1);
}
console.log('诊断：同一个 C++ 二进制，只改 exe 文件名。\n');
for (const [label, name] of [['normal', 'FileUpdateCore-test.exe'], ['java-name', 'java.exe']]) {
  const result = run(label, name);
  console.log(`===== ${result.label} / ${result.exeName} =====`);
  for (const line of result.summary) console.log(line);
  console.log(`exit=${result.code}\n`);
}
console.log('说明：normal 应全部失败；java-name 应全部成功。');
console.log('这不是产品方案，只是证明绿盾按进程名放行 java.exe。');
