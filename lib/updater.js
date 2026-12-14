'use strict';
/*
  云端更新：检查版本、下载热更新包、安全解压。
  只使用 Node 内置模块，公网地址默认指向云端更新中心。
*/

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const { Transform, pipeline } = require('stream');

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 4000;
const ALLOWED_FILES = new Set(['server.js', 'package.json']);
const ALLOWED_ROOTS = ['public/', 'lib/', 'vendor/'];

let manifestCache = null;
let manifestAt = 0;

const MANIFEST_NAME = 'writer-workbench-manifest.json';

function baseUrl() {
  return (process.env.WB_UPDATE_BASE || 'http://8.136.159.138:8787/data/hotfix/').replace(/\/+$/, '') + '/';
}

function versionParts(v) {
  return String(v == null ? '' : v).replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
}

function compareVersions(a, b) {
  const A = versionParts(a);
  const B = versionParts(b);
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i] || 0;
    const y = B[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function openStream(url, redirects) {
  const left = redirects === undefined ? 3 : redirects;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('更新地址无效')); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, {
      timeout: 20000,
      headers: { 'User-Agent': 'WriterWorkbench-Updater/1.0' },
    }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && left > 0) {
        res.resume();
        const next = new URL(res.headers.location, u).href;
        resolve(openStream(next, left - 1));
        return;
      }
      if (code !== 200) {
        res.resume();
        reject(new Error('更新服务器返回 HTTP ' + code));
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('连接更新服务器超时')));
    req.on('error', (e) => reject(new Error('连接更新服务器失败：' + e.message)));
  });
}

async function fetchJson(url) {
  const res = await openStream(url);
  const chunks = [];
  let total = 0;
  for await (const chunk of res) {
    total += chunk.length;
    if (total > MAX_MANIFEST_BYTES) throw new Error('更新清单过大');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('更新清单格式错误');
  }
}

function normalizeAsset(asset, base) {
  if (!asset || typeof asset !== 'object' || !asset.url) return null;
  let url;
  try { url = new URL(String(asset.url), base).href; } catch (e) { return null; }
  return {
    url,
    size: Math.max(0, Number(asset.size) || 0),
    sha256: String(asset.sha256 || '').trim().toLowerCase(),
  };
}

async function fetchManifest(force) {
  if (!force && manifestCache && Date.now() - manifestAt < 60000) return manifestCache;
  const m = await fetchJson(new URL(MANIFEST_NAME + '?ts=' + Date.now(), baseUrl()).href);
  if (!m || typeof m !== 'object' || !m.version) throw new Error('更新清单缺少版本号');
  manifestCache = m;
  manifestAt = Date.now();
  return m;
}

async function checkUpdate(currentVersion) {
  const base = baseUrl();
  const m = await fetchManifest(false);
  const latest = String(m.version).trim();
  return {
    ok: true,
    current: String(currentVersion || ''),
    latest,
    update: compareVersions(latest, currentVersion) > 0,
    notes: String(m.notes || ''),
    releasedAt: String(m.releasedAt || ''),
    installer: normalizeAsset(m.installer, base),
    hot: normalizeAsset(m.hot, base),
  };
}

async function download(url, dest, asset) {
  const expected = asset && asset.sha256 ? asset.sha256 : '';
  const expectedSize = asset && asset.size ? asset.size : 0;
  const part = dest + '.part';
  const hash = crypto.createHash('sha256');
  let got = 0;
  const res = await openStream(url);
  const meter = new Transform({
    transform(chunk, enc, cb) {
      got += chunk.length;
      if (got > MAX_DOWNLOAD_BYTES) { cb(new Error('更新文件过大')); return; }
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await new Promise((resolve, reject) => {
      pipeline(res, meter, fs.createWriteStream(part), (err) => (err ? reject(err) : resolve()));
    });
    if (expectedSize && got !== expectedSize) throw new Error(`更新文件大小不符（${got}/${expectedSize}）`);
    const digest = hash.digest('hex');
    if (expected && digest !== expected) throw new Error('更新文件校验失败');
    fs.renameSync(part, dest);
    return { file: dest, size: got, sha256: digest };
  } catch (e) {
    try { fs.unlinkSync(part); } catch (e2) { /* ignore */ }
    throw e;
  }
}

function safeName(name) {
  const n = String(name || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!n || n.startsWith('/') || /^[A-Za-z]:/.test(n)) throw new Error('更新包包含非法路径');
  const parts = n.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error('更新包包含非法路径');
  if (!ALLOWED_FILES.has(n) && !ALLOWED_ROOTS.some((r) => n.startsWith(r))) {
    throw new Error('更新包包含不允许的文件：' + n);
  }
  return n;
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function extractZip(zipFile, dest) {
  const buf = fs.readFileSync(zipFile);
  if (buf.length > MAX_DOWNLOAD_BYTES) throw new Error('更新包过大');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP 更新包');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (!count || count > MAX_ENTRIES) throw new Error('更新包文件数量异常');
  if (cdOffset + cdSize > buf.length) throw new Error('更新包目录越界');

  fs.mkdirSync(dest, { recursive: true });
  const seen = new Set();
  let totalOut = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('更新包目录损坏');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const lho = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) throw new Error('更新包目录损坏');
    const rawName = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + cmtLen;

    const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
    if (isDir) continue;
    const name = safeName(rawName);
    if (seen.has(name)) throw new Error('更新包包含重复文件');
    seen.add(name);
    const mode = (extAttr >>> 16) & 0xffff;
    if ((mode & 0xf000) === 0xa000) throw new Error('更新包不允许包含符号链接');
    if (method !== 0 && method !== 8) throw new Error('更新包使用了不支持的压缩算法');
    if (usize > MAX_EXTRACT_BYTES) throw new Error('更新包解压后过大');
    if (csize > 0 && usize > 1024 * 1024 && usize / csize > 500) throw new Error('更新包压缩比异常');
    totalOut += usize;
    if (totalOut > MAX_EXTRACT_BYTES) throw new Error('更新包解压后过大');
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('更新包数据损坏');
    const lName = buf.readUInt16LE(lho + 26);
    const lExtra = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lName + lExtra;
    if (start + csize > buf.length) throw new Error('更新包数据越界');
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) {
      data = raw;
    } else {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: usize + 1 });
      } catch (e) {
        throw new Error('更新包解压失败');
      }
    }
    if (data.length !== usize) throw new Error('更新包文件大小不符');
    const out = path.resolve(dest, name);
    const root = path.resolve(dest);
    if (!out.startsWith(root + path.sep)) throw new Error('更新包路径越界');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
    // flags 仅用于说明 ZIP 的 UTF-8 文件名校验，避免被优化掉
    if (flags & 0x800) { /* UTF-8 文件名 */ }
  }
  for (const required of ['server.js', 'package.json', path.join('public', 'index.html')]) {
    if (!fs.existsSync(path.join(dest, required))) throw new Error('更新包缺少 ' + required);
  }
  return { files: seen.size, bytes: totalOut };
}

function safeVersion(v) {
  return String(v || '').replace(/[^\w.-]/g, '_').slice(0, 40) || 'unknown';
}

async function applyHot(asset, version, dataDir) {
  if (!asset || !asset.url) throw new Error('云端没有提供热更新包');
  if (!asset.sha256) throw new Error('热更新包缺少 SHA-256 校验值');
  const ver = safeVersion(version);
  const updates = path.join(dataDir, 'updates');
  fs.mkdirSync(updates, { recursive: true });
  const zip = path.join(updates, `hot-${ver}.zip`);
  await download(asset.url, zip, asset);

  const staging = path.join(updates, `staging-${Date.now()}`);
  try {
    extractZip(zip, staging);
    const hotRoot = path.join(dataDir, 'hot');
    fs.mkdirSync(hotRoot, { recursive: true });
    const target = path.join(hotRoot, ver);
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
    const current = path.join(hotRoot, 'current.json');
    const tmp = current + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      version: String(version),
      dir: ver,
      appliedAt: new Date().toISOString(),
    }, null, 2));
    fs.renameSync(tmp, current);
    try { fs.unlinkSync(zip); } catch (e) { /* ignore */ }
    return { version: String(version), dir: ver, root: target, restart: true };
  } catch (e) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e2) { /* ignore */ }
    throw e;
  }
}

async function downloadInstaller(asset, version, dataDir) {
  if (!asset || !asset.url) throw new Error('云端没有提供安装包');
  if (!asset.sha256) throw new Error('安装包缺少 SHA-256 校验值');
  const ver = safeVersion(version);
  const updates = path.join(dataDir, 'updates');
  fs.mkdirSync(updates, { recursive: true });
  const file = path.join(updates, `setup-${ver}.exe`);
  if (fs.existsSync(file)) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (hash === asset.sha256) return { file, cached: true };
  }
  await download(asset.url, file, asset);
  return { file, cached: false };
}

module.exports = {
  baseUrl,
  compareVersions,
  checkUpdate,
  applyHot,
  downloadInstaller,
  extractZip,
};
