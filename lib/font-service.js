'use strict';
/*
  font-service.js —— 字体发现、加载与补字

  从 server.js 抽出的字体层：扫描字体目录、按修改时间缓存字体对象、
  缺字时自动挑补字字体。没有 HTTP 与排版逻辑，可独立测试。
*/

const fs = require('fs');
const path = require('path');
const { isInside } = require('./path-safety');

const FONT_EXT = /\.gfont$/i;

function walkFonts(dir, acc) {
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const ent of list) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      walkFonts(p, acc);
    } else if (FONT_EXT.test(ent.name)) {
      acc.push(p);
    }
  }
}

function createFontService(deps) {
  const hw = deps.hw;
  const dataDir = deps.dataDir;
  const root = deps.root;

  const dirs = [
    ...(process.env.WB_FONT_DIRS ? process.env.WB_FONT_DIRS.split(path.delimiter) : []),
    path.join(dataDir, 'fonts'),
    hw.FONT_DIR,
    // 热更新后 server.js 从 userData/hot 运行，安装包内的字体在 app.asar 里，
    // 这里补上资源目录，避免 Caveat 等拉丁字体找不到、英文被按全角字格撑开
    ...(process.resourcesPath ? [
      path.join(process.resourcesPath, 'app.asar', 'fonts'),
      path.join(process.resourcesPath, 'app', 'fonts'),
    ] : []),
    path.join(root, 'fonts'),
    path.join(path.dirname(process.execPath), 'fonts'),
    path.join(root, '..', '写字机控制'),
  ].filter(Boolean);

  let fontsCache = { at: 0, list: [] };
  const fontObjCache = new Map();
  let fallbackFont = null;
  let fallbackFile = '';

  // 只有用户目录里的字体允许删除；安装包、资源目录、项目 fonts 一律只读
  const installDirs = [
    hw.FONT_DIR,
    path.join(root, 'fonts'),
    path.join(path.dirname(process.execPath), 'fonts'),
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'app.asar', 'fonts'), path.join(process.resourcesPath, 'app', 'fonts')]
      : []),
    path.join(root, '..', '写字机控制'),
  ].filter(Boolean).map((d) => path.resolve(d));
  const writableDirs = [
    path.join(dataDir, 'fonts'),
    ...(process.env.WB_FONT_DIRS ? process.env.WB_FONT_DIRS.split(path.delimiter) : []),
  ]
    .filter(Boolean)
    .map((d) => path.resolve(d))
    .filter((d, i, arr) => arr.indexOf(d) === i)
    .filter((d) => !installDirs.some((p) => p === d || isInside(p, d)));

  function scan(force) {
    if (!force && Date.now() - fontsCache.at < 20000 && fontsCache.list.length) return fontsCache.list;
    const seen = new Set();
    const files = [];
    for (const d of dirs) walkFonts(d, files);

    const list = [];
    for (const f of files) {
      const real = f.toLowerCase();
      if (seen.has(real)) continue;
      seen.add(real);
      let size = 0;
      try { size = fs.statSync(f).size; } catch (e) { continue; }
      list.push({
        file: f,
        name: path.basename(f),
        dir: path.dirname(f),
        bytes: size,
      });
    }
    list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    fontsCache = { at: Date.now(), list };
    return list;
  }

  // 删除字体前确认文件确实在用户字体目录里，避免通过接口删掉任意文件
  function deletable(abs) {
    if (!FONT_EXT.test(abs)) return false;
    return writableDirs.some((d) => isInside(d, abs));
  }

  // 补字字体：手写字体缺生僻字时从这里取，避免整字消失
  function pickFallback() {
    if (!fallbackFont) {
      const all = scan();
      const pref = all.find((f) => /抄教案专用/.test(f.name)) || all.find((f) => /标准/.test(f.name));
      if (pref) {
        fallbackFile = path.resolve(pref.file);
        fallbackFont = hw.loadFont(fallbackFile);
      }
    }
    return fallbackFont;
  }

  function load(file) {
    const abs = path.resolve(file);
    let mtime = 0;
    try { mtime = fs.statSync(abs).mtimeMs; } catch (e) { throw new Error('字体不存在: ' + abs); }
    const key = abs + '|' + mtime;
    const hit = fontObjCache.get(key);
    if (hit) return hit;
    const font = hw.loadFont(abs);
    const fb = pickFallback();
    if (fb && fallbackFile !== abs) font.fallback = fb;
    fontObjCache.set(key, font);
    if (fontObjCache.size > 40) {
      const first = fontObjCache.keys().next().value;
      fontObjCache.delete(first);
    }
    return font;
  }

  function resolve(input) {
    let files = input;
    if (typeof files === 'string') files = [files];
    if (!Array.isArray(files) || !files.length) {
      const all = scan();
      if (!all.length) throw new Error('没有找到 .gfont 字体，请把字体放进项目 fonts 目录');
      files = [all[0].file];
    }
    return files.map((f) => path.resolve(String(f)));
  }

  function invalidate(file) {
    const prefix = path.resolve(file) + '|';
    for (const key of Array.from(fontObjCache.keys())) {
      if (key.startsWith(prefix)) fontObjCache.delete(key);
    }
  }

  return { FONT_EXT, dirs, writableDirs, scan, deletable, load, resolve, invalidate };
}

module.exports = { createFontService, FONT_EXT };
