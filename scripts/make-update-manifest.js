'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const dist = path.join(root, 'dist');
const repo = 'zhouyancheng2010/FileUpdate-C';
const base = `https://github.com/${repo}/releases/download/v${version}`;
const files = {
  msi: `FileUpdate-${version}-x64.msi`,
  nsis: `FileUpdate-Setup-${version}-x64.exe`,
  portable: `FileUpdate-Portable-${version}.exe`,
  portableFolder: `FileUpdate-Portable-${version}-Folder.zip`,
};

function asset(name) {
  const full = path.join(dist, name);
  if (!fs.existsSync(full)) throw new Error(`missing asset: ${name}`);
  return {
    url: `${base}/${encodeURIComponent(name)}`,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
    size: fs.statSync(full).size,
  };
}

const manifest = {
  version,
  channel: process.env.FU_UPDATE_CHANNEL || 'stable',
  minVersion: '1.0.0',
  publishedAt: new Date().toISOString(),
  pageUrl: `https://github.com/${repo}/releases/tag/v${version}`,
  notes: process.env.FU_UPDATE_NOTES || `FileUpdate ${version}`,
  certificateThumbprint: '61901A0CA21455F60A7A188EEC1E9AB0757788D5',
  assets: {
    msi: asset(files.msi),
    nsis: asset(files.nsis),
    portable: asset(files.portable),
    portableFolder: asset(files.portableFolder),
  },
};

fs.writeFileSync(path.join(dist, 'update.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('update.json written:', version);
