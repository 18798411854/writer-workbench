#!/usr/bin/env node
'use strict';
/*
  生成云端更新目录：dist/cloud/
  - 热更新包（public / lib / vendor / server.js / package.json）
  - 安装包副本（ASCII 文件名）
  - manifest.json 与下载页 index.html

  用法：node scripts/build-update.js
  需要先执行 npm run dist 生成安装包。
*/

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const out = path.join(ROOT, 'dist', 'cloud');
const stage = path.join(ROOT, 'dist', 'hot-stage');
const installer = path.join(ROOT, 'dist', `写字机工作台-${version}-安装包.exe`);
const hotName = `writer-workbench-hot-${version}.zip`;
const setupName = `writer-workbench-setup-${version}.exe`;
const manifestName = 'writer-workbench-manifest.json';
const pageName = 'writer-workbench-index.html';
const hotPath = path.join(out, hotName);
const setupPath = path.join(out, setupName);

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

if (!fs.existsSync(installer)) {
  console.error(`缺少安装包：${installer}\n请先运行 npm run dist`);
  process.exit(1);
}

fs.mkdirSync(out, { recursive: true });
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const name of ['public', 'lib', 'vendor']) {
  fs.cpSync(path.join(ROOT, name), path.join(stage, name), { recursive: true });
}
for (const name of ['server.js', 'package.json']) {
  fs.copyFileSync(path.join(ROOT, name), path.join(stage, name));
}

try { fs.unlinkSync(hotPath); } catch (e) { /* ignore */ }
const ps = `$ErrorActionPreference='Stop'; Compress-Archive -Path '${stage.replace(/'/g, "''")}\\*' -DestinationPath '${hotPath.replace(/'/g, "''")}' -Force`;
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
fs.rmSync(stage, { recursive: true, force: true });

fs.copyFileSync(installer, setupPath);
const hotStat = fs.statSync(hotPath);
const setupStat = fs.statSync(setupPath);
const notes = process.env.WB_UPDATE_NOTES
  || '新增 AI 视觉诊断：在「AI 优化排版」里填写自己的 API Key，软件会把最多 4 页低清缩略图交给视觉模型，返回问题诊断和字号/行距/留白/宽度建议；支持 OpenAI、百炼、火山方舟等兼容接口，密钥只存本机，相同参数 10 分钟内不重复请求。';

const manifest = {
  version,
  releasedAt: new Date().toISOString(),
  notes,
  installer: {
    url: setupName,
    size: setupStat.size,
    sha256: sha256(setupPath),
  },
  hot: {
    url: hotName,
    size: hotStat.size,
    sha256: sha256(hotPath),
  },
};
fs.writeFileSync(path.join(out, manifestName), JSON.stringify(manifest, null, 2));

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>写字机工作台下载</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: radial-gradient(1200px 600px at 20% 0%, #1a2a44, #0b0e14 60%);
    color: #e7edf7; font: 15px/1.7 "Microsoft YaHei", system-ui, sans-serif;
  }
  .card {
    width: min(680px, calc(100% - 32px)); padding: 34px 34px 28px;
    background: rgba(17, 24, 36, .86); border: 1px solid rgba(120, 170, 255, .18);
    border-radius: 18px; box-shadow: 0 24px 80px rgba(0, 0, 0, .45);
  }
  .logo {
    width: 52px; height: 52px; border-radius: 14px; display: grid; place-items: center;
    background: linear-gradient(135deg, #3f7cff, #7b4dff); font-size: 24px; font-weight: 700;
  }
  h1 { margin: 18px 0 4px; font-size: 26px; }
  .sub { color: #93a4bd; margin: 0 0 22px; }
  .meta { display: flex; gap: 10px; flex-wrap: wrap; margin: 16px 0 22px; }
  .tag {
    padding: 5px 10px; border-radius: 999px; font-size: 12px;
    background: rgba(80, 140, 255, .12); color: #9dc0ff; border: 1px solid rgba(80, 140, 255, .25);
  }
  a.download {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    width: 100%; padding: 14px 18px; border-radius: 12px; text-decoration: none;
    background: linear-gradient(135deg, #3f7cff, #6a5cff); color: #fff; font-weight: 700; font-size: 16px;
  }
  a.download:hover { filter: brightness(1.08); }
  .hint { margin-top: 14px; color: #8494aa; font-size: 12px; }
  ul { margin: 18px 0 0; padding-left: 20px; color: #b9c7da; font-size: 13px; }
  code { color: #9dc0ff; }
</style>
</head>
<body>
  <main class="card">
    <div class="logo">写</div>
    <h1>写字机工作台</h1>
    <p class="sub">下载即用，无需注册登录。安装后会自动检查云端更新，界面与排版功能支持热更新。</p>
    <div class="meta">
      <span class="tag">版本 ${version}</span>
      <span class="tag">Windows 64 位</span>
      <span class="tag">约 ${(setupStat.size / 1024 / 1024).toFixed(0)} MB</span>
    </div>
    <a class="download" href="${setupName}">下载安装包</a>
    <div class="hint">SHA-256：<code>${manifest.installer.sha256.slice(0, 16)}…</code></div>
    <ul>
      <li>下载后双击安装，首次使用无需登录。</li>
      <li>已安装用户启动软件后会自动收到更新提示。</li>
      <li>界面与排版改动可热更新；核心改动会自动下载安装包。</li>
    </ul>
  </main>
</body>
</html>
`;
fs.writeFileSync(path.join(out, pageName), html);

console.log('云端更新目录已生成：' + out);
console.log('  版本       ' + version);
console.log('  热更新包   ' + hotName + '  (' + hotStat.size + ' bytes)');
console.log('  安装包     ' + setupName + '  (' + setupStat.size + ' bytes)');
console.log('  清单       ' + manifestName);
console.log('  下载页     ' + pageName);
