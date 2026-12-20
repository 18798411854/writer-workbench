'use strict';
/*
  写字机工作台 —— 本地服务

  一个页面完成：连接机器 -> 写/导入文字 -> 调版式 -> 预览 -> 生成 G-code -> 上机书写。
  排版引擎复用 ../写字机控制/hwgen.js（与命令行同一套逻辑），
  导入的 Word 按原段落、空行与缩进书写，不经过任何改写。

  启动：node server.js   然后浏览器打开 http://127.0.0.1:8899
*/

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const hw = (() => {
  const local = path.join(__dirname, '..', '写字机控制', 'hwgen.js');
  const vendored = path.join(__dirname, 'vendor', 'hwgen.js');
  try {
    return require(fs.existsSync(local) ? local : vendored);
  } catch (e) {
    return require(vendored);
  }
})();
const { Grbl } = require('./lib/grbl');
const { sanitizeStyle, RANGES } = require('./lib/style');
const { docxTables, docxBlocks } = require('./lib/docx');
const machineFormat = require('./lib/machine-format');
const layoutBlocks = require('./lib/layout-blocks');
const equipment = require('./lib/equipment');
const updater = require('./lib/updater');
const { createLogger } = require('./lib/logger');
const { JobStore, STATUS } = require('./lib/job-store');
const fontConvert = require('./lib/font-convert');
const { LayoutCache } = require('./lib/layout-cache');
const { PreviewPool } = require('./lib/preview-pool');
const { createAiService } = require('./lib/ai-service');
const { createFontService } = require('./lib/font-service');
const { sendJson, readBody, readRaw, serveFile } = require('./lib/http');
const { createLayoutParams } = require('./lib/layout-params');
const { createLayoutService } = require('./lib/layout-service');
const { createRouter } = require('./lib/routes');
const { isInside } = require('./lib/path-safety');

const layoutParams = createLayoutParams({ hw, getConfig: () => config, sanitizeStyle });
const { num, normMarginSet, normPageProfiles, buildStyle, buildOpt, applyStyleParams, pickSeed, tidySpaces, tidyBlock, tidyBlocks } = layoutParams;

const APP_VERSION = process.env.WB_APP_VERSION || (() => {
  try { return require('./package.json').version; } catch (e) { return '0.0.0'; }
})();

// TTF → gfont 转换器（与「字体转换器」是同一份源码，打包时复制到 vendor）
const ttf2gfont = (() => {
  const local = path.join(__dirname, '..', '字体转换器', 'ttf2gfont.js');
  const vendored = path.join(__dirname, 'vendor', 'ttf2gfont.js');
  try {
    return require(fs.existsSync(local) ? local : vendored);
  } catch (e) {
    try {
      return require(vendored);
    } catch (e2) {
      return null;
    }
  }
})();
// Worker 里加载同一份转换器源码
const TTF_MODULE = fs.existsSync(path.join(__dirname, '..', '字体转换器', 'ttf2gfont.js'))
  ? path.join(__dirname, '..', '字体转换器', 'ttf2gfont.js')
  : path.join(__dirname, 'vendor', 'ttf2gfont.js');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const USER_HOME = process.env.WB_DATA_DIR || '';
const DATA_DIR = USER_HOME ? path.join(USER_HOME, 'data') : path.join(ROOT, 'data');
const UPDATE_DATA_DIR = USER_HOME || ROOT;
const OUT_DIR = USER_HOME ? path.join(USER_HOME, 'out') : path.join(ROOT, 'out');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const PORT = Number(process.env.PORT || 8899);
const HOST = process.env.HOST || '127.0.0.1';
const IS_LAN = !/^(127\.0\.0\.1|localhost)$/i.test(HOST);
let ACCESS_KEY = process.env.ACCESS_KEY || '';
if (IS_LAN && !ACCESS_KEY) ACCESS_KEY = Math.random().toString(36).slice(2, 8);

// 日志与作业状态：都落在数据目录，随用户的 WB_DATA_DIR 走
const logger = createLogger(path.join(DATA_DIR, 'logs'), { keepDays: 7 });
logger.attachProcess();
const jobs = new JobStore(path.join(DATA_DIR, 'jobs'));
// 排版结果缓存：长文档重复预览时省掉 1~2 秒的 compose
const layoutCache = new LayoutCache({ maxEntries: 2, maxPoints: 800000 });
// 预览响应缓存（含 SVG 与统计），命中时连 finalize 都省掉
const previewCache = new LayoutCache({ maxEntries: 3, maxPoints: 6000000 });

// 预览计算 Worker：懒启动，配置或字库变化时重建
let previewPool = null;
function resetPreviewPool() {
  if (previewPool) {
    previewPool.stop();
    previewPool = null;
  }
}

const DEFAULTS = {
  machine: {
    port: 'COM3',
    baud: 115200,
    penUp: 0,
    penDown: 4,
    zFeed: 10000,
    jogFeed: 4000,
    window: 3,
    dwellDown: 0,
    dwellUp: 0,
  },
  style: {
    profile: 'natural',
    size: 6,
    lineSpacing: 1.7,
    width: 170,
    margin: 2,
    paperW: 210,
    paperH: 297,
    seed: null,
    overrides: {},
  },
  ai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: '',
  },
};

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function migrateConfig(out) {
  // 1.9.14：落笔/抬笔 G4 停留默认关闭（每笔停顿会造成明显顿挫、整篇多几分钟）。
  // 旧版本默认值恰好是 0.08 / 0.05，用户没改过时迁移为 0；显式改过其他数值则保留。
  const m = out && out.machine;
  if (m && Number(m.dwellDown) === 0.08 && Number(m.dwellUp) === 0.05) {
    m.dwellDown = 0;
    m.dwellUp = 0;
  }
  return out;
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const out = deepMerge(DEFAULTS, raw);
    if (!out.ai || typeof out.ai !== 'object') out.ai = { ...DEFAULTS.ai };
    return migrateConfig(out);
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
}

let config = loadConfig();

function saveConfig() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  // 配置变了，Worker 里缓存的旧配置与排版结果全部作废
  resetPreviewPool();
}

/* ------------------------------------------------------------------ */
/* AI 视觉诊断（可选，OpenAI 兼容接口）                                 */
/* ------------------------------------------------------------------ */

const aiService = createAiService({
  getConfig: () => config,
  getDefaults: () => DEFAULTS,
  num,
  normMarginSet,
  clampNum,
});

// 排版参数收敛也会用到，保留在主文件
function clampNum(v, min, max, dflt) {
  const n = Number(v);
  return Math.max(min, Math.min(max, Number.isFinite(n) ? n : dflt));
}

/* ------------------------------------------------------------------ */
/* 机器                                                                */
/* ------------------------------------------------------------------ */

const grbl = new Grbl(config.machine);

function applyMachineCfg() {
  grbl.cfg.penUp = Number(config.machine.penUp);
  grbl.cfg.penDown = Number(config.machine.penDown);
  grbl.cfg.zFeed = Number(config.machine.zFeed);
  grbl.cfg.jogFeed = Number(config.machine.jogFeed);
  grbl.cfg.window = Math.max(1, Math.min(5, Number(config.machine.window) || 3));
  grbl.cfg.dwellDown = Math.max(0, Math.min(1, Number(config.machine.dwellDown)));
  grbl.cfg.dwellUp = Math.max(0, Math.min(1, Number(config.machine.dwellUp)));
}

/* ------------------------------------------------------------------ */
/* 字体                                                                */
/* ------------------------------------------------------------------ */

const fontService = createFontService({ dataDir: DATA_DIR, root: ROOT, hw });
const FONT_EXT = fontService.FONT_EXT;
const fontDirs = fontService.dirs;

// 保留原有函数名，排版与路由的调用点不用改
function scanFonts(force) { return fontService.scan(force); }
function fontDeletable(abs) { return fontService.deletable(abs); }
function loadFontCached(file) { return fontService.load(file); }
function resolveFontFiles(input) { return fontService.resolve(input); }

const layoutService = createLayoutService({
  hw,
  getConfig: () => config,
  clampNum,
  fontApi: { scan: scanFonts, load: loadFontCached, resolve: resolveFontFiles },
  params: { num, normMarginSet, buildStyle, buildOpt, applyStyleParams, tidySpaces, tidyBlock, tidyBlocks, pickSeed },
  layoutBlocks,
  equipment,
  logger,
  layoutCache,
});
const { loadLatinFont, prepare, composeWithFallback, extendFontsForText, countPages, blocksPlainText, sidePageOpt, planEquipmentSide, sideIntrudes, normalizeLayoutBody, layoutSignature, composeLayout, composeLayoutCore, finalize, generate, fitPages, shrinkMargin, fitCandidate, fitLayout, layoutParamsOf, preferredParams, blendLayoutParams, fitLayoutPreferred, svgOf, hitBoxes } = layoutService;

/* ------------------------------------------------------------------ */
/* SSE 事件                                                            */
/* ------------------------------------------------------------------ */

const clients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch (e) { clients.delete(res); }
  }
}

grbl.on('log', (msg) => broadcast('log', { msg, t: Date.now() }));
grbl.on('state', (s) => broadcast('state', s));
grbl.on('progress', (p) => {
  broadcast('progress', p);
  // 只在作业进行中记录进度，避免空闲轮询把已完成的作业改回 running
  const cur = jobs.current();
  if (p && p.total && cur && (cur.status === STATUS.RUNNING || cur.status === STATUS.PAUSED)) {
    jobs.update({
      sent: p.sent,
      total: p.total,
      elapsed: p.elapsed,
      status: p.paused ? STATUS.PAUSED : STATUS.RUNNING,
    });
  }
});
grbl.on('done', (d) => {
  broadcast('done', d);
  const ok = !!(d && d.ok);
  jobs.finish({
    status: ok ? STATUS.DONE : STATUS.STOPPED,
    elapsed: (d && d.elapsed) || 0,
    error: (d && d.error) || '',
  });
  logger.info('书写结束', ok ? '完成' : '中止', (d && d.error) || '');
});

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

const apiState = { lastGcode: '', lastGcodeFile: '' };

const api = createRouter({
  fs,
  path,
  sendJson,
  readBody,
  readRaw,
  serveFile,
  hw,
  num,
  Grbl,
  grbl,
  jobs,
  STATUS,
  layoutCache,
  previewCache,
  LayoutCache,
  PreviewPool,
  getPreviewPool: () => previewPool,
  setPreviewPool: (v) => { previewPool = v; },
  resetPreviewPool,
  generate,
  svgOf,
  hitBoxes,
  prepare,
  fitLayout,
  fitLayoutPreferred,
  normalizeLayoutBody,
  layoutSignature,
  layoutBlocks,
  equipment,
  applyMachineCfg,
  saveConfig,
  getConfig: () => config,
  setConfig: (v) => { config = v; },
  deepMerge,
  sanitizeStyle,
  RANGES,
  aiService,
  updater,
  APP_VERSION,
  UPDATE_DATA_DIR,
  scanFonts,
  fontDirs,
  fontDeletable,
  fontService,
  FONT_EXT,
  ttf2gfont,
  fontConvert,
  TTF_MODULE,
  DATA_DIR,
  OUT_DIR,
  machineFormat,
  docxTables,
  docxBlocks,
  tidySpaces,
  tidyBlocks,
  blocksPlainText,
  logger,
  state: apiState,
});

/* ------------------------------------------------------------------ */
/* 服务器                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

  // 局域网模式：必须带访问码（机器会被别人控制，不能裸奔）
  if (IS_LAN && ACCESS_KEY) {
    const m = /(?:^|;\s*)wk=([^;]+)/.exec(String(req.headers.cookie || ''));
    const q = url.searchParams.get('k');
    const key = q || (m ? decodeURIComponent(m[1]) : '');
    if (key !== ACCESS_KEY) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>需要访问码</title>'
        + '<body style="font:14px system-ui;background:#111;color:#ddd;padding:40px">'
        + '<h2>需要访问码</h2><p>请在地址后加 <code>?k=访问码</code>，访问码显示在电脑端的启动窗口里。</p></body>');
      return;
    }
    if (q === ACCESS_KEY) {
      res.setHeader('Set-Cookie', `wk=${encodeURIComponent(ACCESS_KEY)}; Path=/; Max-Age=2592000; SameSite=Lax`);
    }
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(grbl.snapshot())}\n\n`);
    res.write(`event: progress\ndata: ${JSON.stringify(grbl.progress())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); }
    }, 15000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      await api(req, res, url);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      console.error(`[api] ${req.method} ${url.pathname} -> ${msg}`);
      logger.error('API', `${req.method} ${url.pathname} -> ${msg}`);
      if (!res.headersSent) sendJson(res, 400, { error: msg });
      else res.end();
    }
    return;
  }

  // 静态文件
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!isInside(PUBLIC_DIR, file)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  serveFile(res, file);
});

applyMachineCfg();

function lanUrls(port) {
  const os = require('os');
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${port}/?k=${ACCESS_KEY}`);
    }
  }
  return out;
}

function start(port = PORT, host = HOST) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_FILE)) saveConfig();
  const lastJob = jobs.load();
  if (lastJob && lastJob.status === STATUS.INTERRUPTED) {
    logger.warn('上次作业未完成', `${lastJob.sent || 0}/${lastJob.total || 0} 行`, lastJob.gcodeFile || '');
  }

  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const fonts = scanFonts(true);
      console.log('');
      console.log('  写字机工作台已启动');
      console.log(`  地址   http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`);
      if (host === '0.0.0.0') {
        for (const u of lanUrls(port)) console.log(`  局域网 ${u}`);
        console.log(`  访问码 ${ACCESS_KEY}  （同一局域网的手机/鸿蒙电脑用上面的地址打开）`);
      }
      console.log(`  字体   ${fonts.length} 个 .gfont`);
      console.log(`  串口   ${Grbl.available() ? '可用' : '不可用（npm install 后重试）'}`);
      console.log('');
      logger.info('服务启动', `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`, `字体 ${fonts.length} 个`, `日志 ${logger.dir}`);
      resolve(server);
    });
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error('启动失败:', err.message);
    if (err.code === 'EADDRINUSE') console.error(`端口 ${PORT} 已被占用，关掉另一个实例或换端口：set PORT=8900`);
    process.exit(1);
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log('\n正在退出…');
      grbl.disconnect().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500);
    });
  }
}

module.exports = {
  start,
  server,
  grbl,
  // 供预览 Worker 复用同一套生成逻辑，保证主线程与 Worker 输出一致
  _internal: { generate, svgOf, hitBoxes },
};
