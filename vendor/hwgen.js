#!/usr/bin/env node
'use strict';
/*
  hwgen.js —— 自然手写 G-code 生成器（零第三方依赖）

  作用：
    读取奎享 .gfont 字形，按“人写字”的规律排版，输出 GRBL 可执行的 G-code。
    与固定行距、固定字形的排版不同，这里每个字、每一行、每一笔都带随机扰动，
    但同一个 seed 可以完全复现。

  用法：
    node hwgen.js --font 1.gfont --text "今天天气不错" --out out.gcode
    node hwgen.js --font 字体库\A.gfont,字体库\B.gfont --file 文章.txt --style casual --seed 42
    node hwgen.js --font 1.gfont --info
    node hwgen.js --style natural --emit-style     # 打印完整风格参数，供 AI 改写

  风格（--style）：
    neat / natural / casual 三个预设，或一个 JSON 文件路径。
    JSON 里的键与 --emit-style 输出一致，缺省项自动继承 natural。
    这就是留给 AI 智能体的接口：AI 只需产出一份风格 JSON（语速、抖动、行距……），
    hwgen 负责把它落到每一笔上。

  机器参数：
    抬笔 Z0，落笔 Z4（来自 ~/.KenjoyDraw/写字机/Grbl.json），可用 --pen-down 覆盖。
    坐标单位 mm，默认原点在纸张左上角，Y+ 向下；若实际方向相反加 --flip-y。
*/

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const EM = 200; // .gfont 字格逻辑尺寸：x、y 大致落在 [-100, 100] / [-200, 0]
const FONT_DIR = String.raw`C:\Users\蔡杨坤\Desktop\写字机软件\写字机软件\添加字体（添加更多手写字体）\字体库`;
const CTL = path.join(__dirname, 'wjctl.ps1');

// 化学式/公式用的标准单线字体（Hershey Sans 1-stroke），没有数据时退回手写字体
let hershey = null;
try { hershey = require('./hershey.js'); } catch (e) { /* ignore */ }

/* ==================================================================== */
/* 1. 随机数 / 平滑噪声                                                 */
/* ==================================================================== */

function hash32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rng {
  constructor(seed) {
    const s = typeof seed === 'number' ? seed >>> 0 : hash32(String(seed));
    this.r = mulberry32(s);
    this.spare = null;
  }
  next() { return this.r(); }
  range(a, b) { return a + (b - a) * this.r(); }
  int(n) { return Math.min(n - 1, Math.floor(this.r() * n)); }
  gauss() {
    if (this.spare !== null) { const v = this.spare; this.spare = null; return v; }
    let u = 0, v = 0;
    while (u === 0) u = this.r();
    while (v === 0) v = this.r();
    const mag = Math.sqrt(-2 * Math.log(u));
    this.spare = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v);
  }
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

// 几个不同频率的正弦叠加：低频决定整体走向，高频是手抖
function makeWave(rng, amp, freqScale = 1) {
  const terms = [];
  for (let i = 0; i < 3; i++) {
    terms.push({
      f: Math.pow(2, i) * rng.range(0.75, 1.5) * freqScale,
      p: rng.range(0, Math.PI * 2),
      a: amp / (1 + i * 0.9),
    });
  }
  return (t) => {
    let v = 0;
    for (const k of terms) v += k.a * Math.sin(k.f * t + k.p);
    return v;
  };
}

/* ==================================================================== */
/* 2. .gfont 解析                                                       */
/* ==================================================================== */

const SIG_LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const SIG_CENTRAL = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

function loadFont(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`字体不存在: ${abs}`);
  const buf = fs.readFileSync(abs);

  const zipStart = buf.indexOf(SIG_LOCAL);
  if (zipStart < 0) throw new Error(`不是有效的 .gfont（找不到 ZIP 数据）: ${abs}`);

  // 只信中央目录：local header 可能带 data descriptor，不能顺序扫
  const entries = new Map();
  let i = buf.indexOf(SIG_CENTRAL, zipStart);
  while (i !== -1 && i + 46 <= buf.length && buf.readUInt32LE(i) === 0x02014b50) {
    const method = buf.readUInt16LE(i + 10);
    const csize = buf.readUInt32LE(i + 20);
    const nameLen = buf.readUInt16LE(i + 28);
    const extraLen = buf.readUInt16LE(i + 30);
    const cmtLen = buf.readUInt16LE(i + 32);
    const lho = buf.readUInt32LE(i + 42);
    const name = buf.subarray(i + 46, i + 46 + nameLen).toString('latin1');
    const cp = Number(name);
    if (Number.isInteger(cp) && cp > 0) entries.set(cp, { method, csize, lho });
    i = buf.indexOf(SIG_CENTRAL, i + 46 + nameLen + extraLen + cmtLen);
  }
  if (!entries.size) throw new Error(`.gfont 内没有字形条目: ${abs}`);

  const cache = new Map();
  const isCaveat = /caveat/i.test(path.basename(abs));

  function readRaw(cp) {
    const e = entries.get(cp);
    if (!e) return null;
    const lh = zipStart + e.lho;
    const dataStart = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
    const raw = buf.subarray(dataStart, dataStart + e.csize);
    return e.method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
  }

  function get(cp) {
    if (cache.has(cp)) return cache.get(cp);
    const raw = readRaw(cp);
    let g = raw ? parseGlyph(raw) : null;
    // 小写 x 在多个字库里都被拆坏了，加载时就修好，正文和公式都会用到
    if (g && cp === 0x78) g = repairGlyph(g);
    // 数字 1 的字形太假，统一换成手写体
    if (cp === 0x31) g = digitOneGlyph();
    // 数字 5 缩到上下标大小后容易像 s，统一换成端正的写法
    if (cp === 0x35) g = digitFiveGlyph();
    if (isCaveat && (cp === 0x63 || cp === 0x6f)) {
      const fixed = readableLatinGlyph(cp);
      if (fixed) g = fixed;
    }
    cache.set(cp, g);
    return g;
  }

  return {
    name: path.basename(abs),
    file: abs,
    count: entries.size,
    get,
    codepoints() { return Array.from(entries.keys()).sort((a, b) => a - b); },
    fallback: null, // 补字字体：主字体缺字时从这里取
  };
}

/*
  单字载荷（大端）：
    u16 码点 | u16 保留 | u16 floatCount | float32[floatCount] (x,y 交错) | u32 pointCount | u8[pointCount]
  flag == 0 -> 抬笔/笔画起点；flag != 0 -> 落笔绘制
*/
function parseGlyph(d) {
  if (d.length < 10) return null;
  const floatCount = d.readUInt16BE(4);
  if (floatCount % 2 !== 0) return null;
  const nPts = floatCount / 2;
  const tail = 6 + floatCount * 4;
  if (d.length < tail + 4) return null;

  const pts = new Array(nPts);
  let off = 6;
  for (let k = 0; k < nPts; k++) {
    pts[k] = [d.readFloatBE(off), d.readFloatBE(off + 4)];
    off += 8;
  }
  const count = d.readUInt32BE(tail);
  if (count === 0 || tail + 4 + count > d.length) return null;

  const strokes = [];
  let cur = null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

  for (let k = 0; k < count; k++) {
    const p = pts[k];
    if (d[tail + 4 + k] === 0 || !cur) {
      cur = [p];
      strokes.push(cur);
    } else {
      cur.push(p);
    }
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }

  const usable = strokes.filter((s) => s.length >= 2);
  if (!usable.length) return null;
  return { strokes: usable, bbox: { minX, maxX, minY, maxY } };
}

/*
  x 的字形在转成 .gfont 时被拆坏了：一笔斜线外加几段断开的连笔和碎点，
  写出来像「к」。这里把首尾相近的断笔接回去、丢掉碎点，恢复成正常的 x。
*/
function repairGlyph(g) {
  const segLen = (s) => {
    let L = 0;
    for (let i = 1; i < s.length; i++) L += Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]);
    return L;
  };
  const sts = g.strokes.filter((s) => s.length >= 2 && segLen(s) >= 12);
  let joined = true;
  while (joined) {
    joined = false;
    for (let i = 0; i < sts.length && !joined; i++) {
      for (let j = 0; j < sts.length && !joined; j++) {
        if (i === j) continue;
        const a = sts[i];
        const b = sts[j];
        const ea = a[a.length - 1];
        const sb = b[0];
        const sa = a[0];
        const eb = b[b.length - 1];
        if (Math.hypot(ea[0] - sb[0], ea[1] - sb[1]) <= 14) {
          sts[i] = a.concat(b);
          sts.splice(j, 1);
          joined = true;
        } else if (Math.hypot(sa[0] - eb[0], sa[1] - eb[1]) <= 14) {
          sts[j] = b.concat(a);
          sts.splice(i, 1);
          joined = true;
        }
      }
    }
  }
  if (!sts.length) return g;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of sts) {
    for (const p of s) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  return { strokes: sts, bbox: { minX, maxX, minY, maxY } };
}

/*
  数字 1：一笔直上直下的竖线看着像打印体，和字母 l 也分不清。
  真人写 1 的竖干会带一点弯势、整体略向左倾，起笔从左上挑上去的那一小段也不是直线。
  这里按这个写法给形：起笔拉长一点并带弧度，竖干先向右鼓、再向左下收笔。
  bbox 仍按普通数字的宽度给足，避免 10、12 这类数字挤在一起。
*/
function digitOneGlyph() {
  const entry = [[52.2, -78.5], [55.8, -86.4], [59.4, -93.4], [63.2, -99.6]];
  const stem = [
    [63.2, -99.6], [63.8, -90], [63.5, -77], [62.8, -62],
    [62.0, -47], [61.2, -32], [60.5, -19], [59.9, -10], [59.7, -6],
  ];
  return {
    // 起笔与竖干是一笔连续写完，避免两笔各自扰动后在连接处交叉或断开
    strokes: [entry.concat(stem.slice(1))],
    bbox: { minX: 52, maxX: 71, minY: -102, maxY: -6 },
  };
}

/*
  数字 5：字库里不少 5 是一笔连写的草书，缩到上下标大小后看起来像字母 s。
  统一换成端正的手写 5：上横、左侧短竖撇、右下圆弧。
*/
function digitFiveGlyph() {
  const flag = [[74, -90], [64, -93], [52, -95], [42, -95], [35, -93],
    [33, -83], [34, -72], [36, -61], [39, -51], [42, -44]];
  const bowl = [[42, -44], [52, -46], [61, -45], [68, -40], [71, -32],
    [70, -24], [65, -16], [56, -10], [45, -7], [33, -7], [23, -11], [17, -18]];
  return {
    strokes: [flag, bowl],
    bbox: { minX: 17, maxX: 74, minY: -95, maxY: -7 },
  };
}

/*
  Caveat 的小写 c/o 尾笔又长又贴后面的字母：
    - c 的收笔向右上甩，紧跟 ( 或下标 1 时读成 d( 或 G；
    - o 和小写 l 贴在一起，mol/L 读成 md/L。
  这两个字母换成正一点的手写弧线/椭圆，并多留一点右侧字距。
  单位仍按 .gfont 字格（EM=200，y 向上为负）。
*/
function readableLatinGlyph(cp) {
  if (cp === 0x63) {
    const pts = [];
    for (let k = 0; k <= 22; k++) {
      const a = 0.78 + (Math.PI * 2 - 1.56) * (k / 22);
      pts.push([50 + 24 * Math.cos(a), -(40 + 29 * Math.sin(a))]);
    }
    return { strokes: [pts], bbox: { minX: 26, maxX: 82, minY: -69, maxY: -11 } };
  }
  if (cp === 0x6f) {
    const pts = [];
    for (let k = 0; k <= 26; k++) {
      const a = 0.9 + (Math.PI * 2 + 0.35) * (k / 26);
      pts.push([50 + 24 * Math.cos(a), -(38 + 28.5 * Math.sin(a))]);
    }
    return { strokes: [pts], bbox: { minX: 26, maxX: 84, minY: -67, maxY: -9 } };
  }
  return null;
}

function pickGlyph(fonts, cp, rng, avoidFont) {
  // 先收集所有能写这个字的字体，再随机挑一个：
  // 同一个字重复出现时可以避开上次用的字体，写出来像是换了一种字体
  const list = [];
  for (const f of fonts) {
    const g = f.get(cp);
    if (g) list.push({ font: f, glyph: g });
  }
  if (!list.length) {
    // 主字体缺字时用补字字体，避免整字消失；
    // 先在所有勾选字体里找，都没有再用补字字体，
    // 否则不含汉字的拉丁字体（Caveat）会通过补字字体抢占中文，混排就失效了
    for (const f of fonts) {
      if (!f.fallback) continue;
      const g = f.fallback.get(cp);
      if (g) list.push({ font: f.fallback, glyph: g, via: f });
    }
  }
  if (!list.length) return null;
  let pool = list;
  if (avoidFont && list.length > 1) {
    const alt = list.filter((x) => x.font !== avoidFont);
    if (alt.length) pool = alt;
  }
  return pool[rng.int(pool.length)];
}

/* ==================================================================== */
/* 3. 风格参数                                                          */
/* ==================================================================== */

const BASE_STYLE = {
  size: 6.0,            // 字格边长 mm
  lineSpacing: 1.70,    // 行距 = size * lineSpacing
  lineJitter: 0.09,     // 行距逐行浮动
  lineDrift: 0.02,      // 行距漂移（越写越挤/越松）
  indentJitter: 0.35,   // 行首缩进抖动 mm
  indentDrift: 0.18,    // 行首缩进漂移
  edgeJitter: 1.0,      // 每行左右页边留白随机幅度 mm
  pageMarginJitter: 2.0,// 每页上下页边留白随机幅度 mm
  track: 0.06,          // 字间距（em 比例）
  symbolGap: 0.18,      // 运算符两侧的空格（em）：a + b
  unitGap: 0.22,        // 数值与单位之间的空格（em）：500 g
  trackJitter: 0.02,    // 字间距抖动
  trackWander: 0.042,   // 字间距慢变化（em，σ）：沿行平滑漂移，避免机械般均匀
  charScale: 0.048,     // 单字大小抖动
  charRotate: 2.4,      // 单字旋转抖动 deg
  charShear: 1.3,       // 单字倾斜抖动 deg
  charX: 0.13,          // 单字横向位置抖动 mm
  charY: 0.21,          // 单字纵向位置抖动 mm
  glyphWarp: 0.060,     // 单字字形形变（em）：同一个字每次出现都略有不同
  strokeShift: 0.090,   // 单笔落点差异（mm）：同一字不同次，笔画位置略有出入
  lineRotate: 0.75,     // 整行倾斜抖动 deg
  lineRotateDrift: 0.25,// 整行倾斜漂移
  scaleDrift: 0.012,    // 整行字号漂移
  baselineWave: 0.23,   // 基线起伏振幅 mm
  linePitchWave: 0.07,  // 行距慢呼吸（几行一轮的松紧起伏）
  charAspect: 0.055,    // 单字横纵比例差异（字会略微变形）
  fatigue: 0.18,        // 越写越随意：0=始终如一，1=从工整到潦草
  wobble: 0.030,        // 笔画级手抖振幅 mm
  pointJitter: 0.010,   // 点级噪声 mm
  speed: 2600,          // 落笔速度 mm/min
  speedJitter: 0.15,    // 速度抖动
  zJitter: 0.12,        // 落笔压力（Z）抖动 mm
  groupCohesion: 0.62,  // 词/行内共享倾斜、伸缩、位移的比例：0=每字独立，1=整组一致
  entryEase: 0.58,      // 起笔速度倍率：越小起笔越慢，墨色更实
  exitEase: 0.80,       // 收笔速度倍率
  easeLen: 0.9,         // 起收笔减速段长度 mm
  zDrift: 0.025,        // 笔画内压力变化 mm：起笔略重、收笔略轻
  cornerSlow: 0.24,     // 转折处减速比例：0=匀速过弯，越大转角越慢
  dirPressure: 0.015,   // 笔画方向带来的压力差 mm：下行笔略重、上行笔略轻
  entryTaper: 0.16,     // 起笔由轻到重的过渡深度 mm：触纸轻、行笔压实
  liftTaper: 0.20,      // 收笔渐提深度 mm：收笔前笔尖慢慢离开纸面
  speedWave: 0.06,      // 笔画内速度低频起伏比例：手腕推进时快时慢
  lengthSpeed: 0.07,    // 笔画长度对速度的影响：短笔画慢、长笔画快
  lineSpeedJitter: 0.05,// 整行书写速度浮动比例：每行节奏略有不同
  entryPress: 0.05,     // 起笔顿笔额外压力 mm：触纸后略压一下再行笔
  pressureSpeed: 0.09,  // 笔压随速度：写快时略轻、写慢时略重
  curvePressure: 0.02,  // 转折提笔 mm：急转弯时笔尖略抬
  exitFlare: 0.10,      // 撇/捺收锋加速比例：出锋更利落
  strokeRise: 0.010,    // 横画上扬比例：左低右高，符合手写习惯
  strokeBow: 0.008,     // 每一笔中段微弯（字格比例）
  strokeExtend: 0.005,  // 每一笔起收笔沿笔势伸缩（字格比例）
  penUpJitter: 0.25,    // 抬笔高度随机 mm：每次抬笔不完全一样高
  travelArc: 0.15,      // 空走圆弧化程度 mm：抬笔移动不走死直线
  lineStartSlow: 0.10,  // 行首减速比例：刚换行起笔更慢
  lineEndSlow: 0.14,    // 行末减速比例：行尾收笔更慢
  punctPause: 0,        // 标点后停顿秒（部分固件不支持 G4，默认关闭）
  paraGap: 0.55,        // 空行额外行距（倍）
  pageReset: 0.55,      // 翻页后疲惫恢复比例
  docRotate: 0.08,      // 整篇微旋转 deg：纸不可能摆得绝对正
  docDrift: 0.5,        // 整篇书写横向漂移 mm：越写越往一边偏
  repeatShrink: 0.012,  // 同一个字重复出现时略写小一点
  dotPress: 0.06,       // 点画额外压力 mm：点、提按得更实
  longStrokeLift: 0.006,// 长笔画中段轻抬 mm：墨色有呼吸
  endTrackTight: 0.025, // 行末字距收紧（em）
  lineStartScale: 0.015,// 行首字略大，越写越进入状态
  // ---- 这一轮新增的 50 项细节（段落 / 混排 / 字形 / 运笔） ----
  paraIndent: 0,        // 段首缩进（em）：0 = 保持原样，2 = 空两格
  paraIndentJitter: 0.12,// 段首缩进抖动 mm
  hangTight: 0.22,      // 行末标点悬挂收紧：越大悬挂得越少
  headPunctScale: 0.10, // 悬到行外的标点缩小比例
  cjkLatinGap: 0.05,    // 汉字与拉丁字母之间的空隙（em）
  cjkDigitGap: 0.03,    // 汉字与数字之间的空隙（em）
  pairTight: 0.05,      // 括号/引号内侧字距收紧（em）
  punctTight: 0.04,     // 标点前一字收紧（em）
  lineStartLoose: 0.03, // 行首前几个字字距略松（em）
  pageHeadGap: 0.10,    // 每页首行额外行距（倍）
  pageLeftJitter: 0.8,  // 每页左侧起点随机 mm
  lineSpeedWander: 0.04,// 行与行之间速度平滑漂移
  paraSpeedRamp: 0.04,  // 段落之间速度差异
  docWarp: 0.35,        // 纸张低频翘曲：整篇横向缓慢起伏 mm
  docSkew: 0.06,        // 整篇横向剪切 deg：纸摆得略歪
  glyphTiltBase: 0.25,  // 整篇基础右倾 deg
  centerShift: 0.03,    // 字形重心偏移：沿原字重心方向再偏一点
  radicalShift: 0.012,  // 左右/上下部件错位（字格比例）
  archBias: 0.010,      // 字内上宽下窄（字格比例）
  innerStrokeScale: 0.008,// 字内后续笔画渐缩
  innerStrokeDrift: 0.02, // 字内后续笔画位置漂移 mm
  strokeSpacingVar: 0.004,// 多笔字笔画间距渐变（字格比例）
  charZBreath: 0.02,    // 单字笔压缓慢起伏 mm
  glyphWarpDrift: 0.30, // 字形形变随整篇缓慢漂移
  verticalTaper: 0.06,  // 竖画收笔提锋/垂露 mm（按笔随机）
  horizStop: 0.04,      // 横画收笔顿笔 mm
  crossPress: 0.03,     // 笔画中段交叉加压 mm
  entryAngle: 0.012,    // 起笔反向回锋（字格比例）
  hookBack: 0.010,      // 收笔回勾（字格比例）
  overshoot: 0.010,     // 长笔画收笔过冲（字格比例）
  digitScale: 0.04,     // 数字整体略小
  latinFlatten: 0.02,   // 拉丁字母纵向略扁
  punctScale: 0.03,     // 标点大小随机
  cornerZJitter: 0.02,  // 转折处笔压抖动 mm
  midAccel: 0.05,       // 笔画中段微加速
  curvatureFeed: 0.08,  // 连续曲率减速
  strokeFeedWander: 0.04,// 笔与笔之间速度平滑漂移
  lineBreathFeed: 0.03, // 行内速度慢呼吸
  liftByLength: 0.12,   // 长笔画后抬笔更高 mm
  travelSlow: 0.35,     // 短距离空走减速比例
  wear: 0.03,           // 笔尖磨损：整篇笔压缓慢起伏 mm
  inkFade: 0.02,        // 墨量衰减：越写越浅 mm
  lineStartPress: 0.02, // 行首笔压略深 mm
  lineEndPress: 0.02,   // 行尾笔压略轻 mm
  dotSizeJitter: 0.15,  // 点大小随机
  dotTilt: 15,          // 点画方向随机 deg
  entryHold: 0.05,      // 起笔短暂停顿（速度下沉）
  exitRelease: 0.12,    // 收笔前速度骤降
  baselineSag: 0.12,    // 长行中段轻微下坠 mm
  charRotateWave: 0.35, // 行内倾斜缓慢波动 deg
  // ---- 第三轮新增的 100 项细节（禁则 / 字形 / 运笔 / 纸张 / 墨色 / 机械） ----
  widowPull: 0.25,      // 段末孤字回收：允许轻微越界把最后一个字留在上一行
  quoteCarry: 0.20,     // 前引号不留在行末：引号和首字一起换行
  punctSqueeze: 0.20,   // 行末标点悬挂时再缩小并向内挤
  punctGapAfter: 0.06,  // 逗号顿号之后的额外留白（em）
  closeGapAfter: 0.04,  // 收括号/收引号之后的额外留白（em）
  digitTight: 0.03,     // 连续数字之间的收紧（em）
  numPctTight: 0.04,    // 数字与 %／‰ 之间贴紧（em）
  latinSpaceVar: 0.06,  // 英文空格宽度随机浮动
  parenStretch: 0.06,   // 括号纵向略拉伸
  latinLiftBase: 0.08,  // 拉丁字母相对汉字基线略上移（字格比例）
  radicalGap: 0.008,    // 左右部件之间再分开一点（字格比例）
  topBottomGap: 0.006,  // 上下部件之间再分开一点（字格比例）
  rightPartScale: 0.006,// 右侧部件略微缩小
  strokeStartJitter: 0.03,// 单笔起笔点额外抖动 mm
  strokeEndJitter: 0.03,  // 单笔收笔点额外抖动 mm
  leanByWidth: 0.20,    // 窄字写得更斜 deg
  leanByComplexity: 0.15,// 笔画多的字写得更斜 deg
  bottomSquash: 0.03,   // 字形下半略压扁
  topStretch: 0.02,     // 字形上半略舒展
  complexShrink: 0.03,  // 笔画多的字整体略小
  pressureCurve: 0.03,  // 笔画中段压力非线性加深 mm
  pressureNoise: 0.008, // 笔压高频噪声 mm
  speedNoise: 0.03,     // 速度高频微抖比例
  accelRamp: 0.15,      // 起笔加速段长度倍率
  decelRamp: 0.20,      // 收笔减速段长度倍率
  cornerDip: 0.015,     // 转角处笔压下沉 mm
  entryBlob: 0.03,      // 触纸瞬间的墨点加压 mm
  zSlew: 0.012,         // 笔压相邻点最大变化 mm（Z 轴响应限速）
  feedFloor: 500,       // 速度下限 mm/min
  feedSlew: 0.25,       // 相邻点速度最大变化比例
  pageTilt: 0.05,       // 每页轻微倾斜 deg
  pageScaleVar: 0.001,  // 每页缩放差异
  pageDriftX: 0.08,     // 每页横向偏移 mm
  pageDriftY: 0.08,     // 每页纵向偏移 mm
  paperCurl: 0.10,      // 纸张卷曲：越靠下横向偏移越大 mm
  paperWave: 0.1,       // 纸面沿 X 的波纹起伏 mm
  foldBump: 0.02,       // 纸张折痕处笔压微跳 mm
  pageMarginDrift: 0.2, // 页边留白逐页漂移 mm
  pageSpeedShift: 0.02, // 每页书写速度差异
  pageInkReset: 0.02,   // 换页后第一笔墨色恢复 mm
  charFirstSlow: 0.05,  // 每字第一笔起笔更慢
  charLastSlow: 0.04,   // 每字末笔收笔更慢
  charSizeTrend: 0.008, // 行内字从大到小的趋势
  gapTrend: 0.015,      // 行内字距逐渐变化的趋势（em）
  strokeCountSize: 0.006,// 笔画多的字略高
  punctRepel: 0.04,     // 标点之后的字略微拉开（em）
  rotateByPos: 0.10,    // 行内越靠右的字略旋转 deg
  refillEvery: 12,      // 每隔多少笔补一次墨（0=关闭）
  refillAmount: 0.02,   // 补墨时的额外下压 mm
  lineMidSlow: 0.03,    // 行中段换气减速比例
  inkStartBias: 0.015,  // 每字第一笔墨浓 mm
  inkEndBias: 0.01,     // 每字末笔墨淡 mm
  inkPulse: 0.01,       // 整篇墨量周期脉动 mm
  dryPatch: 0.008,      // 干笔区墨浅 mm
  wearTrend: 0.012,     // 笔尖磨损随整篇渐增 mm
  pressureWander: 0.006,// 笔压慢速漂移 mm
  zByX: 0.008,          // 纸面左侧略重、右侧略轻 mm
  inkBleed: 0.006,      // 墨渗：笔画两端略微延长（字格比例）
  thinAtEnd: 0.01,      // 整篇末尾墨色渐淡 mm
  zBySpeed: 0.01,       // 行笔越快墨色越淡 mm
  latinTrack: 0.03,     // 拉丁字母额外字距（em）
  latinRotate: 0.4,     // 拉丁字母基础倾斜 deg
  latinScale: 0.012,    // 拉丁字母整体大小偏置
  digitMono: 0.20,      // 数字等宽推进程度：0=按字形宽度，1=等宽
  digitLift: 0.04,      // 数字基线略上移（字格比例）
  upperScale: 0.02,     // 大写字母略大
  lowerStretch: 0.02,   // 小写字母纵向略拉伸
  latinWordTight: 0.03, // 单词内字母略微收紧（em）
  latinEntrySlow: 0.06, // 拉丁字符起笔更慢
  latinExitSlow: 0.05,  // 拉丁字符收笔更慢
  docSpeedTrend: 0.04,  // 整篇越写越快（负值=越写越慢）
  docPressureTrend: 0.008,// 整篇笔压趋势（正=越写越重）
  docTiltTrend: 0.06,   // 整篇倾斜渐增 deg
  docScaleTrend: 0.004, // 整篇字号趋势（正=渐大）
  docCenterDrift: 0.15, // 整篇重心横向漂移 mm
  docJitterTrend: 0.05, // 整篇抖动幅度趋势
  firstLineSlow: 0.06,  // 首行整体更慢
  lastLineSlow: 0.08,   // 结尾几个字整体更慢
  docStartTight: 0.02,  // 开篇字距略紧（em）
  docEndTight: 0.02,    // 结尾字距略紧（em）
  punctPress: 0.02,     // 标点额外笔压 mm
  punctLift: 0.05,      // 标点整体略上移（字格比例）
  punctRotate: 1.5,     // 标点旋转随机 deg
  punctSway: 0.05,      // 标点位置额外抖动（字格比例）
  colonSpace: 0.05,     // 冒号/分号两点间距随机
  commaCurl: 0.08,      // 逗号/顿号尾端卷曲量
  quoteLean: 1.2,       // 引号倾斜随机 deg
  ellipsisJitter: 0.06, // 省略号点距抖动（字格比例）
  bracketScale: 0.03,   // 括号大小随机
  punctEntrySlow: 0.05, // 标点书写速度略慢
  zLag: 0.15,           // 笔压变化滞后比例：0=立即到位
  motorRipple: 0.02,    // 步进电机纹波引起的速度微变
  backlash: 0.01,       // 皮带回差：换向时起点微偏 mm
  penFlex: 0.015,       // 笔杆弹性：转角处轨迹略滞后 mm
  jerkLimit: 0.20,      // 拐角速度上限压制比例
  feedQuantize: 25,     // 速度取整步长 mm/min
  coordQuantize: 0.005, // 坐标量化步长 mm
  curveSmooth: 0.15,    // 轨迹三点平滑强度
  liftQuantize: 0.005,  // 抬笔高度量化步长 mm
  pointMerge: 0.022,    // 合并过密点距离阈值 mm
  // ---- 第四轮新增的 100 项细节（行段 / 字形 / 运笔 / 纸张 / 节奏 / 墨色 / 拉丁 / 趋势 / 标点 / 机械） ----
  paraTailSlow: 0.04,   // 段末最后几个字放慢比例
  paraFirstBig: 0.012,  // 段落首字略大比例
  linePitchVar: 0.03,   // 行距逐行额外随机系数
  baselineWaveRate: 0.04,// 行内基线波频率倍率
  lineRightLoose: 0.05, // 每行右边界随机放宽（字格比例）
  lineLeftTuck: 0.03,   // 每行左边界随机收进（字格比例）
  hangDrop: 0.05,       // 悬挂标点略下沉（字格比例）
  newlineIndent: 0.08,  // 换行后首字的额外缩进 mm
  lineFeedWave: 0.03,   // 行内按位置的速度慢波
  lineEndLift: 0.10,    // 行末抬笔额外高度 mm
  leftPartScale: 0.006, // 左侧部件略微缩小
  topPartScale: 0.006,  // 上部部件略微缩小
  innerGapX: 0.006,     // 字内横向空隙推移（字格比例）
  innerGapY: 0.004,     // 字内纵向空隙推移（字格比例）
  glyphWide: 0.010,     // 字形整体横向放宽
  glyphTall: 0.008,     // 字形整体纵向拉高
  strokeBowBias: 0.006, // 笔画弯曲方向偏置（字格比例）
  strokeRiseVar: 0.02,  // 横画上扬幅度随机
  hookSide: 0.006,      // 收笔回勾的侧向偏移（字格比例）
  dotPressVar: 0.10,    // 点画笔压随机
  pressRamp: 0.02,      // 压力渐变段额外长度倍率
  entryDip: 0.010,      // 起笔先轻后重 mm
  exitRise: 0.010,      // 离开纸面前压力微升 mm
  midSlow: 0.012,       // 笔画中段微减速
  shortRush: 0.08,      // 短笔画整体提速比例
  cornerFeedVar: 0.06,  // 转角处速度随机
  curveFeedNoise: 0.02, // 曲率减速的噪声
  strokeFeedTrend: 0.03,// 整篇笔画速度趋势
  travelJitter: 0.06,   // 空走速度随机
  zStepMax: 0.004,      // 相邻点 Z 最大步长 mm（0=关闭）
  pageSkew: 0.05,       // 每页横向剪切 deg
  pageWaveY: 0.10,      // 每页纵向波纹 mm
  edgeTaper: 0.02,      // 靠近页边时的笔压衰减 mm
  sheetScale: 0.002,    // 整张纸缩放差异
  sheetRot: 0.04,       // 整张纸放置角度 deg
  paperSag: 0.20,       // 纸张中部下垂 mm
  foldWaveX: 0.06,      // 折痕附近的横向波动 mm
  pageShiftWave: 0.10,  // 每页位移的正弦分量 mm
  paperGrain: 0.010,    // 纸纹引起的坐标微抖 mm
  pageScaleY: 0.002,    // 每页纵向缩放差异
  charPause: 0.03,      // 每字末笔的速度下沉
  charRush: 0.02,       // 每字首笔的速度上扬
  charWidthVar: 0.010,  // 单字宽度随机
  charHeightVar: 0.010, // 单字高度随机
  charSpacingWave: 0.02,// 字距的周期波动（em）
  wordGapVar: 0.04,     // 单词间空格宽度额外变化
  wordTrackWave: 0.015, // 长单词内部字距渐变
  sentenceGap: 0.05,    // 句号/问号/感叹号后的留白（em）
  clauseGap: 0.03,      // 逗号/顿号/分号后的留白（em）
  charLeanVar: 0.10,    // 单字倾斜的额外随机 deg
  inkWaveX: 0.010,      // 沿横向的墨色慢波 mm
  inkWaveY: 0.010,      // 沿纵向的墨色慢波 mm
  inkPageStart: 0.010,  // 每页起始几笔墨色略浓 mm
  inkPageEnd: 0.008,    // 每页末尾几笔墨色略淡 mm
  inkBloom: 0.012,      // 触纸后墨色扩散范围 mm
  inkThinFast: 0.012,   // 整笔偏快时墨色略淡 mm
  inkDarkSlow: 0.008,   // 整笔偏慢时墨色略浓 mm
  inkEndPool: 0.012,    // 收笔端积墨 mm
  inkStrokeLen: 0.008,  // 长笔画的墨色衰减 mm
  inkTrendWave: 0.010,  // 整篇墨色的正弦波动 mm
  latinAscender: 0.03,  // 上伸字母（b d f h k l t）额外高度
  latinDescender: 0.03, // 下伸字母（g j p q y）额外深度
  latinItalic: 0.2,     // 拉丁字母额外斜度随机 deg
  latinCapLift: 0.02,   // 大写字母略微上移（字格比例）
  latinXHeight: 0.02,   // 小写字母高度偏置
  digitWidthVar: 0.02,  // 数字宽度随机
  digitRot: 0.3,        // 数字额外旋转 deg
  digitBaseline: 0.02,  // 数字基线随机（字格比例）
  latinKernTight: 0.02, // 常见字母对之间的紧排（em）
  latinLineEnd: 0.02,   // 英文行末收紧（em）
  docPitchWave: 0.02,   // 行距的长周期波动
  docIndentWave: 0.10,  // 行首长周期左右漂移 mm
  docRightWave: 0.10,   // 行右边界长周期波动 mm
  docSpeedWave: 0.03,   // 整篇速度的正弦波动
  docPressWave: 0.006,  // 整篇笔压的正弦波动 mm
  docRotWave: 0.05,     // 整篇倾斜的正弦波动 deg
  docMarginTrend: 0.10, // 上下页边随页序的趋势 mm
  docGapWave: 0.010,    // 整篇字距的缓慢波动（em）
  docEndRush: 0.04,     // 结尾加快比例（与末行放慢相反）
  docScaleWave: 0.002,  // 整篇字号的正弦波动
  punctTiltBase: 0.5,   // 标点基础倾斜 deg
  punctTail: 0.04,      // 标点收尾沿笔势延长（字格比例）
  punctInkVar: 0.010,   // 标点墨色随机 mm
  punctGapBefore: 0.03, // 标点前的额外留白（em）
  quoteInner: 0.03,     // 引号内侧收紧（em）
  bracketInner: 0.03,   // 括号内侧收紧（em）
  dashExtend: 0.10,     // 破折号/连字符延长（字格比例）
  ellipsisRot: 1.0,     // 省略号整体旋转 deg
  punctScaleTrend: 0.02,// 标点大小随行内位置变化
  punctFeedVar: 0.03,   // 标点速度随机
  feedAccel: 0.10,      // 进给沿弧长的 S 曲线平滑
  axisBacklashY: 0.008, // Y 向回差 mm
  dirPressureY: 0.006,  // 换向后的笔压补偿 mm
  travelMin: 1.0,       // 空走最短距离阈值 mm
  penUpFast: 1.0,       // 抬笔速度倍率
  zLandingSlow: 0.5,    // 落笔慢速段长度倍率
  coordSnap: 0.01,      // 笔画端点坐标吸附步长 mm
  endpointMerge: 0.03,  // 相邻笔画端点吸附阈值 mm
  speedJitterLow: 0.02, // 低速段的额外速度抖动
  zCurve: 0.010,        // Z 输出二次曲线修正 mm
  // ---- 第五批 100 项：短笔标点 / 中文结构 / 中文节奏 / 拉丁数字 / 行段分页 ----
  shortFilterEase: 0.72,// 短笔过滤阈值放宽比例，避免点画被整笔删掉
  shortThinEase: 0.65,  // 短笔抽稀阈值缩减比例，保留原始轨迹细节
  shortSmoothGuard: 0.78,// 短笔平滑保护强度
  shortMergeGuard: 0.80,// 短笔过密点合并保护强度
  shortQuantGuard: 0.68,// 短笔坐标量化保护强度
  shortOpacityFloor: 0.90,// 短笔预览最低不透明度
  punctMinLen: 0.10,    // 标点笔画最小保留长度 mm
  dotRadiusGuard: 0.12, // 圆点最小半径 mm，防止小数点消失
  crossbarMinLen: 0.08, // t/f 短横最小保留长度 mm
  punctJitterGuard: 0.62,// 标点位置与旋转扰动收敛比例
  cjkDensityGuard: 0.62,// 中文高密度笔画形变收敛比例
  cjkCrossGuard: 0.68,  // 中文交叉区域独立扰动收敛比例
  cjkEnclosureGuard: 0.72,// 包围结构内部笔画保护强度
  cjkMainStrokeGuard: 0.65,// 中文主笔轨迹保护强度
  cjkRepeatGuard: 0.55, // 重复中文字额外形变收敛比例
  cjkInnerGuard: 0.58,  // 字内非外轮廓笔画保护强度
  cjkSymmetricGuard: 0.60,// 对称中文字独立倾斜收敛比例
  cjkVerticalGuard: 0.52,// 复杂字上下伸缩收敛比例
  cjkNarrowGuard: 0.50, // 窄中文字倾斜与剪切保护强度
  cjkGroupAnchor: 0.70, // 中文保留行内慢波、收敛独立随机量的强度
  cjkStrokeFlow: 0.08,  // 同字跨笔速度的连续正弦节奏
  cjkComplexPace: 0.10, // 复杂中文字整体放慢比例
  cjkInnerSpacing: 0.008,// 字内笔画按原结构向外舒展量
  cjkRepeatPace: 0.06,  // 重复中文字书写放慢比例
  cjkNeighborEase: 0.12,// 相邻中文字速度最大突变比例
  cjkExitSettle: 0.07,  // 末笔按长度额外收稳比例
  cjkShortStrokePace: 0.08,// 中文字内短笔放慢比例
  cjkMainStrokePace: 0.04,// 中文主笔平稳减速比例
  cjkCharGapFlow: 0.008,// 中文字距随字序和复杂度慢变化
  cjkLineRhythm: 0.035, // 中文行内按字序的速度节奏
  latinInkGap: 0.035,   // 拉丁实际墨迹之间的最小净间距 em
  latinWordStartPace: 0.06,// 英文词首起笔放慢比例
  digitRunPace: 0.035,  // 连续数字书写节奏放慢比例
  decimalPointGuard: 0.75,// 小数点半径与方向扰动收敛比例
  ascenderClear: 0.60,  // 拉丁上伸超高收敛比例
  descenderClear: 0.58, // 拉丁下伸超深收敛比例
  cjkLatinBaseline: 0.65,// 中英相邻时拉丁基线向中文对齐强度
  digitRunGap: 0.025,   // 连续数字实际墨迹最小附加净间距 em
  latinTFBarGuard: 0.80,// t/f 短横形变与手抖保护强度
  mixedScriptGap: 0.025,// 中英实际墨迹之间的附加净间距 em
  wordWrapPad: 0.12,    // 整词折行预留的右侧安全宽度 mm
  shortLastLinePull: 0.22,// 段末两个字的短行回收容差 em
  orphanLineGuard: 0.35,// 段末单行跨页时允许回收的页面余量 em
  pageHeadPace: 0.05,   // 每页首行书写放慢比例
  pageEndPace: 0.05,    // 每页末行书写放慢比例
  pageTopClear: 0.08,   // 页首上伸笔画附加净空 em
  pageBottomClear: 0.10,// 页末下伸笔画附加净空 em
  lineCollisionGuard: 0.70,// 下一行上伸与上一行下伸碰撞修正强度
  paraShortLineIndent: 0.04,// 段末短行自然右移量 em
  lineEndInkGuard: 0.80,// 拉丁行末实际墨迹越界回收强度
  // ---- 第五批 100 项：起收笔 / 转折轨迹 / 速度压力 / SVG 墨迹 / 机械坐标 ----
  entryTangentGuard: 0.78,// 平滑时保护起笔切线
  exitTangentGuard: 0.78,// 平滑时保护收笔切线
  shortEntryCap: 0.18,  // 短笔起笔延伸占原笔长上限
  shortExitCap: 0.18,   // 短笔收笔延伸占原笔长上限
  entryPressShortGuard: 0.65,// 短笔起笔顿压收敛比例
  exitLiftShortGuard: 0.68,// 短笔收笔渐提收敛比例
  hookLengthCap: 0.16,  // 回勾长度占原笔长上限
  overshootLengthCap: 0.12,// 过冲长度占原笔长上限
  exitFlareShortGuard: 0.75,// 短笔收笔加速出锋收敛比例
  endpointJitterShortGuard: 0.70,// 短笔起落点抖动收敛比例
  cornerSmoothGuard: 0.78,// 急弯处平滑保护强度
  cornerMergeGuard: 0.80,// 急弯角点抽稀保护强度
  extremePointGuard: 0.75,// 局部横纵极值点保护强度
  quantReverseGuard: 0.85,// 量化导致轨迹急折或反向时恢复原点的强度
  zeroSegmentGuard: 1,  // 删除量化后的零长微段
  minSegmentLen: 0.002, // 轨迹收尾保留的最小段长 mm
  loopClosureGuard: 0.12,// 首尾接近的回转笔画闭合阈值 mm
  cuspGuard: 0.82,      // 尖角与回折点的额外平滑保护
  selfCrossGuard: 0.75, // 自交笔画平滑与抽稀收敛比例
  shortPointFloor: 3,   // 短曲线至少保留的轨迹点数
  shortRushLimit: 0.10, // 短笔冲刺提速比例上限
  cjkFeedSlew: 0.16,    // 同字相邻笔画基础速度最大变化比例
  landingZSteps: 2,     // 落笔 Z 过渡段数
  liftZSteps: 1,        // 收笔抬笔 Z 过渡段数（1 段＝一次抬到位，少一次加减速循环）
  zLagShortGuard: 0.62, // 短笔压力滞后收敛比例
  pressureSpeedShortGuard: 0.60,// 短笔速度压力耦合收敛比例
  feedSlewShortGuard: 0.45,// 短笔相邻点速度突变收敛比例
  endZStepGuard: 0.55,  // 首末端 Z 步长额外限制比例
  dotPressureCeiling: 0.12,// 点画相对基础压力的最大加压 mm
  zLagFeedAdapt: 0.45,  // 高速时降低压力滞后的比例
  inkPressureWidth: 0.90,// 预览笔压对线宽的响应系数
  inkSpeedWidth: 0.12,  // 预览速度对线宽的响应系数
  inkPressureOpacity: 0.20,// 预览笔压对浓淡的响应系数
  inkSpeedOpacity: 0.035,// 预览速度对浓淡的响应系数
  inkShortWidth: 0.30,  // 短笔预览最小线宽 mm
  inkLongSegments: 3,   // 长笔预览最多分段数
  inkEndTaper: 0.14,    // 长笔分段起收笔线宽渐变量
  inkWidthFloor: 0.76,  // 预览动态线宽下限倍率
  inkWidthCeiling: 1.28,// 预览动态线宽上限倍率
  inkSafePadding: 0.20, // SVG 墨迹附加安全留白 mm
  travelArcLimit: 0.30, // 空走弧线横向偏移上限 mm
  travelArcShortGuard: 0.70,// 短距离空走弧线收敛比例
  repeatXYGuard: 1,     // 删除连续重复 XY 指令
  endpointCharGuard: 1, // 禁止跨字端点吸附
  pageTransformLimit: 6,// 分页组合变换单点位移上限 mm
  coordSafeMargin: 4,   // 坐标越出纸面后的允许安全余量 mm
  finiteCoordGuard: 1,  // 非有限坐标修复开关
  machinePointEps: 0.001,// 组合变换后重复坐标清理阈值 mm
  travelBoundaryGuard: 0.90,// 空走弧线中点纸面边界约束强度
  penUpCeiling: 1.5,    // 动态抬笔相对基准的最大高度 mm
  plan: null,           // AI 逐行书写计划 { lines:[{pitch,scale,jitter,speed}] }
};

const PROFILES = {
  neat: {
    size: 6.0, lineSpacing: 1.85, lineJitter: 0.03, lineDrift: 0.005,
    indentJitter: 0.12, indentDrift: 0.03, edgeJitter: 1.2, pageMarginJitter: 2.2,
    track: 0.10, trackJitter: 0.045,

    trackWander: 0.045,
    charScale: 0.015, charRotate: 0.7, charShear: 0.4, charX: 0.04, charY: 0.07,
    glyphWarp: 0.050, strokeShift: 0.070,
    lineRotate: 0.15, lineRotateDrift: 0.05, scaleDrift: 0.004,
    baselineWave: 0.07, wobble: 0.010, pointJitter: 0.004,
    speed: 2800, speedJitter: 0.06, zJitter: 0.05,
    groupCohesion: 0.72, entryEase: 0.66, exitEase: 0.86, easeLen: 0.8, zDrift: 0.012,
    cornerSlow: 0.16, dirPressure: 0.008,
    entryTaper: 0.09, liftTaper: 0.11, speedWave: 0.035, lengthSpeed: 0.05, lineSpeedJitter: 0.03,
    entryPress: 0.03, pressureSpeed: 0.05, curvePressure: 0.01, exitFlare: 0.05,
    strokeRise: 0.006, strokeBow: 0.004, strokeExtend: 0.003,
    penUpJitter: 0.15, travelArc: 0.08, lineStartSlow: 0.06, lineEndSlow: 0.09,
    paraGap: 0.50, pageReset: 0.40, docRotate: 0.03, docDrift: 0.30,
    repeatShrink: 0.006, dotPress: 0.04, longStrokeLift: 0.003,
    endTrackTight: 0.015, lineStartScale: 0.008,
    paraIndentJitter: 0.06, hangTight: 0.30, headPunctScale: 0.06,
    cjkLatinGap: 0.045, cjkDigitGap: 0.025, pairTight: 0.045, punctTight: 0.03, lineStartLoose: 0.02,
    pageHeadGap: 0.06, pageLeftJitter: 0.4, lineSpeedWander: 0.02, paraSpeedRamp: 0.02,
    docWarp: 0.18, docSkew: 0.03, glyphTiltBase: 0.18, centerShift: 0.02, radicalShift: 0.007,
    archBias: 0.006, innerStrokeScale: 0.005, innerStrokeDrift: 0.012, strokeSpacingVar: 0.002,
    charZBreath: 0.012, glyphWarpDrift: 0.20, verticalTaper: 0.04, horizStop: 0.03, crossPress: 0.02,
    entryAngle: 0.008, hookBack: 0.007, overshoot: 0.007, digitScale: 0.03, latinFlatten: 0.015,
    punctScale: 0.02, cornerZJitter: 0.012, midAccel: 0.03, curvatureFeed: 0.06, strokeFeedWander: 0.025,
    lineBreathFeed: 0.02, liftByLength: 0.08, travelSlow: 0.25, wear: 0.02, inkFade: 0.015,
    lineStartPress: 0.015, lineEndPress: 0.015, dotSizeJitter: 0.10, dotTilt: 10, entryHold: 0.03,
    exitRelease: 0.08, baselineSag: 0.07, charRotateWave: 0.20,
    widowPull: 0.30, quoteCarry: 0.22, punctSqueeze: 0.25, punctGapAfter: 0.04, closeGapAfter: 0.03,
    digitTight: 0.02, numPctTight: 0.03, latinSpaceVar: 0.04, parenStretch: 0.04, latinLiftBase: 0.06,
    radicalGap: 0.005, topBottomGap: 0.004, rightPartScale: 0.004, strokeStartJitter: 0.018, strokeEndJitter: 0.018,
    leanByWidth: 0.12, leanByComplexity: 0.09, bottomSquash: 0.018, topStretch: 0.012, complexShrink: 0.02,
    pressureCurve: 0.018, pressureNoise: 0.004, speedNoise: 0.018, accelRamp: 0.10, decelRamp: 0.13,
    cornerDip: 0.009, entryBlob: 0.018, zSlew: 0.008, feedFloor: 560, feedSlew: 0.16,
    pageTilt: 0.03, pageScaleVar: 0.0006, pageDriftX: 0.04, pageDriftY: 0.04, paperCurl: 0.05, paperWave: 0.045,
    foldBump: 0.012, pageMarginDrift: 0.12, pageSpeedShift: 0.012, pageInkReset: 0.012,
    charFirstSlow: 0.03, charLastSlow: 0.025, charSizeTrend: 0.004, gapTrend: 0.008, strokeCountSize: 0.003,
    punctRepel: 0.025, rotateByPos: 0.05, refillEvery: 18, refillAmount: 0.012, lineMidSlow: 0.018,
    inkStartBias: 0.009, inkEndBias: 0.006, inkPulse: 0.006, dryPatch: 0.004, wearTrend: 0.007,
    pressureWander: 0.0035, zByX: 0.0045, inkBleed: 0.0035, thinAtEnd: 0.006, zBySpeed: 0.006,
    latinTrack: 0.02, latinRotate: 0.25, latinScale: 0.008, digitMono: 0.25, digitLift: 0.025,
    upperScale: 0.015, lowerStretch: 0.015, latinWordTight: 0.02, latinEntrySlow: 0.04, latinExitSlow: 0.035,
    docSpeedTrend: 0.02, docPressureTrend: 0.004, docTiltTrend: 0.03, docScaleTrend: 0.002, docCenterDrift: 0.08,
    docJitterTrend: 0.03, firstLineSlow: 0.04, lastLineSlow: 0.05, docStartTight: 0.012, docEndTight: 0.012,
    punctPress: 0.012, punctLift: 0.03, punctRotate: 0.9, punctSway: 0.03, colonSpace: 0.03, commaCurl: 0.05,
    quoteLean: 0.7, ellipsisJitter: 0.035, bracketScale: 0.018, punctEntrySlow: 0.03,
    zLag: 0.09, motorRipple: 0.012, backlash: 0.006, penFlex: 0.009, jerkLimit: 0.12, feedQuantize: 25,
    coordQuantize: 0.005, curveSmooth: 0.09, liftQuantize: 0.005, pointMerge: 0.021,
    // 第四轮：行段 / 字形 / 运笔 / 纸张 / 节奏 / 墨色 / 拉丁 / 趋势 / 标点 / 机械
    paraTailSlow: 0.025, paraFirstBig: 0.007, linePitchVar: 0.018, baselineWaveRate: 0.025,
    lineRightLoose: 0.03, lineLeftTuck: 0.018, hangDrop: 0.03, newlineIndent: 0.05, lineFeedWave: 0.018, lineEndLift: 0.06,
    leftPartScale: 0.0035, topPartScale: 0.0035, innerGapX: 0.0035, innerGapY: 0.0025, glyphWide: 0.006, glyphTall: 0.005,
    strokeBowBias: 0.0035, strokeRiseVar: 0.012, hookSide: 0.0035, dotPressVar: 0.06,
    pressRamp: 0.012, entryDip: 0.006, exitRise: 0.006, midSlow: 0.007, shortRush: 0.05, cornerFeedVar: 0.035,
    curveFeedNoise: 0.012, strokeFeedTrend: 0.018, travelJitter: 0.035, zStepMax: 0.0025,
    pageSkew: 0.03, pageWaveY: 0.06, edgeTaper: 0.012, sheetScale: 0.0012, sheetRot: 0.025, paperSag: 0.12,
    foldWaveX: 0.035, pageShiftWave: 0.06, paperGrain: 0.006, pageScaleY: 0.0012,
    charPause: 0.018, charRush: 0.012, charWidthVar: 0.006, charHeightVar: 0.006, charSpacingWave: 0.012,
    wordGapVar: 0.025, wordTrackWave: 0.009, sentenceGap: 0.03, clauseGap: 0.018, charLeanVar: 0.06,
    inkWaveX: 0.006, inkWaveY: 0.006, inkPageStart: 0.006, inkPageEnd: 0.005, inkBloom: 0.007,
    inkThinFast: 0.007, inkDarkSlow: 0.005, inkEndPool: 0.007, inkStrokeLen: 0.005, inkTrendWave: 0.006,
    latinAscender: 0.018, latinDescender: 0.018, latinItalic: 0.12, latinCapLift: 0.012, latinXHeight: 0.012,
    digitWidthVar: 0.012, digitRot: 0.18, digitBaseline: 0.012, latinKernTight: 0.012, latinLineEnd: 0.012,
    docPitchWave: 0.012, docIndentWave: 0.06, docRightWave: 0.06, docSpeedWave: 0.018, docPressWave: 0.0035,
    docRotWave: 0.03, docMarginTrend: 0.06, docGapWave: 0.006, docEndRush: 0.025, docScaleWave: 0.0012,
    punctTiltBase: 0.3, punctTail: 0.025, punctInkVar: 0.006, punctGapBefore: 0.018, quoteInner: 0.018,
    bracketInner: 0.018, dashExtend: 0.06, ellipsisRot: 0.6, punctScaleTrend: 0.012, punctFeedVar: 0.018,
    feedAccel: 0.06, axisBacklashY: 0.005, dirPressureY: 0.0035, travelMin: 1.0, penUpFast: 1.0,
    zLandingSlow: 0.35, coordSnap: 0.01, endpointMerge: 0.025, speedJitterLow: 0.012, zCurve: 0.006,
    // 第五批：端正风格进一步加强短笔、中文结构和坐标安全
    shortFilterEase: 0.84, shortThinEase: 0.78, shortSmoothGuard: 0.88, shortMergeGuard: 0.90, shortQuantGuard: 0.82,
    shortOpacityFloor: 0.95, punctMinLen: 0.06, dotRadiusGuard: 0.14, crossbarMinLen: 0.06, punctJitterGuard: 0.78,
    cjkDensityGuard: 0.78, cjkCrossGuard: 0.82, cjkEnclosureGuard: 0.84, cjkMainStrokeGuard: 0.82, cjkRepeatGuard: 0.72,
    cjkInnerGuard: 0.75, cjkSymmetricGuard: 0.78, cjkVerticalGuard: 0.70, cjkNarrowGuard: 0.72, cjkGroupAnchor: 0.82,
    entryTangentGuard: 0.88, exitTangentGuard: 0.88, endpointJitterShortGuard: 0.84, quantReverseGuard: 0.92,
    endpointCharGuard: 1, zeroSegmentGuard: 1, finiteCoordGuard: 1, travelBoundaryGuard: 1, coordSafeMargin: 3, pageTransformLimit: 5,
  },
  natural: {},
  casual: {
    size: 6.4, lineSpacing: 1.60, lineJitter: 0.15, lineDrift: 0.04,
    indentJitter: 0.9, indentDrift: 0.35, edgeJitter: 2.2, pageMarginJitter: 3.2,
    track: 0.02, trackJitter: 0.05,
    trackWander: 0.055,
    charScale: 0.085, charRotate: 4.0, charShear: 2.2, charX: 0.26, charY: 0.34,
    glyphWarp: 0.075, strokeShift: 0.130,
    lineRotate: 1.3, lineRotateDrift: 0.5, scaleDrift: 0.022,
    baselineWave: 0.45, wobble: 0.055, pointJitter: 0.018,
    speed: 3100, speedJitter: 0.22, zJitter: 0.22,
    groupCohesion: 0.55, entryEase: 0.52, exitEase: 0.76, easeLen: 1.0, zDrift: 0.038,
    cornerSlow: 0.30, dirPressure: 0.022,
    entryTaper: 0.20, liftTaper: 0.25, speedWave: 0.075, lengthSpeed: 0.08, lineSpeedJitter: 0.065,
    entryPress: 0.07, pressureSpeed: 0.12, curvePressure: 0.028, exitFlare: 0.14,
    strokeRise: 0.014, strokeBow: 0.011, strokeExtend: 0.007,
    penUpJitter: 0.32, travelArc: 0.20, lineStartSlow: 0.12, lineEndSlow: 0.17,
    paraGap: 0.60, pageReset: 0.60, docRotate: 0.11, docDrift: 0.65,
    repeatShrink: 0.018, dotPress: 0.08, longStrokeLift: 0.008,
    endTrackTight: 0.030, lineStartScale: 0.020,
    paraIndentJitter: 0.20, hangTight: 0.18, headPunctScale: 0.12,
    cjkLatinGap: 0.055, cjkDigitGap: 0.035, pairTight: 0.055, punctTight: 0.05, lineStartLoose: 0.04,
    pageHeadGap: 0.12, pageLeftJitter: 1.1, lineSpeedWander: 0.05, paraSpeedRamp: 0.05,
    docWarp: 0.45, docSkew: 0.08, glyphTiltBase: 0.30, centerShift: 0.04, radicalShift: 0.018,
    archBias: 0.013, innerStrokeScale: 0.010, innerStrokeDrift: 0.028, strokeSpacingVar: 0.006,
    charZBreath: 0.028, glyphWarpDrift: 0.36, verticalTaper: 0.08, horizStop: 0.05, crossPress: 0.04,
    entryAngle: 0.016, hookBack: 0.013, overshoot: 0.013, digitScale: 0.05, latinFlatten: 0.025,
    punctScale: 0.04, cornerZJitter: 0.026, midAccel: 0.06, curvatureFeed: 0.10, strokeFeedWander: 0.05,
    lineBreathFeed: 0.04, liftByLength: 0.16, travelSlow: 0.40, wear: 0.04, inkFade: 0.025,
    lineStartPress: 0.026, lineEndPress: 0.026, dotSizeJitter: 0.18, dotTilt: 18, entryHold: 0.07,
    exitRelease: 0.14, baselineSag: 0.16, charRotateWave: 0.50,
    widowPull: 0.20, quoteCarry: 0.18, punctSqueeze: 0.15, punctGapAfter: 0.08, closeGapAfter: 0.05,
    digitTight: 0.04, numPctTight: 0.05, latinSpaceVar: 0.08, parenStretch: 0.08, latinLiftBase: 0.10,
    radicalGap: 0.011, topBottomGap: 0.0085, rightPartScale: 0.0085, strokeStartJitter: 0.042, strokeEndJitter: 0.042,
    leanByWidth: 0.28, leanByComplexity: 0.21, bottomSquash: 0.042, topStretch: 0.028, complexShrink: 0.042,
    pressureCurve: 0.042, pressureNoise: 0.011, speedNoise: 0.042, accelRamp: 0.21, decelRamp: 0.28,
    cornerDip: 0.021, entryBlob: 0.042, zSlew: 0.016, feedFloor: 450, feedSlew: 0.34,
    pageTilt: 0.07, pageScaleVar: 0.0016, pageDriftX: 0.12, pageDriftY: 0.12, paperCurl: 0.15, paperWave: 0.11,
    foldBump: 0.028, pageMarginDrift: 0.28, pageSpeedShift: 0.028, pageInkReset: 0.028,
    charFirstSlow: 0.07, charLastSlow: 0.056, charSizeTrend: 0.011, gapTrend: 0.021, strokeCountSize: 0.0085,
    punctRepel: 0.056, rotateByPos: 0.14, refillEvery: 10, refillAmount: 0.028, lineMidSlow: 0.042,
    inkStartBias: 0.021, inkEndBias: 0.014, inkPulse: 0.014, dryPatch: 0.011, wearTrend: 0.017,
    pressureWander: 0.0085, zByX: 0.011, inkBleed: 0.0085, thinAtEnd: 0.014, zBySpeed: 0.014,
    latinTrack: 0.045, latinRotate: 0.6, latinScale: 0.02, digitMono: 0.15, digitLift: 0.056,
    upperScale: 0.03, lowerStretch: 0.03, latinWordTight: 0.042, latinEntrySlow: 0.085, latinExitSlow: 0.07,
    docSpeedTrend: 0.055, docPressureTrend: 0.011, docTiltTrend: 0.085, docScaleTrend: 0.0055, docCenterDrift: 0.21,
    docJitterTrend: 0.07, firstLineSlow: 0.085, lastLineSlow: 0.11, docStartTight: 0.028, docEndTight: 0.028,
    punctPress: 0.028, punctLift: 0.07, punctRotate: 2.1, punctSway: 0.07, colonSpace: 0.07, commaCurl: 0.11,
    quoteLean: 1.7, ellipsisJitter: 0.085, bracketScale: 0.042, punctEntrySlow: 0.07,
    zLag: 0.21, motorRipple: 0.028, backlash: 0.014, penFlex: 0.021, jerkLimit: 0.28, feedQuantize: 25,
    coordQuantize: 0.005, curveSmooth: 0.2, liftQuantize: 0.005, pointMerge: 0.026,
    // 第四轮：行段 / 字形 / 运笔 / 纸张 / 节奏 / 墨色 / 拉丁 / 趋势 / 标点 / 机械
    paraTailSlow: 0.055, paraFirstBig: 0.017, linePitchVar: 0.042, baselineWaveRate: 0.055,
    lineRightLoose: 0.07, lineLeftTuck: 0.042, hangDrop: 0.07, newlineIndent: 0.11, lineFeedWave: 0.042, lineEndLift: 0.14,
    leftPartScale: 0.0085, topPartScale: 0.0085, innerGapX: 0.0085, innerGapY: 0.0056, glyphWide: 0.014, glyphTall: 0.011,
    strokeBowBias: 0.0085, strokeRiseVar: 0.028, hookSide: 0.0085, dotPressVar: 0.14,
    pressRamp: 0.028, entryDip: 0.014, exitRise: 0.014, midSlow: 0.017, shortRush: 0.11, cornerFeedVar: 0.084,
    curveFeedNoise: 0.028, strokeFeedTrend: 0.042, travelJitter: 0.084, zStepMax: 0.0056,
    pageSkew: 0.07, pageWaveY: 0.14, edgeTaper: 0.028, sheetScale: 0.0028, sheetRot: 0.056, paperSag: 0.28,
    foldWaveX: 0.084, pageShiftWave: 0.14, paperGrain: 0.014, pageScaleY: 0.0028,
    charPause: 0.042, charRush: 0.028, charWidthVar: 0.014, charHeightVar: 0.014, charSpacingWave: 0.028,
    wordGapVar: 0.056, wordTrackWave: 0.021, sentenceGap: 0.07, clauseGap: 0.042, charLeanVar: 0.14,
    inkWaveX: 0.014, inkWaveY: 0.014, inkPageStart: 0.014, inkPageEnd: 0.011, inkBloom: 0.017,
    inkThinFast: 0.017, inkDarkSlow: 0.011, inkEndPool: 0.017, inkStrokeLen: 0.011, inkTrendWave: 0.014,
    latinAscender: 0.042, latinDescender: 0.042, latinItalic: 0.28, latinCapLift: 0.028, latinXHeight: 0.028,
    digitWidthVar: 0.028, digitRot: 0.42, digitBaseline: 0.028, latinKernTight: 0.028, latinLineEnd: 0.028,
    docPitchWave: 0.028, docIndentWave: 0.14, docRightWave: 0.14, docSpeedWave: 0.042, docPressWave: 0.0085,
    docRotWave: 0.07, docMarginTrend: 0.14, docGapWave: 0.014, docEndRush: 0.056, docScaleWave: 0.0028,
    punctTiltBase: 0.7, punctTail: 0.056, punctInkVar: 0.014, punctGapBefore: 0.042, quoteInner: 0.042,
    bracketInner: 0.042, dashExtend: 0.14, ellipsisRot: 1.4, punctScaleTrend: 0.028, punctFeedVar: 0.042,
    feedAccel: 0.14, axisBacklashY: 0.011, dirPressureY: 0.0085, travelMin: 1.0, penUpFast: 1.0,
    zLandingSlow: 0.7, coordSnap: 0.01, endpointMerge: 0.035, speedJitterLow: 0.028, zCurve: 0.014,
    // 第五批：只放宽节奏，短笔、结构和坐标保护不降级
    cjkStrokeFlow: 0.12, cjkComplexPace: 0.12, cjkRepeatPace: 0.09, cjkLineRhythm: 0.055,
    latinWordStartPace: 0.09, digitRunPace: 0.05, pageHeadPace: 0.07, pageEndPace: 0.07,
    shortFilterEase: 0.72, shortThinEase: 0.65, shortSmoothGuard: 0.78, shortMergeGuard: 0.80, shortQuantGuard: 0.68,
    shortOpacityFloor: 0.90, punctJitterGuard: 0.62, latinTFBarGuard: 0.80, endpointJitterShortGuard: 0.70,
    endpointCharGuard: 1, zeroSegmentGuard: 1, finiteCoordGuard: 1, travelBoundaryGuard: 0.90, coordSafeMargin: 4,
  },
  messy: {
    size: 6.8, lineSpacing: 1.50, lineJitter: 0.24, lineDrift: 0.07,
    indentJitter: 1.5, indentDrift: 0.6, edgeJitter: 3.5, pageMarginJitter: 4.5,
    track: -0.02, trackJitter: 0.09,
    trackWander: 0.08,
    charScale: 0.14, charRotate: 6.5, charShear: 3.6, charX: 0.42, charY: 0.55,
    glyphWarp: 0.090, strokeShift: 0.180,
    lineRotate: 2.2, lineRotateDrift: 0.9, scaleDrift: 0.035,
    baselineWave: 0.75, wobble: 0.09, pointJitter: 0.03,
    speed: 3400, speedJitter: 0.3, zJitter: 0.35,
    groupCohesion: 0.46, entryEase: 0.48, exitEase: 0.72, easeLen: 1.1, zDrift: 0.052,
    cornerSlow: 0.34, dirPressure: 0.028,
    entryTaper: 0.24, liftTaper: 0.30, speedWave: 0.09, lengthSpeed: 0.09, lineSpeedJitter: 0.08,
    entryPress: 0.09, pressureSpeed: 0.16, curvePressure: 0.040, exitFlare: 0.18,
    strokeRise: 0.018, strokeBow: 0.015, strokeExtend: 0.010,
    penUpJitter: 0.45, travelArc: 0.28, lineStartSlow: 0.16, lineEndSlow: 0.22,
    paraGap: 0.70, pageReset: 0.75, docRotate: 0.16, docDrift: 0.90,
    repeatShrink: 0.026, dotPress: 0.11, longStrokeLift: 0.011,
    endTrackTight: 0.040, lineStartScale: 0.030,
    paraIndentJitter: 0.32, hangTight: 0.10, headPunctScale: 0.18,
    cjkLatinGap: 0.065, cjkDigitGap: 0.045, pairTight: 0.065, punctTight: 0.07, lineStartLoose: 0.06,
    pageHeadGap: 0.18, pageLeftJitter: 1.6, lineSpeedWander: 0.07, paraSpeedRamp: 0.07,
    docWarp: 0.65, docSkew: 0.12, glyphTiltBase: 0.38, centerShift: 0.06, radicalShift: 0.026,
    archBias: 0.018, innerStrokeScale: 0.014, innerStrokeDrift: 0.04, strokeSpacingVar: 0.009,
    charZBreath: 0.04, glyphWarpDrift: 0.45, verticalTaper: 0.11, horizStop: 0.07, crossPress: 0.06,
    entryAngle: 0.022, hookBack: 0.018, overshoot: 0.018, digitScale: 0.07, latinFlatten: 0.035,
    punctScale: 0.06, cornerZJitter: 0.038, midAccel: 0.08, curvatureFeed: 0.14, strokeFeedWander: 0.07,
    lineBreathFeed: 0.055, liftByLength: 0.22, travelSlow: 0.55, wear: 0.06, inkFade: 0.04,
    lineStartPress: 0.036, lineEndPress: 0.036, dotSizeJitter: 0.24, dotTilt: 26, entryHold: 0.10,
    exitRelease: 0.18, baselineSag: 0.24, charRotateWave: 0.75,
    widowPull: 0.12, quoteCarry: 0.12, punctSqueeze: 0.08, punctGapAfter: 0.12, closeGapAfter: 0.08,
    digitTight: 0.06, numPctTight: 0.07, latinSpaceVar: 0.12, parenStretch: 0.12, latinLiftBase: 0.15,
    radicalGap: 0.016, topBottomGap: 0.012, rightPartScale: 0.012, strokeStartJitter: 0.06, strokeEndJitter: 0.06,
    leanByWidth: 0.40, leanByComplexity: 0.30, bottomSquash: 0.06, topStretch: 0.04, complexShrink: 0.06,
    pressureCurve: 0.06, pressureNoise: 0.016, speedNoise: 0.06, accelRamp: 0.30, decelRamp: 0.40,
    cornerDip: 0.03, entryBlob: 0.06, zSlew: 0.02, feedFloor: 400, feedSlew: 0.48,
    pageTilt: 0.10, pageScaleVar: 0.0025, pageDriftX: 0.18, pageDriftY: 0.18, paperCurl: 0.20, paperWave: 0.16,
    foldBump: 0.04, pageMarginDrift: 0.40, pageSpeedShift: 0.04, pageInkReset: 0.04,
    charFirstSlow: 0.10, charLastSlow: 0.08, charSizeTrend: 0.016, gapTrend: 0.03, strokeCountSize: 0.012,
    punctRepel: 0.08, rotateByPos: 0.20, refillEvery: 8, refillAmount: 0.04, lineMidSlow: 0.06,
    inkStartBias: 0.03, inkEndBias: 0.02, inkPulse: 0.02, dryPatch: 0.016, wearTrend: 0.024,
    pressureWander: 0.012, zByX: 0.016, inkBleed: 0.012, thinAtEnd: 0.02, zBySpeed: 0.02,
    latinTrack: 0.07, latinRotate: 0.9, latinScale: 0.03, digitMono: 0.10, digitLift: 0.08,
    upperScale: 0.045, lowerStretch: 0.045, latinWordTight: 0.06, latinEntrySlow: 0.12, latinExitSlow: 0.10,
    docSpeedTrend: 0.075, docPressureTrend: 0.016, docTiltTrend: 0.12, docScaleTrend: 0.008, docCenterDrift: 0.30,
    docJitterTrend: 0.10, firstLineSlow: 0.12, lastLineSlow: 0.15, docStartTight: 0.04, docEndTight: 0.04,
    punctPress: 0.04, punctLift: 0.10, punctRotate: 3.0, punctSway: 0.10, colonSpace: 0.10, commaCurl: 0.16,
    quoteLean: 2.4, ellipsisJitter: 0.12, bracketScale: 0.06, punctEntrySlow: 0.10,
    zLag: 0.30, motorRipple: 0.04, backlash: 0.02, penFlex: 0.03, jerkLimit: 0.40, feedQuantize: 50,
    coordQuantize: 0.005, curveSmooth: 0.30, liftQuantize: 0.008, pointMerge: 0.032,
    // 第四轮：行段 / 字形 / 运笔 / 纸张 / 节奏 / 墨色 / 拉丁 / 趋势 / 标点 / 机械
    paraTailSlow: 0.075, paraFirstBig: 0.023, linePitchVar: 0.057, baselineWaveRate: 0.075,
    lineRightLoose: 0.095, lineLeftTuck: 0.057, hangDrop: 0.095, newlineIndent: 0.15, lineFeedWave: 0.057, lineEndLift: 0.19,
    leftPartScale: 0.0115, topPartScale: 0.0115, innerGapX: 0.0115, innerGapY: 0.0076, glyphWide: 0.019, glyphTall: 0.015,
    strokeBowBias: 0.0115, strokeRiseVar: 0.038, hookSide: 0.0115, dotPressVar: 0.19,
    pressRamp: 0.038, entryDip: 0.019, exitRise: 0.019, midSlow: 0.023, shortRush: 0.15, cornerFeedVar: 0.114,
    curveFeedNoise: 0.038, strokeFeedTrend: 0.057, travelJitter: 0.114, zStepMax: 0.0076,
    pageSkew: 0.095, pageWaveY: 0.19, edgeTaper: 0.038, sheetScale: 0.0038, sheetRot: 0.076, paperSag: 0.38,
    foldWaveX: 0.114, pageShiftWave: 0.19, paperGrain: 0.019, pageScaleY: 0.0038,
    charPause: 0.057, charRush: 0.038, charWidthVar: 0.019, charHeightVar: 0.019, charSpacingWave: 0.038,
    wordGapVar: 0.076, wordTrackWave: 0.0285, sentenceGap: 0.095, clauseGap: 0.057, charLeanVar: 0.19,
    inkWaveX: 0.019, inkWaveY: 0.019, inkPageStart: 0.019, inkPageEnd: 0.015, inkBloom: 0.023,
    inkThinFast: 0.023, inkDarkSlow: 0.015, inkEndPool: 0.023, inkStrokeLen: 0.015, inkTrendWave: 0.019,
    latinAscender: 0.057, latinDescender: 0.057, latinItalic: 0.38, latinCapLift: 0.038, latinXHeight: 0.038,
    digitWidthVar: 0.038, digitRot: 0.57, digitBaseline: 0.038, latinKernTight: 0.038, latinLineEnd: 0.038,
    docPitchWave: 0.038, docIndentWave: 0.19, docRightWave: 0.19, docSpeedWave: 0.057, docPressWave: 0.0115,
    docRotWave: 0.095, docMarginTrend: 0.19, docGapWave: 0.019, docEndRush: 0.076, docScaleWave: 0.0038,
    punctTiltBase: 0.95, punctTail: 0.076, punctInkVar: 0.019, punctGapBefore: 0.057, quoteInner: 0.057,
    bracketInner: 0.057, dashExtend: 0.19, ellipsisRot: 1.9, punctScaleTrend: 0.038, punctFeedVar: 0.057,
    feedAccel: 0.19, axisBacklashY: 0.015, dirPressureY: 0.0115, travelMin: 1.0, penUpFast: 1.0,
    zLandingSlow: 0.95, coordSnap: 0.01, endpointMerge: 0.045, speedJitterLow: 0.038, zCurve: 0.019,
    // 第五批：潦草只体现在运笔节奏，不牺牲短笔辨识与机械安全
    cjkStrokeFlow: 0.16, cjkComplexPace: 0.14, cjkRepeatPace: 0.12, cjkLineRhythm: 0.075,
    latinWordStartPace: 0.12, digitRunPace: 0.065, pageHeadPace: 0.09, pageEndPace: 0.09,
    shortFilterEase: 0.72, shortThinEase: 0.65, shortSmoothGuard: 0.78, shortMergeGuard: 0.80, shortQuantGuard: 0.68,
    shortOpacityFloor: 0.90, punctJitterGuard: 0.62, latinTFBarGuard: 0.80, endpointJitterShortGuard: 0.70,
    endpointCharGuard: 1, zeroSegmentGuard: 1, finiteCoordGuard: 1, travelBoundaryGuard: 0.90, coordSafeMargin: 4,
  },
};

function resolveStyle(spec) {
  if (!spec || spec === 'natural' || PROFILES[spec]) {
    return { ...BASE_STYLE, ...(PROFILES[spec || 'natural'] || {}) };
  }
  const abs = path.resolve(spec);
  if (!fs.existsSync(abs)) throw new Error(`未知风格: ${spec}（可选 neat/natural/casual/messy 或 JSON 文件）`);
  let custom;
  try {
    custom = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`风格 JSON 解析失败: ${e.message}`);
  }
  const unknown = Object.keys(custom).filter((k) => !(k in BASE_STYLE));
  if (unknown.length) console.warn(`[warn] 风格 JSON 中未知参数（已忽略）: ${unknown.join(', ')}`);
  return { ...BASE_STYLE, ...PROFILES.natural, ...custom };
}

/* ==================================================================== */
/* 4. 排版：把文字排成一条条纸面折线（mm）                              */
/* ==================================================================== */

/*
  中文标点（字格单位，0~200 宽，-200~0 高）。
  字体里的标点普遍偏小、笔画像印刷符号，这里用简单笔画手绘，
  大小与位置按正常书写习惯：逗号句号落在左下，问号感叹号占大半个字高。
*/
function dot(cx, cy, r) {
  // 实心点：笔画只能是线条，用由外向内的小螺旋把点填满，
  // 直接画一圈会留下明显的空心圆
  const pts = [];
  const turns = 5.5;
  const n = 56;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const a = t * Math.PI * 2 * turns;
    const rr = r * (1 - t * 0.94);
    pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
  }
  return pts;
}

// 中文句号是一个小空心圆，不能和其它实心点一样用螺旋填满
function ring(cx, cy, r, n = 24) {
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = (k / n) * Math.PI * 2;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return pts;
}

const PUNCT = {
  '，': [[[47, -34], [55, -22], [52, -10], [45, -4]]],
  '。': [ring(48, -20, 11)],
  '、': [[[38, -20], [50, -34], [58, -48]]],
  '；': [dot(52, -64, 6), [[47, -34], [55, -22], [52, -10], [45, -4]]],
  '：': [dot(50, -34, 6), dot(50, -80, 6)],
  '？': [[[34, -134], [50, -146], [66, -138], [72, -118], [60, -98], [53, -86]], dot(53, -40, 7)],
  '！': [[[55, -140], [57, -62]], dot(57, -28, 7)],
  '“': [[[36, -154], [26, -120]], [[58, -154], [48, -120]]],
  '”': [[[34, -154], [44, -120]], [[56, -154], [66, -120]]],
  '（': [[[62, -154], [44, -100], [62, -42]]],
  '）': [[[40, -154], [58, -100], [40, -42]]],
  '《': [[[64, -154], [44, -96], [64, -40]]],
  '》': [[[44, -154], [64, -96], [44, -40]]],
  '〈': [[[64, -154], [44, -96], [64, -40]]],
  '〉': [[[44, -154], [64, -96], [44, -40]]],
  '「': [[[58, -150], [36, -150], [36, -52]]],
  '」': [[[32, -54], [54, -54], [54, -152]]],
  '『': [[[66, -154], [34, -154], [34, -48]], [[52, -142], [44, -142], [44, -62]]],
  '』': [[[32, -50], [64, -50], [64, -156]], [[46, -62], [54, -62], [54, -142]]],
  '【': [[[62, -154], [38, -150], [38, -50], [62, -46]]],
  '】': [[[38, -154], [62, -150], [62, -50], [38, -46]]],
  '…': [dot(40, -22, 6), dot(80, -22, 6), dot(120, -22, 6)],
  '—': [[[28, -72], [172, -72]]],
  '·': [dot(100, -88, 7)],
};

// 标点占用的宽度（相对字格）：手写时标点比汉字窄，前后留白更紧凑
const PUNCT_WIDTH = {
  '，': 0.55, '。': 0.55, '、': 0.5, '；': 0.55, '：': 0.55,
  '？': 0.85, '！': 0.8, '“': 0.6, '”': 0.6, '（': 0.6, '）': 0.6,
  '《': 0.6, '》': 0.6, '〈': 0.6, '〉': 0.6,
  '「': 0.6, '」': 0.6, '『': 0.65, '』': 0.65, '【': 0.7, '】': 0.7, '…': 1.0, '—': 1.0, '·': 0.5,
};

function strokeLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) {
    L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return L;
}

function thin(pts, minDist) {
  if (minDist <= 0 || pts.length <= 2) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const q = out[out.length - 1];
    if (i === pts.length - 1 || Math.hypot(pts[i][0] - q[0], pts[i][1] - q[1]) >= minDist) {
      out.push(pts[i]);
    }
  }
  return out;
}

// 第五批短笔保护：原笔越短，抽稀与整笔过滤越克制；标点与 t/f 短横另有下限
function shortness(pts, size) {
  return clamp(1 - strokeLength(pts) / Math.max(0.01, (size || 6) * 0.38), 0, 1);
}

// 非有限点按相邻有效轨迹插值修复；异常只来自外部字形，不消耗随机数
function repairFinitePoints(pts) {
  const valid = (p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1]);
  if (pts.every(valid)) return pts;
  const out = pts.map((p) => [p[0], p[1]]);
  for (let k = 0; k < out.length; k++) {
    if (valid(out[k])) continue;
    let a = k - 1, b = k + 1;
    while (a >= 0 && !valid(out[a])) a--;
    while (b < out.length && !valid(out[b])) b++;
    if (a >= 0 && b < out.length) {
      const t = (k - a) / (b - a);
      out[k] = [out[a][0] + (out[b][0] - out[a][0]) * t, out[a][1] + (out[b][1] - out[a][1]) * t];
    } else if (a >= 0) out[k] = [out[a][0], out[a][1]];
    else if (b < out.length) out[k] = [out[b][0], out[b][1]];
    else out[k] = [0, 0];
  }
  return out;
}

function thinDetail(pts, minDist, st, kind = '') {
  const source = st.finiteCoordGuard ? repairFinitePoints(pts) : pts;
  const sk = shortness(source, st.size);
  let step = minDist * (1 - clamp(st.shortThinEase || 0, 0, 0.95) * sk);
  if (kind === 'punct') step *= 0.85;
  if (kind === 'crossbar') step *= 0.65;
  return thin(source, Math.max(0.001, step));
}

function minDetailStroke(pts, minStroke, st, kind = '') {
  const sk = shortness(pts, st.size);
  let limit = minStroke * (1 - clamp(st.shortFilterEase || 0, 0, 0.95) * sk);
  if (kind === 'punct') limit = Math.min(limit, Math.max(0, st.punctMinLen || 0));
  if (kind === 'crossbar') limit = Math.min(limit, Math.max(0, st.crossbarMinLen || 0));
  return limit;
}

function isShortCrossbar(ch, pts) {
  if (!/^[tf]$/.test(ch) || pts.length < 2) return false;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of pts) {
    x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
  }
  return x1 - x0 >= 7 && x1 - x0 >= Math.max(2, (y1 - y0) * 1.8);
}

function turnAt(pts, k) {
  if (k <= 0 || k >= pts.length - 1) return 0;
  const ax = pts[k][0] - pts[k - 1][0], ay = pts[k][1] - pts[k - 1][1];
  const bx = pts[k + 1][0] - pts[k][0], by = pts[k + 1][1] - pts[k][1];
  const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
  if (la < 1e-8 || lb < 1e-8) return Math.PI;
  return Math.acos(clamp((ax * bx + ay * by) / (la * lb), -1, 1));
}

function isExtremePoint(pts, k) {
  if (k <= 0 || k >= pts.length - 1) return true;
  const a = pts[k - 1], b = pts[k], c = pts[k + 1];
  return (b[0] - a[0]) * (c[0] - b[0]) <= 0 || (b[1] - a[1]) * (c[1] - b[1]) <= 0;
}

function segmentsCross(a, b, c, d) {
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const ab1 = cross(a, b, c), ab2 = cross(a, b, d);
  const cd1 = cross(c, d, a), cd2 = cross(c, d, b);
  return ab1 * ab2 < 0 && cd1 * cd2 < 0;
}

function hasSelfCrossing(pts) {
  if (pts.length < 4 || pts.length > 140) return false;
  for (let i = 0; i < pts.length - 1; i++) {
    for (let j = i + 2; j < pts.length - 1; j++) {
      if (i === 0 && j === pts.length - 2) continue;
      if (segmentsCross(pts[i], pts[i + 1], pts[j], pts[j + 1])) return true;
    }
  }
  return false;
}

/*
  字体基准尺寸：.gfont 里的字形并不是统一缩放到 200 单位的，
  同一个字库里“口”可能只有 100 高，“盛”能到 370。
  用固定 EM=200 会把大字画得超出字格、邻字和下一行互相压线。
  这里按字库实际字形尺寸的 85 分位定一个基准，同一个字库内保持相对大小。
*/
const refCache = new WeakMap();

function fontRef(font) {
  const hit = refCache.get(font);
  if (hit) return hit;
  const cps = font.codepoints();
  const vals = [];
  const step = Math.max(1, Math.floor(cps.length / 400));
  for (let i = 0; i < cps.length; i += step) {
    const g = font.get(cps[i]);
    if (!g) continue;
    const b = g.bbox;
    const m = Math.max(b.maxX - b.minX, b.maxY - b.minY);
    if (m > 20 && m < 900) vals.push(m);
  }
  vals.sort((a, b) => a - b);
  const ref = vals.length ? vals[Math.floor(vals.length * 0.85)] : EM;
  const out = clamp(ref, 150, 600);
  refCache.set(font, out);
  return out;
}

/* ==================================================================== */
/* 4b. 化学方程式排版                                                   */
/* ==================================================================== */

const lowerRefCache = new WeakMap();

function lowerRef(font) {
  const hit = lowerRefCache.get(font);
  if (hit) return hit;
  const vals = [];
  for (const ch of 'aceosuvwxz') {
    const g = font.get(ch.codePointAt(0));
    if (!g) continue;
    const h = g.bbox.maxY - g.bbox.minY;
    if (h > 20) vals.push(h);
  }
  vals.sort((a, b) => a - b);
  const ref = vals.length ? vals[Math.floor(vals.length / 2)] : 120;
  lowerRefCache.set(font, ref);
  return ref;
}

const opRefCache = new WeakMap();

function opRef(font) {
  const hit = opRefCache.get(font);
  if (hit) return hit;
  const g = font.get(43); // '+'
  const h = g ? g.bbox.maxY - g.bbox.minY : 0;
  const ref = h > 40 ? h : 160;
  opRefCache.set(font, ref);
  return ref;
}

/* --- Hershey 单线字形解析（基线 y=22，大写高度 21 个单位） --- */
const HERSHEY_BASE = 22;
const HERSHEY_CAP = 21;
const hersheyCache = new Map();

function parseHersheyPath(d) {
  const strokes = [];
  let cur = null;
  for (const tok of String(d).split(/\s+/)) {
    if (!tok) continue;
    let x; let y;
    if (tok[0] === 'M' || tok[0] === 'L') {
      const parts = tok.slice(1).split(',');
      x = Number(parts[0]); y = Number(parts[1]);
    } else {
      const parts = tok.split(',');
      x = Number(parts[0]); y = Number(parts[1]);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (tok[0] === 'M') {
      cur = [[x, y]];
      strokes.push(cur);
    } else {
      if (!cur) { cur = []; strokes.push(cur); }
      cur.push([x, y]);
    }
  }
  return strokes.filter((s) => s.length >= 2);
}

function hersheyGlyph(code) {
  if (!hershey) return null;
  if (hersheyCache.has(code)) return hersheyCache.get(code);
  const d = hershey.get(code);
  let out = null;
  if (d) {
    const strokes = parseHersheyPath(d);
    if (strokes.length) {
      let minX = Infinity;
      let maxX = -Infinity;
      for (const s of strokes) for (const p of s) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
      }
      out = { strokes, minX, maxX };
    }
  }
  hersheyCache.set(code, out);
  return out;
}

/*
  化学方程式模式：
    - 拉丁字母/数字按字宽紧排，不再占一个中文字格；
    - 元素符号后紧跟的数字自动变小、下沉为下标；
    - ^ 后面的数字与正负号自动变成上标（Fe^3+、SO4^2-）；
    - -> / → 画箭头，<=> / ⇌ 画可逆箭头，↑ ↓ 画状态箭头（字库没有这些符号）；
    - 中文按整格排，可以和方程式混写。
*/
/* 公式用固定字库顺序取字，避免同一个公式里随机混入不同字体。
   元素符号、数字、运算符都是拉丁字符，优先用混排方案指定的英文字体，
   保证公式里的字母和英文正文是同一种写法；缺字再按字库顺序找。 */
function formulaGlyph(fonts, cp, latinFont) {
  if (latinFont && cp >= 0x21 && cp <= 0x7e) {
    const glyph = latinFont.get(cp);
    if (glyph) return { font: latinFont, glyph };
  }
  for (const font of fonts) {
    const glyph = font.get(cp);
    if (glyph) return { font, glyph };
  }
  return null;
}

// 自带点的字符：它们的小笔画（i 的点、句号、冒号）要保留
const DOT_CHARS = /[ij.:;!?]/;

/* ==================================================================== */
/* 数学符号：字库普遍缺这些字符，用单线笔画手绘                          */
/* 坐标以字格为 1，x 向右、y 向上，原点在基线；w 是推进宽度（字格）      */
/* ==================================================================== */

const mline = (x1, y1, x2, y2) => [[x1, y1], [x2, y2]];
const mdot = (x, y, r = 0.042) => {
  // 与标点共用同一套实心点画法：由外向内的小螺旋，落笔是实心而不是空心圈
  const pts = [];
  const turns = 5.5;
  const n = 52;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const a = t * Math.PI * 2 * turns;
    const rr = r * (1 - t * 0.94);
    pts.push([x + Math.cos(a) * rr, y + Math.sin(a) * rr]);
  }
  return pts;
};
const marc = (cx, cy, r, a0, a1, n = 16) => {
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = a0 + ((a1 - a0) * k) / n;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return pts;
};
const mcurve = (fn, t0, t1, n = 24) => {
  const pts = [];
  for (let k = 0; k <= n; k++) pts.push(fn(t0 + ((t1 - t0) * k) / n));
  return pts;
};
const mwave = (x1, y1, x2, amp, n = 16) => {
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    pts.push([x1 + (x2 - x1) * t, y1 + Math.sin(t * Math.PI * 2) * amp]);
  }
  return pts;
};

/*
  手绘箭头（与坐标系方向无关，纸面坐标和字格坐标都能用）：
  杆的中点朝法向微拱、两臂长度不等、夹角略不对称。
  用直线加对称折线画出来像几何图形，这样才像笔尖一带而过的形状。
*/
function arrowStrokes(ax, ay, bx, by, opts = {}) {
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy) || 1e-6;
  const nx = -dy / len, ny = dx / len;
  const bow = opts.bow === undefined ? 0.030 : opts.bow;
  const head = opts.head === undefined ? 0.24 : opts.head;
  const spread = opts.spread === undefined ? 0.44 : opts.spread;
  // 每支箭头自己歪一点点：完全水平、左右对称的箭头一眼就能看出是画的
  const skew = opts.skew === undefined ? Math.sin(bx * 4.7 + by * 3.1) * 0.07 : opts.skew;
  const out = [];
  if (opts.rod !== false) {
    // 杆沿法向微拱，越靠近尖端越收，像落笔后一带而过
    const pt = (t, k) => [ax + dx * t + nx * bow * len * k, ay + dy * t + ny * bow * len * k];
    out.push([pt(0, 0), pt(0.30, 1.0), pt(0.62, 0.72), pt(0.86, 0.24), [bx, by]]);
  }
  // 从尖端回看杆尾的方向，两臂长度 1 / 0.80、张角也略有出入
  const base = Math.atan2(-dy, -dx) + skew;
  const L = head * len;
  const armPt = (k, off) => [bx + Math.cos(base + off) * L * k, by + Math.sin(base + off) * L * k];
  // 鱼叉箭头（标准可逆符号 ⇌ 的两支）：只在杆的一侧带一条倒钩，不是两支满箭头
  if (opts.harpoon) {
    out.push([armPt(1.0, spread), [bx, by]]);
    return out;
  }
  out.push([armPt(1.0, spread), [bx, by], armPt(0.80, -spread * 0.86)]);
  return out;
}

/*
  标准态符号 ⊖ / ⦵（Plimsoll symbol，圆圈内一横）：K⊖、c⊖、pK⊖ 右上角的标准态标记。
  墨线本身宽 0.30~0.36mm，圈不能太小，否则圆圈内的一横会把它糊成实心点：
  半径取 max(0.50mm, 0.125em)，4.8mm 正文字号约 0.60mm（外径约 1.56mm、横线上下各留 0.24mm 白缝），
  表格 4mm 左右还有 0.15mm 白缝，3.6mm 下限靠 0.50mm 兜底。
  横线两端伸进圆环笔画内，和圆圈连成 ⦵ 的横贯写法。
*/
function standardStateStrokes(cx, cy, size) {
  const rr = Math.max(0.50, size * 0.125);
  const ring = [];
  for (let k = 0; k <= 20; k++) {
    const a = (k / 20) * Math.PI * 2;
    ring.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
  }
  const bar = [[cx - rr * 0.86, cy], [cx + rr * 0.86, cy]];
  return [ring, bar];
}

/*
  Δ / △：字库和 Hershey 都没有这个字，手绘一个三角形。
  真人写 Δ 很少是正三角：顶点明显偏一边、两腿一陡一缓、底边带坡度且两头都出头，
  起笔还会越过顶点露个小尖。这里按这些特征画两笔（∧ + 底边）。
  cx 是左边界，base 是基线（纸面 y 向下），size 是字格边长 mm。
*/
function deltaStrokes(cx, base, size, rng) {
  // 整体可以是窄高的、扁宽的，偶尔写得比字格小一圈
  const w = size * clamp(0.58 + rng.gauss() * 0.055, 0.44, 0.74);
  const h = size * clamp(0.60 + rng.gauss() * 0.065, 0.44, 0.76);
  const lean = rng.gauss() * size * 0.045;
  const x0 = cx + size * 0.04 + rng.gauss() * size * 0.032;
  const x1 = x0 + w + rng.gauss() * size * 0.034;
  // 底边两端不在同一水平线上，写出来是斜的
  const y0 = base + rng.gauss() * size * 0.038;
  const y1 = base + rng.gauss() * size * 0.042;
  // 顶点偏一侧：0.5 是正中，这里允许偏到 1/4 或 3/4
  const tx = clamp(0.5 + rng.gauss() * 0.115, 0.26, 0.74);
  const ax = x0 + w * tx + lean;
  const ay = Math.min(y0, y1) - h + rng.gauss() * size * 0.030;
  const seg = (p0, p1, bow, n) => {
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const L = Math.hypot(dx, dy) || 1;
    const nx = -dy / L;
    const ny = dx / L;
    const out = [];
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const b = bow * Math.sin(Math.PI * t);
      out.push([p0[0] + dx * t + nx * b, p0[1] + dy * t + ny * b]);
    }
    return out;
  };
  // 第一笔：从底左起笔斜上，越过顶点再折回一小段（露出笔尖），然后斜下到右下
  const dx1 = ax - x0;
  const dy1 = ay - y0;
  const L1 = Math.hypot(dx1, dy1) || 1;
  const over = size * (0.025 + rng.next() * 0.045);
  const ox = ax + (dx1 / L1) * over;
  const oy = ay + (dy1 / L1) * over;
  const cap = [[x0 - size * 0.018, y0 + size * 0.014]];
  cap.push(...seg([x0, y0], [ax, ay], rng.gauss() * size * 0.050, 8));
  cap.push(...seg([ax, ay], [ox, oy], 0, 2));
  const ax2 = ax + rng.gauss() * size * 0.016;
  const ay2 = ay + rng.gauss() * size * 0.016;
  cap.push(...seg([ax2, ay2], [x1, y1], rng.gauss() * size * 0.055, 8));
  // 第二笔：底边从右往左补，两头都伸出腿外，底边自身也带一点坡度和弧度
  const bx0 = x1 + size * (0.035 + rng.next() * 0.050);
  const bx1 = x0 - size * (0.030 + rng.next() * 0.045);
  const by0 = y1 + rng.gauss() * size * 0.022;
  const by1 = y0 + rng.gauss() * size * 0.026;
  const bar = [[bx0, by0], ...seg([bx0, by0], [bx1, by1], rng.gauss() * size * 0.026, 8)];
  return [cap, bar];
}

const MATH_SYMBOLS = {
  // ×：标准乘号是居中的小交叉（约 0.28em），比字母 x 小且位置偏中，两者才分得开
  '×': { w: 0.58, strokes: [mline(0.18, 0.14, 0.46, 0.42), mline(0.46, 0.14, 0.18, 0.42)] },
  // ÷：横线居中，上下点明显（半径随 mdot 默认加大）
  '÷': { w: 0.64, strokes: [mline(0.10, 0.32, 0.54, 0.32), mdot(0.32, 0.50), mdot(0.32, 0.14)] },
  // ±：上加下减，紧凑排布
  '±': { w: 0.64, strokes: [mline(0.12, 0.44, 0.52, 0.44), mline(0.32, 0.28, 0.32, 0.60), mline(0.12, 0.14, 0.52, 0.14)] },
  // ≠：斜线从左下超出等号、到右上超出，贯穿两横
  '≠': { w: 0.68, strokes: [mline(0.12, 0.26, 0.52, 0.26), mline(0.12, 0.42, 0.52, 0.42), mline(0.06, 0.02, 0.58, 0.62)] },
  // ≤ ≥：尖角收窄、底线略短于臂展
  '≤': { w: 0.66, strokes: [mline(0.50, 0.54, 0.12, 0.36), mline(0.12, 0.36, 0.50, 0.18), mline(0.14, 0.08, 0.48, 0.08)] },
  '≥': { w: 0.66, strokes: [mline(0.12, 0.54, 0.50, 0.36), mline(0.50, 0.36, 0.12, 0.18), mline(0.14, 0.08, 0.48, 0.08)] },
  // ≈：两条同相波浪，振幅加大到肉眼可见
  '≈': { w: 0.66, strokes: [mwave(0.10, 0.40, 0.54, 0.055), mwave(0.10, 0.22, 0.54, 0.055)] },
  '≡': { w: 0.64, strokes: [mline(0.12, 0.44, 0.52, 0.44), mline(0.12, 0.30, 0.52, 0.30), mline(0.12, 0.16, 0.52, 0.16)] },
  '∞': { w: 0.70, strokes: [mcurve((t) => [0.35 + 0.23 * Math.sin(t), 0.30 + 0.11 * Math.sin(2 * t)], 0, Math.PI * 2, 32)] },
  // √：小回钩 → 深降 → 斜升（约 68°）→ 顶横。
  // 顶横的高度和长度在绘制时按后面内容调整（见两条绘制分支里的 √ 特判）
  '√': { w: 0.88, strokes: [[[0.03, 0.30], [0.11, 0.22], [0.21, 0.05], [0.42, 0.60], [0.80, 0.60]]] },
  // ∑：上下横加长，中间折点更靠左，V 形明显
  '∑': { w: 0.72, strokes: [[[0.10, 0.56], [0.58, 0.56], [0.20, 0.32], [0.58, 0.08], [0.10, 0.08]]] },
  // ∏：顶横加宽、双腿竖直平行
  '∏': { w: 0.70, strokes: [mline(0.08, 0.56, 0.56, 0.56), mline(0.16, 0.56, 0.16, 0.08), mline(0.48, 0.56, 0.48, 0.08)] },
  // ∫：拉伸的 S——上环舒展向下向右起笔，竖干，下尾短且向左收（书写指南：一笔连续、尾比环短）
  '∫': { w: 0.58, strokes: [[[0.46, 0.58], [0.36, 0.56], [0.28, 0.50], [0.26, 0.40], [0.26, 0.16], [0.22, 0.08], [0.10, 0.03]]] },
  // ∠：弧加大加长，不能只有两条线
  '∠': { w: 0.66, strokes: [mline(0.10, 0.10, 0.56, 0.10), mline(0.10, 0.10, 0.44, 0.52), marc(0.10, 0.10, 0.20, 0, Math.PI * 0.25, 10)] },
  // ⊥：竖线加长，横竖比例均衡
  '⊥': { w: 0.62, strokes: [mline(0.32, 0.10, 0.32, 0.58), mline(0.10, 0.10, 0.54, 0.10)] },
  // ∥：两条平行线，斜率一致
  '∥': { w: 0.68, strokes: [mline(0.22, 0.08, 0.30, 0.54), mline(0.38, 0.08, 0.46, 0.54)] },
  // ∈：中横从弧内伸出开口外
  '∈': { w: 0.66, strokes: [marc(0.38, 0.30, 0.19, Math.PI / 3, (Math.PI * 5) / 3, 16), mline(0.19, 0.30, 0.54, 0.30)] },
  '∉': { w: 0.70, strokes: [marc(0.38, 0.30, 0.19, Math.PI / 3, (Math.PI * 5) / 3, 16), mline(0.19, 0.30, 0.54, 0.30), mline(0.10, 0.06, 0.56, 0.56)] },
  // ⊂ ⊃ ⊆ ⊇：开口弧用扁椭圆（比正圆更像 C）
  '⊂': { w: 0.64, strokes: [mcurve((t) => {
    const a = Math.PI / 2 + Math.PI * t;
    return [0.42 + 0.21 * Math.cos(a), 0.30 + 0.24 * Math.sin(a)];
  }, 0, 1, 16)] },
  '⊃': { w: 0.64, strokes: [mcurve((t) => {
    const a = -Math.PI / 2 + Math.PI * t;
    return [0.22 + 0.21 * Math.cos(a), 0.30 + 0.24 * Math.sin(a)];
  }, 0, 1, 16)] },
  '⊆': { w: 0.64, strokes: [mcurve((t) => {
    const a = Math.PI / 2 + Math.PI * t;
    return [0.42 + 0.21 * Math.cos(a), 0.34 + 0.22 * Math.sin(a)];
  }, 0, 1, 16), mline(0.20, 0.09, 0.44, 0.09)] },
  '⊇': { w: 0.64, strokes: [mcurve((t) => {
    const a = -Math.PI / 2 + Math.PI * t;
    return [0.22 + 0.21 * Math.cos(a), 0.34 + 0.22 * Math.sin(a)];
  }, 0, 1, 16), mline(0.20, 0.09, 0.44, 0.09)] },
  '∪': { w: 0.64, strokes: [mline(0.12, 0.52, 0.12, 0.26), marc(0.32, 0.26, 0.20, Math.PI, Math.PI * 2, 16), mline(0.52, 0.26, 0.52, 0.52)] },
  '∩': { w: 0.64, strokes: [mline(0.12, 0.08, 0.12, 0.34), marc(0.32, 0.34, 0.20, 0, Math.PI, 16), mline(0.52, 0.34, 0.52, 0.08)] },
  // ∅：斜线超出圆周两端
  '∅': { w: 0.66, strokes: [marc(0.32, 0.30, 0.20, 0, Math.PI * 2, 20), mline(0.08, 0.06, 0.56, 0.54)] },
  '∴': { w: 0.56, strokes: [mdot(0.28, 0.48), mdot(0.16, 0.14), mdot(0.40, 0.14)] },
  '∵': { w: 0.56, strokes: [mdot(0.28, 0.12), mdot(0.16, 0.46), mdot(0.40, 0.46)] },
  // ′ ″：撇加长，明显斜向右上
  '′': { w: 0.30, strokes: [mline(0.11, 0.40, 0.21, 0.62)] },
  '″': { w: 0.44, strokes: [mline(0.08, 0.40, 0.18, 0.62), mline(0.26, 0.40, 0.36, 0.62)] },
  // π：整体压到 x-height，穹顶拱高明显，两腿短且带弧度外撇——与 ∏（直顶、长直腿）拉开差距
  'π': {
    w: 0.70,
    strokes: [
      mcurve((t) => [0.04 + 0.62 * t, 0.42 + 0.10 * Math.sin(Math.PI * t)], 0, 1, 14),
      mcurve((t) => {
        const s = t * t;
        return [0.15 - 0.06 * s, 0.44 - 0.42 * t];
      }, 0, 1, 8),
      mcurve((t) => {
        const s = t * t;
        return [0.52 + 0.07 * s, 0.44 - 0.42 * t];
      }, 0, 1, 8),
    ],
  },
  // θ：窄椭圆加接近水平的横，横要贯穿椭圆
  'θ': {
    w: 0.62,
    strokes: [
      mcurve((t) => {
        const a = Math.PI * 2 * t;
        return [0.31 + 0.16 * Math.cos(a), 0.30 + 0.23 * Math.sin(a)];
      }, 0, 1, 24),
      mline(0.13, 0.27, 0.49, 0.33),
    ],
  },
  // α：标准希腊字母（对照 Times 印刷体）——左侧圆肚，右侧一长竖从圆肚右上方起笔，
  // 沿圆肚右缘下行穿出基线，在底部向右上勾出小尾巴。之前尾巴从圆肚右下角才接出、没有右上起笔，
  // 整体读起来就是拉丁 a / ɑ
  'α': {
    w: 0.86,
    strokes: [
      mcurve((t) => {
        const a = 0.90 + Math.PI * 2 * 0.90 * t;
        return [0.27 + 0.18 * Math.cos(a), 0.27 + 0.235 * Math.sin(a)];
      }, 0, 1, 26),
      [
        [0.535, 0.525], [0.528, 0.46], [0.514, 0.39], [0.495, 0.32], [0.475, 0.255],
        [0.459, 0.195], [0.451, 0.135], [0.456, 0.08], [0.48, 0.025], [0.525, -0.035],
        [0.585, -0.08], [0.65, -0.10], [0.715, -0.075], [0.762, -0.02], [0.785, 0.045],
      ],
    ],
  },
  // ρ：像小写 p 一样，先画左侧的圆碗，再从中线拖一条尾巴到基线下
  'ρ': {
    w: 0.62,
    strokes: [
      [[0.36, 0.33], [0.27, 0.37], [0.18, 0.34], [0.13, 0.27], [0.15, 0.19], [0.23, 0.14], [0.31, 0.17], [0.35, 0.24]],
      [[0.35, 0.30], [0.37, 0.16], [0.38, 0.02], [0.37, -0.09], [0.35, -0.16]],
    ],
  },
  // δ：上面一小段起笔，绕一个下圈，收在圈的右侧
  'δ': {
    w: 0.54,
    strokes: [
      [[0.36, 0.48], [0.33, 0.42], [0.28, 0.37], [0.20, 0.34], [0.15, 0.28], [0.16, 0.20], [0.23, 0.14], [0.31, 0.15], [0.35, 0.22], [0.33, 0.30], [0.26, 0.34], [0.20, 0.32]],
    ],
  },
  // ⇒ ⇔：两条略弯的横杆 + 手绘箭头（杆不平行、箭头两臂不等长）
  '⇒': {
    w: 0.86,
    strokes: [
      mcurve((t) => [0.06 + 0.50 * t, 0.43 - 0.012 * Math.sin(Math.PI * t)], 0, 1, 8),
      mcurve((t) => [0.09 + 0.45 * t, 0.15 + 0.014 * Math.sin(Math.PI * t)], 0, 1, 8),
      ...arrowStrokes(0.48, 0.29, 0.74, 0.29, { rod: false, head: 0.82, spread: 0.50 }),
    ],
  },
  '⇔': {
    w: 1.06,
    strokes: [
      mcurve((t) => [0.20 + 0.48 * t, 0.43 - 0.012 * Math.sin(Math.PI * t)], 0, 1, 8),
      mcurve((t) => [0.27 + 0.45 * t, 0.15 + 0.014 * Math.sin(Math.PI * t)], 0, 1, 8),
      ...arrowStrokes(0.62, 0.29, 0.86, 0.29, { rod: false, head: 0.78, spread: 0.50 }),
      ...arrowStrokes(0.40, 0.29, 0.16, 0.29, { rod: false, head: 0.78, spread: 0.50 }),
    ],
  },
  // 箭头：杆微拱、箭头两臂不等长，像一笔带过去
  '→': { w: 0.74, strokes: arrowStrokes(0.08, 0.30, 0.66, 0.30) },
  '←': { w: 0.74, strokes: arrowStrokes(0.66, 0.30, 0.10, 0.30) },
  '↑': { w: 0.52, strokes: arrowStrokes(0.26, 0.04, 0.26, 0.62) },
  '↓': { w: 0.52, strokes: arrowStrokes(0.26, 0.60, 0.26, 0.00) },
};

/*
  罗马数字（Ⅰ～Ⅻ）和带圈数字（①～⑳）：不少字库缺字，缺字时退回别的字体，
  写出来大小不齐，Ⅰ/Ⅱ/Ⅲ 还常糊成一根竖线。这里统一手绘，公式和正文共用。
*/
function romanStrokes(sym, cx) {
  if (sym === 'I') {
    return [
      [[cx - 0.085, 0.56], [cx + 0.085, 0.56]],
      [[cx, 0.60], [cx, 0.02]],
      [[cx - 0.085, 0.04], [cx + 0.085, 0.04]],
    ];
  }
  if (sym === 'V') return [[[cx - 0.14, 0.60], [cx, 0.02], [cx + 0.14, 0.60]]];
  if (sym === 'X') return [[[cx - 0.13, 0.60], [cx + 0.13, 0.02]], [[cx + 0.13, 0.60], [cx - 0.13, 0.02]]];
  return [];
}
function buildMathExtras() {
  const extra = {};
  const toRoman = (n) => {
    const map = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let out = '';
    for (const [v, s] of map) while (n >= v) { out += s; n -= v; }
    return out;
  };
  const slot = { I: 0.30, V: 0.40, X: 0.40 };
  for (let n = 1; n <= 12; n++) {
    const syms = toRoman(n).split('');
    let x = 0;
    const strokes = [];
    for (const s of syms) {
      const w = slot[s];
      strokes.push(...romanStrokes(s, x + w / 2));
      x += w + 0.025;
    }
    extra[String.fromCodePoint(0x215f + n)] = { w: Math.max(0.42, x + 0.02), strokes };
  }
  const miniDigits = {
    '0': [mcurve((t) => { const a = Math.PI * 2 * t; return [0.08 + 0.055 * Math.cos(a), 0.12 + 0.095 * Math.sin(a)]; }, 0, 1, 18)],
    '1': [[[0.045, 0.17], [0.085, 0.22]], [[0.085, 0.22], [0.085, 0.02]]],
    '2': [[[0.025, 0.185], [0.06, 0.22], [0.115, 0.22], [0.14, 0.185], [0.125, 0.14], [0.03, 0.03], [0.15, 0.03]]],
    '3': [[[0.03, 0.205], [0.125, 0.205], [0.08, 0.135], [0.12, 0.11], [0.135, 0.06], [0.10, 0.02], [0.03, 0.035]]],
    '4': [[[0.11, 0.22], [0.025, 0.095], [0.15, 0.095]], [[0.11, 0.22], [0.11, 0.02]]],
    '5': [[[0.14, 0.22], [0.04, 0.22], [0.03, 0.125], [0.09, 0.14], [0.14, 0.11], [0.14, 0.06], [0.10, 0.02], [0.03, 0.035]]],
    '6': [[[0.13, 0.21], [0.06, 0.165], [0.03, 0.10], [0.045, 0.035], [0.09, 0.02], [0.135, 0.06], [0.12, 0.11], [0.08, 0.135], [0.035, 0.10]]],
    '7': [[[0.03, 0.22], [0.15, 0.22], [0.07, 0.02]]],
    '8': [
      mcurve((t) => { const a = Math.PI * 2 * t; return [0.085 + 0.045 * Math.cos(a), 0.165 + 0.055 * Math.sin(a)]; }, 0, 1, 16),
      mcurve((t) => { const a = Math.PI * 2 * t; return [0.085 + 0.058 * Math.cos(a), 0.065 + 0.055 * Math.sin(a)]; }, 0, 1, 16),
    ],
    '9': [[[0.04, 0.03], [0.11, 0.05], [0.135, 0.12], [0.125, 0.185], [0.085, 0.22], [0.04, 0.19], [0.04, 0.14], [0.08, 0.11], [0.125, 0.135]]],
  };
  for (let n = 1; n <= 20; n++) {
    const label = String(n);
    const two = label.length > 1;
    // 圆圈和圈内数字都要比正文笔画粗一圈还能看清：单数字占 1.22 em，两位 1.72 em
    const w = two ? 1.72 : 1.22;
    const cx = w / 2, cy = 0.38;
    const rx = two ? 0.70 : 0.48, ry = 0.52;
    const ring = mcurve((t) => {
      const a = -0.55 + Math.PI * 2 * 1.03 * t;
      return [cx + rx * Math.cos(a), cy + ry * Math.sin(a) * (0.97 + 0.03 * Math.sin(a * 2))];
    }, 0, 1, 28);
    const strokes = [ring];
    const sc = two ? 1.3 : 1.7;
    const dw = 0.15 * sc;
    const total = label.length * dw + (label.length - 1) * 0.025;
    let dx0 = cx - total / 2;
    for (const ch of label) {
      for (const seg of miniDigits[ch] || []) {
        strokes.push(seg.map(([ux, uy]) => [dx0 + ux * sc, cy + (uy - 0.115) * sc]));
      }
      dx0 += dw + 0.025;
    }
    extra[String.fromCodePoint(0x2460 + n - 1)] = { w, strokes };
  }
  return extra;
}
Object.assign(MATH_SYMBOLS, buildMathExtras());

// 运算符/关系符：两侧的半角空格要收窄。
// 运算符本身已经带字距，「a + b」再各空一整格就散架了
const MATH_OP_CHARS = '+-=<>×÷±*/→←⇌⇄⇋⇒⇔↑↓';
const isMathOperator = (c) => !!c && (MATH_OP_CHARS.includes(c) || !!MATH_SYMBOLS[c]);

// 常见单位：数值与单位之间的空格要收窄，否则「18.0 g·mol⁻¹」的单位会甩开一大截。
// 用白名单而不是「数字后的短单词」，避免英文里的「2 and」「in 2026 we」被误伤
const UNIT_TOKENS = new Set(('g kg mg μg L mL dL cm mm km m s ms min h mol mmol ' +
  'Pa kPa MPa K N J kJ W V A Hz MHz rpm cal kcal eV bar atm psi dB ppm').split(' '));
const isUnitGap = (chars, i) => {
  const prev = chars[i - 1] || '';
  const next = chars[i + 1] || '';
  if (!'0123456789⁰¹²³⁴⁵⁶⁷⁸⁹)%°⊖⦵'.includes(prev)) return false;
  if (!/[A-Za-z]/.test(next)) return false;
  let k = i + 1;
  while (k < chars.length && /[A-Za-z]/.test(chars[k])) k++;
  return UNIT_TOKENS.has(chars.slice(i + 1, k).join(''));
};

// 元素符号：正文里单独出现的 Fe、Na、He 也要保持化学符号的干净字形
const ELEMENT_SYMBOLS = new Set(('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca ' +
  'Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd ' +
  'In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir ' +
  'Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg ' +
  'Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(' '));
/*
  判断正文里的一段拉丁 token 是否属于「科学符号」：
    元素符号（Fe、Na）、单位（mol、Hz）、带幂次的单位（mol^-1、m^2）、
    数值+单位（500g、5A）都保持原来的干净字形，不套汉字式的每次随机形变。
  单字母单位（A、g、m、s、K…）在正文里多半只是普通英文，只有紧跟数值/分隔符时才算单位。
*/
const isSciToken = (tok, prevCh) => {
  if (ELEMENT_SYMBOLS.has(tok)) return true;
  if (UNIT_TOKENS.has(tok)) return tok.length > 1 || /[0-9°⊖⦵%)\]·/^]/.test(prevCh || '');
  const base = tok.replace(/\^-?\d+$/, '');
  if (base !== tok && (UNIT_TOKENS.has(base) || ELEMENT_SYMBOLS.has(base))) return true;
  const numUnit = /^\d+(?:\.\d+)?([A-Za-z]+)$/.exec(tok);
  return !!numUnit && UNIT_TOKENS.has(numUnit[1]);
};

// √ 的顶横要盖住后面的内容：括号组（圆括号、方括号）算到匹配的右括号，否则算一串数字/字母。
// 返回估算的内容宽度（单位 em），供绘制时延长顶横。
// 宽度按正文实际推进校准：数字约 1.05em、字母约 1.0em、运算符约 0.9em、空格 0.30em，
// ^ / _ 后的上标数字按 0.45em；按 0.40em/字估算会让顶横只盖住被开方数的一半
function sqrtCoverWidth(chars, start) {
  const open = chars[start];
  const close = open === '(' ? ')' : open === '[' ? ']' : '';
  let w = 0;
  let depth = 0;
  let sup = false;
  const limit = close ? chars.length : Math.min(chars.length, start + 24);
  for (let i = start; i < limit; i++) {
    const c = chars[i];
    if (c === '^' || c === '_') { sup = true; continue; }
    if (!close) {
      if (c === ' ' || c === '\t' || c === '\u3000') break;
      if (i > start && '=<>+×÷→←⇌≈-'.includes(c)) break;
    }
    if (sup) {
      w += /[0-9]/.test(c) ? 0.45 : 0.38;
      if (!/[0-9.]/.test(c)) sup = false;
    } else if (c === ' ' || c === '\t' || c === '\u3000') {
      w += 0.30;
    } else if (/[0-9]/.test(c)) {
      w += 1.05;
    } else if (/[A-Za-z]/.test(c)) {
      w += 1.0;
    } else if (c === '∑') {
      w += 0.82;
    } else if (c === 'Δ' || c === '△') {
      w += 0.72;
    } else if (c === '(' || c === ')' || c === '[' || c === ']') {
      w += 1.0;
    } else {
      w += 0.9;
    }
    if (close) {
      if (c === open) depth++;
      else if (c === close) { depth--; if (!depth) break; }
    }
  }
  return w;
}

// Unicode 上标数字/正负号：转成 ^n 写法，交给公式的上下标排版
const SUP_MAP = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁺': '+', '⁻': '-', '⁼': '=' };
// Unicode 下标数字（MnO₄、H₂O）：直接还原成普通数字，
// 否则公式片段识别不到，₄ 会按普通字画出来、后面的 ^ 也会变成纸上的一个尖角
const SUB_MAP = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9', '₊': '+', '₋': '-', '₌': '=' };
// 科学计数法：乘号 + 10 + 正负号 + 数字（1.54×10-3、3.71×10 -5、×10-3mol）
const SCI_HEAD = /^[×✕✖xX*＊·][ \t]*10[ \t]*[-+][ \t]*\d+/;

/*
  把正文整理成公式排版能认的写法，同时记下每个整理后的字符对应原文的第几个字（origin）：
    - 减号统一成 ASCII（−、–、－ → -，＋ → +），否则电荷/指数识别不上
    - Unicode 下标还原成普通数字；Unicode 上标并成一个 ^（Fe³⁺ → Fe^3+）
    - 科学计数法补 ^（1.54×10-3 → 1.54×10^-3）
  整理会多出 ^、少掉空格，排完必须按 origin 把 charId 换回原文下标，
  否则文档/表格按 charId 切页会漏字，预览点击定位也会错位。
*/
function normalizeMathText(text, opt) {
  const src = Array.from(String(text == null ? '' : text).replace(/\r\n?/g, '\n'));
  const out = [];
  const origin = [];
  const sci = !(opt && opt.autoFormula === false);
  const sign = (c) => (c === '−' || c === '–' || c === '－' ? '-' : c === '＋' ? '+' : c);

  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    if (sci && /[×✕✖xX*＊·]/.test(ch)) {
      const seg = src.slice(i).map(sign);
      const m = SCI_HEAD.exec(seg.join(''));
      if (m) {
        const len = Array.from(m[0]).length;
        let k = 0;
        out.push(seg[k]); origin.push(i + k); k++; // 乘号
        while (k < len && /[ \t]/.test(seg[k])) { out.push(seg[k]); origin.push(i + k); k++; }
        out.push('1'); origin.push(i + k); k++;
        out.push('0'); origin.push(i + k); k++;
        while (k < len && /[ \t]/.test(seg[k])) k++; // 10 与符号之间的空格丢掉
        out.push('^'); origin.push(i + k); // 补出来的 ^
        out.push(seg[k]); origin.push(i + k); k++; // 指数符号
        while (k < len && /[ \t]/.test(seg[k])) k++;
        while (k < len && /[0-9]/.test(seg[k])) { out.push(seg[k]); origin.push(i + k); k++; }
        // 指数后紧跟单位（×10-3mol）时补一个空格：上标只吃到指数数字，
        // 单位留在基线，不会被一起抬成上标
        const after = src[i + len];
        if (after && /[A-Za-z]/.test(after)) { out.push(' '); origin.push(i + len); }
        i += len;
        continue;
      }
    }
    // ^(...)、^{...}、^(−3.20)：原文档常把指数整块括起来，括号不是内容，
    // 去掉括号和指数内空格，只保留 ^ 标记，交给上下标排版统一抬升
    if (sci && ch === '^') {
      let k = i + 1;
      while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++;
      const open = src[k];
      if (open === '(' || open === '{' || open === '（') {
        const close = open === '(' ? ')' : open === '{' ? '}' : '）';
        let e = k + 1;
        while (e < src.length && src[e] !== close && src[e] !== '\n') e++;
        const inner = src.slice(k + 1, e);
        if (e < src.length && src[e] === close && inner.length > 0 && inner.length <= 14
          && inner.every((c) => /[+\-−–－0-9. \tA-Za-z]/.test(c))) {
          out.push('^');
          origin.push(i);
          for (let q = k + 1; q < e; q++) {
            const c = sign(src[q]);
            if (c === ' ' || c === '\t') continue;
            out.push(c);
            origin.push(q);
          }
          i = e + 1;
          continue;
        }
      }
    }
    // Σ（希腊大写 Sigma）统一成 ∑，公式和正文都走同一套手绘求和号，避免字库缺字大小不齐
    if (ch === 'Σ') { out.push('∑'); origin.push(i); i++; continue; }
    // 标准态符号 ⦵（U+29B5）统一成 ⊖（U+2296）：公式识别字符集与手绘分支只需要认一个
    if (ch === '⦵') { out.push('⊖'); origin.push(i); i++; continue; }
    if (SUB_MAP[ch] !== undefined) { out.push(SUB_MAP[ch]); origin.push(i); i++; continue; }
    if (SUP_MAP[ch] !== undefined) {
      out.push('^'); origin.push(i);
      while (i < src.length && SUP_MAP[src[i]] !== undefined) { out.push(SUP_MAP[src[i]]); origin.push(i); i++; }
      continue;
    }
    // Δ1、Δi 这类写法把后面的数字/i 当下标排，Δ₁ 才不会被挤成跟 Δ 一样大的 1
    if ((ch === 'Δ' || ch === '△') && /[0-9i]/.test(src[i + 1] || '') && !/[A-Za-z0-9]/.test(src[i + 2] || '')) {
      out.push(sign(ch)); origin.push(i);
      out.push('_'); origin.push(i + 1);
      i++;
      continue;
    }
    out.push(sign(ch)); origin.push(i); i++;
  }
  return { text: out.join(''), origin };
}

/*
  Caveat 这类 TTF 单线化后，字形里会残留 2~5 单位的小碎段（Z 有 6 段、A/B/C/e/g 都有），
  落到纸上就是凭空出现的实心点。按字形单位判断：不足 24 单位（0.12 em）的笔画，
  只有自带点的字符才保留，其它一律丢掉。字形本身就很小（撇号、反引号）时整字保留。
*/
function isGlyphFragment(ch, stroke, bbox) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of stroke) {
    if (p[0] < x0) x0 = p[0];
    if (p[0] > x1) x1 = p[0];
    if (p[1] < y0) y0 = p[1];
    if (p[1] > y1) y1 = p[1];
  }
  if (Math.max(x1 - x0, y1 - y0) >= 24) return false;
  if (DOT_CHARS.test(ch)) return false;
  // t/f 的横画本来就短，不能按碎点删掉，否则 t 会写成没有横的 l
  if (/^[tf]$/.test(ch) && x1 - x0 >= 8 && y1 - y0 <= 6) return false;
  // 数字 1 是自绘字形，左上那一小笔是有意的起笔，不是单线化残留
  if (ch === '1') return false;
  return Math.max(bbox.maxX - bbox.minX, bbox.maxY - bbox.minY) >= 40;
}

/* 化学式上下标：数字底边相对基线的偏移（em），上标正负号按字形中心对齐 */
const CHEM_SUB = 0.26;
const CHEM_SUP = 0.34;
const CHEM_SUP_SIGN = 0.20;

/* 公式里拉丁字母/数字的分类缩放：保证大写等高、数字统一，同时保留手写字形 */
function chemGlyphScale(font, glyph, ch, size) {
  const b = glyph.bbox;
  const bw = Math.max(1, b.maxX - b.minX);
  const bh = Math.max(1, b.maxY - b.minY);
  if (/[A-Z]/.test(ch)) return { s: (size * 0.68) / Math.max(20, bh), mode: 'base' };
  if (/[0-9]/.test(ch)) return { s: (size * 0.58) / Math.max(20, bh), mode: 'base' };
  if (/[a-z]/.test(ch)) {
    // 小写按 x 高度统一缩放，l/h 这类升部自然高一些，但不超过 0.72 字格
    const s = Math.min((size * 0.44) / Math.max(20, lowerRef(font)), (size * 0.72) / Math.max(20, bh));
    return { s, mode: 'base' };
  }
  if (ch === '+' || ch === '-' || ch === '=') {
    return { s: (size * 0.5) / Math.max(40, opRef(font)), mode: 'mid' };
  }
  if (ch === '(' || ch === ')' || ch === '[' || ch === ']') {
    return { s: (size * 0.92) / Math.max(40, bh), mode: 'mid' };
  }
  // 公式里的中文（如 E(池) 的“池”）按正文字号写，底边落在基线上
  if (ch.codePointAt(0) >= 0x2e80) {
    return { s: Math.min((size * 0.88) / Math.max(20, bh), (size * 0.88) / Math.max(20, bw)), mode: 'base' };
  }
  return { s: Math.min((size * 0.6) / Math.max(20, bh), (size * 0.6) / Math.max(20, bw)), mode: 'mid' };
}

/*
  公式/元素符号的手写差异：同一个字母、数字每次出现时字形轻微不同，
  但推进宽度、上下标位置、字号层级都不变，化学式仍保持规范排版。
  幅度接近正文英文，避免公式里的数字和字母像排版字体一样整齐划一。
*/
const FORMULA_VAR = { scale: 0.075, rotate: 3.8, shear: 2.0, shift: 0.045 };
function formulaVariant(rng, size) {
  const sh = FORMULA_VAR.shift * (size || 6);
  return {
    sx: 1 + rng.gauss() * FORMULA_VAR.scale,
    sy: 1 + rng.gauss() * FORMULA_VAR.scale,
    rot: (rng.gauss() * FORMULA_VAR.rotate * Math.PI) / 180,
    shear: Math.tan((rng.gauss() * FORMULA_VAR.shear * Math.PI) / 180),
    dx: rng.gauss() * sh,
    dy: rng.gauss() * sh,
  };
}
// 以字形中心为原点做轻微缩放/倾斜/旋转，不改推进宽度
function variantPoints(pts, v, cx, cy) {
  if (!v) return pts;
  const c = Math.cos(v.rot);
  const s = Math.sin(v.rot);
  for (const p of pts) {
    let ax = (p[0] - cx) * v.sx;
    const ay = (p[1] - cy) * v.sy;
    ax += ay * v.shear;
    p[0] = cx + ax * c - ay * s + v.dx;
    p[1] = cy + ax * s + ay * c + v.dy;
  }
  return pts;
}

function layoutChem(text, fonts, st, rng, opt) {
  const strokes = [];
  const missing = new Map();
  const chars = Array.from(text.replace(/\r\n?/g, '\n'));
  const unitMap = unitBreakMap(chars);
  const size = st.size;
  // 化学式里的字符贴紧一些：元素符号之间、运算符与式子之间都收紧
  const gapLetter = size * 0.035;
  const gapOp = size * 0.09;
  // 每页纸张与四边留白（与普通排版共用同一套 pageProfiles）
  const profiles = opt.pageProfiles && opt.pageProfiles.length ? opt.pageProfiles : null;
  const profileAt = (pg) => (profiles ? profiles[Math.min(Math.max(0, pg | 0), profiles.length - 1)] : null);
  const pageHeightAt = (pg) => {
    const pr = profileAt(pg);
    if (pr) return Math.max(10, pr.paperH - (pr.top || 0) - (pr.bottom || 0));
    return opt.paperH > 0 ? Math.max(10, opt.paperH - (opt.margin || 0) * 2) : 0;
  };
  const pageWidthAt = (pg) => {
    const pr = profileAt(pg);
    if (!pr) return opt.width > 0 ? opt.width : 0;
    const avail = Math.max(10, pr.paperW - (pr.left || 0) - (pr.right || 0));
    return opt.width > 0 ? Math.min(opt.width, avail) : avail;
  };
  let pageH = pageHeightAt(0);
  let maxW = pageWidthAt(0);

  // 前后最近的非空白字符：MnO4 - 这种把电荷写在空格后面的写法也能认出来
  const prevNonSpace = (j) => {
    let k = j - 1;
    while (k >= 0 && /[ \t\u3000]/.test(chars[k])) k--;
    return k >= 0 ? chars[k] : '';
  };
  const nextNonSpace = (j) => {
    let k = j;
    while (k < chars.length && /[ \t\u3000]/.test(chars[k])) k++;
    return k < chars.length ? chars[k] : '';
  };
  // 这个 +/− 是不是离子电荷：前面是化学式，后面不再接式子
  const isChargeSignAt = (j) => {
    const s = chars[j];
    if (s !== '+' && s !== '-') return false;
    if (s === '-' && chars[j + 1] === '>') return false;
    return /[A-Za-z0-9)\]]/.test(prevNonSpace(j))
      && !/[A-Za-z0-9(\[]/.test(nextNonSpace(j + 1));
  };
  // SO42-、Cr2O72- 这类没写 ^ 的电荷：数字串的最后一位是电荷数，排成上标。
  // 只有连续两位以上才拆，MnO4- 的 4 仍然按下标处理；
  // 单个数字只有在元素符号的小写字母后（Mn2+、Fe3+、Ca2+）才当电荷数
  const isChargeMagnitude = (i) => {
    if (!/[0-9]/.test(chars[i] || '')) return false;
    let a = i;
    while (a > 0 && /[0-9]/.test(chars[a - 1])) a--;
    if (i === a && !/[a-z]/.test(chars[i - 1] || '')) return false;
    const d = Number(chars[i]);
    if (!(d >= 1 && d <= 4)) return false;
    let k = i + 1;
    while (k < chars.length && /[ \t\u3000]/.test(chars[k])) k++;
    return isChargeSignAt(k);
  };

  let page = 0;
  let y = 0;
  let x = 0;

  const add = (pts) => {
    if (!pts || pts.length < 2) return;
    strokes.push({
      pts,
      feed: clamp(st.speed * (1 + rng.gauss() * st.speedJitter * 0.4), 300, 7000),
      z: opt.penDown + rng.gauss() * st.zJitter * 0.25,
      page,
    });
  };

  const newline = () => {
    x = 0;
    y += size * st.lineSpacing;
    if (pageH > 0 && y > pageH) {
      page++;
      pageH = pageHeightAt(page);
      maxW = pageWidthAt(page);
      y = 0;
    }
  };

  let lockBreak = false; // 单位链（6 mol L^-1）内部不允许折行
  let lockEnd = 0;
  const ensure = (w) => {
    if (lockBreak) return;
    if (maxW > 0 && x > 0 && x + w > maxW) newline();
  };

  const glyphScale = (font, glyph, ch) => chemGlyphScale(font, glyph, ch, size);

  // 画一个字形，返回宽度（mm）。优先用手写字库里的字形（更有手写感），
  // 字库缺这个字符时才退回 Hershey 标准单线字形。
  // dry=true 时只量宽度、不落笔也不消耗随机数，用于整段化学式折行
  const drawGlyph = (ch, oyShift, scaleMul, gapAfter, dry) => {
    const cp = ch.codePointAt(0);
    // Δ / △：字库和 Hershey 都没有这个字，手绘一个略歪的三角形
    if (ch === 'Δ' || ch === '△') {
      const w = size * 0.70 * scaleMul;
      if (!dry) {
        for (const s of deltaStrokes(x + size * 0.02, y + oyShift, size * scaleMul, rng)) {
          const pts = thin(s, opt.minStep);
          if (pts.length >= 2) add(pts);
        }
        x += w + gapAfter;
      }
      return w;
    }
    const picked = formulaGlyph(fonts, cp, opt.latinFont);
    if (picked) {
      const { glyph, font } = picked;
      const b = glyph.bbox;
      const gs = glyphScale(font, glyph, ch);
      const s = gs.s * scaleMul;
      const cy = (b.minY + b.maxY) / 2;
      const baseY = gs.mode === 'base'
        ? y + oyShift - b.maxY * s
        : y - size * 0.30 + oyShift - cy * s;
      const w0 = (b.maxX - b.minX) * s;
      if (!dry) {
        const amp = Math.min(0.03, st.wobble * 0.8);
        const v = formulaVariant(rng, size);
        const gcx = x + w0 / 2;
        const gcy = baseY + ((b.minY + b.maxY) / 2) * s;
        for (const unitStroke of glyph.strokes) {
          if (isGlyphFragment(ch, unitStroke, b)) continue;
          const pts = unitStroke.map(([ux, uy]) => [x + (ux - b.minX) * s, baseY + uy * s]);
          if (amp > 0) {
            const wx = makeWave(rng, amp, 1);
            const wy = makeWave(rng, amp, 1);
            let acc = rng.range(0, 50);
            for (let k = 0; k < pts.length; k++) {
              if (k) acc += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
              pts[k][0] += wx(acc * 1.2);
              pts[k][1] += wy(acc * 1.2);
            }
          }
          add(variantPoints(pts, v, gcx, gcy));
        }
      }
      const w = w0;
      if (!dry) x += w + gapAfter;
      return w;
    }

    const hg = hersheyGlyph(cp);
    if (hg) {
      const s = (size * 0.68 / HERSHEY_CAP) * scaleMul;
      const baseY = y + oyShift;
      if (!dry) {
        const amp = Math.min(0.03, st.wobble * 0.8);
        const v = formulaVariant(rng, size);
        const gcx = x + ((hg.maxX - hg.minX) / 2) * s;
        const gcy = baseY + ((hg.minY + hg.maxY) / 2 - HERSHEY_BASE) * s;
        for (const stk of hg.strokes) {
          const pts = stk.map(([hx, hy]) => [x + (hx - hg.minX) * s, baseY + (hy - HERSHEY_BASE) * s]);
          if (amp > 0) {
            const wx = makeWave(rng, amp, 1);
            const wy = makeWave(rng, amp, 1);
            let acc = rng.range(0, 50);
            for (let k = 0; k < pts.length; k++) {
              if (k) acc += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
              pts[k][0] += wx(acc * 1.2);
              pts[k][1] += wy(acc * 1.2);
            }
          }
          add(variantPoints(pts, v, gcx, gcy));
        }
      }
      const minW = size * (/[a-z]/.test(ch) ? 0.24 : 0.32);
      const w = Math.max((hg.maxX - hg.minX) * s, minW * scaleMul);
      if (!dry) x += w + gapAfter;
      return w;
    }

    if (!dry) {
      missing.set(ch, (missing.get(ch) || 0) + 1);
      x += size * 0.35;
    }
    return 0;
  };

  // 量一段连续化学符号的总宽（不落笔），遇到空格、中文、箭头就断开
  const isChemRunChar = (c) => !!c && /[A-Za-z0-9()\[\]^+\-]/.test(c);
  const measureChemRun = (from, to) => {
    let w = 0;
    let prevF = false;
    let sup2 = false;
    for (let j = from; j < to; j++) {
      const c = chars[j];
      if (/[A-Za-z]/.test(c)) {
        w += drawGlyph(c, 0, 1, gapLetter, true) + gapLetter;
        prevF = true;
        sup2 = false;
      } else if (/[0-9]/.test(c)) {
        const g = (sup2 || prevF) ? gapLetter * 0.6 : gapLetter;
        w += drawGlyph(c, sup2 ? -size * CHEM_SUP : prevF ? size * CHEM_SUB : 0, sup2 ? 0.58 : prevF ? 0.62 : 1, g, true) + g;
        sup2 = false;
      } else if (c === '^') {
        sup2 = true;
      } else if (c === '(' || c === ')' || c === '[' || c === ']') {
        w += drawGlyph(c, 0, 1, gapLetter, true) + gapLetter;
        prevF = true;
        sup2 = false;
      } else if (c === '+' || c === '-') {
        const charge = sup2 || isChargeSignAt(j);
        if (charge) {
          w += drawGlyph(c, -size * CHEM_SUP_SIGN, 0.58, gapLetter * 0.6, true) + gapLetter * 0.6;
        } else {
          // 普通运算符：和主循环一样左右各留 gapOp
          w += drawGlyph(c, 0, 1, gapOp, true) + gapOp * 2;
        }
        prevF = false;
      }
    }
    return w;
  };

  const arrow = (kind) => {
    const len = size * 1.35;
    ensure(len + gapOp * 2);
    x += gapOp;
    if (kind === 'rev' || kind === 'eq') {
      // ⇌ / ⇋ 用标准鱼叉箭头（每支只带一条倒钩）；⇄ 才画两支满箭头
      const rev = kind === 'rev';
      const opt2 = rev ? { head: 0.30, spread: 0.52, harpoon: true } : { head: 0.26, spread: 0.46 };
      const y1 = y - size * 0.54;
      const y2 = y - size * 0.22;
      for (const s of arrowStrokes(x, y1, x + len, y1, opt2)) add(s);
      for (const s of arrowStrokes(x + len, y2, x, y2, opt2)) add(s);
    } else if (kind === 'left') {
      const yy = y - size * 0.33;
      for (const s of arrowStrokes(x + len, yy, x, yy)) add(s);
    } else {
      const yy = y - size * 0.33;
      for (const s of arrowStrokes(x, yy, x + len, yy)) add(s);
    }
    x += len + gapOp;
  };

  const stateArrow = (up) => {
    ensure(size * 0.6);
    const h = size * 0.52;
    const px = x + size * 0.12;
    if (up) {
      const top = y - h;
      for (const s of arrowStrokes(px, y - size * 0.02, px, top, { head: 0.20 })) add(s);
    } else {
      // ↓ 像印刷体一样立在基线上，箭头落在基线，不和下标挤在一起
      const tip = y;
      const top = tip - h;
      for (const s of arrowStrokes(px, top, px, tip, { head: 0.20 })) add(s);
    }
    x += size * 0.46;
  };

  const dot = (level = 0.30, R = size * 0.036, xoff = 0.10, adv = 0.24) => {
    ensure(size * 0.4);
    // 结晶水点：小螺旋填实，落笔后是一个实心点，不是空心圆
    const px = x + size * xoff;
    const py = y - size * level;
    const spiral = [];
    for (let k = 0; k <= 56; k++) {
      const t = k / 56;
      const a = t * Math.PI * 2 * 5.5;
      const r = R * (1 - t * 0.94);
      spiral.push([px + Math.cos(a) * r, py + Math.sin(a) * r]);
    }
    add(spiral);
    x += size * adv;
  };

  // 公式模式里的中文：同样避免同一个字每次都用同一套字库
  const cjkSeen = new Map();
  let cjkTick = 0;

  const cjk = (ch) => {
    ensure(size);
    const cp = ch.codePointAt(0);
    cjkTick++;
    const seen = cjkSeen.get(cp);
    const repeat = !!seen && cjkTick - seen.at <= 40;
    const picked = pickGlyph(fonts, cp, rng, repeat ? seen.font : null);
    if (!picked) { missing.set(ch, (missing.get(ch) || 0) + 1); x += size; return; }
    const { glyph, font } = picked;
    cjkSeen.set(cp, { font, at: cjkTick });
    // 化学模式里的中文同样逐字变化：换库 + 字形形变，不再像复制粘贴
    const sameFont = repeat && font === seen.font;
    const vb = repeat ? (sameFont ? 1.55 : 1.15) : 1;
    const b = glyph.bbox;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const ref = fontRef(font);
    const s = (size / ref) * (1 + rng.gauss() * st.charScale);
    const asp = rng.gauss() * st.charAspect;
    const fit = Math.min(1, (size * 1.1) / Math.max(1, Math.max(bw, bh) * s));
    const sx = s * (1 + asp) * fit;
    const sy = s * (1 - asp * 0.7) * fit;
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    const rot = ((rng.gauss() * st.charRotate) * Math.PI) / 180;
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    const shear = Math.tan(((rng.gauss() * st.charShear) * Math.PI) / 180);
    const ox = x + size / 2 + rng.gauss() * st.charX;
    const oy = y - size * 0.5 + rng.gauss() * st.charY;
    const warp = st.glyphWarp * vb;
    const wa = [rng.gauss() * 0.45, rng.gauss() * 0.45, rng.gauss() * 0.5, rng.gauss() * 0.4].map((v) => v * warp);
    const wb = [rng.gauss() * 0.45, rng.gauss() * 0.45, rng.gauss() * 0.5, rng.gauss() * 0.4].map((v) => v * warp);
    for (const unitStroke of glyph.strokes) {
      const sox = rng.gauss() * st.strokeShift * vb;
      const soy = rng.gauss() * st.strokeShift * vb;
      const raw = unitStroke.map(([ux, uy]) => {
        let px = (ux - cx) * sx;
        let py = (uy - cy) * sy;
        px += py * shear;
        const u = (ux - cx) / ref;
        const v = (uy - cy) / ref;
        const du = wa[0] * u + wa[1] * v + wa[2] * u * v + wa[3] * (u * u - 0.25);
        const dv = wb[0] * u + wb[1] * v + wb[2] * u * v + wb[3] * (v * v - 0.25);
        px += du * ref * s + sox;
        py += dv * ref * s + soy;
        return [ox + px * cos - py * sin, oy + px * sin + py * cos];
      });
      add(raw);
    }
    x += size * (1 + st.track);
  };

  let prevFormula = false;
  let sup = false;
  let chemRunEnd = 0; // 当前化学式整段已经量过宽度的结束位置

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (i >= lockEnd) lockBreak = false;

    if (ch === '\n') { newline(); prevFormula = false; sup = false; continue; }

    if (ch === ' ' || ch === '\t' || ch === '\u3000') {
      // 电荷前的空格吞掉：MnO4 - 的负号要贴在右上角，不能浮在半空
      let k = i + 1;
      while (k < chars.length && /[ \t\u3000]/.test(chars[k])) k++;
      if (isChargeSignAt(k)) continue;
      // 化学式里运算符两侧、数值与单位之间同样收紧
      const prevC = chars[i - 1] || '';
      const nextC = chars[i + 1] || '';
      const sp = isMathOperator(prevC) || isMathOperator(nextC) ? (st.symbolGap ?? 0.18)
        : isUnitGap(chars, i) ? (st.unitGap ?? 0.22) : 0.4;
      ensure(size * sp);
      x += size * (ch === '\t' ? 0.9 : ch === '\u3000' ? 1 : sp);
      prevFormula = false;
      sup = false;
      continue;
    }

    if (ch === '-' && chars[i + 1] === '>') { arrow('one'); i++; prevFormula = false; sup = false; continue; }
    if (ch === '<' && chars[i + 1] === '=' && chars[i + 2] === '>') { arrow('rev'); i += 2; prevFormula = false; sup = false; continue; }
    if (ch === '→') { arrow('one'); prevFormula = false; sup = false; continue; }
    if (ch === '←') { arrow('left'); prevFormula = false; sup = false; continue; }
    if (ch === '⇌' || ch === '⇋') { arrow('rev'); prevFormula = false; sup = false; continue; }
    if (ch === '⇄') { arrow('eq'); prevFormula = false; sup = false; continue; }
    if (ch === '↑') { stateArrow(true); prevFormula = false; sup = false; continue; }
    if (ch === '↓') { stateArrow(false); prevFormula = false; sup = false; continue; }

    if (ch === '^') { sup = true; continue; }
    if (ch === '·' || ch === '・') { dot(); prevFormula = false; sup = false; continue; }

    // 整段化学式一起折行：KMnO4、MnO4^2- 不在行末被拆成两半。
    // 只有整段能放进一整行时才这么做，超长式子仍按字符折行，避免溢出纸面
    if (isChemRunChar(ch) && !isChemRunChar(chars[i - 1])
      && (/[A-Za-z(]/.test(ch) || /[A-Za-z]/.test(chars[i + 1] || ''))) {
      let j = i;
      while (j < chars.length && isChemRunChar(chars[j])) j++;
      const runW = measureChemRun(i, j);
      if (runW > 0 && (maxW <= 0 || runW <= maxW)) {
        ensure(runW);
        // 整段放得下：段内字符不再各自判断换行，否则最后一个字母会被 0.8em 的余量挤下去
        chemRunEnd = j;
      }
    }

    if (/[A-Za-z]/.test(ch)) {
      if (i >= chemRunEnd) ensure(size * 0.8);
      drawGlyph(ch, 0, 1, gapLetter);
      prevFormula = true;
      sup = false;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      // 数量 + 单位整组量宽：行末放不下时一起换行，不把 L^-1 单独甩下去
      const gEnd = unitMap.groupEnd[i];
      if (gEnd > 0) {
        let gw = 0;
        for (let q = i; q < gEnd;) {
          if (chars[q] === ' ' || chars[q] === '\t') {
            gw += size * (st.unitGap ?? 0.22);
            q++;
            continue;
          }
          let e = q;
          while (e < gEnd && chars[e] !== ' ' && chars[e] !== '\t') e++;
          gw += measureChemRun(q, e);
          q = e;
        }
        if (maxW <= 0 || gw <= maxW) {
          ensure(gw);
          lockBreak = true;
          lockEnd = gEnd;
        }
      }
      if (i >= chemRunEnd) ensure(size * 0.6);
      const asSup = sup || (!sup && prevFormula && isChargeMagnitude(i));
      if (asSup) {
        // 上标紧挨着下标数字时拉开一点，4 和 2 不要挤在一起
        if (/[0-9]/.test(chars[i - 1] || '')) x += size * 0.05;
        drawGlyph(ch, -size * CHEM_SUP, 0.58, gapLetter * 0.6);
      } else if (prevFormula) {
        drawGlyph(ch, size * CHEM_SUB, 0.62, gapLetter * 0.6);
      } else {
        drawGlyph(ch, 0, 1, gapLetter);
      }
      continue;
    }

    if (ch === '+' || ch === '-') {
      // ^ 后面的电荷，或紧跟在化学式后的裸电荷（OH-、H+、MnO4 -），都写成上标
      const next = chars[i + 1] || '';
      const charge = sup || isChargeSignAt(i);
      if (charge) {
        drawGlyph(ch, -size * CHEM_SUP_SIGN, 0.58, gapLetter * 0.6);
        prevFormula = false;
        // 指数里的负号（mol^-1）：后面的数字仍是上标
        if (!/[0-9]/.test(next)) sup = false;
        continue;
      }
      ensure(size * 0.8 + gapOp * 2);
      x += gapOp;
      drawGlyph(ch, 0, 1, gapOp);
      prevFormula = false;
      sup = false;
      continue;
    }

    if (ch === '=') {
      ensure(size * 0.8 + gapOp * 2);
      x += gapOp;
      drawGlyph(ch, 0, 1, gapOp);
      prevFormula = false;
      sup = false;
      continue;
    }

    if (ch === '(' || ch === '[') {
      if (i >= chemRunEnd) ensure(size * 0.8);
      drawGlyph(ch, 0, 1, gapLetter * 0.5);
      prevFormula = false;
      sup = false;
      continue;
    }

    if (ch === ')' || ch === ']') {
      if (i >= chemRunEnd) ensure(size * 0.8);
      drawGlyph(ch, 0, 1, gapLetter * 0.5);
      prevFormula = true;
      sup = false;
      continue;
    }

    if (ch === '.') { dot(0.048, size * 0.036, 0.17, 0.40); prevFormula = false; sup = false; continue; }

    if (ch.codePointAt(0) >= 0x2e80) { cjk(ch); prevFormula = false; sup = false; continue; }

    ensure(size * 0.7);
    drawGlyph(ch, 0, 1, gapLetter * 0.6);
    prevFormula = false;
    sup = false;
  }

  return { strokes, missing };
}

/*
  自动识别正文里的化学式/科学公式片段：
    - H2O、CO2、CaCO3、Ca(OH)2、Fe^3+、2H2 + O2 = 2H2O、2KClO3 -> 2KCl + 3O2↑
    - 也支持用 $...$ 显式包住任意公式（AI 输出时用这个标记）
  只返回片段范围，排版时只对这些片段用紧凑、等高的标准字形，其余内容不受影响。
*/
// 电荷尾巴：支持 ^3+ / ^2- 写法，也支持紧贴或隔一个空格的裸电荷（OH-、H+、MnO4 -）
// 只要符号后面紧跟的不是化学字符（2H2+O2 里的 +）或中文（H2O-说明 里的 -），就当电荷
const CHARGE_TAIL = String.raw`(?:\^[\d+\-]+|[ \t]*[+\-](?![ \t]*[A-Za-z0-9(\[\u4e00-\u9fff]))?`;
// 支持 [Cu(NH3)4]^2+ 这类配合物：方括号整体作为一个操作数，后面的电荷一起识别
const FORMULA_OPERAND = String.raw`(?:\[[A-Z][^\]\n]*\]` + CHARGE_TAIL + String.raw`|(?:(?:\d*[A-Z][a-z]?\d*)|(?:\((?:\d*[A-Z][^)\n]*)\)\d*))+` + CHARGE_TAIL + String.raw`|\d+)[↑↓]?`;
const FORMULA_RE = new RegExp(
  FORMULA_OPERAND + String.raw`(?:[ \t]*(?:->|<=>|[+\-·=]|→|←|⇌|⇄|⇋)[ \t]*` + FORMULA_OPERAND + ')*',
  'g'
);
// 同位素写法：^14C、^235U，前面的质量数按上标排
const ISOTOPE_RE = /\^\d+[A-Z][a-z]?/g;

function findFormulaSpans(chars) {
  const spans = [];
  const text = chars.join('');

  // $...$ 显式标记（AI/用户都可以用）
  let open = -1;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '$') {
      if (open < 0) open = i;
      else {
        if (i - open > 1) spans.push({ start: open + 1, end: i, explicit: true });
        open = -1;
      }
    }
  }

  const idxMap = [];
  let ci = 0;
  for (const ch of chars) {
    for (let k = 0; k < ch.length; k++) idxMap.push(ci);
    ci++;
  }
  idxMap.push(chars.length);

  FORMULA_RE.lastIndex = 0;
  let m;
  while ((m = FORMULA_RE.exec(text))) {
    let s = m.index;
    let e = m.index + m[0].length;
    while (s < e && /[ \t]/.test(text[s])) s++;
    while (e > s && /[ \t]/.test(text[e - 1])) e--;
    if (e - s < 2) continue;
    const body = text.slice(s, e);
    if (!/[A-Za-z]/.test(body)) continue;

    const groups = (body.match(/[A-Z][a-z]?\d*/g) || []).length;
    const hasDigit = /[A-Za-z]\d/.test(body) || /\)\d/.test(body);
    const hasMarker = /[\^→⇌↑↓]/.test(body) || /->|<=>/.test(body);
    const hasCharge = /[A-Za-z0-9)\]][+\-]$/.test(body);
    const hasOper = /[+\-·=]/.test(body);
    if (!(hasDigit || hasMarker || hasCharge || groups >= 2 || (hasOper && groups >= 2))) continue;

    const cs = idxMap[s];
    const ce = idxMap[e];
    if (cs == null || ce == null) continue;
    // 已经在 $...$ 里的或与已识别片段重叠的不重复识别
    if (spans.some((sp) => cs < sp.end && ce > sp.start)) continue;
    spans.push({ start: cs, end: ce });
  }

  // 同位素（^14C）：没有其它公式特征，单独扫一遍
  ISOTOPE_RE.lastIndex = 0;
  while ((m = ISOTOPE_RE.exec(text))) {
    const cs = idxMap[m.index];
    const ce = idxMap[m.index + m[0].length];
    if (cs == null || ce == null) continue;
    if (spans.some((sp) => cs < sp.end && ce > sp.start)) continue;
    spans.push({ start: cs, end: ce });
  }

  // 单位/幂次表达式：g·mol^-1、m·s^-2、10^-3、x^2、K_a 这类小写开头、没有元素大写字母的写法，
  // 主表达式匹配不到，这里以 ^ / _ 为锚点向左右扩展成公式片段，避免把标记原样写出来
  for (let i = 0; i < text.length; i++) {
    const mark = text[i];
    if (mark !== '^' && mark !== '_') continue;
    const cs0 = idxMap[i];
    const ce0 = idxMap[i + 1];
    if (cs0 == null || ce0 == null) continue;
    // 只跳过 $...$ 显式公式；主公式识别出的片段（如 mol·L^-1 里只认到 L^-1）
    // 还要让这里的锚点向左扩展，把前面的 mol· 一起并入公式排版，乘号点才不会被拆到正文里
    if (spans.some((sp) => sp.explicit && cs0 < sp.end && ce0 > sp.start)) continue;
    const isSup = mark === '^';
    let r = i + 1;
    // 上标可以是负指数（^-pH、^-1）、小数指数（^-3.20），下标只跟数字/字母/希腊字母。
    // 小数点后面必须还是数字才算进指数，避免把句号吞进公式
    while (r < text.length && (isSup
      ? (/[\d+\-A-Za-z\u0370-\u03ff]/.test(text[r]) || (text[r] === '.' && /\d/.test(text[r + 1] || '')))
      : /[\dA-Za-z\u0370-\u03ff]/.test(text[r]))) r++;
    if (r === i + 1) continue;
    let l = i;
    while (l > 0 && /[A-Za-z0-9+\-·・/().%\[\]_\u0370-\u03ff]/.test(text[l - 1])) l--;
    if (l === i) continue;
    if (!/[A-Za-z0-9\u0370-\u03ff]/.test(text.slice(l, i))) continue;
    const cs = idxMap[l];
    const ce = idxMap[r];
    if (cs == null || ce == null) continue;
    // 和已识别的公式片段重叠时向上合并：g·mol^-1、[A]^m 这类写法
    // 前半截已经是公式，不能因为重叠就把 ^ 漏在公式外面
    const hit = spans.find((sp) => cs < sp.end && ce > sp.start);
    if (hit) {
      hit.start = Math.min(hit.start, cs);
      hit.end = Math.max(hit.end, ce);
      continue;
    }
    spans.push({ start: cs, end: ce });
  }

  // 整行数学版式：一行除了少量中文（如「平均」「实验」）外几乎全是数学字符且含等号/关系符时，
  // 整行交给公式排版。否则 ^2、√[...]、Σ 这些写法会被拆成正文片段，^ 和括号原样画在纸上
  const MATH_LINE_CH = /[A-Za-z0-9\u0370-\u03ff\u2160-\u217f\u2200-\u22ff°℃⊖⦵±×÷·/^_=+\-()\[\]{}<>≈≤≥→←⇌⇄⇋↑↓.,;:'%√∫∏∞|!（）\s\u3000]/;
  const EQ_NUM_TAIL = /[\s\u3000]+[（(]\s*\d+\s*[-–—]\s*\d+\s*[）)]\s*$/;
  let lineStart = 0;
  for (let lineEnd = 0; lineEnd <= chars.length; lineEnd++) {
    if (lineEnd < chars.length && chars[lineEnd] !== '\n') continue;
    let a = lineStart;
    let b = lineEnd;
    lineStart = lineEnd + 1;
    while (a < b && /[\s\u3000]/.test(chars[a])) a++;
    while (b > a && /[\s\u3000]/.test(chars[b - 1])) b--;
    if (b - a < 4) continue;
    // 行尾式号 (3-7) 不并入公式，仍按正文写在右侧
    let bodyEnd = b;
    const rawLine = chars.slice(a, b).join('');
    const mTail = EQ_NUM_TAIL.exec(rawLine);
    if (mTail) {
      bodyEnd = a + Array.from(rawLine.slice(0, rawLine.length - mTail[0].length).replace(/[\s\u3000]+$/, '')).length;
      if (bodyEnd - a < 3) continue;
    }
    const body = chars.slice(a, bodyEnd);
    const bodyText = body.join('');
    if (!/[=≈≤≥→←⇌⇄⇋]/.test(bodyText)) continue;
    if (!/[A-Za-z\u0370-\u03ff]/.test(bodyText)) continue;
    let cjk = 0, bad = false, run = 0;
    for (const c of body) {
      if (/[\u4e00-\u9fff]/.test(c)) {
        cjk++;
        run++;
        if (run > 2 || cjk > 4) { bad = true; break; }
        continue;
      }
      run = 0;
      if (/[，。；：！？、]/.test(c) || !MATH_LINE_CH.test(c)) { bad = true; break; }
    }
    if (bad) continue;
    for (let k = spans.length - 1; k >= 0; k--) {
      const sp = spans[k];
      if (sp.start >= a && sp.end <= bodyEnd) spans.splice(k, 1);
    }
    spans.push({ start: a, end: bodyEnd, wholeLine: true });
  }

  spans.sort((a, b) => a.start - b.start);
  return spans;
}

/*
  单位链：数量 + 单位（2 mol L^-1、18.0 g·mol^-1、500 g）不能因为行末放不下就拆开。
  groupEnd[i]：i 是数字开头且后面跟着单位时，整组的结束位置（没有则为 -1）
  noBreak[i]：1 表示不能在 i 之前折行（i 是单位链里某个记号的起点）
*/
function unitBreakMap(chars) {
  const tokChar = /[A-Za-z0-9.^\-·\/%°⊖⦵μΩ]/;
  const unitWords = new Set([
    'mol', 'mmol', 'μmol', 'kmol', 'g', 'kg', 'mg', 'μg', 'L', 'mL', 'μL', 'dL',
    's', 'ms', 'min', 'h', 'd', 'K', '℃', 'Pa', 'kPa', 'MPa', 'J', 'kJ', 'cal',
    'kcal', 'eV', 'V', 'mV', 'A', 'mA', 'Ω', 'Hz', 'kHz', 'MHz', 'M', 'mM',
    'N', 'W', 'kW', 'rpm',
  ]);
  const readTok = (k) => {
    let e = k;
    while (e < chars.length && tokChar.test(chars[e])) e++;
    return { s: k, e, t: chars.slice(k, e).join('') };
  };
  const isUnitTok = (t, first) => {
    if (!/^[A-Za-zμΩ%°⊖⦵]/.test(t)) return false;
    // 数字后紧跟的第一个记号按单位看（mol、g、K、L）
    if (first) return true;
    // 后面的只认明显的单位延续：mol、mL、L^-1、g·mol^-1
    return /[·\/\^]/.test(t) || unitWords.has(t);
  };
  const groupEnd = new Int32Array(chars.length).fill(-1);
  const noBreak = new Uint8Array(chars.length);
  for (let i = 0; i < chars.length; i++) {
    const w = readTok(i);
    if (w.e === i) continue;
    if (/^\d+(?:\.\d+)?$/.test(w.t)) {
      // 数字（含小数点）整体不拆行：4.7570 不能断成行尾 4. 和下一行 7570
      for (let q = i + 1; q < w.e; q++) noBreak[q] = 1;
      let k = w.e;
      let first = true;
      let last = w.e;
      while (k < chars.length) {
        let s = k;
        while (s < chars.length && (chars[s] === ' ' || chars[s] === '\t')) s++;
        if (s >= chars.length) break;
        const u = readTok(s);
        if (u.e === s || !isUnitTok(u.t, first)) break;
        noBreak[u.s] = 1;
        last = u.e;
        k = u.e;
        first = false;
      }
      if (last > w.e) {
        groupEnd[i] = last;
        // 整组内部都不折行：mol/L 不能在 / 后面把 L 甩到下一行
        for (let q = i + 1; q < last; q++) {
          if (!/\s/.test(chars[q])) noBreak[q] = 1;
        }
      }
    }
    i = w.e - 1;
  }
  const parenEnd = new Int32Array(chars.length).fill(-1);
  const exprEnd = new Int32Array(chars.length).fill(-1);
  const wordCh = (c) => !!c && /[A-Za-z0-9'\u2019^\-]/.test(c);
  // 紧凑括号整体不拆：(3-9)、(3.06%)、[c(H+)/c°] 等
  const closeOf = { '(': ')', '[': ']' };
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c !== '(' && c !== '[') continue;
    const stack = [closeOf[c]];
    let k = i + 1, ok = false;
    while (k < chars.length && k - i <= 20) {
      const cc = chars[k];
      if (cc === '\n') break;
      if (cc === '(' || cc === '[') stack.push(closeOf[cc]);
      else if (cc === ')' || cc === ']') {
        if (cc === stack[stack.length - 1]) {
          stack.pop();
          if (!stack.length) { ok = true; break; }
        } else break;
      }
      k++;
    }
    if (!ok) continue;
    const inner = chars.slice(i + 1, k);
    if (!inner.length || inner.length > 14) continue;
    if (inner.some((cc) => /[\s\u3000，。；：、？！]/.test(cc) || /[\u4e00-\u9fff]/.test(cc))) continue;
    parenEnd[i] = k + 1;
    for (let q = i + 1; q <= k; q++) noBreak[q] = 1;
  }
  // 短等式（pH = 6.86、pK° = 4.7570、c(H+) = 10^(-3.20)）整体不拆开
  const scanVal = (pos) => {
    let k = pos, depth = 0;
    while (k < chars.length && k - pos < 22) {
      const c = chars[k];
      if (c === '\n' || /[\s\u3000=≈<>≤≥，。；：、？！,;]/.test(c)) break;
      if (c === '(' || c === '[') { depth++; k++; continue; }
      if (c === ')' || c === ']') { if (depth === 0) break; depth--; k++; continue; }
      if (c === '×') break;
      if (/[A-Za-z0-9.^_+\-°⊖⦵%·\/\\μΩα-ωΑ-Ω⁰-⁹⁺⁻₀-₉]/.test(c)) { k++; continue; }
      break;
    }
    if (depth !== 0) return pos;
    return k;
  };
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (!/[A-Za-z0-9]/.test(c)) continue;
    if (wordCh(chars[i - 1])) continue;
    const e1 = scanVal(i);
    if (e1 <= i) continue;
    let p = e1;
    while (p < chars.length && (chars[p] === ' ' || chars[p] === '\t')) p++;
    if (!/[=≈<>≤≥]/.test(chars[p] || '')) continue;
    if (p + 1 < chars.length && chars[p] === '=' && chars[p + 1] === '=') p++;
    let q = p + 1;
    while (q < chars.length && (chars[q] === ' ' || chars[q] === '\t')) q++;
    const e2 = scanVal(q);
    if (e2 <= q) continue;
    if (e2 - i > 30) continue;
    exprEnd[i] = e2;
    for (let k = i + 1; k < e2; k++) {
      if (!/\s/.test(chars[k])) noBreak[k] = 1;
    }
  }
  return { groupEnd, noBreak, parenEnd, exprEnd };
}

function layout(text, fonts, st, rng, opt) {
  // ² ³ ¹ 这类 Unicode 上标、×10-3 这类科学计数法先转成 ^n 写法，交给公式排版统一处理；
  // 整理会多出 ^、少掉空格，排完按 origin 把 charId 换回原文下标，
  // 文档/表格按 charId 切页才不会漏字，预览点击定位也不会错位
  const norm = normalizeMathText(String(text), opt);
  const origin = norm.origin;
  const remapCharIds = (list) => {
    for (const s of list) {
      const id = Number(s.charId);
      if (Number.isFinite(id) && id >= 0 && id < origin.length) s.charId = origin[id];
    }
  };
  text = norm.text;
  if (opt.chem) {
    const r = layoutChem(text, fonts, st, rng, opt);
    remapCharIds(r.strokes);
    return r;
  }
  const strokes = [];
  const missing = new Map();
  const chars = Array.from(text.replace(/\r\n?/g, '\n'));
  const unitMap = unitBreakMap(chars);

  let lineNo = 0;
  let indentDrift = 0, rotDrift = 0, scaleDrift = 0, pitchDrift = 0;
  // 每页纸张与四边留白：pageProfiles[0] 对应首页，最后一个用于其余页。
  // 同一份内容可以首页写在一种纸上，续页换成另一种纸或另一种留白。
  const profiles = opt.pageProfiles && opt.pageProfiles.length ? opt.pageProfiles : null;
  const profileAt = (pg) => (profiles ? profiles[Math.min(Math.max(0, pg | 0), profiles.length - 1)] : null);
  const pageHeightAt = (pg) => {
    const pr = profileAt(pg);
    if (pr) return Math.max(10, pr.paperH - (pr.top || 0) - (pr.bottom || 0));
    return opt.paperH > 0 ? Math.max(10, opt.paperH - (opt.margin || 0) * 2) : 0;
  };
  const pageWidthAt = (pg) => {
    const pr = profileAt(pg);
    if (!pr) return opt.width;
    const avail = Math.max(10, pr.paperW - (pr.left || 0) - (pr.right || 0));
    return opt.width > 0 ? Math.min(opt.width, avail) : avail;
  };
  // 纸张高度（扣掉上下留白）：超过就翻页，坐标在新页内重新从 0 开始
  let pageH = pageHeightAt(0);
  let rightLimit = pageWidthAt(0);
  // 上下页边留白：每页随机多留一点，避免每页都从同一高度起笔
  const marginJitter = Math.max(0, st.pageMarginJitter || 0);
  // 整篇再随机下移一点，单页也能看出上下留白不一样
  const docTop = pageH > 0 ? rng.next() * marginJitter : 0;
  let pageTop = pageH > 0 ? rng.next() * marginJitter : 0;
  let pageLimit = pageH > 0 ? Math.max(st.size * 3, pageH - docTop - pageTop - rng.next() * marginJitter) : 0;
  let y = pageTop + st.size * (st.pageTopClear || 0);
  let page = 0;

  // 段落状态：段首缩进只作用于每个段落的第一行；行间速度做 AR(1) 平滑漂移
  let paraFirst = true;
  let paraSpeed = 1;
  let speedWander = 0;
  let pageNew = false;
  let previousLine = null;
  let charCursor = 0;
  let lastCjkFeed = null;

  // AI 逐行书写计划：第 n 行可单独指定行距、字号、抖动、速度倍率
  const planLines = st.plan && Array.isArray(st.plan.lines) ? st.plan.lines : null;
  const planAt = (i) => (planLines && planLines[i]) || {};
  // 疲惫感：行数越靠后，手越松、字越飘、笔越慢；翻页后稍微恢复一点
  let pageStartLine = 0;
  const fatigueAt = (i) => {
    const since = Math.max(0, i - pageStartLine);
    const base = pageStartLine > 0 ? st.fatigue * (1 - (st.pageReset || 0)) * 0.35 : 0;
    return Math.min(1, base + st.fatigue * Math.min(1, since / 18));
  };

  const nextPitch = () => {
    const pl = planAt(lineNo);
    const wave = 1 + Math.sin(lineNo * 0.85 + 0.6) * st.linePitchWave;
    const p = st.size * st.lineSpacing * wave
      * (1 + rng.gauss() * st.lineJitter * (1 + (st.linePitchVar || 0)))
      * (1 + (st.docPitchWave || 0) * Math.sin(lineNo * 0.31 + 0.2))
      * (1 + pitchDrift) * (1 + (pl.pitch || 0));
    pitchDrift = clamp(pitchDrift + rng.gauss() * st.lineDrift, -0.14, 0.14);
    return Math.max(p, st.size * 0.95);
  };

  const beginLine = () => {
    const f = fatigueAt(lineNo);
    const pl = planAt(lineNo);
    // 整篇趋势：越写越抖、字越斜、字号渐大/渐小
    const docK = Math.min(1, lineNo / 40);
    const jit = 1 + f + (pl.jitter || 0) + (st.docJitterTrend || 0) * docK;
    indentDrift = clamp(indentDrift + rng.gauss() * st.indentDrift * jit, -st.size * 0.7, st.size * 0.7);
    rotDrift = clamp(rotDrift + rng.gauss() * st.lineRotateDrift * jit, -3, 3);
    scaleDrift = clamp(scaleDrift + rng.gauss() * st.scaleDrift * jit, -0.07, 0.07);
    // 每行左右页边留白也随机：行首起点和折行右边界各自浮动
    const edgeJ = Math.max(0, st.edgeJitter || 0);
    const edgeShift = rng.gauss() * edgeJ * 0.55 * jit;
    const rightInset = rng.next() * edgeJ * jit;
    // 词/行级连贯：相邻几个字共享同一段缓慢起伏的倾斜、伸缩和位移，
    // 看起来像一只手在写，而不是每个字各自随机抖动
    const coh = clamp(st.groupCohesion !== undefined ? st.groupCohesion : 0.6, 0, 0.95);
    let lx = Math.max(0, indentDrift * 0.6 + edgeShift + rng.gauss() * st.indentJitter * jit
      + (st.docCenterDrift || 0) * Math.sin(lineNo * 0.13 + 0.4) * docK
      + (st.docIndentWave || 0) * Math.sin(lineNo * 0.19 + 1.1) * docK
      + rng.next() * st.size * (st.lineLeftTuck || 0));
    // 段首缩进：只作用于段落第一行，单位是字格；默认 0 保持原样
    let paraBig = 0;
    if (paraFirst) {
      lx += st.size * (st.paraIndent || 0) + rng.gauss() * (st.paraIndentJitter || 0);
      paraBig = st.paraFirstBig || 0;
      paraFirst = false;
    }
    // 每页左侧起点随机：翻页后不会和上一页从同一条竖线开始
    if (pageNew) {
      lx += (rng.next() * 2 - 1) * (st.pageLeftJitter || 0);
      pageNew = false;
    }
    lx = Math.max(0, lx);
    // 行与行之间的速度平滑漂移：整行节奏略有不同，但不会忽快忽慢
    speedWander = speedWander * 0.8 + rng.gauss() * 0.5;
    const speedMul = (1 + speedWander * (st.lineSpeedWander || 0)) * paraSpeed
      * (1 + rng.gauss() * (st.lineSpeedJitter || 0));
    return {
      f,
      coh,
      x: lx,
      left: lx,
      right: rightLimit > 0
        ? Math.max(st.size * 3, rightLimit - rightInset - rng.next() * st.size * (st.lineRightLoose || 0)
          - (st.docRightWave || 0) * (0.5 + 0.5 * Math.sin(lineNo * 0.23 + 0.7)) * docK)
        : 0,
      y,
      strokeStart: strokes.length,
      cjkRight: null,
      latinRight: null,
      lastInkX: null,
      angle: rotDrift + (st.docTiltTrend || 0) * docK + rng.gauss() * st.lineRotate * jit
        + (st.docRotWave || 0) * Math.sin(lineNo * 0.27 + 0.9) * docK,
      scale: (1 + scaleDrift) * (pl.scale || 1) * (1 + (st.docScaleTrend || 0) * docK)
        * (1 + paraBig) * (1 + (st.docScaleWave || 0) * Math.sin(lineNo * 0.19)),
      // 整行速度：疲惫后慢一点，再叠加每行自己的节奏浮动；
      // 首行更慢、每页略有差异、整篇有渐快/渐慢趋势
      speed: (pl.speed || 1) * (1 - f * 0.18) * speedMul
        * (1 - (lineNo === 0 ? (st.firstLineSlow || 0) : 0))
        * (1 + (st.pageSpeedShift || 0) * (page % 2 ? 1 : -1))
        * (1 + (st.docSpeedTrend || 0) * docK)
        * (1 + (st.docSpeedWave || 0) * Math.sin(lineNo * 0.23 + 0.5))
        * (1 - (lineNo === pageStartLine ? (st.pageHeadPace || 0) : 0))
        * (1 - (pageH > 0 && y + st.size * st.lineSpacing * 1.2 > pageLimit ? (st.pageEndPace || 0) : 0)),
      wave: makeWave(rng, st.baselineWave * (1 + f * 0.6), 0.25 * (1 + (st.baselineWaveRate || 0))),
      gw: {
        rot: makeWave(rng, st.charRotate * coh * (1 + f), 0.10),
        shear: makeWave(rng, st.charShear * coh * (1 + f), 0.10),
        scale: makeWave(rng, st.charScale * coh * (1 + f), 0.08),
        x: makeWave(rng, st.charX * coh * 0.9 * (1 + f), 0.11),
        y: makeWave(rng, st.charY * coh * 0.9 * (1 + f), 0.09),
      },
    };
  };

  const advanceLine = () => {
    // 记录上一行真实墨迹，供下一行的上伸/下伸碰撞检查使用
    let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let k = line.strokeStart || 0; k < strokes.length; k++) {
      for (const p of strokes[k].pts) {
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); maxY = Math.max(maxY, p[1]);
      }
    }
    previousLine = minX < Infinity ? { minX, maxX, maxY } : null;
    const pitch = nextPitch();
    y += pitch;
    let needPage = pageH > 0 && y + st.size * (1.2 + (st.pageBottomClear || 0)) > pageLimit;
    // 当前段落只剩一行左右时，少量回收页末余量，避免唯一一行被单独甩到下一页
    if (needPage && (st.orphanLineGuard || 0) > 0.001) {
      let rest = 0;
      for (let k = charCursor; k < chars.length && chars[k] !== '\n'; k++) {
        if (!/[ \t\u3000]/.test(chars[k])) rest++;
      }
      const cap = line.right > 0 ? Math.max(1, (line.right - line.left) / Math.max(0.01, st.size)) : 12;
      if (rest > 0 && rest <= cap && y + st.size * 1.2 <= pageLimit + st.size * st.orphanLineGuard) {
        pageLimit = y + st.size * (1.2 + (st.pageBottomClear || 0));
        needPage = false;
      }
    }
    if (needPage) {
      page++;
      // 换页后重新取这一页的纸张高度与可用宽度
      pageH = pageHeightAt(page);
      rightLimit = pageWidthAt(page);
      // 页边留白逐页漂移：装订/翻页后纸的位置不会完全一样
      // 上下页边随页序缓慢起伏：装订一侧的留白会有趋势性的变化
      pageTop = Math.max(0, rng.next() * marginJitter + (st.pageMarginDrift || 0) * (page % 2 ? 1 : -1)
        + (st.docMarginTrend || 0) * Math.sin(page * 1.1) * 0.5);
      pageLimit = Math.max(st.size * 3, pageH - docTop - pageTop - rng.next() * marginJitter);
      // 每页首行稍微往下让一点，像重新起笔前先把纸理顺
      y = pageTop + st.size * (st.pageTopClear || 0) + st.size * st.lineSpacing * (st.pageHeadGap || 0);
      pageStartLine = lineNo + 1;
      pageNew = true;
      previousLine = null;
    }
    lineNo++;
    lastCjkFeed = null;
    line = beginLine();
  };

  let line = beginLine();

  // 同一个字在附近重复出现时，换一套字库并加大字形差异，
  // 避免整篇同一个字长得一模一样，像复制粘贴
  const charSeen = new Map();
  let variantTick = 0;

  // 正文里自动识别出的公式片段：只对这些片段用紧凑、等高、工整的字形
  const formulaSpans = opt.autoFormula === false ? [] : findFormulaSpans(chars);
  let formulaIdx = 0;

  const renderFormula = (sp, draw) => {
    const size = st.size;
    const baseY = line.y + size * 0.35;
    const startX = line.x;
    let cx = startX;
    let prevFormula = false;
    let sup = false;
    let sub = false;
    // √ 的顶横要等被开方数画完才能知道终点：先画短一点，写完右括号/末位数字后再把横线拉到实际位置，
    // 否则按估算量宽度会越过等号、结果甚至式号
    let sqrtPend = null;
    const finishFormulaSqrt = (endX) => {
      if (!sqrtPend) return;
      const pts = sqrtPend.stroke && sqrtPend.stroke.pts;
      if (pts && pts.length >= 2) {
        const last = pts[pts.length - 1];
        last[0] = Math.max(pts[0][0] + size * 0.25, endX);
      }
      sqrtPend = null;
    };

    // 裸写的离子电荷（OH-、H+）：紧跟在字母/数字/右括号后、后面不再接化学字符的 +/−
    const isChargeSign = (j) => {
      let p = j - 1;
      while (p >= sp.start && (chars[p] === ' ' || chars[p] === '\t')) p--;
      const prev = p >= sp.start ? chars[p] : '';
      if (!/[A-Za-z0-9)\]]/.test(prev)) return false;
      if (chars[j] === '-' && chars[j + 1] === '>') return false;
      let k = j + 1;
      while (k < sp.end && (chars[k] === ' ' || chars[k] === '\t')) k++;
      return !(k < sp.end && /[A-Za-z0-9(\[]/.test(chars[k]));
    };
    // SO42- 这类没写 ^ 的电荷：数字串的最后一位是电荷数，排成上标；
    // 单个数字只有在元素符号的小写字母后（Mn2+、Fe3+）才当电荷数
    const isChargeMagnitude = (j) => {
      if (!/[0-9]/.test(chars[j] || '')) return false;
      let a = j;
      while (a > sp.start && /[0-9]/.test(chars[a - 1])) a--;
      if (j === a && !/[a-z]/.test(chars[j - 1] || '')) return false;
      const d = Number(chars[j]);
      if (!(d >= 1 && d <= 4)) return false;
      let k = j + 1;
      while (k < sp.end && (chars[k] === ' ' || chars[k] === '\t')) k++;
      return k < sp.end && isChargeSign(k);
    };

    // 公式笔画也带上 charId，预览点击定位/改字才能点到公式里的字
    let formulaChar = -1;
    const put = (pts) => {
      if (!draw) return;
      const stroke = { pts, feed: st.speed * line.speed, z: opt.penDown, page };
      if (formulaChar >= 0) stroke.charId = formulaChar;
      strokes.push(stroke);
    };
    const glyph = (ch, mul, shift) => {
      const cp = ch.codePointAt(0);
      const picked = formulaGlyph(fonts, cp, opt.latinFont);
      if (picked) {
        const { glyph: gl, font } = picked;
        const b = gl.bbox;
        const gs = chemGlyphScale(font, gl, ch, size);
        const s = gs.s * mul;
        const cy = (b.minY + b.maxY) / 2;
        const gy = gs.mode === 'base'
          ? baseY + shift - b.maxY * s
          : baseY - size * 0.30 + shift - cy * s;
        const amp = draw ? Math.min(0.03, st.wobble * 0.8) : 0;
        // 角标字符缩小后，位置/形变扰动也按比例收敛，长指数（10^-4.6815）不会叠成墨团
        const v = draw ? formulaVariant(rng, size * Math.min(1, mul)) : null;
        const gcx = cx + ((b.maxX - b.minX) / 2) * s;
        const gcy = gy + ((b.minY + b.maxY) / 2) * s;
        for (const unitStroke of gl.strokes) {
          if (isGlyphFragment(ch, unitStroke, b)) continue;
          const pts = unitStroke.map(([ux, uy]) => [cx + (ux - b.minX) * s, gy + uy * s]);
          if (amp > 0) {
            const wx = makeWave(rng, amp, 1);
            const wy = makeWave(rng, amp, 1);
            let acc = rng.range(0, 50);
            for (let k = 0; k < pts.length; k++) {
              if (k) acc += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
              pts[k][0] += wx(acc * 1.2);
              pts[k][1] += wy(acc * 1.2);
            }
          }
          put(variantPoints(pts, v, gcx, gcy));
        }
        const minW = size * (/[a-z]/.test(ch) ? 0.22 : 0.29) * mul;
        // 角标里的数字/字母缩小后容易粘连：每个字后面补一点字距，长指数和下标保持可读
        cx += Math.max((b.maxX - b.minX) * s, minW) + (mul < 0.7 ? size * 0.03 : 0);
        return;
      }

      const hg = hersheyGlyph(cp);
      if (!hg) { cx += size * 0.25 * mul; return; }
      const s = (size * 0.68 / HERSHEY_CAP) * mul;
      const amp = draw ? Math.min(0.03, st.wobble * 0.8) : 0;
      const v = draw ? formulaVariant(rng, size) : null;
      const gcx = cx + ((hg.maxX - hg.minX) / 2) * s;
      const gcy = baseY + shift + ((hg.minY + hg.maxY) / 2 - HERSHEY_BASE) * s;
      for (const stk of hg.strokes) {
        const pts = stk.map(([hx, hy]) => [cx + (hx - hg.minX) * s, baseY + shift + (hy - HERSHEY_BASE) * s]);
        if (amp > 0) {
          const wx = makeWave(rng, amp, 1);
          const wy = makeWave(rng, amp, 1);
          let acc = rng.range(0, 50);
          for (let k = 0; k < pts.length; k++) {
            if (k) acc += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
            pts[k][0] += wx(acc * 1.2);
            pts[k][1] += wy(acc * 1.2);
          }
        }
        put(variantPoints(pts, v, gcx, gcy));
      }
      const minW = size * (/[a-z]/.test(ch) ? 0.26 : 0.34) * mul;
      cx += Math.max((hg.maxX - hg.minX) * s, minW);
    };
    // 只测推进宽度不落笔：给 √ 顶横算覆盖范围用
    const measureGlyph = (ch, mul) => {
      if (ch === 'Δ' || ch === '△') return size * 0.70 * mul;
      if (MATH_SYMBOLS[ch]) return size * (MATH_SYMBOLS[ch].w + 0.04) * mul;
      const cp = ch.codePointAt(0);
      const picked = formulaGlyph(fonts, cp, opt.latinFont);
      if (picked) {
        const { glyph: gl, font } = picked;
        const b = gl.bbox;
        const gs = chemGlyphScale(font, gl, ch, size);
        const s = gs.s * mul;
        const minW = size * (/[a-z]/.test(ch) ? 0.22 : 0.29) * mul;
        return Math.max((b.maxX - b.minX) * s, minW);
      }
      return size * 0.25 * mul;
    };
    // 模拟 j 之后字符的推进（单位 em），遇空格/箭头/等号停：顶横只盖被开方数
    const measureAfter = (j) => {
      let w = 0;
      let sup2 = false;
      for (let k = j + 1; k < sp.end; k++) {
        const c = chars[k];
        if (c === ' ' || c === '\t') break;
        if (c === '→' || c === '←' || c === '⇌' || c === '⇒' || c === '=' || c === '≈' || c === '<' || c === '>') break;
        if (c === '^') { sup2 = true; continue; }
        if (/[0-9]/.test(c)) { w += measureGlyph(c, sup2 ? 0.58 : 1) / size; sup2 = false; continue; }
        if (c === '+' || c === '-') { w += sup2 ? 0.30 : (measureGlyph(c, 1) / size + 0.15); sup2 = false; continue; }
        if (/[A-Za-z()/.[\]]/.test(c)) { w += measureGlyph(c, 1) / size; sup2 = false; continue; }
        w += 0.24;
      }
      return w;
    };
    const arrow = (kind) => {
      const len = size * 1.15;
      cx += size * 0.075;
      if (kind === 'rev' || kind === 'eq') {
        // ⇌ / ⇋ / <=> 是标准可逆符号：上支向右、下支向左，各只带一条倒钩（鱼叉形）；
        // ⇄ 才画两支满箭头，两者不能混成同一个形状
        const rev = kind === 'rev';
        const aopt = rev ? { head: 0.30, spread: 0.52, harpoon: true } : { head: 0.26, spread: 0.46 };
        const y1 = baseY - size * 0.54;
        const y2 = baseY - size * 0.22;
        for (const s of arrowStrokes(cx, y1, cx + len, y1, aopt)) put(s);
        for (const s of arrowStrokes(cx + len, y2, cx, y2, aopt)) put(s);
      } else if (kind === 'left') {
        const yy = baseY - size * 0.33;
        for (const s of arrowStrokes(cx + len, yy, cx, yy)) put(s);
      } else {
        const yy = baseY - size * 0.33;
        for (const s of arrowStrokes(cx, yy, cx + len, yy)) put(s);
      }
      cx += len + size * 0.075;
    };
    const stateArrow = (up) => {
      const h = size * 0.52;
      const px = cx + size * 0.12;
      if (up) {
        const top = baseY - h;
        for (const s of arrowStrokes(px, baseY - size * 0.02, px, top, { head: 0.20 })) put(s);
      } else {
        // ↓ 像印刷体一样立在基线上，箭头落在基线，不和下标挤在一起
        const tip = baseY;
        const top = tip - h;
        for (const s of arrowStrokes(px, top, px, tip, { head: 0.20 })) put(s);
      }
      cx += size * 0.40;
    };
    // 实心点路径半径：预览/纸面墨线约 0.36mm（≈0.06em@6mm），点的视觉直径 ≈ 2R + 墨线宽。
    // 路径半径超过 0.04em 后点会比笔画粗一倍，所以统一收到 0.03~0.04em（约 0.8mm 墨点）
    const dot = (level = 0.32, R = size * 0.040, xoff = 0.10, adv = 0.25) => {
      // 点用小螺旋填实，落笔是实心点而不是空心圆
      const px = cx + size * xoff;
      const py = baseY - size * level;
      const spiral = [];
      for (let k = 0; k <= 56; k++) {
        const t = k / 56;
        const a = t * Math.PI * 2 * 5.5;
        const r = R * (1 - t * 0.94);
        spiral.push([px + Math.cos(a) * r, py + Math.sin(a) * r]);
      }
      put(spiral);
      cx += size * adv;
    };

    for (let j = sp.start; j < sp.end; j++) {
      const ch = chars[j];
      formulaChar = j;
      if (sqrtPend) {
        if (sqrtPend.mode === 'bracket') {
          if (sqrtPend.seenClose) {
            finishFormulaSqrt(cx + size * 0.05);
          } else if (ch === '(' || ch === '[') {
            sqrtPend.depth++;
            sqrtPend.started = true;
          } else if ((ch === ')' || ch === ']') && sqrtPend.depth > 0) {
            sqrtPend.depth--;
            if (sqrtPend.depth === 0) sqrtPend.seenClose = true;
          }
        } else if (sqrtPend.started && /[ \t\u3000=+\-×÷·/,，;；。！？、]/.test(ch)) {
          finishFormulaSqrt(cx);
        } else if (!/\s/.test(ch)) {
          sqrtPend.started = true;
        }
      }
      if (ch === ' ' || ch === '\t' || ch === '\u3000') {
        // 电荷前的空格吞掉：MnO4 - 的负号要贴在右上角，不能浮在半空
        let k = j + 1;
        while (k < sp.end && (chars[k] === ' ' || chars[k] === '\t')) k++;
        if (k < sp.end && isChargeSign(k)) continue;
        // 运算符两侧的空格收窄，避免公式里出现大块空白；数值后的单位也贴近些
        const nearOp = isMathOperator(chars[j - 1]) || isMathOperator(chars[j + 1]);
        // 公式比正文再紧 0.06em；预设可整体调 symbolGap / unitGap
        const gapEm = ch === '\u3000' ? 1
          : nearOp ? Math.max(0.08, (st.symbolGap ?? 0.18) - 0.06)
            : isUnitGap(chars, j) ? Math.max(0.10, (st.unitGap ?? 0.22) - 0.06) : 0.22;
        cx += size * gapEm;
        continue;
      }
      if (ch === '^') { sup = true; sub = false; continue; }
      // 下标前留一点空隙：c_1 的 1 如果紧贴 c 的右钩，会连成大写 G 的样子
      if (ch === '_') { sub = true; sup = false; cx += size * 0.065; continue; }
      if (ch === '·' || ch === '・') {
        // 间隔点放在前后字符中间：贴着前一个字母的尾笔会粘成 d / l 的一部分，看起来像点消失了
        if (j > sp.start && /[A-Za-z0-9]/.test(chars[j - 1] || '')) cx += size * 0.13;
        dot(0.32, Math.max(0.20, size * 0.040), 0.10, 0.32);
        prevFormula = false;
        continue;
      }
      // 小数点要落在基线上，不能被当成结晶水点画到字腰；
      // 和前后数字都留出一点空隙，否则会和 0 粘成一块、读成 001。
      // 半径按 0.036em 取并设 0.18mm 下限（墨线宽 0.36mm 本身已经构成实心圆点），太大点会比笔画还粗
      if (ch === '.') {
        // 指数里的小数点（10^-3.20）跟着上标数字抬高，后面的数字继续上标
        if (sup) {
          dot(CHEM_SUP + 0.030, Math.max(0.15, size * 0.028), 0.17, 0.28);
          sup = /[0-9]/.test(chars[j + 1] || '');
        } else {
          dot(0.048, Math.max(0.18, size * 0.036), 0.17, 0.40);
          sup = false;
        }
        prevFormula = false;
        continue;
      }
      if (ch === '-' && chars[j + 1] === '>') { arrow('one'); j++; prevFormula = false; sup = false; continue; }
      if (ch === '<' && chars[j + 1] === '=' && chars[j + 2] === '>') { arrow('rev'); j += 2; prevFormula = false; sup = false; continue; }
      if (ch === '→') { arrow('one'); prevFormula = false; sup = false; continue; }
      if (ch === '←') { arrow('left'); prevFormula = false; sup = false; continue; }
      if (ch === '⇌' || ch === '⇋') { arrow('rev'); prevFormula = false; sup = false; continue; }
      if (ch === '⇄') { arrow('eq'); prevFormula = false; sup = false; continue; }
      if (ch === '↑') { stateArrow(true); prevFormula = false; sup = false; continue; }
      if (ch === '↓') { stateArrow(false); prevFormula = false; sup = false; continue; }
      // Δ / △：字库和 Hershey 都没有这个字，手绘一个略歪的三角形
      if (ch === 'Δ' || ch === '△') {
        if (draw) {
          for (const s of deltaStrokes(cx + size * 0.02, baseY, size, rng)) {
            const th = thin(s, opt.minStep);
            if (th.length >= 2) put(th);
          }
        }
        cx += size * 0.70;
        prevFormula = false;
        sup = false;
        continue;
      }
      // 数学符号（≠ ≤ √ ∑ ∫ ∠ π 等）：字库普遍缺字，公式里也用手绘，
      // 否则一进公式这些符号就会整段消失
      if (MATH_SYMBOLS[ch]) {
        const sym = MATH_SYMBOLS[ch];
        // 希腊字母/符号做角标时同样要缩小并抬升（K_a^θ 的 θ）
        const mul = ch === '√' ? 1 : (sub ? 0.62 : sup ? 0.58 : 1);
        const shift = ch === '√' ? 0 : (sub ? size * CHEM_SUB : sup ? -size * CHEM_SUP : 0);
        // √ 顶横：先画到根号自身宽度，写完被开方数后再把横线拉到实际结束位置
        let barEnd = 0, barY = 0;
        let sqrtOuter = null;
        if (ch === '√') {
          barEnd = sym.w + 0.04;
          const n1 = chars[j + 1] || '';
          if (n1 === '(' || n1 === '[') {
            // 找与外层括号配对的右括号：顶横已经罩住整段，外层括号不再画出；
            // 顶横高度要高于被开方数里的上标（^2 顶部约在 0.68 em），否则横线会穿字
            const closeC = n1 === '(' ? ')' : ']';
            let d = 0;
            let closeAt = -1;
            for (let k = j + 1; k < sp.end; k++) {
              if (chars[k] === '(' || chars[k] === '[') d++;
              else if ((chars[k] === ')' || chars[k] === ']') && d > 0) {
                d--;
                if (d === 0) {
                  if (chars[k] === closeC) closeAt = k;
                  break;
                }
              }
            }
            const inner = closeAt > 0 ? chars.slice(j + 1, closeAt) : chars.slice(j + 1);
            barY = inner.some((c) => c === '^') ? 0.86 : 0.68;
            if (closeAt > 0) sqrtOuter = { open: j + 1, close: closeAt };
          } else {
            barY = 0.60;
          }
        }
        const strokeCountBefore = strokes.length;
        // 手绘符号也逐次轻微变化：同一行里出现两次 ∑、× 时略有不同，不再像尺子画出来的。
        // 同一个符号的各笔画共用一个随机量，保持结构；√ 的顶横要保持水平盖住被开方数，不参与
        const symVar = (draw && ch !== '√' && !sup && !sub) ? formulaVariant(rng, size * 0.75) : null;
        for (const unitStroke of sym.strokes) {
          const pts = unitStroke.map(([ux, uy], k) => {
            let x = ux * mul, y = uy * mul;
            if (ch === '√') {
              if (k === unitStroke.length - 1) { x = barEnd; y = barY; }
              else if (k === unitStroke.length - 2) { y = barY; }
            }
            return [cx + x * size, baseY + shift - y * size];
          });
          const th = thin(pts, opt.minStep);
          if (symVar && th.length >= 2) variantPoints(th, symVar, cx + size * 0.32 * mul, baseY + shift - size * 0.30 * mul);
          if (th.length >= 2 && strokeLength(th) >= opt.minStroke) put(th);
        }
        if (ch === '√' && draw && strokes.length > strokeCountBefore && !sup && !sub) {
          const n1 = chars[j + 1] || '';
          const hasBr = n1 === '(' || n1 === '[';
          sqrtPend = {
            stroke: strokes[strokes.length - 1],
            barY,
            mode: hasBr ? 'bracket' : 'token',
            close: n1 === '(' ? ')' : n1 === '[' ? ']' : '',
            depth: 0,
            seenClose: false,
            started: false,
            outerOpen: sqrtOuter ? sqrtOuter.open : -1,
            outerClose: sqrtOuter ? sqrtOuter.close : -1,
          };
        }
        cx += size * (sym.w + 0.04) * mul;
        prevFormula = false;
        if (sup) sup = /[0-9A-Za-z\u0370-\u03ff]/.test(chars[j + 1] || '');
        sub = false;
        continue;
      }
      if (/[A-Za-z\u0370-\u03ff]/.test(ch)) {
        // 下标字母（K_a、H_2O 的 a）与上标指数：都要缩到 0.6 左右，
        // 分别贴到基线下方 / 上方，写出来才像印刷体的角标
        if (sub) {
          // 下标 i 手绘：短竖 + 实心圆点。字库里的 i 缩小后只剩一个小点，
          // 表 3-6 的 Δi 看起来像分号。点与竖干之间要留出比墨线还宽的空隙，
          // 否则 0.36mm 的笔迹会把两者连成一个逗号/分号
          if (ch === 'i') {
            const ix = cx + size * 0.12;
            const yb = baseY + size * CHEM_SUB;
            const ih = size * 0.17;
            const gap = size * 0.11;
            const dr = Math.max(0.05, size * 0.026);
            if (draw) {
              put([[ix, yb], [ix + size * 0.012, yb - ih]]);
              const dcx = ix + size * 0.008;
              const dcy = yb - ih - gap - dr;
              const spiral = [];
              for (let k = 0; k <= 24; k++) {
                const t = k / 24;
                const a = t * Math.PI * 2 * 3.5;
                const rad = dr * (1 - t * 0.9);
                spiral.push([dcx + Math.cos(a) * rad, dcy + Math.sin(a) * rad]);
              }
              put(spiral);
            }
            cx += size * 0.32;
            prevFormula = false;
            sub = false;
            continue;
          }
          // j 的点同样很小，缩太狠会变成一个分号，下标 j 单独放大一点
          glyph(ch, ch === 'j' ? 0.80 : 0.66, size * CHEM_SUB);
          prevFormula = false;
          sub = false;
          continue;
        }
        // ^14C 这类同位素：上标是质量数，元素符号本身仍按正常大小写
        const isotope = sup && /[A-Z]/.test(ch) && /[0-9]/.test(chars[j - 1] || '');
        if (sup && !isotope) {
          glyph(ch, 0.58, -size * CHEM_SUP);
          prevFormula = false;
          // ^-pH 这种多字母指数要一直抬着，不能只抬第一个字母；带小数的指数（^x.5）同样
          sup = /[0-9A-Za-z\u0370-\u03ff]/.test(chars[j + 1] || '')
            || (chars[j + 1] === '.' && /[0-9]/.test(chars[j + 2] || ''));
          continue;
        }
        glyph(ch, 1, 0);
        // 小写字母连写时多留一点空：mol 的 o 和 l 贴在一起会被读成 md
        const nxtJ = chars[j + 1] || '';
        if (/[a-z]/.test(ch)) {
          if (ch === 'o' && nxtJ === 'l') cx += size * 0.16;
          else if (/[A-Za-z0-9]/.test(nxtJ)) cx += size * 0.10;
        }
        prevFormula = true;
        sup = false;
        continue;
      }
      // 公式里的顿号/逗号：手写一个短斜点，左边空出一点、右边留足间距，
      // 跟在小数点旁边时不会被读成小数点，跟着汉字放大又会像反斜杠
      if (ch === '、' || ch === '，') {
        if (draw) {
          const px = cx + size * 0.10;
          const py = baseY - size * 0.02;
          put([
            [px, py - size * 0.20],
            [px + size * 0.045, py - size * 0.11],
            [px + size * 0.09, py],
          ]);
        }
        cx += size * 0.46;
        prevFormula = false;
        sup = false;
        continue;
      }
      // 公式里的中文（如 E(池) 的“池”）不能当未知字符跳过；后面留一点空隙，别和 ) 粘在一起
      if (ch.codePointAt(0) >= 0x2e80) { glyph(ch, 1, 0); cx += size * 0.06; prevFormula = false; sup = false; continue; }
      if (/[0-9]/.test(ch)) {
        if (sub) {
          glyph(ch, 0.66, size * CHEM_SUB);
          prevFormula = false;
          sub = false;
          continue;
        }
        const asSup = sup || (!sup && prevFormula && isChargeMagnitude(j));
        if (asSup) {
          // 上标紧跟在下标数字后面时拉开一点，4 和 2 不要挤在一起
          if (/[0-9]/.test(chars[j - 1] || '')) cx += size * 0.05;
          glyph(ch, 0.58, -size * CHEM_SUP);
          // 多位指数（^14、^-3）和小数指数（^-3.20）要继续抬着，最后一位之后才落回基线
          sup = /[0-9]/.test(chars[j + 1] || '')
            || (chars[j + 1] === '.' && /[0-9]/.test(chars[j + 2] || ''));
          continue;
        }
        if (prevFormula) glyph(ch, 0.66, size * CHEM_SUB);
        else glyph(ch, 1, 0);
        continue;
      }
      if (ch === '+' || ch === '-') {
        if (sup) {
          // 指数里的正负号（mol^-1、10^-3）：手绘在上标数字的中部。
          // 字库里的连字符位置偏高，缩到上标大小后会跑到数字顶上，像一道横杠；
          // 电荷/指数正负号写大一点，Ac^- 的负号不能小到看不见
          const midY = baseY - size * 0.50;
          const x0 = cx + size * 0.025;
          const len = size * 0.26;
          put([[x0, midY], [x0 + len, midY]]);
          if (ch === '+') put([[x0 + len / 2, midY - size * 0.13], [x0 + len / 2, midY + size * 0.13]]);
          cx += len + size * 0.10;
          prevFormula = false;
          // ^-pH 这种负指数后面还跟着字母，上标状态要保留到指数结束
          sup = /[0-9A-Za-z\u0370-\u03ff]/.test(chars[j + 1] || '')
            || (chars[j + 1] === '.' && /[0-9]/.test(chars[j + 2] || ''));
          continue;
        }
        if (isChargeSign(j)) {
          const midY = baseY - size * 0.50;
          const x0 = cx + size * 0.03;
          const len = size * 0.26;
          put([[x0, midY], [x0 + len, midY]]);
          if (ch === '+') put([[x0 + len / 2, midY - size * 0.13], [x0 + len / 2, midY + size * 0.13]]);
          cx += len + size * 0.10;
          prevFormula = false;
          sup = false;
          continue;
        }
        cx += size * 0.075;
        glyph(ch, 1, 0);
        cx += size * 0.075;
        prevFormula = false;
        sup = false;
        continue;
      }
      if (ch === '=') {
        cx += size * 0.075;
        glyph(ch, 1, 0);
        cx += size * 0.075;
        prevFormula = false;
        sup = false;
        continue;
      }
      if (ch === '/') {
        // 单位里的除号（mol/L、m/s^2）：正常大小写出，不能再被跳过
        glyph(ch, 1, 0);
        prevFormula = false;
        sup = false;
        continue;
      }
      if (ch === '(' || ch === '[') {
        // √ 后最外层括号只用于分组，不画出来：顶横已罩住整段，括号会和横线打架
        if (sqrtPend && j === sqrtPend.outerOpen) { prevFormula = false; sup = false; continue; }
        // 小写字母后紧跟左括号时留一点空隙：c(H⁺) 的 c 和 ( 贴在一起会被读成 d(H⁺)
        if (/[a-z]/.test(chars[j - 1] || '')) cx += size * 0.055;
        glyph(ch, 1, 0);
        prevFormula = false;
        sup = false;
        continue;
      }
      if (ch === ')' || ch === ']') {
        if (sqrtPend && j === sqrtPend.outerClose) { prevFormula = true; sup = false; continue; }
        glyph(ch, 1, 0); prevFormula = true; sup = false; continue;
      }
      // 度数符号：手绘右上角小圆圈（温度 °）。圈要够大，
      // 0.36mm 墨线画完中间还得留出可见的孔，否则缩成实心点
      if (ch === '°') {
        if (draw) {
          const rr = Math.max(0.11, size * 0.082);
          const ccx = cx + size * 0.17;
          const ccy = baseY - size * 0.60;
          const circ = [];
          for (let k = 0; k <= 20; k++) {
            const a = (k / 20) * Math.PI * 2;
            circ.push([ccx + Math.cos(a) * rr, ccy + Math.sin(a) * rr]);
          }
          put(circ);
        }
        cx += size * 0.44;
        prevFormula = false;
        sup = false;
        continue;
      }
      // 标准态符号 ⊖ / ⦵（K⊖、c⊖、pK⊖）：右上角空心小圆圈 + 圈内一横，与温度 ° 区分开
      if (ch === '⊖' || ch === '⦵') {
        if (draw) {
          const ccx = cx + size * 0.21;
          const ccy = baseY - size * 0.60;
          for (const s of standardStateStrokes(ccx, ccy, size)) put(s);
        }
        cx += size * 0.50;
        prevFormula = false;
        sup = false;
        continue;
      }
      // 百分号 / 千分号：公式里（如 3.06%）不能丢，用字形写出来
      if (ch === '%' || ch === '‰') {
        glyph(ch, 0.82, 0);
        cx += size * 0.05;
        prevFormula = false;
        sup = false;
        continue;
      }
      if (ch === ',' || ch === ';') {
        glyph(ch, 0.9, 0);
        cx += size * 0.10;
        prevFormula = false;
        sup = false;
        continue;
      }
      cx += size * 0.24;
    }

    if (sqrtPend) finishFormulaSqrt(cx + (sqrtPend.mode === 'bracket' ? size * 0.05 : 0));
    cx += size * 0.06; // 公式后留一点与后文的间隙
    if (draw) line.x = cx;
    return cx - startX;
  };

  // 字间距的慢变化：AR(1) 平滑，相邻字之间渐变，不会忽大忽小
  let gapWander = 0;

  // 当前字在这一行里的位置（0=行首，1=行末）
  const lineProg = () => {
    if (!(line.right > 0)) return 0;
    const span = Math.max(1, line.right - (line.left || 0));
    return clamp((line.x - (line.left || 0)) / span, 0, 1);
  };
  // 行首、行末自然减速：真实书写在换行起步、行尾收笔时会放慢
  const edgeSlow = () => {
    const p = lineProg();
    const sK = (st.lineStartSlow || 0) * Math.max(0, 1 - p / 0.16);
    const eK = (st.lineEndSlow || 0) * p * Math.max(0, 1 - (1 - p) / 0.16);
    return clamp(1 - sK - eK, 0.5, 1);
  };

  // 标点不能出现在行首：放不下时悬挂在行末
  const noHead = '，。；：？！、”’）》」』】〉…—·';

  // 按实际字体量一段字符的推进宽度，供整组折行（(3-9)、pH = 6.86、等）使用
  const latinFontRef = opt.latinFont || null;
  const measureCharW = (c) => {
    if (c === '\u3000') return st.size;
    if (c === ' ' || c === '\t') return st.size * 0.25;
    if (c === '^' || c === '_') return 0;
    if (latinFontRef) {
      const gw = latinFontRef.get(c.codePointAt(0));
      if (gw) {
        const gb = gw.bbox;
        return Math.max(1, gb.maxX - gb.minX) * (st.size / EM) * line.scale + st.size * (0.05 + st.track * 0.4);
      }
    }
    if (/[\u3400-\u9fff]/.test(c)) return st.size * 1.02;
    return st.size * 0.5;
  };
  const measureChars = (a, b) => {
    let w = 0;
    for (let q = a; q < b; q++) w += measureCharW(chars[q]);
    return w;
  };
  // 正文路径的 √ 顶横也等被开方数写完再回填终点
  let sqrtPend = null;
  const finishSqrtPend = (endX) => {
    if (!sqrtPend) return;
    const pts = sqrtPend.stroke && sqrtPend.stroke.pts;
    if (pts && pts.length >= 2) {
      const last = pts[pts.length - 1];
      last[0] = Math.max(pts[0][0] + st.size * 0.25, endX);
    }
    sqrtPend = null;
  };

  for (let i = 0; i < chars.length; i++) {
    charCursor = i;
    const ch = chars[i];
    if (sqrtPend) {
      if (ch === '\n') {
        finishSqrtPend((line.lastInkX != null ? line.lastInkX : line.x) + st.size * 0.04);
      } else if (sqrtPend.mode === 'bracket') {
        if (sqrtPend.seenClose) {
          finishSqrtPend((line.lastInkX != null ? line.lastInkX : line.x) + st.size * 0.06);
        } else if (ch === '(' || ch === '[') {
          sqrtPend.depth++;
          sqrtPend.started = true;
        } else if ((ch === ')' || ch === ']') && sqrtPend.depth > 0) {
          sqrtPend.depth--;
          if (sqrtPend.depth === 0) sqrtPend.seenClose = true;
        }
      } else if (sqrtPend.started && /[ \t\u3000=+\-×÷·/,，;；。！？、]/.test(ch)) {
        finishSqrtPend((line.lastInkX != null ? line.lastInkX : line.x) + st.size * 0.04);
      } else if (!/\s/.test(ch)) {
        sqrtPend.started = true;
      }
    }
    // 这一笔的整体笔压偏移：单字笔压缓慢起伏 + 行首略深、行尾略轻 + 整篇压力趋势
    const zOff = (st.charZBreath || 0) * Math.sin(line.x * 0.21 + line.y * 0.13)
      + (st.lineStartPress || 0) * Math.max(0, 1 - lineProg() / 0.10)
      - (st.lineEndPress || 0) * Math.max(0, (lineProg() - 0.90) / 0.10)
      + (st.docPressureTrend || 0) * Math.min(1, lineNo / 40)
      + (st.docPressWave || 0) * Math.sin(lineNo * 0.4 + 1.7);
    // 结尾换气：一篇快写完时手腕自然放慢，最后几行不再赶速度
    const capChars = line.right > 0 ? Math.max(4, (line.right - line.left) / Math.max(0.01, st.size)) : 12;
    const nearEnd = chars.length - i < capChars * 0.9;
    if (nearEnd && !line.endSlowed) {
      line.speed *= (1 - (st.lastLineSlow || 0)) * (1 + (st.docEndRush || 0));
      line.endSlowed = true;
    }
    // 段末几个字自然收尾放慢：一段快写完时不再保持同样的速度
    if (!line.paraTailSlowed) {
      let paraLeft = 0;
      for (let k = i; k < chars.length; k++) {
        if (chars[k] === '\n') break;
        if (!/[ \t\u3000]/.test(chars[k])) paraLeft++;
      }
      if (paraLeft <= 3 && paraLeft > 0) {
        line.speed *= 1 - (st.paraTailSlow || 0);
        line.x += st.size * (st.paraShortLineIndent || 0);
        line.paraTailSlowed = true;
      }
    }

    if (ch === '$') continue; // $...$ 公式标记，本身不占位
    if (formulaIdx < formulaSpans.length && i === formulaSpans[formulaIdx].start) {
      const sp = formulaSpans[formulaIdx];
      const w = renderFormula(sp, false);
      // 整行公式已经由版式层居中/折行，不能再被自动折行推到下一行
      if (!sp.wholeLine && !unitMap.noBreak[sp.start] && !sqrtPend && opt.width > 0 && line.x > st.size * 0.6 && line.x + w > line.right) advanceLine();
      renderFormula(sp, true);
      i = sp.end - 1;
      formulaIdx++;
      continue;
    }

    if (ch === '\n') {
      // 连续空行：额外留出段落间距，段落之间比行间更松
      if (chars[i + 1] === '\n') y += st.size * st.lineSpacing * (st.paraGap || 0);
      // 下一行是段落第一行：允许段首缩进，并给这一段一个自己的书写速度
      paraFirst = true;
      paraSpeed = 1 + rng.gauss() * (st.paraSpeedRamp || 0);
      advanceLine();
      // 换行后的首字略微缩进，像笔尖重新找位置时的自然偏移
      line.x += st.size * (st.newlineIndent || 0) * (0.3 + rng.next() * 0.7);
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\u3000') {
      let base;
      if (ch === '\t') base = st.size * 1.5;
      else if (ch === '\u3000') base = st.size;
      else {
        // 运算符两侧的半角空格收窄：字与字之间夹符号时不该空出一整格
        const prevC = i > 0 ? chars[i - 1] : '';
        const nextC = i + 1 < chars.length ? chars[i + 1] : '';
        // 数值后的单位也跟着贴近（500 g、298 K、18.0 g·mol⁻¹）
        base = st.size * (isMathOperator(prevC) || isMathOperator(nextC)
          ? (st.symbolGap ?? 0.18)
          : isUnitGap(chars, i) ? (st.unitGap ?? 0.22) : 0.45);
      }
      // 英文单词间距也随字距一起轻微漂移，避免每处空隙完全一样宽；
      // 词间空格自己还有一层随机宽度，英文段落不会排成等距
      const spPrev = i > 0 ? chars[i - 1] : '';
      const spNext = i + 1 < chars.length ? chars[i + 1] : '';
      const latinSpace = ch === ' ' && /[A-Za-z0-9]/.test(spPrev) && /[A-Za-z0-9]/.test(spNext);
      // 单词之间的空格宽度另有独立的随机量，英文段落不会排成等距
      const spaceVar = latinSpace
        ? (rng.next() * 2 - 1) * ((st.latinSpaceVar || 0) + (st.wordGapVar || 0))
        : 0;
      const adv = ch === ' '
        ? base * (1 + spaceVar + rng.gauss() * st.trackJitter * 0.8 + gapWander * st.trackWander * 0.5)
        : base;
      // 空格也参与折行：放不下就换行，避免累计的空白被整段丢弃
      let kk = i + 1;
      while (kk < chars.length && /[ \t\u3000]/.test(chars[kk])) kk++;
      // 数量与单位之间不断行：6 mol L^-1 整组一起走
      if (!unitMap.noBreak[kk] && !sqrtPend && opt.width > 0 && line.x > st.size * 0.6 && line.x + adv > line.right) {
        advanceLine();
      } else {
        line.x += adv;
      }
      continue;
    }

    // 英文（含数字）：默认用拉丁字体（Caveat），按字形实际宽度推进，基线对齐字格底
    const latinFont = opt.latinFont;
    if (latinFont && ch.charCodeAt(0) >= 0x21 && ch.charCodeAt(0) <= 0x7e) {
      // 英文按单词折行：先量整个单词的宽度，放不下就整体换行，不在单词中间断开。
      // ^ 也粘在前面的符号上（MnO4^2-），避免电荷被甩到下一行
      const isWordChar = (c) => !!c && /[A-Za-z0-9'\u2019^\-\u00b0°⊖⦵]/.test(c);
      const prevCh = i > 0 ? chars[i - 1] : '\n';
      if (isWordChar(ch) && !isWordChar(prevCh)) {
        // 汉字后面接英文单词或数字：留一点呼吸，避免中英文贴在一起
        if (prevCh && /[\u3400-\u9fff]/.test(prevCh) && lineProg() > 0.001) {
          line.x += st.size * (/[0-9]/.test(ch) ? (st.cjkDigitGap || 0) : (st.cjkLatinGap || 0));
          if (line.cjkRight !== null) line.x = Math.max(line.x, line.cjkRight + st.size * (st.mixedScriptGap || 0));
        }
        let wordW = 0;
        const exEnd = unitMap.exprEnd[i];
        if (exEnd > i) {
          // 短等式整体量宽：pH = 6.86 不能被拆成两行
          wordW = measureChars(i, exEnd);
        } else {
          let j = i;
          while (j < chars.length && isWordChar(chars[j])) {
            const gw = latinFont.get(chars[j].codePointAt(0));
            if (gw) {
              const gb = gw.bbox;
              wordW += Math.max(1, gb.maxX - gb.minX) * (st.size / EM) * line.scale + st.size * (0.05 + st.track * 0.4);
            }
            j++;
          }
          // 数量 + 单位整组量宽：6 mol L^-1 不能只把 L^-1 甩到下一行
          const gEnd = unitMap.groupEnd[i];
          if (gEnd > 0) {
            wordW = 0;
            for (let q = i; q < gEnd; q++) {
              if (chars[q] === ' ' || chars[q] === '\t') {
                wordW += st.size * (st.unitGap ?? 0.22);
                continue;
              }
              const gw = latinFont.get(chars[q].codePointAt(0));
              if (gw) {
                const gb = gw.bbox;
                wordW += Math.max(1, gb.maxX - gb.minX) * (st.size / EM) * line.scale + st.size * (0.05 + st.track * 0.4);
              }
            }
          }
          // K°(HAc)、c(HAc)、f(x) 这类“标识字母/度数符号 + 括号”整体量宽：
          // 放不下时整个挪到下一行，不能把 (HAc) 拆走、让 c 孤零零留在行末
          if (j > i && (/[°⊖⦵]$/.test(chars[j - 1]) || (j - i <= 2 && /[A-Za-z]$/.test(chars[j - 1])))
            && (chars[j] === '(' || chars[j] === '[')) {
            const pe = unitMap.parenEnd[j];
            if (pe > j) wordW += measureChars(j, pe);
          }
        }
        wordW += Math.max(0, st.wordWrapPad || 0);
        if (!unitMap.noBreak[i] && !sqrtPend && opt.width > 0 && line.x > st.size * 0.6 && line.x + wordW > line.right) advanceLine();
      }
      // 紧凑下括号（(3-9)）整体换行：行末放不下时连括号一起移到下一行，避免把 (3-9) 拆开
      if ((ch === '(' || ch === '[') && !sqrtPend && opt.width > 0 && line.x > st.size * 0.6) {
        const pe = unitMap.parenEnd[i];
        if (pe > i && line.x + measureChars(i, pe) > line.right) advanceLine();
      }
      const lg = latinFont.get(ch.codePointAt(0));
      if (lg) {
        const lb = lg.bbox;
        const lw = Math.max(1, lb.maxX - lb.minX);
        const lf2 = line.f;
        const prevC2 = i > 0 ? chars[i - 1] : '';
        // 百分号、千分号紧贴前面的数字：98%、35‰ 不该空出半个字
        if ((ch === '%' || ch === '‰') && /[0-9]/.test(prevC2)) {
          line.x -= st.size * (st.numPctTight || 0);
        }
        // 普通数字/英文也像汉字一样每次写得不同，但扰动以不破坏辨识度为限；
        // 单个数字或短单词仍能看出笔迹差异；
        // 单位、元素符号等科学符号仍保持原来的干净字形
        let tokText = '';
        {
          let a = i;
          let b = i;
          while (a > 0 && isWordChar(chars[a - 1])) a--;
          while (b + 1 < chars.length && isWordChar(chars[b + 1])) b++;
          tokText = chars.slice(a, b + 1).join('');
        }
        let prevNonSpace = '';
        for (let k = i - 1; k >= 0; k--) {
          if (chars[k] !== ' ' && chars[k] !== '\t') { prevNonSpace = chars[k]; break; }
          if (chars[k] === '\n') break;
        }
        // 普通拉丁文字保留变化，但不再放大到破坏小字母和连续数字的辨识度
        const dmp = isSciToken(tokText, prevNonSpace) ? 0.55 : 1.25;
        const lcx = (lb.minX + lb.maxX) / 2;
        const lcy = (lb.minY + lb.maxY) / 2;
        // 与中文同一套自然度：字号抖动、横纵比例、倾斜、旋转、位置、字形形变、单笔落点
        const startBoost = 1 + (st.lineStartScale || 0) * Math.max(0, 1 - lineProg() / 0.10);
        // 数字整体略小、字母纵向略扁：混排时更接近真人书写习惯
        const isDigit = /[0-9]/.test(ch);
        const isUpper = /[A-Z]/.test(ch);
        const isLower = /[a-z]/.test(ch);
        const nextC2 = i + 1 < chars.length ? chars[i + 1] : '';
        // 这里的字距在当前字写完后推进，因此必须看“当前字 + 下一字”，不能看前一字
        const isDecimalPoint = ch === '.' && /[0-9]/.test(prevC2) && /[0-9]/.test(nextC2);
        const beforeDecimalPoint = isDigit && nextC2 === '.' && /[0-9]/.test(chars[i + 2] || '');
        const isLetterPair = /^[A-Za-z]$/.test(ch) && /^[A-Za-z]$/.test(nextC2);
        const isDigitPair = isDigit && /[0-9]/.test(nextC2);
        const wordInternal = isLetterPair || isDigitPair || isDecimalPoint || beforeDecimalPoint;
        // 拉丁整体大小、大小写各自的轻微尺寸差、行内字号趋势
        const ls = (st.size / EM) * line.scale * (1 + line.gw.scale(line.x) + rng.gauss() * st.charScale * dmp * (1 + lf2) * (1 - line.coh * 0.55))
          * startBoost * (isDigit ? 1 - (st.digitScale || 0) : 1)
          * (1 + (st.latinScale || 0)) * (isUpper ? 1 + (st.upperScale || 0) : 1)
          * (1 + (st.charSizeTrend || 0) * (1 - 2 * lineProg()) * 0.5);
        const asp = rng.gauss() * st.charAspect * dmp * (1 + lf2);
        const lsx = ls * (1 + asp + (st.glyphWide || 0) + rng.gauss() * (st.charWidthVar || 0));
        // 上伸字母更高、下伸字母更深、小写有自己的高度：混排时更像手写
        let lsy = ls * (1 - asp * 0.7 - (isDigit ? 0 : (st.latinFlatten || 0)))
          * (isLower ? 1 + (st.lowerStretch || 0) : 1)
          * (1 + (st.glyphTall || 0) + rng.gauss() * (st.charHeightVar || 0))
          * (isLower ? 1 + (st.latinXHeight || 0) : 1)
          * (/[bdfhklt]/.test(ch) ? 1 + (st.latinAscender || 0) : 1)
          * (/[gjpqy]/.test(ch) ? 1 + (st.latinDescender || 0) : 1);
        // 上伸/下伸超过安全高度时向原比例回收，避免跨行碰撞
        const lbh = Math.max(1, lb.maxY - lb.minY);
        const tallKind = /[bdfhklt]/.test(ch) ? 'asc' : /[gjpqy]/.test(ch) ? 'desc' : '';
        if (tallKind) {
          const capH = st.size * (tallKind === 'asc' ? 1.08 : 1.12);
          const guard = tallKind === 'asc' ? (st.ascenderClear || 0) : (st.descenderClear || 0);
          if (lbh * lsy > capH) lsy *= 1 - guard * (1 - capH / (lbh * lsy));
        }
        // 数字等宽推进：表格里的 1 和 8 占同样的宽度，列才对得齐
        const monoW = st.size * 0.5;
        let advW = isDigit
          ? lw * lsx * (1 - (st.digitMono || 0)) + monoW * (st.digitMono || 0)
          : lw * lsx;
        // 数字宽度也逐次变化，整齐的表格里不会出现完全相同的间距
        if (isDigit) advW *= 1 + rng.gauss() * (st.digitWidthVar || 0);
        // 词内字母和连续数字要紧推进；词首、科学符号仍保留较清楚的间隔
        const latinGap = (wordInternal ? 0.018 : 0.05)
          + st.track * (wordInternal ? 0.20 : 0.4)
          + (st.latinTrack || 0) * (wordInternal ? 0.45 : 1);
        const ladv = advW + st.size * latinGap;
        // 单词内的字不再单独折行（上面已按整词量过宽度）
        if (opt.width > 0 && !isWordChar(ch) && !unitMap.noBreak[i] && !sqrtPend && !/[)\]}]/.test(ch)
          && !((ch === '%' || ch === '‰') && /[0-9]/.test(prevC2))
          && line.x > st.size * 0.6 && line.x + ladv > line.right) advanceLine();
        const lrotWave = (st.charRotateWave || 0) * Math.sin(line.x * 0.55 + line.y * 0.07);
        const lrot = ((line.angle + line.gw.rot(line.x) + (st.glyphTiltBase || 0) + (st.latinRotate || 0) + lrotWave
          + rng.gauss() * (st.latinItalic || 0) * dmp
          + (isDigit ? rng.gauss() * (st.digitRot || 0) : 0)
          + rng.gauss() * st.charRotate * dmp * (1 + lf2) * (1 - line.coh * 0.55)) * Math.PI) / 180;
        const lcos = Math.cos(lrot);
        const lsin = Math.sin(lrot);
        const lshear = Math.tan(((line.gw.shear(line.x) + rng.gauss() * st.charShear * dmp * (1 + lf2) * (1 - line.coh * 0.55)) * Math.PI) / 180);
        // 以基线为锚（uy=0 落在基线上），再绕字形中心做旋转/倾斜
        const lsag = (st.baselineSag || 0) * 4 * lineProg() * (1 - lineProg());
        const lx0 = line.x + (lcx - lb.minX) * lsx + line.gw.x(line.x) + rng.gauss() * st.charX * dmp * (1 + lf2) * (1 - line.coh * 0.5);
        const mixedBase = /[\u3400-\u9fff]/.test(prevC2) || /[\u3400-\u9fff]/.test(nextC2) ? 1 : 0;
        let ly0 = line.y + st.size * 0.5 + line.wave(line.x * 0.3) + line.gw.y(line.x) + lsag
          - st.size * ((st.latinLiftBase || 0) * (1 - (st.cjkLatinBaseline || 0) * mixedBase)
            + (isDigit ? (st.digitLift || 0) : 0) + (isUpper ? (st.latinCapLift || 0) : 0))
          + rng.gauss() * st.size * (isDigit ? (st.digitBaseline || 0) : 0)
          + rng.gauss() * st.charY * dmp * (1 + lf2) * (1 - line.coh * 0.5);
        if (previousLine && (st.lineCollisionGuard || 0) > 0.001
          && line.x + ladv >= previousLine.minX && line.x <= previousLine.maxX) {
          const top = ly0 + lb.minY * lsy;
          const clearY = previousLine.maxY + st.size * 0.025;
          if (top < clearY) ly0 += Math.min(st.size * 0.35, clearY - top) * st.lineCollisionGuard;
        }
        const lcyAbs = ly0 + lcy * lsy;
        const latinPace = (1 - (!isWordChar(prevC2) ? (st.latinWordStartPace || 0) : 0))
          * (1 - (isDigit && (isDigitPair || /[0-9]/.test(prevC2))
            ? (st.digitRunPace || 0) * (0.5 + 0.5 * Math.sin(i * 0.7)) : 0));
        const latinStrokeStart = strokes.length;
        // 同一个字母的形变：低频二次扭曲，重复字母不再一模一样
        const warp = st.glyphWarp * dmp * (1 + lf2) * (1 + (st.glyphWarpDrift || 0) * Math.sin(variantTick * 0.037 + 0.8));
        const wa = [rng.gauss() * 0.45, rng.gauss() * 0.45, rng.gauss() * 0.5, rng.gauss() * 0.4].map((v) => v * warp);
        const wb = [rng.gauss() * 0.45, rng.gauss() * 0.45, rng.gauss() * 0.5, rng.gauss() * 0.4].map((v) => v * warp);
        for (let li = 0; li < lg.strokes.length; li++) {
          const unitStroke = st.finiteCoordGuard ? repairFinitePoints(lg.strokes[li]) : lg.strokes[li];
          const crossbar = isShortCrossbar(ch, unitStroke);
          // 单线化残留的碎笔直接丢掉；t/f 的有效短横不参与碎笔删除
          if (!crossbar && isGlyphFragment(ch, unitStroke, lb)) continue;
          const isFirstL = li === 0;
          const isLastL = li === lg.strokes.length - 1;
          // 每一笔的落点也略有不同
          const barGuard = crossbar ? 1 - clamp(st.latinTFBarGuard || 0, 0, 1) : 1;
          const sox = rng.gauss() * st.strokeShift * dmp * barGuard;
          const soy = rng.gauss() * st.strokeShift * dmp * barGuard;
          const raw = unitStroke.map(([ux, uy]) => {
            let px = (ux - lcx) * lsx;
            let py = (uy - lcy) * lsy;
            px += py * lshear;
            const u = (ux - lcx) / EM;
            const v = (uy - lcy) / EM;
            const du = wa[0] * u + wa[1] * v + wa[2] * u * v + wa[3] * (u * u - 0.25);
            const dv = wb[0] * u + wb[1] * v + wb[2] * u * v + wb[3] * (v * v - 0.25);
            px += du * EM * ls * barGuard + sox;
            py += dv * EM * ls * barGuard + soy;
            return [lx0 + px * lcos - py * lsin, lcyAbs + px * lsin + py * lcos];
          });
          const wx = makeWave(rng, st.wobble * dmp * (1 + lf2 * 0.5) * barGuard, 1);
          const wy = makeWave(rng, st.wobble * dmp * (1 + lf2 * 0.5) * barGuard, 1);
          const freq = rng.range(0.9, 1.8);
          let acc = rng.range(0, 100);
          const pts = raw.map((p, k) => {
            if (k > 0) acc += Math.hypot(p[0] - raw[k - 1][0], p[1] - raw[k - 1][1]);
            return [
              p[0] + wx(acc * freq) + rng.gauss() * st.pointJitter * dmp * barGuard,
              p[1] + wy(acc * freq) + rng.gauss() * st.pointJitter * dmp * barGuard,
            ];
          });
          // 句号、冒号、i 的点太小，笔迹宽度会把它吞掉：按笔尖大小画成圆点。
          // 小数点单独处理：不少字库里的句点是一小竖，落到纸上像逗号或字母 l，
          // 一律换成实心圆点，0.1 才不会被读成 0l1
          let dminX = Infinity, dmaxX = -Infinity, dminY = Infinity, dmaxY = -Infinity;
          for (const p of pts) {
            if (p[0] < dminX) dminX = p[0];
            if (p[0] > dmaxX) dmaxX = p[0];
            if (p[1] < dminY) dminY = p[1];
            if (p[1] > dmaxY) dmaxY = p[1];
          }
          const isDecPoint = ch === '.';
          if (isDecPoint || Math.max(dmaxX - dminX, dmaxY - dminY) < st.size * 0.09) {
            // 只有本身就带点的字符才补成圆点；其它字母里单线化残留的碎笔直接丢掉，
            // 否则 Z、A、B、C、e 这些字母上会凭空多出实心点
            if (!DOT_CHARS.test(ch)) continue;
            const mx = (dminX + dmaxX) / 2;
            // 实心点路径半径（mm）：墨线本身宽 0.30~0.36mm，点的视觉直径 ≈ 2R + 墨线宽。
            // 按 0.036em 取（6mm 字号 R≈0.22mm → 墨点约 0.8mm），并用 0.20mm 下限兜住 3mm 小表格：
            // 不能按大字号等比例放大路径半径，否则正文的 0.09em 会让点比笔画粗一倍
            let rr = isDecPoint
              ? Math.max(Math.max(0, st.dotRadiusGuard || 0), Math.min(0.26, Math.max(0.20, st.size * 0.036)))
              : Math.max(Math.max(0.14, st.dotRadiusGuard || 0), Math.min(0.20, st.size * 0.032));
            // 小数点与数字共用基线和行内慢波，避免点在相邻数字之间忽高忽低
            const baseYText = line.y + st.size * 0.5 + line.wave(line.x * 0.3) + line.gw.y(line.x) + lsag
              - st.size * ((st.latinLiftBase || 0) + (st.digitLift || 0));
            const my = isDecPoint ? baseYText - rr * 0.96 : (dminY + dmaxY) / 2;
            // 小数点收敛大小与方向扰动，其它圆点也保留笔尖可写出的最小半径
            const decGuard = isDecPoint ? 1 - clamp(st.decimalPointGuard || 0, 0, 1) : 1;
            rr *= 1 + rng.gauss() * (st.dotSizeJitter || 0) * decGuard;
            const tilt = (rng.next() * 2 - 1) * ((st.dotTilt || 0) * Math.PI * decGuard) / 180;
            const tcos = Math.cos(tilt);
            const tsin = Math.sin(tilt);
            // 螺旋填实，画空心圈会在预览和纸上都变成一个圆环；
            // 小数点写成正圆，扁椭圆缩到表格小字号时会细成一条线
            const dot = [];
            for (let k = 0; k <= 56; k++) {
              const t = k / 56;
              const a = t * Math.PI * 2 * 5.5;
              const rad = rr * (1 - t * 0.94);
              const ex = Math.cos(a) * rad * (isDecPoint ? 1.0 : 1.25);
              const ey = Math.sin(a) * rad * (isDecPoint ? 1.0 : 0.8);
              dot.push([mx + ex * tcos - ey * tsin, my + ex * tsin + ey * tcos]);
            }
            strokes.push({
              pts: dot,
              feed: clamp(st.speed * 0.7 * line.speed * latinPace
                * (1 - (isFirstL ? (st.latinEntrySlow || 0) : 0))
                * (1 - (isLastL ? (st.latinExitSlow || 0) : 0)), 300, 7000),
              z: opt.penDown + rng.gauss() * st.zJitter * (1 + lf2 * 0.6) + zOff,
              page,
              lp: lineProg(),
              first: isFirstL,
              last: isLastL,
              charId: i,
              lineId: lineNo,
              strokeIndex: li,
              latin: true,
              dot: true,
              rawLen: strokeLength(pts),
            });
            continue;
          }
          const kind = crossbar ? 'crossbar' : '';
          const out = thinDetail(pts, opt.minStep, st, kind);
          if (out.length < 2 || strokeLength(out) < minDetailStroke(pts, opt.minStroke, st, kind)) continue;
          strokes.push({
            pts: out,
            feed: clamp(st.speed * (1 + rng.gauss() * st.speedJitter * (1 + lf2)) * (1 - lf2 * 0.18) * line.speed * edgeSlow() * latinPace
              * (1 - (st.latinEntrySlow || 0) * (isFirstL ? 1 : 0))
              * (1 - (st.latinExitSlow || 0) * (isLastL ? 1 : 0))
              * (1 - (st.lineFeedWave || 0) * 0.5 * Math.sin(lineProg() * 3.1)), 300, 7000),
            z: opt.penDown + rng.gauss() * st.zJitter * (1 + lf2 * 0.6) + zOff,
            page,
            lp: lineProg(),
            first: isFirstL,
            last: isLastL,
            charId: i,
            lineId: lineNo,
            strokeIndex: li,
            latin: true,
            crossbar,
            rawLen: strokeLength(pts),
          });
        }
        // 用当前字符的真实墨迹右缘控制词内净间距和行末回收，不再只看理论字宽
        let inkMinX = Infinity, inkMaxX = -Infinity;
        for (let k = latinStrokeStart; k < strokes.length; k++) {
          for (const p of strokes[k].pts) {
            inkMinX = Math.min(inkMinX, p[0]); inkMaxX = Math.max(inkMaxX, p[0]);
          }
        }
        if (inkMaxX > -Infinity && line.right > 0 && inkMaxX > line.right) {
          const pull = Math.min(inkMaxX - line.right, st.size * 0.35) * clamp(st.lineEndInkGuard || 0, 0, 1);
          for (let k = latinStrokeStart; k < strokes.length; k++) {
            for (const p of strokes[k].pts) p[0] -= pull;
          }
          inkMinX -= pull; inkMaxX -= pull;
        }
        if (inkMaxX > -Infinity) { line.latinRight = inkMaxX; line.lastInkX = inkMaxX; }
        gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
        const lgj = rng.gauss() * st.trackJitter + gapWander * st.trackWander * (1 + lf2);
        // 行首几个字略松，行末照旧收紧
        const loose = (st.lineStartLoose || 0) * Math.max(0, 1 - lineProg() / 0.12);
        // 数字串紧、单词内紧；常见字母对再多收一点，避免英文被拆成独立字母
        const commonPair = /th|he|in|er|an|re|on|at|en|nd|ti|es|or|te|of|ed|is|it|al|ar/i.test(ch + nextC2);
        const needsRoom = isLetterPair && /nd|dw|wr|wt|ti|tt|nn|nm|mn/i.test(ch + nextC2);
        const onePair = ch === '1' && nextC2 === '1';
        // 小数点前后要留出空隙：原来按“更紧”处理（-0.06em），小字号下 7 的起笔会压到小数点上读成 2570
        const pairTight = isDecimalPoint || beforeDecimalPoint
          ? -0.05
          : isDigitPair
            ? (st.digitTight || 0)
            : isLetterPair
              ? (st.latinWordTight || 0) + (st.latinKernTight || 0) * (needsRoom ? 0 : commonPair ? 1 : 0.3)
              : 0;
        const latinTrend = (st.gapTrend || 0) * (2 * lineProg() - 1) * 0.5;
        const docTight2 = (i < 12 ? (st.docStartTight || 0) : 0) + (nearEnd ? (st.docEndTight || 0) : 0);
        const wordWave = isLetterPair ? (st.wordTrackWave || 0) * Math.sin(i * 0.4) : 0;
        const spacingWave = (st.charSpacingWave || 0) * Math.sin(line.x * 0.25);
        const endTight = (st.endTrackTight || 0) + (st.latinLineEnd || 0);
        const nextX = line.x + ladv + st.size * (loose + lgj + latinTrend + wordWave + spacingWave
          - endTight * Math.pow(lineProg(), 2) - pairTight - docTight2);
        // 扰动和多项紧排叠加后仍要留下净间距，避免日期与小字母叠成一团
        const minGap = (isDecimalPoint || beforeDecimalPoint) ? 0.075
          : onePair ? 0.075
            : needsRoom ? 0.06
              : isDigitPair ? 0.03 : 0.04;
        // 小数点后的实际墨迹净距再加 0.18mm：小字号（3mm）下 7 的左下起笔会探进间距里，
        // 只按 em 留空会被它压住小数点，读成 2570
        const inkGap = st.size * ((st.latinInkGap || 0) + (isDigitPair ? (st.digitRunGap || 0) : 0)
          + (isDecimalPoint ? 0.045 : 0)) + (isDecimalPoint ? 0.18 : 0);
        line.x = wordInternal
          ? Math.max(nextX, line.x + advW + st.size * minGap, inkMaxX > -Infinity ? inkMaxX + inkGap : 0)
          : nextX;
        // 英文逗号/分号后紧跟字母数字时补一点空隙：c(H+),c(Ac-) 不会粘成一串
        if (ch === ',' || ch === ';') line.x += st.size * 0.12;
        continue;
      }
    }

    // 自动折行（宽度按字格估算，避免先量后排）
    // 标点后留白、拉丁字距、行内趋势都会让实际步进大于一个字格，估算时一并计入，
    // 否则一行的最后一个标点或英文字母会把行尾顶出右边界
    const est = st.size * (1 + st.track
      + (st.latinTrack || 0) + Math.max(st.punctGapAfter || 0, st.closeGapAfter || 0)
      + (st.punctRepel || 0) + Math.max(0, st.gapTrend || 0)
      + (st.latinScale || 0) + Math.max(0, st.charSizeTrend || 0));
    // 前引号/前括号不留在行末：引号和后面的首字一起换到下一行
    if ((st.quoteCarry || 0) > 0.001 && !sqrtPend && /[“‘（《「『【〈(\[]/.test(ch) && i + 1 < chars.length
      && lineProg() > 0.25 && chars[i + 1] !== '\n' && chars[i + 1] !== ' '
      && line.x + st.size * 1.65 > line.right) {
      advanceLine();
    }
    if (opt.width > 0 && !unitMap.noBreak[i] && !sqrtPend && line.x > st.size * 0.6 && line.x + est > line.right) {
      // 段末孤字回收：段落只剩最后一个字时，宁可让本行略微越界也不把它单独甩到下一行
      let restChars = 0;
      for (let k = i; k < chars.length; k++) {
        if (chars[k] === '\n') break;
        if (!/[ \t\u3000]/.test(chars[k])) restChars++;
      }
      const widowOk = (restChars <= 1 && (noHead.includes(ch) || line.x + est <= line.right + st.size * (st.widowPull || 0)))
        || (restChars === 2 && line.x + est <= line.right + st.size * ((st.widowPull || 0) + (st.shortLastLinePull || 0)))
        // 行末只剩一个句末标点（“为什么？”的 ？）：宁可略悬挂出右边界，也不让标点单独落到下一行行首
        || (noHead.includes(ch) && restChars <= 2 && line.x + est <= line.right + st.size * 2);
      // 行首禁则：标点放不下时悬挂在本行末尾（略缩小），不让它落到下一行行首；
      // 否则会出现「，酚酞溶液。」这种以逗号开头的短孤行
      if (noHead.includes(ch)) {
        if (line.x > line.right + st.size * 0.9 && !widowOk) advanceLine();
      } else if (!widowOk) {
        advanceLine();
      }
    }

    // Δ / △（加热、焓变）：字库都没有这两个字符，手绘一个略歪的三角形
    if (ch === 'Δ' || ch === '△') {
      const size = st.size;
      const base = line.y + size * 0.5 + line.wave(line.x * 0.3) + rng.gauss() * st.charY * 0.4;
      for (const s of deltaStrokes(line.x + size * 0.20, base, size, rng)) {
        const tri = thin(s, opt.minStep);
        if (tri.length >= 2) {
          strokes.push({
            pts: tri,
            feed: clamp(st.speed * (1 + rng.gauss() * st.speedJitter * 0.5) * line.speed, 300, 7000),
            z: opt.penDown + rng.gauss() * st.zJitter * 0.5 + zOff,
            page,
          });
        }
      }
      line.x += est;
      continue;
    }

    // 中文标点：字体自带的标点往往偏小、形状像印刷符号，
    // 改用简单笔画手绘，大小与位置按正常书写习惯放在字格左下
    const punct = PUNCT[ch];
    if (punct) {
      const fp = line.f;
      const adv = PUNCT_WIDTH[ch] || 0.6;
      // 标点离前一个字略近；收括号/收引号再收紧一点，被挤到行外悬挂时略缩小
      const closeK = /[）】」』》〉)\]]/.test(ch) ? (st.pairTight || 0) : 0;
      if (lineProg() > 0.001) line.x -= st.size * ((st.punctTight || 0) + closeK);
      // 标点前留出一丝空隙，不会紧贴前一个字的最后一笔
      line.x += st.size * (st.punctGapBefore || 0);
      const over = line.right > 0
        ? clamp((line.x + st.size * adv - line.right) / Math.max(0.01, st.size * adv), 0, 1)
        : 0;
      const isClose = /[）】」』》〉)\]]/.test(ch);
      const isQuote = /[“‘”’「」『』“”]/.test(ch);
      const isColon = ch === '：' || ch === ';' || ch === '；';
      const isEllipsis = ch === '…' || ch === '⋯';
      const isComma = ch === '，' || ch === '、';
      const isPBracket = /[（）《》〈〉「」『』【】]/.test(ch);
      const isSentence = /[。！？]/.test(ch);
      const isDash = /[—–-]/.test(ch);
      // 括号大小、悬挂挤压、旋转都在这里叠：标点比汉字更容易写歪
      const sc = (st.size / EM) * 1.2 * rng.range(0.94, 1.05)
        // 逗号、顿号略放大，避免缩成与句号难分的小点
        * (isComma ? 1.18 : 1)
        * (1 + rng.gauss() * (st.punctScale || 0))
        * (1 + (isPBracket ? rng.gauss() * (st.bracketScale || 0) : 0))
        * (1 - (st.headPunctScale || 0) * over)
        * (1 - (st.punctSqueeze || 0) * over * 0.6)
        * (1 + (st.punctScaleTrend || 0) * (2 * lineProg() - 1));
      // 标点在自己的窄格内居中，前后字贴得更近
      const bx = line.x + st.size * Math.max(0, (adv - 0.2) / 2) + rng.gauss() * st.charX * 0.6
        + rng.gauss() * st.size * (st.punctSway || 0)
        - st.size * (st.punctSqueeze || 0) * over * 0.25;
      // 纸面 Y 向下：line.y 是字的垂直中心，模板以字格底为基线，
      // 所以要往下挪半个字格（模板 100 单位 × 1.2 倍缩放 = 0.6 个字高）
      const by = line.y + st.size * 0.6 + line.wave(line.x * 0.3) + line.gw.y(line.x) * 0.6
        + (st.baselineSag || 0) * 4 * lineProg() * (1 - lineProg()) + rng.gauss() * st.charY * 0.4
        + st.size * (st.hangDrop || 0) * over
        - st.size * (st.punctLift || 0) + rng.gauss() * st.size * (st.punctSway || 0) * 0.6;
      const pBefore = strokes.length;
      const punctLoose = 1 - clamp(st.punctJitterGuard || 0, 0, 1);
      // 标点保留清晰落点：只收敛独立位置、旋转与点列扰动，不把字号统一写死
      const pAng = ((st.punctTiltBase || 0) + (rng.gauss() * (st.punctRotate || 0)
        + (isQuote ? rng.gauss() * (st.quoteLean || 0) : 0)
        + (isEllipsis ? (st.ellipsisRot || 0) * (rng.next() * 2 - 1) : 0)) * punctLoose) * Math.PI / 180;
      const pcos = Math.cos(pAng);
      const psin = Math.sin(pAng);
      const pcx = bx + st.size * 0.6;
      const pcy = by - st.size * 0.6;
      for (let pi = 0; pi < punct.length; pi++) {
        const pStroke = punct[pi];
        const isFirstP = pi === 0;
        const isLastP = pi === punct.length - 1;
        let rawP = pStroke.map(([ux, uy]) => {
          // 冒号/分号两点间距随书写次数略变
          const uy2 = isColon ? -100 + (uy + 100) * (1 + rng.gauss() * (st.colonSpace || 0)) : uy;
          let px = bx + ux * sc;
          let py = by + uy2 * sc;
          // 破折号/连字符向外抻长一点，手写的横线不会刚好卡在字格里
          if (isDash) px += Math.sign(ux || 1) * st.size * (st.dashExtend || 0) * 0.5;
          // 括号纵向拉长，手写括号总比字高一点
          if (isPBracket) py = pcy + (py - pcy) * (1 + (st.parenStretch || 0));
          const dx0 = px - pcx;
          const dy0 = py - pcy;
          px = pcx + dx0 * pcos - dy0 * psin;
          py = pcy + dx0 * psin + dy0 * pcos;
          // 省略号每个点单独偏一点，不会排成一条绝对直线
          if (isEllipsis) {
            px += rng.gauss() * st.size * (st.ellipsisJitter || 0) * punctLoose;
            py += rng.gauss() * st.size * (st.ellipsisJitter || 0) * 0.5 * punctLoose;
          }
          return [px, py];
        });
        // 逗号/顿号的尾巴再卷一点，像笔尖最后往回带了一下
        if (isComma && rawP.length >= 2 && (st.commaCurl || 0) > 0.001) {
          const [ex, ey] = rawP[rawP.length - 1];
          const [px0, py0] = rawP[rawP.length - 2];
          const dd = Math.hypot(ex - px0, ey - py0) || 1;
          const curl = st.size * st.commaCurl;
          rawP.push([ex - ((ey - py0) / dd) * curl, ey + ((ex - px0) / dd) * curl]);
        }
        // 标点最后一笔顺着笔势再带出去一点，收笔不会突然断掉
        if (isLastP && (st.punctTail || 0) > 0.001 && rawP.length >= 2) {
          const [ex, ey] = rawP[rawP.length - 1];
          const [px0, py0] = rawP[rawP.length - 2];
          const dd = Math.hypot(ex - px0, ey - py0) || 1;
          const tail = st.size * st.punctTail;
          rawP.push([ex + ((ex - px0) / dd) * tail, ey + ((ey - py0) / dd) * tail]);
        }
        const outP = thinDetail(rawP, opt.minStep, st, 'punct');
        if (outP.length < 2 || strokeLength(outP) < minDetailStroke(rawP, opt.minStroke, st, 'punct')) continue;
        strokes.push({
          pts: outP,
          feed: clamp(st.speed * 0.8 * (1 + rng.gauss() * (st.punctFeedVar || 0))
            * (1 + rng.gauss() * st.speedJitter * 0.6) * line.speed * edgeSlow()
            * (1 - (st.punctEntrySlow || 0) * (isFirstP ? 1 : 0.3)), 300, 7000),
          z: opt.penDown + rng.gauss() * st.zJitter * 0.5 + zOff + (st.punctPress || 0)
            + rng.gauss() * (st.punctInkVar || 0),
          page,
          lp: lineProg(),
          first: isFirstP,
          last: isLastP,
          punct: true,
          charId: i,
          lineId: lineNo,
          strokeIndex: pi,
          rawLen: strokeLength(rawP),
        });
      }
      // 停顿只放在整个标点写完以后：句末比逗号、顿号停得久
      if (strokes.length > pBefore) {
        strokes[strokes.length - 1].pause = /[。！？；：]/.test(ch) ? 1 : 0.45;
      }
      gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
      const gj = rng.gauss() * st.trackJitter + gapWander * st.trackWander * (1 + fp);
      const looseK = (st.lineStartLoose || 0) * Math.max(0, 1 - lineProg() / 0.12);
      // 标点后的留白：收括号/收引号更紧，逗号顿号后略松；句末比逗号多留一点
      const afterGap = (isClose ? (st.closeGapAfter || 0) : (st.punctGapAfter || 0)) + (st.punctRepel || 0)
        + (isSentence ? (st.sentenceGap || 0) : 0)
        + (isComma || isColon ? (st.clauseGap || 0) : 0)
        - (isQuote ? (st.quoteInner || 0) : 0)
        - (isPBracket && !isQuote ? (st.bracketInner || 0) : 0);
      const docTightP = (i < 12 ? (st.docStartTight || 0) : 0) + (nearEnd ? (st.docEndTight || 0) : 0);
      line.x += st.size * (adv + st.track + gj + looseK + afterGap + (st.docGapWave || 0) * Math.sin(lineNo * 0.5)
        - docTightP);
      continue;
    }

    // 温度符号：字库不一定有 ℃ / °，手绘一个小圆圈；℃ 后面再补一个 C，
    // 这样不管勾选什么字体、补字字体有没有这两个字符，都能写出来
    if (ch === '°' || ch === '℃') {
      const size = st.size;
      const wave = line.wave(line.x * 0.3);
      const rr = Math.max(0.11, size * 0.082);
      const ccx = line.x + size * 0.17;
      const ccy = line.y - size * 0.25 + wave;
      const circ = [];
      for (let k = 0; k <= 20; k++) {
        const a = (k / 20) * Math.PI * 2;
        circ.push([ccx + Math.cos(a) * rr, ccy + Math.sin(a) * rr]);
      }
      const cth = thin(circ, opt.minStep);
      if (cth.length >= 2) {
        strokes.push({
          pts: cth,
          feed: clamp(st.speed * 0.75 * line.speed, 300, 7000),
          z: opt.penDown + rng.gauss() * st.zJitter * 0.5 + zOff,
          page,
        });
      }
      if (ch === '℃' && latinFont) {
        const cg = latinFont.get(0x43); // 'C'
        if (cg) {
          const cb = cg.bbox;
          const bh = Math.max(1, cb.maxY - cb.minY);
          const cs = (size * 0.72) / bh;
          const base = line.y + size * 0.5 + wave + rng.gauss() * st.charY * 0.4;
          const bx = line.x + size * 0.30 + rng.gauss() * st.charX * 0.4;
          for (const unitStroke of cg.strokes) {
            if (isGlyphFragment('C', unitStroke, cb)) continue;
            const pts = unitStroke.map(([ux, uy]) => [bx + (ux - cb.minX) * cs, base - cb.maxY * cs + uy * cs]);
            const out = thin(pts, opt.minStep);
            if (out.length < 2 || strokeLength(out) < opt.minStroke) continue;
            strokes.push({
              pts: out,
              feed: clamp(st.speed * line.speed, 300, 7000),
              z: opt.penDown + rng.gauss() * st.zJitter * 0.4 + zOff,
              page,
            });
          }
          gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
          line.x += size * 0.95;
          continue;
        }
      }
      line.x += ch === '℃' ? size * 0.95 : size * 0.42;
      continue;
    }

    // 标准态符号 ⊖ / ⦵：正文里没进公式片段的 K⊖(HAc)、c⊖ 也要写出“圆圈加一横”，
    // 不能落到字库缺字或只剩一个小圆点
    if (ch === '⊖' || ch === '⦵') {
      const size = st.size;
      const wave = line.wave(line.x * 0.3);
      const ccx = line.x + size * 0.21;
      const ccy = line.y - size * 0.25 + wave;
      for (const raw of standardStateStrokes(ccx, ccy, size)) {
        const out = thin(raw, opt.minStep);
        if (out.length < 2) continue;
        strokes.push({
          pts: out,
          feed: clamp(st.speed * 0.75 * line.speed, 300, 7000),
          z: opt.penDown + rng.gauss() * st.zJitter * 0.5 + zOff,
          page,
          charId: i,
        });
      }
      line.x += size * 0.50;
      gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
      continue;
    }

    // 可逆箭头 ⇌：正文里也很常见（N2 + 3H2 ⇌（条件）⇌ 2NH3），
    // 条件里带中文时整句会被拆成几段，箭头就落到这里，不手绘就整段消失
    if (ch === '⇌' || ch === '⇄' || ch === '⇋') {
      const size = st.size;
      const len = size * 1.35;
      const by = line.y + size * 0.5 + line.wave(line.x * 0.3);
      const bx = line.x;
      const rev = ch !== '⇄';
      const aopt = rev ? { head: 0.30, spread: 0.52, harpoon: true } : { head: 0.26, spread: 0.46 };
      const y1 = by - size * 0.54;
      const y2 = by - size * 0.22;
      for (const seg of [[bx, y1, bx + len, y1], [bx + len, y2, bx, y2]]) {
        for (const raw of arrowStrokes(seg[0], seg[1], seg[2], seg[3], aopt)) {
          const out = thin(raw, opt.minStep);
          if (out.length < 2 || strokeLength(out) < opt.minStroke) continue;
          strokes.push({
            pts: out,
            feed: clamp(st.speed * 0.8 * (1 + rng.gauss() * st.speedJitter * 0.5) * line.speed, 300, 7000),
            z: opt.penDown + rng.gauss() * st.zJitter * 0.5 + zOff,
            page,
          });
        }
      }
      gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
      line.x += len + size * (0.10 + st.track);
      continue;
    }

    // 数学符号（≠ ≤ √ ∑ ∫ ∠ π 等）：字库基本都没有，手绘
    if (MATH_SYMBOLS[ch]) {
      const size = st.size;
      const sym = MATH_SYMBOLS[ch];
      const base = line.y + size * 0.5 + line.wave(line.x * 0.3) + rng.gauss() * st.charY * 0.35;
      const bx = line.x + rng.gauss() * st.charX * 0.4;
      // √ 顶横先画到根号自身宽度，等被开方数画完后再回填实际终点
      let barEnd = 0, barY = 0;
      if (ch === '√') {
        barEnd = sym.w + 0.04;
        barY = chars[i + 1] === '(' || chars[i + 1] === '[' ? 0.84 : 0.60;
      }
      // 手绘符号也逐次轻微变化（同公式路径）：∑、× 等每次出现的倾斜和大小略有不同，各笔画共用同一个随机量。
      // √ 的顶横要保持水平盖住被开方数，不参与随机旋转
      const symVar = ch === '√' ? null : formulaVariant(rng, size * 0.75);
      const rootStrokeStart = strokes.length;
      for (const unitStroke of sym.strokes) {
        const raw = unitStroke.map(([ux, uy], k) => {
          let x = ux, y = uy;
          if (ch === '√') {
            if (k === unitStroke.length - 1) { x = barEnd; y = barY; }
            else if (k === unitStroke.length - 2) { y = barY; }
          }
          return [bx + x * size, base - y * size];
        });
        const out = thin(raw, opt.minStep);
        if (symVar && out.length >= 2) variantPoints(out, symVar, bx + size * 0.32, base - size * 0.30);
        if (out.length < 2 || strokeLength(out) < opt.minStroke) continue;
        strokes.push({
          pts: out,
          feed: clamp(st.speed * 0.8 * (1 + rng.gauss() * st.speedJitter * 0.5) * line.speed, 300, 7000),
          z: opt.penDown + rng.gauss() * st.zJitter * 0.5 + zOff,
          page,
          charId: i,
        });
      }
      if (ch === '√' && strokes.length > rootStrokeStart) {
        const n1 = chars[i + 1] || '';
        const hasBr = n1 === '(' || n1 === '[';
        sqrtPend = {
          stroke: strokes[strokes.length - 1],
          barY,
          mode: hasBr ? 'bracket' : 'token',
          close: n1 === '(' ? ')' : n1 === '[' ? ']' : '',
          depth: 0,
          seenClose: false,
          started: false,
        };
      }
      gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
      const gj = rng.gauss() * st.trackJitter + gapWander * st.trackWander * 0.5;
      line.x += size * (sym.w + st.track + gj);
      continue;
    }

    // 中英文/数字混排：汉字与前面的拉丁字符之间留一点空隙，避免贴死
    const prevChar = i > 0 ? chars[i - 1] : '';
    if (prevChar && lineProg() > 0.001) {
      if (/[0-9]/.test(prevChar)) line.x += st.size * (st.cjkDigitGap || 0);
      else if (/[A-Za-z]/.test(prevChar)) line.x += st.size * (st.cjkLatinGap || 0);
      if (/[A-Za-z0-9]/.test(prevChar) && line.latinRight !== null) {
        line.x = Math.max(line.x, line.latinRight + st.size * (st.mixedScriptGap || 0));
      }
      // 左括号、左引号内侧收紧，字和括号贴得更自然
      if (/[（【「『《〈(\[]/.test(prevChar)) line.x -= st.size * (st.pairTight || 0);
    }

    const cp = ch.codePointAt(0);
    variantTick++;
    const seen = charSeen.get(cp);
    // 同一个字在附近重复出现时优先换一套字库写；只有一套中文字库时，
    // 用更大的形变模拟「换了一种写法」，避免整篇像复制粘贴
    const repeat = !!seen && variantTick - seen.at <= 40;
    const picked = pickGlyph(fonts, cp, rng, repeat ? seen.font : null);
    if (!picked) { missing.set(ch, (missing.get(ch) || 0) + 1); continue; }

    const { glyph, font } = picked;
    const sameFont = repeat && font === seen.font;
    // 重复字的差异只做在细节上（字形低频扭曲、落笔位置、笔画微弯、起收笔伸缩），
    // 不放大旋转/倾斜/横纵比，保持字的大致形状不变
    const vb = repeat ? (sameFont ? 1.55 : 1.15) : 1;
    const b = glyph.bbox;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const f = line.f;
    const ref = fontRef(font);
    // 行首字略大、重复字略小：整行读起来有自然的收放
    const startBoost = 1 + (st.lineStartScale || 0) * Math.max(0, 1 - lineProg() / 0.10);
    const repeatFit = 1 - (st.repeatShrink || 0) * (repeat ? 1 : 0);
    // 笔画越多的字越难写大，整体略缩；行内字号有从大到小的缓慢趋势
    const nStr0 = glyph.strokes.length;
    const complexK = clamp((nStr0 - 6) / 12, 0, 1);
    // 慢波保留，逐字独立噪声收敛；复杂字再加强保护，避免连笔字形被二次扰动拧坏
    const noiseK = 0.74 * (1 - 0.35 * complexK) * (1 - 0.35 * clamp(st.cjkGroupAnchor || 0, 0, 1));
    const detailK = (1 - 0.45 * complexK) * (1 - clamp(st.cjkDensityGuard || 0, 0, 1) * complexK * 0.65);
    const symmetric = /[中申甲由王工互亚平木米天平大回囗]/.test(ch);
    const narrow = bw < bh * 0.62;
    const formLoose = (1 - (symmetric ? clamp(st.cjkSymmetricGuard || 0, 0, 1) * 0.65 : 0))
      * (1 - (narrow ? clamp(st.cjkNarrowGuard || 0, 0, 1) * 0.65 : 0));
    const verticalLoose = 1 - clamp(st.cjkVerticalGuard || 0, 0, 1) * complexK * 0.75;
    const sizeTrend = 1 + (st.charSizeTrend || 0) * (1 - 2 * lineProg())
      - (st.complexShrink || 0) * complexK;
    const s = Math.max((st.size * 0.35) / ref, (st.size / ref) * line.scale * (1 + line.gw.scale(line.x) + rng.gauss() * st.charScale * noiseK * (1 + f) * (1 - line.coh * 0.55)))
      * startBoost * repeatFit * sizeTrend;
    // 横纵比例各偏一点：同一个字每次都略有变形，不只是整体缩放
    const asp = rng.gauss() * st.charAspect * noiseK * (1 + f);
    // 个别字的字形比同库其它字大很多，按字格裁一下，避免压到邻字
    const fit = Math.min(1, (st.size * 1.15) / Math.max(1, Math.max(bw, bh) * s));
    const isBracket = /^[（）《》〈〉「」『』【】]$/.test(ch);
    const sx = s * (1 + asp + (st.glyphWide || 0) + rng.gauss() * (st.charWidthVar || 0) * noiseK) * fit;
    // 笔画多的字略高；括号单独拉长，像手写时特意写高的括号
    const sy = s * (1 - asp * 0.7 + (st.strokeCountSize || 0) * complexK
      + (st.glyphTall || 0) * verticalLoose + rng.gauss() * (st.charHeightVar || 0) * noiseK * verticalLoose) * fit;

    const cxUnits = (b.minX + b.maxX) / 2;
    const cyUnits = (b.minY + b.maxY) / 2;

    const rotWave = (st.charRotateWave || 0) * Math.sin(line.x * 0.55 + line.y * 0.07);
    // 窄字更斜、越靠行尾越斜；复杂字的额外倾斜收敛，优先保住结构
    const leanW = (st.leanByWidth || 0) * clamp((bh - bw) / Math.max(1, bh), 0, 1);
    const leanC = (st.leanByComplexity || 0) * complexK * detailK;
    const leanP = (st.rotateByPos || 0) * lineProg();
    const rot = ((line.angle + line.gw.rot(line.x) + (st.glyphTiltBase || 0) + rotWave + leanW + leanC + leanP
      + rng.gauss() * (st.charLeanVar || 0) * noiseK * (1 + f) * formLoose
      + rng.gauss() * st.charRotate * noiseK * (1 + f) * (1 - line.coh * 0.55) * formLoose) * Math.PI) / 180;
    const shear = Math.tan(((line.gw.shear(line.x) + rng.gauss() * st.charShear * noiseK * (1 + f) * (1 - line.coh * 0.55) * formLoose) * Math.PI) / 180);
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    // 重心微偏：字本身的墨迹重心偏左/偏右时，再顺着这个方向偏一点
    const cShift = st.centerShift || 0;
    const sag = (st.baselineSag || 0) * 4 * lineProg() * (1 - lineProg());
    const ox = line.x + st.size / 2 + line.gw.x(line.x) + cxUnits * s * cShift
      + rng.gauss() * st.charX * noiseK * (1 + f) * (1 - line.coh * 0.5);
    const oy = line.y + line.wave(line.x * 0.3) + line.gw.y(line.x) + sag + cyUnits * s * cShift
      + rng.gauss() * st.charY * noiseK * (1 + f) * (1 - line.coh * 0.5);

    // 同一个字的形变：低频二次扭曲，笔画之间保持连续，轮廓不再像复制粘贴
    const warp = st.glyphWarp * detailK * (1 + f) * vb
      * (1 + (st.glyphWarpDrift || 0) * Math.sin(variantTick * 0.037 + 0.8));
    // 线性项只占小头，二次项也很轻：像笔画微弯，而不是字形被拧歪
    const wa = [rng.gauss() * 0.45, rng.gauss() * 0.45, rng.gauss() * 0.5, rng.gauss() * 0.4].map((v) => v * warp);
    const wb = [rng.gauss() * 0.45, rng.gauss() * 0.45, rng.gauss() * 0.5, rng.gauss() * 0.4].map((v) => v * warp);

    const nStr = nStr0;
    const partShift = rng.gauss() * st.size * (st.radicalShift || 0) * detailK;
    const driftSign = rng.next() < 0.5 ? -1 : 1;
    const unitLengths = glyph.strokes.map((u) => strokeLength(u));
    const mainUnitLen = Math.max(0.01, ...unitLengths);
    const enclosure = /[国围回园图困囚圈圃固因团囗]/.test(ch);
    const cjkStrokeStart = strokes.length;
    for (let si = 0; si < nStr; si++) {
      const unitStroke = st.finiteCoordGuard ? repairFinitePoints(glyph.strokes[si]) : glyph.strokes[si];
      const isFirstS = si === 0;
      const isLastS = si === nStr - 1;
      let uMinX = Infinity, uMaxX = -Infinity, uMinY = Infinity, uMaxY = -Infinity;
      let uSumX = 0, uSumY = 0;
      for (const p of unitStroke) {
        uMinX = Math.min(uMinX, p[0]); uMaxX = Math.max(uMaxX, p[0]);
        uMinY = Math.min(uMinY, p[1]); uMaxY = Math.max(uMaxY, p[1]);
        uSumX += p[0]; uSumY += p[1];
      }
      const uMidX = uSumX / unitStroke.length, uMidY = uSumY / unitStroke.length;
      const innerStroke = uMidX > b.minX + bw * 0.20 && uMidX < b.maxX - bw * 0.20
        && uMidY > b.minY + bh * 0.16 && uMidY < b.maxY - bh * 0.16;
      const crossStroke = (uMinX < cxUnits && uMaxX > cxUnits && uMinY < cyUnits && uMaxY > cyUnits)
        || hasSelfCrossing(unitStroke);
      const mainStroke = unitLengths[si] >= mainUnitLen * 0.78;
      let structK = 1;
      if (crossStroke) structK *= 1 - clamp(st.cjkCrossGuard || 0, 0, 1) * 0.72;
      if (innerStroke) structK *= 1 - clamp(st.cjkInnerGuard || 0, 0, 1) * 0.60;
      if (enclosure && innerStroke) structK *= 1 - clamp(st.cjkEnclosureGuard || 0, 0, 1) * 0.70;
      if (mainStroke) structK *= 1 - clamp(st.cjkMainStrokeGuard || 0, 0, 1) * 0.60;
      if (repeat) structK *= 1 - clamp(st.cjkRepeatGuard || 0, 0, 1) * 0.55;
      structK = clamp(structK, 0.08, 1);
      // 主笔、交叉、内部与包围结构分别收敛独立扰动，行级慢波仍保留
      const sox = rng.gauss() * st.strokeShift * vb * detailK * structK;
      const soy = rng.gauss() * st.strokeShift * vb * detailK * structK;
      // 部件错位 / 笔画间距渐变 / 后续笔画略微内收
      let partX = 0;
      let partY = 0;
      let isf = 1 - (st.innerStrokeScale || 0) * Math.min(1, si * 0.4);
      if (nStr >= 2) {
        let sxSum = 0;
        let sySum = 0;
        for (const p of unitStroke) { sxSum += p[0]; sySum += p[1]; }
        const midX = sxSum / unitStroke.length;
        const midY = sySum / unitStroke.length;
        // 左右部件再分开一点、上下部件再拉开一点；右侧/上部部件略缩
        partX = (midX < cxUnits ? -1 : 1) * partShift * 0.5
          + (midX < cxUnits ? -1 : 1) * st.size * ((st.radicalGap || 0) + (st.innerGapX || 0))
          + (si / (nStr - 1) - 0.5) * (st.innerStrokeDrift || 0) * driftSign;
        partY = (si - (nStr - 1) / 2) * st.size * (st.strokeSpacingVar || 0) * driftSign
          + (midY < cyUnits ? -1 : 1) * st.size * ((st.topBottomGap || 0) + (st.innerGapY || 0));
        partX += Math.sign(midX - cxUnits) * st.size * (st.cjkInnerSpacing || 0) * (innerStroke ? 1 : 0.35);
        partY += Math.sign(midY - cyUnits) * st.size * (st.cjkInnerSpacing || 0) * (innerStroke ? 0.7 : 0.25);
        if (midX > cxUnits) isf *= 1 - (st.rightPartScale || 0);
        if (midX < cxUnits) isf *= 1 - (st.leftPartScale || 0);
        if (midY < cyUnits) isf *= 1 - (st.topPartScale || 0);
      }
      const raw = unitStroke.map(([ux, uy]) => {
        let px = (ux - cxUnits) * sx * isf;
        let py = (uy - cyUnits) * sy * isf;
        // 下半略压扁、上半略舒展：字不是上下等比的
        py *= py > 0 ? 1 - (st.bottomSquash || 0) * verticalLoose : 1 + (st.topStretch || 0) * verticalLoose;
        // 括号纵向拉长，手写括号总比字高一点
        if (isBracket) py *= 1 + (st.parenStretch || 0);
        // 上宽下窄：字形上部略舒展、下部略收，像手腕自然收笔
        if ((st.archBias || 0) > 0.0001) {
          px *= clamp(1 - st.archBias * (py / Math.max(0.001, st.size)), 0.85, 1.15);
        }
        px += py * shear;
        // 按字内相对位置做平滑形变：同一个字每次落笔都略有不同
        const u = (ux - cxUnits) / ref;
        const v = (uy - cyUnits) / ref;
        const du = wa[0] * u + wa[1] * v + wa[2] * u * v + wa[3] * (u * u - 0.25);
        const dv = wb[0] * u + wb[1] * v + wb[2] * u * v + wb[3] * (v * v - 0.25);
        px += du * ref * s * structK + sox + partX;
        const py2 = py + dv * ref * s * structK + soy + partY;
        return [ox + px * cos - py2 * sin, oy + px * sin + py2 * cos];
      });

      const baseRawLen = strokeLength(raw);
      const shortRaw = shortness(raw, st.size);
      const entryCap = shortRaw > 0.05 ? Math.max(0, baseRawLen * clamp(st.shortEntryCap || 0, 0, 0.5)) : Infinity;
      const exitCap = shortRaw > 0.05 ? Math.max(0, baseRawLen * clamp(st.shortExitCap || 0, 0, 0.5)) : Infinity;
      // 重复字的细节差异：整笔沿垂直方向微弯、起收笔沿笔势小幅伸缩，
      // 只动细节，不改变字的大致形状
      if (repeat && raw.length >= 2) {
        const n = raw.length;
        const [x0, y0] = raw[0];
        const [x1, y1] = raw[n - 1];
        const dx = x1 - x0;
        const dy = y1 - y0;
        const L = Math.hypot(dx, dy);
        if (L > 0.01) {
          const nx = -dy / L;
          const ny = dx / L;
          // 短笔画少弯，长笔画才明显；同字库重复时弯度再大一点
          const repeatLoose = 1 - clamp(st.cjkRepeatGuard || 0, 0, 1) * 0.70;
          const bow = rng.gauss() * 0.024 * st.size * Math.min(1, L / (st.size * 0.25)) * (sameFont ? 1.3 : 1) * repeatLoose;
          const ext = rng.gauss() * 0.02 * st.size * repeatLoose;
          for (let k = 0; k < n; k++) {
            const t = k / (n - 1);
            raw[k][0] += nx * bow * Math.sin(Math.PI * t) + (dx / L) * ext * (t - 0.5);
            raw[k][1] += ny * bow * Math.sin(Math.PI * t) + (dy / L) * ext * (t - 0.5);
          }
        }
      }

      // 每一笔的自然细节：横画略上扬、中段微弯、起收笔沿笔势伸缩
      if (raw.length >= 2) {
        const n = raw.length;
        const x0 = raw[0][0];
        const y0 = raw[0][1];
        const x1 = raw[n - 1][0];
        const y1 = raw[n - 1][1];
        const dx = x1 - x0;
        const dy = y1 - y0;
        const L = Math.hypot(dx, dy);
        if (L > 0.12) {
          const horiz = Math.abs(dx) > Math.abs(dy) * 1.6;
          const rise = horiz ? (st.strokeRise || 0) * (1 + rng.gauss() * (st.strokeRiseVar || 0)) : 0;
          const bow = (rng.gauss() * (st.strokeBow || 0)
            + (st.strokeBowBias || 0) * (dx >= 0 ? 1 : -1) * 0.6)
            * st.size * Math.min(1, L / (st.size * 0.3));
          const ext = rng.gauss() * (st.strokeExtend || 0) * st.size;
          const nx = -dy / L;
          const ny = dx / L;
          for (let k = 0; k < n; k++) {
            const t = k / (n - 1);
            raw[k][0] += nx * bow * Math.sin(Math.PI * t) + (dx / L) * ext * (t - 0.5);
            raw[k][1] += ny * bow * Math.sin(Math.PI * t) + (dy / L) * ext * (t - 0.5);
            if (rise > 0.0001) raw[k][1] -= rise * (raw[k][0] - x0);
          }
        }
      }

      // 每一笔的起笔点和收笔点各偏一点：笔尖不是每次都落在同一点上
      if (raw.length >= 2) {
        const nJ = raw.length;
        const endLoose = structK * (1 - clamp(st.endpointJitterShortGuard || 0, 0, 1) * shortRaw);
        raw[0][0] += rng.gauss() * st.size * (st.strokeStartJitter || 0) * detailK * endLoose;
        raw[0][1] += rng.gauss() * st.size * (st.strokeStartJitter || 0) * detailK * endLoose;
        raw[nJ - 1][0] += rng.gauss() * st.size * (st.strokeEndJitter || 0) * detailK * endLoose;
        raw[nJ - 1][1] += rng.gauss() * st.size * (st.strokeEndJitter || 0) * detailK * endLoose;
      }

      // 墨渗：墨水沿纸纤维散开，笔画两端各多拖出一点点
      if (raw.length >= 2 && (st.inkBleed || 0) > 0.0005) {
        const ext = Math.min(st.size * st.inkBleed, entryCap);
        const extEnd = Math.min(st.size * st.inkBleed, exitCap);
        const [a0x, a0y] = raw[0];
        const [a1x, a1y] = raw[1];
        const da = Math.hypot(a1x - a0x, a1y - a0y);
        if (da > 0.01) raw.unshift([a0x - ((a1x - a0x) / da) * ext, a0y - ((a1y - a0y) / da) * ext]);
        const [b0x, b0y] = raw[raw.length - 1];
        const [b1x, b1y] = raw[raw.length - 2];
        const db = Math.hypot(b0x - b1x, b0y - b1y);
        if (db > 0.01) raw.push([b0x + ((b0x - b1x) / db) * extEnd, b0y + ((b0y - b1y) / db) * extEnd]);
      }

      // 起笔回锋、收笔回勾或过冲：笔尖真正落纸、离纸时的细小动作
      if (raw.length >= 2) {
        const [ax0, ay0] = raw[0];
        const [ax1, ay1] = raw[1];
        const [bx0, by0] = raw[raw.length - 1];
        const [bx1, by1] = raw[raw.length - 2];
        const d0 = Math.hypot(ax1 - ax0, ay1 - ay0);
        const d1 = Math.hypot(bx0 - bx1, by0 - by1);
        if (d0 > 0.01 && (st.entryAngle || 0) > 0.0005) {
          const ext = Math.min(st.size * st.entryAngle, entryCap);
          raw.unshift([ax0 - ((ax1 - ax0) / d0) * ext, ay0 - ((ay1 - ay0) / d0) * ext]);
        }
        if (d1 > 0.01) {
          const ux = (bx0 - bx1) / d1;
          const uy = (by0 - by1) / d1;
          const h = rng.next();
          if (h < 0.5 && (st.hookBack || 0) > 0.0005) {
            // 收笔回勾：沿笔势往回带一小段，略带侧向偏移
            const ext = Math.min(st.size * st.hookBack * (0.5 + h), exitCap, baseRawLen * clamp(st.hookLengthCap || 0, 0, 0.5));
            const side = 0.35 * (1 + (st.hookSide || 0) * 4);
            raw.push([bx0 - ux * ext - uy * ext * side, by0 - uy * ext + ux * ext * side]);
          } else if ((st.overshoot || 0) > 0.0005) {
            // 收笔过冲：长撇长横收势略过一点，显得利落
            const ext = Math.min(st.size * st.overshoot * (h - 0.5) * 1.6, exitCap, baseRawLen * clamp(st.overshootLengthCap || 0, 0, 0.5));
            raw.push([bx0 + ux * ext, by0 + uy * ext]);
          }
        }
      }

      // 沿笔画弧长的手抖：低频波动 + 高频噪声，复杂字收敛细节以保住笔画结构
      const wx = makeWave(rng, st.wobble * detailK * structK * (1 + f * 0.5), 1);
      const wy = makeWave(rng, st.wobble * detailK * structK * (1 + f * 0.5), 1);
      const freq = rng.range(0.9, 1.8);
      let acc = rng.range(0, 100);
      const pts = raw.map((p, k) => {
        if (k > 0) acc += Math.hypot(p[0] - raw[k - 1][0], p[1] - raw[k - 1][1]);
        return [
          p[0] + wx(acc * freq) + rng.gauss() * st.pointJitter * detailK * structK,
          p[1] + wy(acc * freq) + rng.gauss() * st.pointJitter * detailK * structK,
        ];
      });

      const out = thinDetail(pts, opt.minStep, st);
      if (out.length < 2 || strokeLength(out) < minDetailStroke(pts, opt.minStroke, st)) continue;

      let cjkFeed = clamp(st.speed * (1 + rng.gauss() * st.speedJitter * (1 + f)) * line.speed * edgeSlow()
        * (1 - (isFirstS ? (st.charFirstSlow || 0) : 0))
        * (1 - (isLastS ? (st.charLastSlow || 0) : 0))
        * (1 - (st.lineFeedWave || 0) * 0.5 * Math.sin(lineProg() * 3.1))
        * (1 - (isLastS ? (st.charPause || 0) : 0))
        * (1 + (isFirstS ? (st.charRush || 0) * 0.6 : 0)), 300, 7000);
      cjkFeed *= (1 - (st.cjkStrokeFlow || 0) * (0.5 + 0.5 * Math.sin(si * 0.83 + variantTick * 0.11)))
        * (1 - (st.cjkComplexPace || 0) * complexK)
        * (1 - (repeat ? (st.cjkRepeatPace || 0) : 0))
        * (1 - (isLastS ? (st.cjkExitSettle || 0) * (0.4 + 0.6 * shortRaw) : 0))
        * (1 - (st.cjkShortStrokePace || 0) * shortRaw)
        * (1 - (mainStroke ? (st.cjkMainStrokePace || 0) : 0))
        * (1 - (st.cjkLineRhythm || 0) * (0.5 + 0.5 * Math.sin(i * 0.45 + lineNo)));
      if (lastCjkFeed !== null && (st.cjkNeighborEase || 0) > 0.001) {
        const room = lastCjkFeed * clamp(st.cjkNeighborEase || 0, 0, 0.5);
        cjkFeed = lastCjkFeed + clamp(cjkFeed - lastCjkFeed, -room, room);
      }
      cjkFeed = clamp(cjkFeed, 300, 7000);
      lastCjkFeed = cjkFeed;
      strokes.push({
        pts: out,
        // 同字跨笔、复杂字、重复字、主笔和短笔各有连续而克制的速度节奏
        feed: cjkFeed,
        z: opt.penDown + rng.gauss() * st.zJitter * (1 + f * 0.6) + zOff,
        page,
        lp: lineProg(),
        first: isFirstS,
        last: isLastS,
        charId: i,
        lineId: lineNo,
        strokeIndex: si,
        cjk: true,
        mainStroke,
        rawLen: strokeLength(pts),
      });
    }

    let cjkRight = -Infinity;
    for (let k = cjkStrokeStart; k < strokes.length; k++) {
      for (const p of strokes[k].pts) cjkRight = Math.max(cjkRight, p[0]);
    }
    if (cjkRight > -Infinity) { line.cjkRight = cjkRight; line.lastInkX = cjkRight; }

    // 记下这个字这次用的字库与位置，下一次出现时据此换字体/放大变形
    charSeen.set(cp, { font, at: variantTick });

    gapWander = gapWander * 0.78 + rng.gauss() * 0.63;
    const gapJitter = rng.gauss() * st.trackJitter + gapWander * st.trackWander * (1 + f);
    // 行末字距略收紧，行首几个字略松，避免机械般均匀
    const startLoose = (st.lineStartLoose || 0) * Math.max(0, 1 - lineProg() / 0.12);
    // 行内字距的缓慢趋势，以及开篇/结尾几个字的收紧
    const gapTrend = (st.gapTrend || 0) * (2 * lineProg() - 1);
    const docTight = (i < 12 ? (st.docStartTight || 0) : 0) + (nearEnd ? (st.docEndTight || 0) : 0);
    line.x += st.size * (1 + st.track + startLoose + gapJitter + gapTrend
      + (st.charSpacingWave || 0) * Math.sin(line.x * 0.25)
      + (st.docGapWave || 0) * Math.sin(lineNo * 0.5)
      + (st.cjkCharGapFlow || 0) * Math.sin(i * 0.37) * (0.5 + complexK)
      - (st.endTrackTight || 0) * Math.pow(lineProg(), 2) - docTight);
  }

  if (sqrtPend) {
    finishSqrtPend(sqrtPend.started && line.lastInkX != null ? line.lastInkX + st.size * 0.05 : line.x);
  }
  remapCharIds(strokes);
  return { strokes, missing, topShift: docTop };
}

/* ==================================================================== */
/* 5. 输出                                                              */
/* ==================================================================== */

const n3 = (v) => {
  let s = v.toFixed(3);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
};

function bboxOf(strokes) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of strokes) {
    for (const p of s.pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  return { minX, maxX, minY, maxY };
}

function toGcode(strokes, opt, meta) {
  const L = [];
  const { penUp, penDown, zFeed, travel } = opt;
  // 抬/落笔后停留（秒，GRBL 的 G4 P 单位为秒）。这是硬约束：
  // 落笔后先等墨触纸，抬笔后先等笔尖离纸，再开始后续 Z/XY 动作。
  // 默认 0.05 / 0.08：4mm 的 Z 行程按 zFeed=10000 约 0.024s，停留取其 2~3 倍；
  // 可由 opt.dwellDown / opt.dwellUp 覆盖，设 0 关闭。
  // 注意：部分固件对 G4 支持不佳，需真机复核。
  const dwellSec = (v, dflt) => {
    const n = Number(v === undefined ? dflt : v);
    return Number.isFinite(n) ? clamp(n, 0, 1) : dflt;
  };
  const dwellUp = dwellSec(opt.dwellUp, 0.05);
  const dwellDown = dwellSec(opt.dwellDown, 0.08);
  // 轻放笔：先快速降到接近纸面，再慢速压到目标深度，避免"砸"出墨点
  const softLanding = opt.softLanding === true;
  const softFeed = Math.min(zFeed, 2000);
  L.push('; hwgen natural handwriting');
  for (const [k, v] of Object.entries(meta)) L.push(`; ${k}: ${v}`);
  L.push('G21', 'G90', 'G94');
  L.push(`G0 Z${n3(penUp)}`);

  let pathLen = 0;
  // 镜像只作用于 G-code，纸面预览保持正常方向。
  // 机器 Y 轴与纸面方向相反（$3=2），取反后笔才从零点下方开始写；
  // 不能绕内容包围盒镜像，那样会把整段文字平移到零点上方。
  const gx = (x) => (opt.mirrorX ? -x : x);
  const gy = (y) => (opt.mirrorY ? -y : y);

  // 运笔动态：起笔慢、收笔略慢，笔画中段恢复设定速度；
  // 笔压沿笔画轻微变化（起笔略重、收笔略轻），让线条粗细和墨色有呼吸感
  const entryEase = clamp(Number(opt.entryEase === undefined ? 0.6 : opt.entryEase), 0.25, 1);
  const exitEase = clamp(Number(opt.exitEase === undefined ? 0.8 : opt.exitEase), 0.25, 1);
  const easeLen = Math.max(0, Number(opt.easeLen === undefined ? 0.9 : opt.easeLen));
  const zDrift = clamp(Number(opt.zDrift === undefined ? 0 : opt.zDrift), 0, 0.2);
  const cornerSlow = clamp(Number(opt.cornerSlow === undefined ? 0 : opt.cornerSlow), 0, 0.6);
  const dirPressure = clamp(Number(opt.dirPressure === undefined ? 0 : opt.dirPressure), 0, 0.1);
  // 起收笔压力渐变与速度节奏：短笔画慢、长笔画快，笔画内和整行都有快慢起伏
  const entryTaper = clamp(Number(opt.entryTaper === undefined ? 0.16 : opt.entryTaper), 0, 0.8);
  const liftTaper = clamp(Number(opt.liftTaper === undefined ? 0.2 : opt.liftTaper), 0, 0.8);
  const speedWave = clamp(Number(opt.speedWave === undefined ? 0.06 : opt.speedWave), 0, 0.2);
  const lengthSpeed = clamp(Number(opt.lengthSpeed === undefined ? 0.07 : opt.lengthSpeed), 0, 0.2);
  // 这一轮新增：顿笔、笔压随速度、转折提笔、出锋、点画、长笔呼吸、抬笔随机与空走弧线
  const entryPress = clamp(Number(opt.entryPress === undefined ? 0 : opt.entryPress), 0, 0.3);
  const pressureSpeed = clamp(Number(opt.pressureSpeed === undefined ? 0 : opt.pressureSpeed), 0, 0.4);
  const curvePressure = clamp(Number(opt.curvePressure === undefined ? 0 : opt.curvePressure), 0, 0.2);
  const exitFlare = clamp(Number(opt.exitFlare === undefined ? 0 : opt.exitFlare), 0, 0.4);
  const dotPress = clamp(Number(opt.dotPress === undefined ? 0 : opt.dotPress), 0, 0.3);
  const longStrokeLift = clamp(Number(opt.longStrokeLift === undefined ? 0 : opt.longStrokeLift), 0, 0.1);
  const penUpJitter = clamp(Number(opt.penUpJitter === undefined ? 0 : opt.penUpJitter), 0, 1.2);
  const travelArc = clamp(Number(opt.travelArc === undefined ? 0 : opt.travelArc), 0, 1.5);
  const punctPause = clamp(Number(opt.punctPause === undefined ? 0 : opt.punctPause), 0, 1);
  // 这一轮新增：竖画提锋/横画顿笔、交叉加压、转折抖动、曲率减速、
  // 笔间速度漂移、行内呼吸、磨损/墨量、起收笔速度细节
  const verticalTaper = clamp(Number(opt.verticalTaper === undefined ? 0 : opt.verticalTaper), 0, 0.2);
  const horizStop = clamp(Number(opt.horizStop === undefined ? 0 : opt.horizStop), 0, 0.2);
  const crossPress = clamp(Number(opt.crossPress === undefined ? 0 : opt.crossPress), 0, 0.2);
  const cornerZJitter = clamp(Number(opt.cornerZJitter === undefined ? 0 : opt.cornerZJitter), 0, 0.08);
  const midAccel = clamp(Number(opt.midAccel === undefined ? 0 : opt.midAccel), 0, 0.2);
  const curvatureFeed = clamp(Number(opt.curvatureFeed === undefined ? 0 : opt.curvatureFeed), 0, 0.3);
  const strokeFeedWander = clamp(Number(opt.strokeFeedWander === undefined ? 0 : opt.strokeFeedWander), 0, 0.2);
  const lineBreathFeed = clamp(Number(opt.lineBreathFeed === undefined ? 0 : opt.lineBreathFeed), 0, 0.15);
  const liftByLength = clamp(Number(opt.liftByLength === undefined ? 0 : opt.liftByLength), 0, 0.5);
  const travelSlow = clamp(Number(opt.travelSlow === undefined ? 0 : opt.travelSlow), 0, 0.8);
  const wear = clamp(Number(opt.wear === undefined ? 0 : opt.wear), 0, 0.1);
  const inkFade = clamp(Number(opt.inkFade === undefined ? 0 : opt.inkFade), 0, 0.1);
  const entryHold = clamp(Number(opt.entryHold === undefined ? 0 : opt.entryHold), 0, 0.3);
  const exitRelease = clamp(Number(opt.exitRelease === undefined ? 0 : opt.exitRelease), 0, 0.3);
  // 第三批：笔压曲线/噪声、加减速段、转角下沉、触纸墨点、Z 限速、
  // 速度下限与限幅，以及逐字/逐行/整篇的墨色与机械细节
  const pressureCurve = clamp(Number(opt.pressureCurve === undefined ? 0 : opt.pressureCurve), 0, 0.2);
  const pressureNoise = clamp(Number(opt.pressureNoise === undefined ? 0 : opt.pressureNoise), 0, 0.05);
  const speedNoise = clamp(Number(opt.speedNoise === undefined ? 0 : opt.speedNoise), 0, 0.15);
  const accelRamp = clamp(Number(opt.accelRamp === undefined ? 0 : opt.accelRamp), 0, 0.6);
  const decelRamp = clamp(Number(opt.decelRamp === undefined ? 0 : opt.decelRamp), 0, 0.6);
  const cornerDip = clamp(Number(opt.cornerDip === undefined ? 0 : opt.cornerDip), 0, 0.08);
  const entryBlob = clamp(Number(opt.entryBlob === undefined ? 0 : opt.entryBlob), 0, 0.12);
  const zSlew = clamp(Number(opt.zSlew === undefined ? 0 : opt.zSlew), 0, 0.02);
  const feedFloor = clamp(Number(opt.feedFloor === undefined ? 200 : opt.feedFloor), 100, 2000);
  const feedSlew = clamp(Number(opt.feedSlew === undefined ? 1 : opt.feedSlew), 0.02, 1);
  const charFirstSlow = clamp(Number(opt.charFirstSlow === undefined ? 0 : opt.charFirstSlow), 0, 0.3);
  const charLastSlow = clamp(Number(opt.charLastSlow === undefined ? 0 : opt.charLastSlow), 0, 0.3);
  const lineMidSlow = clamp(Number(opt.lineMidSlow === undefined ? 0 : opt.lineMidSlow), 0, 0.2);
  const refillEvery = Math.max(0, Number(opt.refillEvery === undefined ? 0 : opt.refillEvery));
  const refillAmount = clamp(Number(opt.refillAmount === undefined ? 0 : opt.refillAmount), 0, 0.08);
  const inkStartBias = clamp(Number(opt.inkStartBias === undefined ? 0 : opt.inkStartBias), 0, 0.08);
  const inkEndBias = clamp(Number(opt.inkEndBias === undefined ? 0 : opt.inkEndBias), 0, 0.08);
  const inkPulse = clamp(Number(opt.inkPulse === undefined ? 0 : opt.inkPulse), 0, 0.06);
  const dryPatch = clamp(Number(opt.dryPatch === undefined ? 0 : opt.dryPatch), 0, 0.05);
  const wearTrend = clamp(Number(opt.wearTrend === undefined ? 0 : opt.wearTrend), 0, 0.06);
  const pressureWander = clamp(Number(opt.pressureWander === undefined ? 0 : opt.pressureWander), 0, 0.05);
  const zByX = clamp(Number(opt.zByX === undefined ? 0 : opt.zByX), 0, 0.05);
  const thinAtEnd = clamp(Number(opt.thinAtEnd === undefined ? 0 : opt.thinAtEnd), 0, 0.05);
  const zBySpeed = clamp(Number(opt.zBySpeed === undefined ? 0 : opt.zBySpeed), 0, 0.05);
  const foldBump = clamp(Number(opt.foldBump === undefined ? 0 : opt.foldBump), 0, 0.2);
  const pageInkReset = clamp(Number(opt.pageInkReset === undefined ? 0 : opt.pageInkReset), 0, 0.08);
  const zLag = clamp(Number(opt.zLag === undefined ? 0 : opt.zLag), 0, 1);
  const motorRipple = clamp(Number(opt.motorRipple === undefined ? 0 : opt.motorRipple), 0, 0.1);
  const backlash = clamp(Number(opt.backlash === undefined ? 0 : opt.backlash), 0, 0.08);
  const penFlex = clamp(Number(opt.penFlex === undefined ? 0 : opt.penFlex), 0, 0.08);
  const jerkLimit = clamp(Number(opt.jerkLimit === undefined ? 0 : opt.jerkLimit), 0, 0.6);
  const feedQuantize = clamp(Number(opt.feedQuantize === undefined ? 0 : opt.feedQuantize), 0, 200);
  const liftQuantize = clamp(Number(opt.liftQuantize === undefined ? 0 : opt.liftQuantize), 0, 0.05);
  // 第四批：起收笔微观压力、纸边与墨色慢波、运笔随机、机械项
  const lineEndLift = clamp(Number(opt.lineEndLift === undefined ? 0 : opt.lineEndLift), 0, 0.8);
  const dotPressVar = clamp(Number(opt.dotPressVar === undefined ? 0 : opt.dotPressVar), 0, 0.5);
  const pressRamp = clamp(Number(opt.pressRamp === undefined ? 0 : opt.pressRamp), 0, 0.2);
  const entryDip = clamp(Number(opt.entryDip === undefined ? 0 : opt.entryDip), 0, 0.08);
  const exitRise = clamp(Number(opt.exitRise === undefined ? 0 : opt.exitRise), 0, 0.08);
  const midSlow = clamp(Number(opt.midSlow === undefined ? 0 : opt.midSlow), 0, 0.1);
  const shortRush = clamp(Number(opt.shortRush === undefined ? 0 : opt.shortRush), 0, 0.4);
  const cornerFeedVar = clamp(Number(opt.cornerFeedVar === undefined ? 0 : opt.cornerFeedVar), 0, 0.3);
  const curveFeedNoise = clamp(Number(opt.curveFeedNoise === undefined ? 0 : opt.curveFeedNoise), 0, 0.15);
  const strokeFeedTrend = clamp(Number(opt.strokeFeedTrend === undefined ? 0 : opt.strokeFeedTrend), 0, 0.2);
  const travelJitter = clamp(Number(opt.travelJitter === undefined ? 0 : opt.travelJitter), 0, 0.4);
  const zStepMax = clamp(Number(opt.zStepMax === undefined ? 0 : opt.zStepMax), 0, 0.03);
  const edgeTaper = clamp(Number(opt.edgeTaper === undefined ? 0 : opt.edgeTaper), 0, 0.15);
  const inkWaveX = clamp(Number(opt.inkWaveX === undefined ? 0 : opt.inkWaveX), 0, 0.08);
  const inkWaveY = clamp(Number(opt.inkWaveY === undefined ? 0 : opt.inkWaveY), 0, 0.08);
  const inkPageStart = clamp(Number(opt.inkPageStart === undefined ? 0 : opt.inkPageStart), 0, 0.08);
  const inkPageEnd = clamp(Number(opt.inkPageEnd === undefined ? 0 : opt.inkPageEnd), 0, 0.06);
  const inkBloom = clamp(Number(opt.inkBloom === undefined ? 0 : opt.inkBloom), 0, 0.1);
  const inkThinFast = clamp(Number(opt.inkThinFast === undefined ? 0 : opt.inkThinFast), 0, 0.08);
  const inkDarkSlow = clamp(Number(opt.inkDarkSlow === undefined ? 0 : opt.inkDarkSlow), 0, 0.06);
  const inkEndPool = clamp(Number(opt.inkEndPool === undefined ? 0 : opt.inkEndPool), 0, 0.1);
  const inkStrokeLen = clamp(Number(opt.inkStrokeLen === undefined ? 0 : opt.inkStrokeLen), 0, 0.06);
  const inkTrendWave = clamp(Number(opt.inkTrendWave === undefined ? 0 : opt.inkTrendWave), 0, 0.08);
  const feedAccel = clamp(Number(opt.feedAccel === undefined ? 0 : opt.feedAccel), 0, 0.8);
  const axisBacklashY = clamp(Number(opt.axisBacklashY === undefined ? 0 : opt.axisBacklashY), 0, 0.08);
  const dirPressureY = clamp(Number(opt.dirPressureY === undefined ? 0 : opt.dirPressureY), 0, 0.06);
  const travelMin = clamp(Number(opt.travelMin === undefined ? 0 : opt.travelMin), 0, 10);
  const penUpFast = clamp(Number(opt.penUpFast === undefined ? 1 : opt.penUpFast), 0.2, 5);
  const zLandingSlow = clamp(Number(opt.zLandingSlow === undefined ? 0 : opt.zLandingSlow), 0, 2);
  const speedJitterLow = clamp(Number(opt.speedJitterLow === undefined ? 0 : opt.speedJitterLow), 0, 0.2);
  const zCurve = clamp(Number(opt.zCurve === undefined ? 0 : opt.zCurve), 0, 0.08);
  // 第五批：短笔起收笔、速度压力协调、空走边界与重复坐标保护
  const entryPressShortGuard = clamp(Number(opt.entryPressShortGuard === undefined ? 0.65 : opt.entryPressShortGuard), 0, 1);
  const exitLiftShortGuard = clamp(Number(opt.exitLiftShortGuard === undefined ? 0.68 : opt.exitLiftShortGuard), 0, 1);
  const exitFlareShortGuard = clamp(Number(opt.exitFlareShortGuard === undefined ? 0.75 : opt.exitFlareShortGuard), 0, 1);
  const shortRushLimit = clamp(Number(opt.shortRushLimit === undefined ? 0.10 : opt.shortRushLimit), 0, 0.4);
  const cjkFeedSlew = clamp(Number(opt.cjkFeedSlew === undefined ? 0.16 : opt.cjkFeedSlew), 0, 1);
  const landingZSteps = Math.round(clamp(Number(opt.landingZSteps === undefined ? 2 : opt.landingZSteps), 1, 6));
  const liftZSteps = Math.round(clamp(Number(opt.liftZSteps === undefined ? 2 : opt.liftZSteps), 1, 6));
  const zLagShortGuard = clamp(Number(opt.zLagShortGuard === undefined ? 0.62 : opt.zLagShortGuard), 0, 1);
  const pressureSpeedShortGuard = clamp(Number(opt.pressureSpeedShortGuard === undefined ? 0.60 : opt.pressureSpeedShortGuard), 0, 1);
  const feedSlewShortGuard = clamp(Number(opt.feedSlewShortGuard === undefined ? 0.45 : opt.feedSlewShortGuard), 0, 1);
  const endZStepGuard = clamp(Number(opt.endZStepGuard === undefined ? 0.55 : opt.endZStepGuard), 0, 1);
  const dotPressureCeiling = clamp(Number(opt.dotPressureCeiling === undefined ? 0.12 : opt.dotPressureCeiling), 0, 0.3);
  const zLagFeedAdapt = clamp(Number(opt.zLagFeedAdapt === undefined ? 0.45 : opt.zLagFeedAdapt), 0, 1);
  const travelArcLimit = Math.max(0, Number(opt.travelArcLimit === undefined ? 0.30 : opt.travelArcLimit));
  const travelArcShortGuard = clamp(Number(opt.travelArcShortGuard === undefined ? 0.70 : opt.travelArcShortGuard), 0, 1);
  const repeatXYGuard = clamp(Number(opt.repeatXYGuard === undefined ? 1 : opt.repeatXYGuard), 0, 1);
  const travelBoundaryGuard = clamp(Number(opt.travelBoundaryGuard === undefined ? 0.90 : opt.travelBoundaryGuard), 0, 1);
  const penUpCeiling = Math.max(0, Number(opt.penUpCeiling === undefined ? 1.5 : opt.penUpCeiling));
  // 抬笔高度/空走弧线用坐标做确定性抖动：同一个 seed 输出完全一致
  const hash01 = (a, b) => {
    const v = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
    return v - Math.floor(v);
  };
  let lastCommandX = null;
  let lastCommandY = null;
  // 重复 XY 只去掉冗余坐标；若同一行还有 Z 或 F 变化，仍保留该指令
  const pushXY = (line, x, y) => {
    const xs = n3(gx(x)), ys = n3(gy(y));
    let out = line;
    if (repeatXYGuard > 0 && xs === lastCommandX && ys === lastCommandY) {
      out = out.replace(/^G[01] X[-+\d.]+ Y[-+\d.]+/, line.slice(0, 2));
      if (out === 'G0' || out === 'G1') return;
    }
    L.push(out);
    lastCommandX = xs;
    lastCommandY = ys;
  };
  let lastX = null;
  let lastY = null;
  // 整篇书写状态：笔尖磨损、墨量衰减、笔与笔之间的速度漂移
  let strokeNo = 0;
  let strokeWander = 0;
  const strokeTotal = Math.max(1, strokes.length);
  let lastPage = 0;
  let lastDirX = 0;
  let lastDirY = 0;
  let prevZ = null;
  // 每页笔画总数与当前页内序号：页首几笔墨色略浓、页末几笔略淡
  const pageTotal = new Map();
  for (const s of strokes) pageTotal.set(s.page || 0, (pageTotal.get(s.page || 0) || 0) + 1);
  let pageStrokeNo = 0;
  let lastCjkChar = null;
  let lastCjkStrokeFeed = null;
  // 抬笔和空走合并成一个三轴 G0：笔尖先离开纸面，再一边空走一边抬到安全高度
  let lastCommandZ = null;

  for (let si = 0; si < strokes.length; si++) {
    const s = strokes[si];
    if (s.figure === true && Array.isArray(s.pts) && s.pts.length > 1) {
      // 线稿图形：抬笔 → 空走到起点 → 落笔 → 逐点描线 → 抬笔。
      // 不叠加 dwell / 轻放笔 / 出锋 / Z 抖动 / 回差 / 速度调制，保证线条干净。
      if (prevZ === null) prevZ = penUp;
      else if (prevZ > penUp + 1e-6) {
        L.push(`G1 Z${n3(penUp)} F${n3(zFeed * penUpFast)}`);
        prevZ = penUp;
      }
      const figStart = s.pts[0];
      const figEnd = s.pts[s.pts.length - 1];
      pushXY(`G0 X${n3(gx(figStart[0]))} Y${n3(gy(figStart[1]))}`, figStart[0], figStart[1]);
      L.push(`G1 Z${n3(s.z)} F${n3(zFeed)}`);
      prevZ = s.z;
      if (dwellDown > 0) L.push(`G4 P${n3(dwellDown)}`);
      const figFeed = Number(s.feed) > 0 ? Number(s.feed) : 900;
      for (let i = 1; i < s.pts.length; i++) {
        const p = s.pts[i];
        pathLen += Math.hypot(p[0] - s.pts[i - 1][0], p[1] - s.pts[i - 1][1]);
        pushXY(`G1 X${n3(gx(p[0]))} Y${n3(gy(p[1]))} F${n3(figFeed)}`, p[0], p[1]);
      }
      L.push(`G1 Z${n3(penUp)} F${n3(zFeed * penUpFast)}`);
      prevZ = penUp;
      if (dwellUp > 0) L.push(`G4 P${n3(dwellUp)}`);
      lastX = figEnd[0];
      lastY = figEnd[1];
      strokeNo++;
      continue;
    }
    const p0 = s.pts[0];
    const n = s.pts.length;
    // 下行笔（Y 增大）略压深一点，上行笔略抬轻，模拟手腕自然用力
    const dy = s.pts[n - 1][1] - p0[1];
    const dirBias = dirPressure > 0.001 && Math.abs(dy) > 1.2
      ? dirPressure * Math.min(1, Math.abs(dy) / 2.5) * (dy > 0 ? 1 : -1)
      : 0;
    const zBase = clamp(s.z, penUp, penDown + 0.4);
    // 换页/补墨/每字起收笔的墨色差：写字的人会时不时蘸一下墨
    const pageNow = s.page || 0;
    const pageBonus = pageNow !== lastPage ? pageInkReset : 0;
    if (pageNow !== lastPage) pageStrokeNo = 0;
    lastPage = pageNow;
    pageStrokeNo++;
    const pTotal = pageTotal.get(pageNow) || 1;
    const pageFirstK = Math.max(0, 1 - (pageStrokeNo - 1) / 5);
    const pageEndK = Math.max(0, 1 - (pTotal - pageStrokeNo) / 5);
    const refillZ = refillEvery > 0 && strokeNo > 0 && strokeNo % refillEvery === 0 ? refillAmount : 0;
    const inkZ = pageBonus + refillZ
      + (s.first ? inkStartBias : 0) - (s.last ? inkEndBias : 0)
      + inkPulse * Math.sin(strokeNo * 0.7)
      + pressureWander * Math.sin(strokeNo * 0.13 + p0[0] * 0.02)
      - dryPatch * Math.max(0, Math.sin(strokeNo * 0.23 + p0[1] * 0.05) - 0.55) / 0.45
      // 沿纸面横向/纵向的墨色慢波、整篇墨色起伏、每页首末笔的浓淡
      + inkWaveX * Math.sin(p0[0] * 0.11)
      + inkWaveY * Math.sin(p0[1] * 0.09)
      + inkTrendWave * Math.sin(strokeNo * 0.05)
      + inkPageStart * pageFirstK - inkPageEnd * pageEndK;
    // 靠近纸边的笔画墨色略淡：手腕在边缘不好发力
    const edgeW = opt.width > 0 ? opt.width : 170;
    const edgeK = edgeTaper > 0.0005
      ? edgeTaper * Math.max(0, 1 - Math.min(p0[0] - opt.margin, edgeW - p0[0] + opt.margin) / 8)
      : 0;
    // 累计弧长：用进度决定当前点的速度和笔压
    const cum = new Array(s.pts.length);
    cum[0] = 0;
    let Ls = 0;
    for (let i = 1; i < s.pts.length; i++) {
      Ls += Math.hypot(s.pts[i][0] - s.pts[i - 1][0], s.pts[i][1] - s.pts[i - 1][1]);
      cum[i] = Ls;
    }
    const span = Ls > 0.0001 ? Ls : 1;
    const shortK = s.dot ? 1 : clamp(1 - span / 6, 0, 1);
    // 加减速段长度：不同笔画有人起得急、有人收得慢，长度各自随机放大
    const easeIn = Math.min(easeLen * (1 + accelRamp), span * 0.45);
    const easeOut = Math.min(easeLen * (1 + decelRamp), span * 0.45);

    // 触纸轻 -> 行笔压实 -> 收笔渐提：每一笔两端自然变细，不会一落笔就一个深墨点
    const zRoom = Math.max(0, zBase - penUp);
    const entryT = entryTaper > 0.002 ? Math.min(entryTaper, zRoom * 0.3) : 0;
    const liftT = (liftTaper > 0.002 ? Math.min(liftTaper, zRoom * 0.3) : 0)
      * (1 - exitLiftShortGuard * shortK);
    const entryLen = Math.max(0.2, Math.min(Math.max(easeIn, 0.45) * (1 + pressRamp), span * 0.5));
    const liftLen = Math.max(0.2, Math.min(Math.max(easeOut, 0.5) * (1 + pressRamp), span * 0.45));
    // 竖向下行/上行时的轻微压力补偿，和横向换向分开
    const dirBiasY = dirPressureY > 0.001 && Math.abs(dy) > 1.2
      ? dirPressureY * Math.min(1, Math.abs(dy) / 2.5) * (dy > 0 ? 1 : -1)
      : 0;
    const zPress = clamp(zBase + dirBias + dirBiasY + inkZ, penUp, penDown + 0.42);
    const zStart = clamp(zPress + zDrift * 0.5 - entryT, penUp, penDown + 0.45);
    prevZ = zStart;

    // 速度节奏：短笔画（点、提）放慢，长笔画（长横、长撇）略快，像人手挥运
    const lenFactor = 1 + clamp((span - 3) / 9, -1, 1) * lengthSpeed;
    // 笔与笔之间的速度平滑漂移：相邻笔画快慢接近，整篇又一直在缓慢变化
    strokeWander = strokeWander * 0.82 + (hash01(p0[0] * 1.3 + 0.7, p0[1] * 0.7) - 0.5) * 0.9;
    // 短笔画整体略快、长笔画略慢；冲刺与同字跨笔突变均有上限
    let strokeFeed = s.feed * lenFactor * (1 + strokeWander * strokeFeedWander)
      * (1 + Math.min(shortRush, shortRushLimit) * shortK)
      * (1 + strokeFeedTrend * (strokeNo / strokeTotal));
    if (s.cjk && lastCjkChar === s.charId && lastCjkStrokeFeed !== null && cjkFeedSlew < 0.999) {
      strokeFeed = clamp(strokeFeed, lastCjkStrokeFeed * (1 - cjkFeedSlew), lastCjkStrokeFeed * (1 + cjkFeedSlew));
    }
    if (s.cjk) {
      lastCjkChar = s.charId;
      lastCjkStrokeFeed = strokeFeed;
    } else {
      lastCjkChar = null;
      lastCjkStrokeFeed = null;
    }
    const wPhase = (p0[0] * 0.37 + p0[1] * 0.61) % (Math.PI * 2);

    // 转折减速：转角越大越慢，并把减速向弯前、弯后各扩散一点，
    // 避免笔到拐角还保持匀速，写出来像机器画折线
    const turn = new Array(n).fill(1);
    const curv = new Array(n).fill(0);
    if ((cornerSlow > 0.01 || curvatureFeed > 0.002 || cornerZJitter > 0.002) && n >= 3) {
      for (let i = 1; i < n - 1; i++) {
        const ax = s.pts[i][0] - s.pts[i - 1][0];
        const ay = s.pts[i][1] - s.pts[i - 1][1];
        const bx = s.pts[i + 1][0] - s.pts[i][0];
        const by = s.pts[i + 1][1] - s.pts[i][1];
        const la = Math.hypot(ax, ay);
        const lb = Math.hypot(bx, by);
        if (la < 0.02 || lb < 0.02) continue;
        const cos = clamp((ax * bx + ay * by) / (la * lb), -1, 1);
        const ang = Math.acos(cos);
        // 连续曲率：弯得越急走得越慢，圆转的弯也有自己的节奏
        curv[i] = clamp(ang / (0.10 + Math.min(la, lb) * 0.35), 0, 1);
        if (ang > 0.3) {
          const k = Math.min(1, (ang / Math.PI) * 1.5);
          turn[i] = 1 - cornerSlow * Math.pow(k, 0.8);
        }
      }
      for (let i = n - 2; i >= 1; i--) turn[i] = Math.min(turn[i], turn[i + 1] + 0.18);
      for (let i = 2; i < n; i++) turn[i] = Math.min(turn[i], turn[i - 1] + 0.18);
    }

    // 空走弧线同时受偏移上限、短距离收敛和纸面边界保护
    if (lastX !== null && travelArc > 0.01) {
      const ddx = p0[0] - lastX;
      const ddy = p0[1] - lastY;
      const dd = Math.hypot(ddx, ddy);
      if (dd > 1.2) {
        let off = (hash01(p0[1], p0[0]) - 0.5) * travelArc * Math.min(1, dd / 12);
        off *= 1 - travelArcShortGuard * clamp(1 - dd / 6, 0, 1);
        off = clamp(off, -travelArcLimit, travelArcLimit);
        let mx = lastX + ddx * 0.5 - (ddy / dd) * off;
        let my = lastY + ddy * 0.5 + (ddx / dd) * off;
        if (travelBoundaryGuard > 0.001) {
          if (opt.paperW > 0) mx = clamp(mx, 0, opt.paperW);
          if (opt.paperH > 0) my = clamp(my, 0, opt.paperH);
        }
        pushXY(`G0 X${n3(gx(mx))} Y${n3(gy(my))}`, mx, my);
      }
    }
    // 短距离空走不甩笔：降到可控速度，落点更准，也不会把纸蹭脏；
    // 每次空走的速度也略有差别，快慢不会一模一样
    const tJit = travelJitter > 0.002 ? 1 + (hash01(p0[0], p0[1]) - 0.5) * 2 * travelJitter : 1;
    const tDist = lastX !== null ? Math.hypot(p0[0] - lastX, p0[1] - lastY) : 0;
    if (lastX !== null && tDist <= 0.001) {
      // 上一笔收笔时已经把笔抬到这一笔起点，不再重复空走
    } else if (lastX !== null && (travelSlow > 0.01 || Math.abs(tJit - 1) > 0.001 || travelMin > 0.01)) {
      if (tDist > 0.2 && (tDist < 5 || tDist < travelMin)) {
        pushXY(`G1 X${n3(gx(p0[0]))} Y${n3(gy(p0[1]))} F${n3(travel * (1 - travelSlow * 0.7) * tJit)}`, p0[0], p0[1]);
      } else if (Math.abs(tJit - 1) > 0.001) {
        pushXY(`G1 X${n3(gx(p0[0]))} Y${n3(gy(p0[1]))} F${n3(travel * tJit)}`, p0[0], p0[1]);
      } else {
        pushXY(`G0 X${n3(gx(p0[0]))} Y${n3(gy(p0[1]))}`, p0[0], p0[1]);
      }
    } else {
      pushXY(`G0 X${n3(gx(p0[0]))} Y${n3(gy(p0[1]))}`, p0[0], p0[1]);
    }
    if (softLanding && zStart - penUp > 0.3 && landingZSteps > 1) {
      // 落笔慢速段可细分为多步；默认两步与原有轻放笔动作一致
      const gap = Math.min(0.6 * (1 + zLandingSlow), (zStart - penUp) * (0.2 + zLandingSlow * 0.2));
      const approachZ = zStart - gap;
      // 离纸面还有一段距离时用快速定位，最后一段仍慢速轻放
      L.push(`G0 Z${n3(approachZ)}`);
      lastCommandZ = approachZ;
      for (let k = 1; k < landingZSteps; k++) {
        const zz = approachZ + (zStart - approachZ) * (k / (landingZSteps - 1));
        L.push(`G1 Z${n3(zz)} F${n3(k === landingZSteps - 1 ? softFeed : zFeed)}`);
        lastCommandZ = zz;
      }
    } else {
      L.push(`G1 Z${n3(zStart)} F${n3(softLanding ? softFeed : zFeed)}`);
      lastCommandZ = zStart;
    }
    if (dwellDown > 0) L.push(`G4 P${n3(dwellDown)}`);
    let lastFeed = null;
    // 斜向长笔画（撇、捺）在末段加速出锋，收笔利落不拖泥带水
    const exDX = s.pts[n - 1][0] - p0[0];
    const exDY = s.pts[n - 1][1] - p0[1];
    const diagonal = Math.abs(exDX) > 0.5 && Math.abs(exDY) > 0.5;
    // 笔画主方向：竖画收笔提锋/垂露，横画收笔顿笔，各按各的笔势处理
    const vertical = Math.abs(exDY) > Math.abs(exDX) * 1.3 && Math.abs(exDY) > (opt.size || 6) * 0.25;
    const horizontal = Math.abs(exDX) > Math.abs(exDY) * 1.3 && Math.abs(exDX) > (opt.size || 6) * 0.25;
    const vSign = hash01(p0[0] * 1.9 + 3.1, p0[1] * 1.4) > 0.55 ? 1 : -1;
    // 笔尖磨损（整篇缓慢波动 + 随篇幅渐增）与墨量衰减（越写越浅，末尾更淡）
    const wearZ = (wear > 0.002 ? wear * Math.sin(p0[1] * 0.011 + p0[0] * 0.004) : 0)
      + wearTrend * (strokeNo / strokeTotal);
    const fadeZ = inkFade * (strokeNo / strokeTotal)
      + thinAtEnd * Math.pow(strokeNo / strokeTotal, 2);
    // 换向回差：上一笔与这一笔的横向方向相反时，起点会先偏一点再到位
    const dirX0 = Math.sign(s.pts[n - 1][0] - p0[0]);
    const dirY0 = Math.sign(s.pts[n - 1][1] - p0[1]);
    const backOffX = backlash > 0.0005 && lastDirX && dirX0 && dirX0 !== lastDirX ? backlash * dirX0 : 0;
    const backOffY = axisBacklashY > 0.0005 && lastDirY && dirY0 && dirY0 !== lastDirY ? axisBacklashY * dirY0 : 0;
    const foldY1 = (opt.paperH || 297) * 0.34;
    const foldY2 = (opt.paperH || 297) * 0.67;
    // 短笔画（点、提、短横）按得更实，墨色比长笔画深一点
    const isDot = s.dot === true || span < Math.max(1.0, (opt.size || 6) * 0.18);
    for (let i = 1; i < s.pts.length; i++) {
      const d = cum[i];
      let factor = turn[i];
      if (easeIn > 0.02 && d < easeIn) {
        factor = Math.min(factor, entryEase + (1 - entryEase) * (d / easeIn));
      } else if (easeOut > 0.02 && d > span - easeOut) {
        factor = Math.min(factor, exitEase + (1 - exitEase) * ((span - d) / easeOut));
      }
      if (speedWave > 0.002) factor *= 1 + speedWave * Math.sin(d * 1.1 + wPhase);
      if (exitFlare > 0.002 && diagonal && d > span * 0.82) {
        factor *= 1 + exitFlare * (1 - exitFlareShortGuard * shortK)
          * ((d - span * 0.82) / Math.max(0.01, span * 0.18));
      }
      // 笔画中段微加速、行内速度慢呼吸、起笔短暂停顿、收笔前速度骤降
      if (midAccel > 0.002) factor *= 1 + midAccel * Math.sin(Math.PI * (d / span));
      if (lineBreathFeed > 0.002) factor *= 1 + lineBreathFeed * Math.sin(d * 0.22 + wPhase * 0.7);
      if (curvatureFeed > 0.002) factor *= 1 - curvatureFeed * curv[i];
      // 笔画中段自然减速、转角速度随机、曲率速度噪声、低速抖动、S 形起步
      if (midSlow > 0.002) factor *= 1 - midSlow * Math.sin(Math.PI * (d / span));
      if (cornerFeedVar > 0.002) {
        factor *= 1 + (hash01(d * 5.1 + p0[0], p0[1]) - 0.5) * 2 * cornerFeedVar * (1 - turn[i]);
      }
      if (curveFeedNoise > 0.002) {
        factor *= 1 + (hash01(d * 4.3 + p0[0], p0[1] * 1.7) - 0.5) * 2 * curveFeedNoise * curv[i];
      }
      if (speedJitterLow > 0.002) {
        factor *= 1 + (hash01(d * 6.7 + p0[0], span) - 0.5) * 2 * speedJitterLow
          * clamp(1 - strokeFeed / 3000, 0, 1);
      }
      if (feedAccel > 0.002) {
        factor *= 1 - feedAccel * Math.pow(1 - clamp(d / Math.max(0.2, span * 0.2), 0, 1), 2);
      }
      if (entryHold > 0.002 && d < 0.5) factor *= 1 - entryHold * (1 - d / 0.5);
      if (exitRelease > 0.002 && d > span - 0.45) {
        factor *= 1 - exitRelease * ((d - (span - 0.45)) / 0.45);
      }
      // 拐角速度上限、行中换气、逐字起收笔、电机纹波与速度噪声
      if (jerkLimit > 0.002) factor = Math.min(factor, 1 - jerkLimit * (1 - turn[i]));
      if (lineMidSlow > 0.002 && s.lp !== undefined) {
        factor *= 1 - lineMidSlow * Math.sin(Math.PI * clamp(s.lp, 0, 1));
      }
      if (charFirstSlow > 0.002 && s.first) factor *= 1 - charFirstSlow * (1 - Math.min(1, d / 0.7));
      if (charLastSlow > 0.002 && s.last) factor *= 1 - charLastSlow * Math.max(0, 1 - (span - d) / 0.7);
      if (motorRipple > 0.002) factor *= 1 + motorRipple * Math.sin(d * 9.3 + wPhase * 3);
      if (speedNoise > 0.002) {
        factor *= 1 + (hash01(d * 3.7 + p0[0], span * 0.7 + p0[1]) - 0.5) * 2 * speedNoise;
      }
      factor = Math.max(0.15, factor);
      let feed = Math.max(feedFloor, Math.min(7000, strokeFeed * factor));
      const localFeedSlew = feedSlew * (1 - feedSlewShortGuard * shortK);
      if (localFeedSlew < 0.999 && lastFeed !== null) {
        feed = clamp(feed, lastFeed * (1 - localFeedSlew), lastFeed * (1 + localFeedSlew));
      }
      if (feedQuantize > 0.5) feed = Math.max(1, Math.round(feed / feedQuantize) * feedQuantize);
      // 笔杆弹性与回差：转角处轨迹略滞后，换向时起点先偏一点
      let ptx = s.pts[i][0];
      let pty = s.pts[i][1];
      if (backOffX && i <= 2) ptx += backOffX;
      if (backOffY && i <= 2) pty += backOffY;
      if (penFlex > 0.0005 && i > 0 && turn[i] < 0.95) {
        const qx = s.pts[i - 1][0];
        const qy = s.pts[i - 1][1];
        ptx += (qx - ptx) * penFlex * (1 - turn[i]);
        pty += (qy - pty) * penFlex * (1 - turn[i]);
      }
      let line = `G1 X${n3(gx(ptx))} Y${n3(gy(pty))}`;
      if (zDrift > 0.002 || entryT > 0.002 || liftT > 0.002 || entryPress > 0.002
        || pressureSpeed > 0.002 || curvePressure > 0.002 || longStrokeLift > 0.002 || dotPress > 0.002
        || verticalTaper > 0.002 || horizStop > 0.002 || crossPress > 0.002
        || cornerZJitter > 0.002 || wear > 0.002 || inkFade > 0.002
        || pressureCurve > 0.002 || pressureNoise > 0.002 || cornerDip > 0.002 || entryBlob > 0.002
        || inkStartBias > 0.002 || inkEndBias > 0.002 || inkPulse > 0.002 || dryPatch > 0.002
        || wearTrend > 0.002 || pressureWander > 0.002 || zByX > 0.002 || thinAtEnd > 0.002
        || zBySpeed > 0.002 || pageInkReset > 0.002 || foldBump > 0.002 || refillAmount > 0.002
        || zSlew > 0.002 || zLag > 0.002
        || entryDip > 0.002 || exitRise > 0.002 || inkWaveX > 0.002 || inkWaveY > 0.002
        || inkPageStart > 0.002 || inkPageEnd > 0.002 || inkBloom > 0.002 || inkThinFast > 0.002
        || inkDarkSlow > 0.002 || inkEndPool > 0.002 || inkStrokeLen > 0.002 || inkTrendWave > 0.002
        || edgeTaper > 0.002 || dirPressureY > 0.002 || zStepMax > 0.002 || zCurve > 0.002
        || dotPressVar > 0.002) {
        // 顿笔：触纸后在起笔段轻轻压一下再回落到正常压力
        const pressBump = entryPress > 0.002 && d < entryLen * 2.2
          ? entryPress * (1 - entryPressShortGuard * shortK)
            * Math.exp(-Math.pow((d - entryLen * 0.5) / (entryLen * 0.5), 2))
          : 0;
        // 笔压随速度：同一笔里写得快的地方略轻
        const speedRel = clamp(feed / Math.max(1, strokeFeed) - 1, -0.6, 0.6);
        // 长笔画中段轻抬：墨色有呼吸，不会一根线从头到尾一样深
        const breathe = longStrokeLift > 0.002 && span > 3
          ? longStrokeLift * Math.sin(Math.PI * (d / span))
          : 0;
        // 竖画收笔提锋（悬针）或垂露、横画收笔顿笔：按笔势决定末端压力
        const endProg = span > 0.01 ? clamp((d - span * 0.72) / (span * 0.28), 0, 1) : 0;
        const taperZ = vertical ? verticalTaper * endProg * vSign : 0;
        const stopZ = horizontal ? horizStop * endProg : 0;
        // 交叉/中段加压：长笔画中段落墨略重
        const crossZ = crossPress > 0.002 && span > Math.max(1.5, (opt.size || 6) * 0.35)
          ? crossPress * Math.exp(-Math.pow((d / span - 0.5) / 0.16, 2))
          : 0;
        // 转折处笔压轻微抖动：拐角不是理想圆弧，手腕会闪一下
        const cornerZ = cornerZJitter > 0.002 && i > 0 && i < n - 1 && curv[i] > 0.08
          ? (hash01(d + p0[0], span + p0[1]) - 0.5) * 2 * cornerZJitter * clamp(curv[i] * 1.5, 0, 1)
          : 0;
        // 笔压中段非线性、高频压力噪声、转角下沉、触纸墨点、左右/速度/折痕影响
        const curveZ = pressureCurve > 0.002 ? pressureCurve * Math.sin(Math.PI * (d / span)) : 0;
        const noiseZ = pressureNoise > 0.002
          ? (hash01(d * 7.3 + p0[0], span + p0[1]) - 0.5) * 2 * pressureNoise
          : 0;
        const dipZ = cornerDip > 0.002 ? cornerDip * curv[i] : 0;
        const blobZ = entryBlob > 0.002 ? entryBlob * Math.exp(-Math.pow(d / 0.35, 2)) : 0;
        const widthRef = opt.width > 0 ? opt.width : 170;
        const xZ = zByX > 0.002
          ? zByX * (1 - clamp((s.pts[i][0] - opt.margin) / Math.max(1, widthRef), 0, 1))
          : 0;
        const speedZ = zBySpeed > 0.002 ? zBySpeed * clamp(feed / 3000 - 1, -1, 1) : 0;
        const foldZ = foldBump > 0.002
          ? foldBump * Math.max(
            Math.exp(-Math.pow((s.pts[i][1] - foldY1) / 1.5, 2)),
            Math.exp(-Math.pow((s.pts[i][1] - foldY2) / 1.5, 2)),
          )
          : 0;
        // 起笔先轻一下、离纸前回一点、触纸墨扩散、收笔积墨、长笔画墨色渐薄
        const dip2Z = entryDip > 0.002
          ? entryDip * Math.exp(-Math.pow(d / Math.max(0.05, entryLen * 0.45), 2))
          : 0;
        const rise2Z = exitRise > 0.002
          ? exitRise * Math.max(0, (d - (span - liftLen)) / liftLen) * 0.5
          : 0;
        const bloomZ = inkBloom > 0.002 ? inkBloom * Math.exp(-Math.pow(d / 0.8, 2)) * 0.5 : 0;
        const thinZ = inkThinFast > 0.002 ? inkThinFast * clamp(speedRel, 0, 1) : 0;
        const darkZ = inkDarkSlow > 0.002 ? inkDarkSlow * clamp(-speedRel, 0, 1) : 0;
        const poolZ = inkEndPool > 0.002 ? inkEndPool * Math.pow(d / span, 3) : 0;
        const lenZ = inkStrokeLen > 0.002 ? inkStrokeLen * clamp(span / 12, 0, 1) : 0;
        const curveZ2 = zCurve > 0.002 ? zCurve * Math.sin(Math.PI * (d / span)) : 0;
        const dotVar = isDot && dotPressVar > 0.002
          ? dotPress * (hash01(p0[0] * 2.1, p0[1] * 1.7) - 0.5) * 2 * dotPressVar
          : 0;
        const dotZ = isDot ? clamp(dotPress + dotVar, -dotPressureCeiling, dotPressureCeiling) : 0;
        let z = clamp(
          zPress + zDrift * (0.5 - d / span)
            - entryT * (1 - Math.min(1, d / entryLen))
            - liftT * Math.max(0, (d - (span - liftLen)) / liftLen)
            + pressBump
            - pressureSpeed * (1 - pressureSpeedShortGuard * shortK) * speedRel * 0.35
            - curvePressure * (1 - turn[i])
            - breathe
            + dotZ
            + taperZ + stopZ + crossZ + cornerZ + wearZ - fadeZ
            + curveZ + noiseZ + dipZ + blobZ + xZ - speedZ + foldZ
            - dip2Z + rise2Z + bloomZ - thinZ + darkZ + poolZ - lenZ + curveZ2 - edgeK,
          penUp,
          penDown + 0.45,
        );
        // 收笔末段进一步减小 Z 步长；短笔和高速段分别调整压力滞后
        const endStepK = clamp((d / span - 0.72) / 0.28, 0, 1);
        const zStepNow = zStepMax * (1 - endZStepGuard * endStepK);
        const zSlewNow = zSlew * (1 - endZStepGuard * endStepK);
        if (zStepNow > 0.0005 && prevZ !== null) z = clamp(z, prevZ - zStepNow, prevZ + zStepNow);
        if (zSlewNow > 0.0005 && prevZ !== null) z = clamp(z, prevZ - zSlewNow, prevZ + zSlewNow);
        const lagFeed = 1 - zLagFeedAdapt * clamp(feed / 3500, 0, 1);
        const lagNow = clamp(zLag * (1 - zLagShortGuard * shortK) * lagFeed, 0, 0.95);
        if (lagNow > 0.002 && prevZ !== null) z = prevZ + (z - prevZ) * (1 - lagNow);
        prevZ = z;
        // 压力微动只在累计超过 0.01mm 时才发 Z，避免每个点都做三轴微动拖慢空走
        if (lastCommandZ === null || Math.abs(z - lastCommandZ) >= 0.01) {
          line += ` Z${n3(z)}`;
          lastCommandZ = z;
        }
      }
      if (lastFeed === null || Math.abs(feed - lastFeed) > Math.max(30, strokeFeed * 0.05)) {
        line += ` F${n3(feed)}`;
        lastFeed = feed;
      }
      pushXY(line, ptx, pty);
    }
    pathLen += Ls;
    lastX = s.pts[n - 1][0];
    lastY = s.pts[n - 1][1];
    // 收笔直接回到设定抬笔位：不再随机微降，保证最大离纸间隙，避免空走拖线
    let upZ = penUp;
    if (liftQuantize > 0.0005) upZ = Math.round(upZ / liftQuantize) * liftQuantize;
    const liftFromZ = prevZ === null ? zStart : prevZ;
    // 先完全抬到安全高度再空走：抬笔与空走不能重叠，否则笔尖容易在纸上拖出横线
    for (let k = 1; k < liftZSteps; k++) {
      const zz = liftFromZ + (upZ - liftFromZ) * (k / liftZSteps);
      L.push(`G1 Z${n3(zz)} F${n3(zFeed * penUpFast)}`);
    }
    L.push(`G1 Z${n3(upZ)} F${n3(zFeed * penUpFast)}`);
    lastCommandZ = upZ;
    if (dwellUp > 0) L.push(`G4 P${n3(dwellUp)}`);
    // 标点后的短暂停顿：句号/问号比逗号停得久（默认关闭，避免固件不支持）
    if (punctPause > 0.001 && s.pause) L.push(`G4 P${n3(punctPause * s.pause)}`);
    if (dirX0) lastDirX = dirX0;
    if (dirY0) lastDirY = dirY0;
    strokeNo++;
  }
  L.push('G0 Z' + n3(penUp));
  return { gcode: L.join('\n') + '\n', pathLen };
}

/*
  预览墨迹：按笔画的压力与速度给出轻微粗细、浓淡差异。
  长笔画分成三段表现起笔—行笔—收笔，短笔画仍用完整路径，避免圆点和短画碎裂。
  project 由调用方提供，用来把机器坐标映射到 SVG 坐标。
*/
function svgInkPaths(strokes, project, baseWidth = 0.32, inkStyle = null) {
  const st = inkStyle || {};
  let zMean = 0;
  let feedMean = 0;
  let zn = 0;
  let fn = 0;
  for (const s of strokes) {
    if (Number.isFinite(s.z)) { zMean += s.z; zn++; }
    if (Number.isFinite(s.feed) && s.feed > 0) { feedMean += s.feed; fn++; }
  }
  zMean = zn ? zMean / zn : 4;
  feedMean = fn ? feedMean / fn : 2600;
  const out = [];
  const maxSegments = Math.max(1, Math.round(st.inkLongSegments === undefined ? 3 : st.inkLongSegments));
  for (const s of strokes) {
    const pts = s.pts;
    if (!pts || pts.length < 2) continue;
    let span = 0;
    for (let i = 1; i < pts.length; i++) span += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const chunks = span >= 1.2 ? Math.max(1, Math.min(maxSegments, Math.floor(pts.length / 8))) : 1;
    const sk = s.dot ? 1 : shortness(pts, st.size || 6);
    const pressureWidth = st.inkPressureWidth === undefined ? 0.9 : Math.max(0, st.inkPressureWidth);
    const speedWidth = st.inkSpeedWidth === undefined ? 0.12 : Math.max(0, st.inkSpeedWidth);
    const pressureOpacity = st.inkPressureOpacity === undefined ? 0.20 : Math.max(0, st.inkPressureOpacity);
    const speedOpacity = st.inkSpeedOpacity === undefined ? 0.035 : Math.max(0, st.inkSpeedOpacity);
    const zRel = clamp(((Number.isFinite(s.z) ? s.z : zMean) - zMean) * pressureWidth, -0.30, 0.30);
    const feedRel = clamp(((Number.isFinite(s.feed) ? s.feed : feedMean) - feedMean) / feedMean, -0.5, 0.5);
    let width = clamp(baseWidth * (1 + zRel - feedRel * speedWidth),
      baseWidth * (st.inkWidthFloor === undefined ? 0.76 : Math.max(0.1, st.inkWidthFloor)),
      baseWidth * (st.inkWidthCeiling === undefined ? 1.28 : Math.max(0.2, st.inkWidthCeiling)));
    if (sk > 0.15) width = Math.max(width, Math.max(0, st.inkShortWidth || 0) * sk);
    let opacity = clamp(0.94 + zRel * pressureOpacity - feedRel * speedOpacity, 0.65, 0.99);
    const opacityFloor = clamp(st.shortOpacityFloor || 0, 0, 1);
    opacity += Math.max(0, opacityFloor - opacity) * sk;
    for (let c = 0; c < chunks; c++) {
      const from = Math.floor(c * (pts.length - 1) / chunks);
      const to = Math.floor((c + 1) * (pts.length - 1) / chunks);
      let d = '';
      for (let i = from; i <= to; i++) {
        const q = project(pts[i]);
        d += `${i === from ? 'M' : ' L'}${q[0].toFixed(2)},${q[1].toFixed(2)}`;
      }
      const t = (c + 0.5) / chunks;
      const taperAmount = st.inkEndTaper === undefined ? 0.14 : Math.max(0, st.inkEndTaper);
      const taper = chunks > 1 ? 1 - taperAmount * Math.abs(2 * t - 1) : 1;
      out.push(`<path d="${d}" stroke-width="${(width * taper).toFixed(3)}" opacity="${opacity.toFixed(2)}"/>`);
    }
  }
  return out.join('');
}

function toSvg(strokes, box, margin = 5, inkStyle = null) {
  const safePad = inkStyle ? Math.max(0, inkStyle.inkSafePadding || 0) : 0;
  margin += safePad;
  const w = box.maxX - box.minX + margin * 2;
  const h = box.maxY - box.minY + margin * 2;
  const d = svgInkPaths(strokes, (p) => [p[0] - box.minX + margin, p[1] - box.minY + margin], 0.32, inkStyle);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w.toFixed(1)}mm" height="${h.toFixed(1)}mm" viewBox="0 0 ${w.toFixed(2)} ${h.toFixed(2)}">
<rect width="100%" height="100%" fill="#fff"/>
<g fill="none" stroke="#1a1816" stroke-linecap="round" stroke-linejoin="round">${d}</g>
</svg>
`;
}

/* ==================================================================== */
/* 6. 组合：排版 + 归一化到纸面（供 CLI 与工作台共用）                  */
/* ==================================================================== */

function compose(text, fonts, st, opt) {
  const seed = opt.seed !== undefined && opt.seed !== null
    ? opt.seed
    : hash32(text + '|' + JSON.stringify(st));
  const rng = new Rng(seed);
  const { strokes, missing, topShift } = layout(text, fonts, st, rng, opt);
  if (!strokes.length) return { strokes, missing, seed, box: null };

  // 每页纸张与四边留白：pageProfiles[0] 用于首页，最后一个用于其余页
  const profiles = opt.pageProfiles && opt.pageProfiles.length ? opt.pageProfiles : null;
  const profileAt = (pg) => (profiles ? profiles[Math.min(Math.max(0, pg | 0), profiles.length - 1)] : null);
  const marginAt = (pg) => {
    const pr = profileAt(pg);
    return pr
      ? { top: pr.top || 0, bottom: pr.bottom || 0, left: pr.left || 0, right: pr.right || 0,
        paperW: pr.paperW, paperH: pr.paperH }
      : { top: opt.margin, bottom: opt.margin, left: opt.margin, right: opt.margin,
        paperW: opt.paperW, paperH: opt.paperH };
  };

  // 机械层面的收尾：短笔、切线、急弯、极值和自交处均保留原始结构
  const csm = st.curveSmooth || 0;
  const pMerge = st.pointMerge || 0;
  const cq = st.coordQuantize || 0;
  const csnap = st.coordSnap || 0;
  const epMerge = st.endpointMerge || 0;
  const kept = [];
  let prevEnd = null;
  let prevCharId = null;
  for (const s of strokes) {
    // 在平滑、量化和包围盒计算前修复外部字形中的非有限点
    const source = st.finiteCoordGuard ? repairFinitePoints(s.pts) : s.pts;
    const original = source.map((p) => [p[0], p[1]]);
    let pts = original.map((p) => [p[0], p[1]]);
    const sk = s.dot ? 1 : shortness(original, st.size);
    const crossed = hasSelfCrossing(original);
    if (csm > 0.001 && pts.length >= 3) {
      const baseSmooth = csm * (1 - clamp(st.shortSmoothGuard || 0, 0, 1) * sk)
        * (1 - (crossed ? clamp(st.selfCrossGuard || 0, 0, 1) * 0.8 : 0));
      const sm = pts.map((p) => [p[0], p[1]]);
      for (let k = 1; k < pts.length - 1; k++) {
        const turn = turnAt(pts, k);
        let local = baseSmooth;
        if (k === 1) local *= 1 - clamp(st.entryTangentGuard || 0, 0, 1);
        if (k === pts.length - 2) local *= 1 - clamp(st.exitTangentGuard || 0, 0, 1);
        if (turn > 0.55) local *= 1 - clamp(st.cornerSmoothGuard || 0, 0, 1) * clamp((turn - 0.55) / 1.3, 0, 1);
        if (turn > 2.1) local *= 1 - clamp(st.cuspGuard || 0, 0, 1) * clamp((turn - 2.1) / 1.0, 0, 1);
        local = clamp(local, 0, 1);
        sm[k][0] = pts[k][0] * (1 - local) + (pts[k - 1][0] + pts[k + 1][0]) * 0.5 * local;
        sm[k][1] = pts[k][1] * (1 - local) + (pts[k - 1][1] + pts[k + 1][1]) * 0.5 * local;
      }
      pts = sm;
    }
    if (pMerge > 0.001 && pts.length >= 3) {
      const baseMerge = pMerge * (1 - clamp(st.shortMergeGuard || 0, 0, 1) * sk)
        * (1 - (crossed ? clamp(st.selfCrossGuard || 0, 0, 1) * 0.75 : 0));
      const pm = [pts[0]];
      for (let k = 1; k < pts.length - 1; k++) {
        const q = pm[pm.length - 1];
        const turn = turnAt(pts, k);
        let local = baseMerge;
        if (turn > 0.45) local *= 1 - clamp(st.cornerMergeGuard || 0, 0, 1) * clamp((turn - 0.45) / 1.4, 0, 1);
        if (turn > 2.1) local *= 1 - clamp(st.cuspGuard || 0, 0, 1) * 0.75;
        if (isExtremePoint(pts, k)) local *= 1 - clamp(st.extremePointGuard || 0, 0, 1);
        if (Math.hypot(pts[k][0] - q[0], pts[k][1] - q[1]) >= Math.max(0, local)) pm.push(pts[k]);
      }
      pm.push(pts[pts.length - 1]);
      pts = pm;
    }
    // 短曲线点数不足时按原始轨迹均匀补回，不能只剩两个端点
    const pointFloor = Math.max(2, Math.round(st.shortPointFloor || 2));
    if (sk > 0.15 && original.length >= pointFloor && pts.length < pointFloor) {
      pts = Array.from({ length: pointFloor }, (_, k) => original[Math.round(k * (original.length - 1) / (pointFloor - 1))]);
    }
    const localQ = cq * (1 - clamp(st.shortQuantGuard || 0, 0, 1) * sk);
    if (localQ > 0.0005 && pts.length) {
      const before = pts.map((p) => [p[0], p[1]]);
      pts = pts.map((p) => [Math.round(p[0] / localQ) * localQ, Math.round(p[1] / localQ) * localQ]);
      const reverseGuard = clamp(st.quantReverseGuard || 0, 0, 1);
      for (let k = 1; k < pts.length; k++) {
        const ox = before[k][0] - before[k - 1][0], oy = before[k][1] - before[k - 1][1];
        const qx = pts[k][0] - pts[k - 1][0], qy = pts[k][1] - pts[k - 1][1];
        const oLen = Math.hypot(ox, oy), qLen = Math.hypot(qx, qy);
        // 独立坐标量化不会让单轴真正反向，但短斜段可能突然折成近正交；
        // 对这类方向突变按强度恢复原轨迹，零长段仍交给 zeroSegmentGuard 清理。
        if (oLen > 1e-7 && qLen > 1e-7 && ox * qx + oy * qy < oLen * qLen * 0.35) {
          pts[k][0] = pts[k][0] * (1 - reverseGuard) + before[k][0] * reverseGuard;
          pts[k][1] = pts[k][1] * (1 - reverseGuard) + before[k][1] * reverseGuard;
        }
      }
    }
    // 短笔端点采用更细的吸附步长，避免首尾被拉到同一机器栅格
    const localSnap = csnap * (1 - clamp(st.shortQuantGuard || 0, 0, 1) * sk);
    if (localSnap > 0.0005 && pts.length) {
      pts[0] = [Math.round(pts[0][0] / localSnap) * localSnap, Math.round(pts[0][1] / localSnap) * localSnap];
      const le = pts.length - 1;
      pts[le] = [Math.round(pts[le][0] / localSnap) * localSnap, Math.round(pts[le][1] / localSnap) * localSnap];
    }
    // 首尾接近的回转笔画闭合；阈值以毫米直接限制，不额外消耗随机数
    const closeRoom = Math.max(0, st.loopClosureGuard || 0);
    if (closeRoom > 0.0005 && pts.length >= 4) {
      const a = pts[0], b = pts[pts.length - 1];
      const dd = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (dd > 0.0005 && dd <= closeRoom) pts[pts.length - 1] = [a[0], a[1]];
    }
    // 端点吸附只允许发生在同一个字内，避免相邻字被意外缝合
    if (epMerge > 0.0005 && prevEnd && pts.length) {
      const sameChar = prevCharId !== null && s.charId === prevCharId;
      if ((!st.endpointCharGuard || sameChar)
        && Math.hypot(pts[0][0] - prevEnd[0], pts[0][1] - prevEnd[1]) < epMerge) {
        pts[0] = [prevEnd[0], prevEnd[1]];
      }
    }
    const minSeg = Math.max(0, st.minSegmentLen || 0);
    const zeroEps = Math.max(1e-7, minSeg, 0.001 * clamp(st.zeroSegmentGuard || 0, 0, 1));
    const clean = pts.length ? [pts[0]] : [];
    for (let k = 1; k < pts.length; k++) {
      const q = clean[clean.length - 1];
      const dd = Math.hypot(pts[k][0] - q[0], pts[k][1] - q[1]);
      if (dd >= zeroEps) clean.push(pts[k]);
      else if (k === pts.length - 1 && clean.length > 1 && dd > 1e-7) clean[clean.length - 1] = pts[k];
    }
    pts = clean;
    if ((pts.length >= 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) > 1e-7) || pts.length > 2) {
      s.pts = pts;
      s.rawLen = Number.isFinite(s.rawLen) ? s.rawLen : strokeLength(original);
      kept.push(s);
      prevEnd = pts[pts.length - 1];
      prevCharId = s.charId === undefined ? null : s.charId;
    }
  }
  strokes.length = 0;
  for (const s of kept) strokes.push(s);
  if (!strokes.length) return { strokes, missing, seed, box: null };

  const box0 = bboxOf(strokes);
  // 横向以排版起点为锚，保留段首缩进（不能按墨迹包围盒归一，否则所有段落共同的缩进会被压平）
  // 每页按自己的左边距/上边距落位，首页和续页可以有不同的版心
  const totalH = box0.maxY - box0.minY;
  const flip = !!opt.flipY;

  for (const s of strokes) {
    const mp = marginAt(s.page || 0);
    const sdx = mp.left - Math.min(0, box0.minX);
    // 纵向额外加上整篇的随机下移，单页也能体现出上下留白的差异
    const sdy = mp.top - box0.minY + (topShift || 0);
    const usableH = mp.paperH > 0 ? Math.max(10, mp.paperH - mp.top - mp.bottom) : totalH;
    for (const p of s.pts) {
      p[0] += sdx;
      p[1] = flip ? 2 * mp.top + usableH - (p[1] + sdy) : p[1] + sdy;
    }
  }

  // 整篇微旋转 + 书写横向漂移：纸不会摆得绝对正，写下去也会慢慢往一边偏
  const docRot = ((st.docRotate || 0) * Math.PI) / 180;
  const docDrift = st.docDrift || 0;
  if (opt.docTransform !== false && (Math.abs(docRot) > 1e-5 || docDrift > 0.01)) {
    const cx0 = opt.margin;
    const cy0 = opt.margin;
    const hh = Math.max(1, totalH);
    const cr = Math.cos(docRot);
    const sr = Math.sin(docRot);
    for (const s of strokes) {
      for (const p of s.pts) {
        const px = p[0] - cx0;
        const py = p[1] - cy0;
        const nx = cx0 + px * cr - py * sr;
        const ny = cy0 + px * sr + py * cr;
        p[0] = nx + docDrift * clamp((ny - cy0) / hh, 0, 1);
        p[1] = ny;
      }
    }
  }

  // 纸张低频翘曲与横向剪切：纸面自身的不平整会把整齐的排版带歪一点
  const warpAmp = st.docWarp || 0;
  const skewTan = Math.tan(((st.docSkew || 0) * Math.PI) / 180);
  if (opt.docTransform !== false && (warpAmp > 0.01 || Math.abs(skewTan) > 0.0005)) {
    const cx0 = opt.margin;
    const cy0 = opt.margin;
    const hh = Math.max(1, totalH);
    for (const s of strokes) {
      for (const p of s.pts) {
        const t = clamp((p[1] - cy0) / hh, 0, 1);
        p[0] += warpAmp * Math.sin(t * Math.PI * 1.35 - 0.4) + skewTan * (p[1] - cy0);
      }
    }
  }

  // 整张纸的摆放：角度、整体缩放、中部下垂，纸不会完全平贴在台面上
  const shRot = ((st.sheetRot || 0) * Math.PI) / 180;
  const shScale = st.sheetScale || 0;
  const sagAmp = st.paperSag || 0;
  const grain = st.paperGrain || 0;
  if (opt.docTransform !== false && (Math.abs(shRot) > 1e-5 || Math.abs(shScale) > 1e-5 || sagAmp > 0.01 || grain > 0.0005)) {
    const cx0 = opt.margin;
    const cy0 = opt.margin;
    const hh = Math.max(1, totalH);
    const cr = Math.cos(shRot);
    const sr = Math.sin(shRot);
    const ssc = 1 + shScale;
    for (const s of strokes) {
      for (const p of s.pts) {
        const px = (p[0] - cx0) * ssc;
        const py = (p[1] - cy0) * ssc;
        let nx = cx0 + px * cr - py * sr;
        let ny = cy0 + px * sr + py * cr;
        const ty = clamp((ny - cy0) / hh, 0, 1);
        // 纸张中间微微下坠：上下两端贴台面，中间有弧度
        ny += sagAmp * Math.sin(Math.PI * ty) * 0.5;
        // 纸纹：细小的确定性起伏，同一位置的偏移永远相同
        nx += grain * Math.sin(p[0] * 7.3 + p[1] * 5.1);
        ny += grain * Math.cos(p[0] * 5.7 - p[1] * 6.1);
        p[0] = nx;
        p[1] = ny;
      }
    }
  }

  // 逐页差异：每页纸摆放的微小角度、缩放、位置、卷曲和波浪都单独算
  const pTilt = st.pageTilt || 0;
  const pScale = st.pageScaleVar || 0;
  const pdx = st.pageDriftX || 0;
  const pdy = st.pageDriftY || 0;
  const pCurl = st.paperCurl || 0;
  const pWave = st.paperWave || 0;
  const pSkewTan = Math.tan(((st.pageSkew || 0) * Math.PI) / 180);
  const pWaveY = st.pageWaveY || 0;
  const pShiftW = st.pageShiftWave || 0;
  const pScaleY = st.pageScaleY || 0;
  const pFold = st.foldWaveX || 0;
  if (opt.docTransform !== false && (pTilt > 0.0005 || pScale > 0.00005 || pdx > 0.01 || pdy > 0.01 || pCurl > 0.005 || pWave > 0.005
    || Math.abs(pSkewTan) > 0.0002 || pWaveY > 0.005 || pShiftW > 0.005 || Math.abs(pScaleY) > 0.00005 || pFold > 0.005)) {
    const cx0 = opt.margin;
    const cy0 = opt.margin;
    const pageH = Math.max(1, opt.paperH || totalH);
    for (const s of strokes) {
      const pg = s.page || 0;
      const sgn = pg % 2 ? 1 : -1;
      const ang = (pTilt * sgn * Math.PI) / 180;
      const cr = Math.cos(ang);
      const sr = Math.sin(ang);
      const sc = 1 + pScale * sgn;
      const scy = 1 + pScaleY * sgn;
      const dxp = pdx * Math.sin(pg * 2.1) + pShiftW * Math.sin(pg * 1.9 + 0.4);
      const dyp = pdy * Math.cos(pg * 1.7) + pShiftW * Math.cos(pg * 1.5 + 1.2);
      for (const p of s.pts) {
        let px = (p[0] - cx0) * cr - (p[1] - cy0) * sr;
        let py = (p[0] - cx0) * sr + (p[1] - cy0) * cr;
        px = px * sc + dxp;
        py = py * sc * scy + dyp;
        // 纸张卷曲：越往下越向一侧偏；纸面波纹与纵向波纹各自缓慢起伏
        const t = clamp(py / pageH, 0, 1);
        px += pCurl * t * t;
        py += pWave * Math.sin(px * 0.09 + pg * 1.3);
        py += pWaveY * Math.sin(px * 0.06 + pg * 1.9);
        // 每页剪切：纸摆歪时整列字会沿纵向斜着走
        px += pSkewTan * py;
        // 折痕：抬起的纸边在横向留下一条很浅的波
        px += pFold * Math.sin(py * 0.45 + pg * 2.0);
        const nx = cx0 + px, ny = cy0 + py;
        const moveLimit = Math.max(0, st.pageTransformLimit || 0);
        if (moveLimit > 0) {
          p[0] += clamp(nx - p[0], -moveLimit, moveLimit);
          p[1] += clamp(ny - p[1], -moveLimit, moveLimit);
        } else {
          p[0] = nx; p[1] = ny;
        }
      }
    }
  }

  const [ox, oy] = opt.origin || [0, 0];
  if (ox || oy) {
    for (const s of strokes) for (const p of s.pts) { p[0] += ox; p[1] += oy; }
  }

  // 所有纸张变换之后再次修复有限值、纸面边界和重复点，防止后处理重新制造坏轨迹
  const safeStrokes = [];
  const safeMargin = Math.max(0, st.coordSafeMargin || 0);
  const pointEps = Math.max(1e-7, st.machinePointEps || 0);
  for (const s of strokes) {
    // 按笔画所在页的纸张尺寸收紧边界，混合纸张时不会把内容钳到另一页的纸上
    const mp = marginAt(s.page || 0);
    const safeW = mp.paperW > 0 ? mp.paperW : (opt.width > 0 ? opt.width + opt.margin * 2 : Infinity);
    const safeH = mp.paperH > 0 ? mp.paperH : Infinity;
    const clean = [];
    for (const p of s.pts) {
      let x = p[0], y = p[1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        if (!st.finiteCoordGuard) continue;
        const q = clean[clean.length - 1];
        if (q) { x = q[0]; y = q[1]; }
        else { x = opt.margin || 0; y = opt.margin || 0; }
      }
      x = clamp(x, -safeMargin, Number.isFinite(safeW) ? safeW + safeMargin : Number.MAX_SAFE_INTEGER);
      y = clamp(y, -safeMargin, Number.isFinite(safeH) ? safeH + safeMargin : Number.MAX_SAFE_INTEGER);
      const q = clean[clean.length - 1];
      if (!q || Math.hypot(x - q[0], y - q[1]) >= pointEps) clean.push([x, y]);
    }
    if (clean.length >= 2) {
      s.pts = clean;
      safeStrokes.push(s);
    }
  }
  strokes.length = 0;
  for (const s of safeStrokes) strokes.push(s);
  if (!strokes.length) return { strokes, missing, seed, box: null };
  return { strokes, missing, seed, box: bboxOf(strokes) };
}

/* ==================================================================== */
/* 7. CLI                                                               */
/* ==================================================================== */

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const key = t.slice(2);
      let val = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) val = argv[++i];
      a[key] = val;
    } else {
      a._.push(t);
    }
  }
  return a;
}

function help() {
  console.log(`
hwgen.js —— 自然手写 G-code 生成器

  --font <a.gfont[,b.gfont,...]>  字体，多个则每个字随机取一款（必填）
  --latin-font <font.gfont>        英文与数字单独使用的拉丁字体（如 Caveat.gfont）
  --text "..."                    要写的文字
  --file <path>                   从 UTF-8 文本读取（可换行）
  --out <path>                    输出 .gcode（默认 hw_<seed>.gcode）
  --preview <path.svg>            同时输出矢量预览，先看效果再上机
  --style <neat|natural|casual|messy|file.json>   默认 natural
  --seed <string|number>          随机种子，默认由文本内容决定，输出里会打印
  --size <mm>                     字格边长，默认 6
  --line-spacing <倍数>           行距倍数，默认 1.7（会再随机浮动）
  --width <mm>                    自动折行宽度，0 = 不折行
  --margin <mm>                   纸面四周留白，默认 2
  --origin <x,y>                  坐标原点偏移 mm（默认 0,0 = 工作零点）
  --flip-y                        Y 反向（若实际写出来是倒的/镜像时用）
  --pen-up <mm> / --pen-down <mm> 抬/落笔 Z，默认 0 / 4
  --travel-feed <mm/min>          空走速度，默认 4000
  --z-feed <mm/min>               Z 轴速度，默认 10000
  --min-step <mm>                 点抽稀阈值，默认 0.02
  --info                          查看字体覆盖情况
  --emit-style                    打印完整风格参数（可供 AI 改写）
  -h, --help

字体目录：
  ${FONT_DIR}

上机：
  powershell -File "${CTL}" -Cmd "zero"                       # 把当前位置设为工作零点
  powershell -File "${CTL}" -Cmd "run 你的文件.gcode"          # 开始写
`);
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help || args.h) { help(); return; }

  const styleSpec = args.style || 'natural';
  const st = resolveStyle(typeof styleSpec === 'string' ? styleSpec : 'natural');

  if (args['emit-style']) {
    console.log(JSON.stringify(st, null, 2));
    return;
  }

  const fontArgs = String(args.font || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!fontArgs.length) { console.error('缺少 --font。示例：--font "1.gfont"'); help(); process.exitCode = 2; return; }

  const fonts = fontArgs.map((f) => {
    let p = path.resolve(f);
    if (!fs.existsSync(p) && fs.existsSync(path.join(FONT_DIR, f))) p = path.join(FONT_DIR, f);
    return loadFont(p);
  });
  let latinFont = null;
  if (args['latin-font']) {
    let p = path.resolve(String(args['latin-font']));
    if (!fs.existsSync(p) && fs.existsSync(path.join(FONT_DIR, String(args['latin-font'])))) {
      p = path.join(FONT_DIR, String(args['latin-font']));
    }
    latinFont = loadFont(p);
  }

  let text = '';
  if (args.file) text = fs.readFileSync(path.resolve(String(args.file)), 'utf8').replace(/^\uFEFF/, '');
  else if (typeof args.text === 'string') text = args.text;
  else if (args._.length) text = args._.join(' ');

  if (args.info) {
    for (const f of fonts) {
      const cps = f.codepoints();
      const hex = (n) => 'U+' + n.toString(16).toUpperCase().padStart(4, '0');
      console.log(`${f.name}`);
      console.log(`  路径   ${f.file}`);
      console.log(`  字形   ${f.count} 个`);
      console.log(`  范围   ${hex(cps[0])} .. ${hex(cps[cps.length - 1])}`);
      const probe = '，。！？；：、“”（）《》一乙永';
      const miss = Array.from(probe).filter((c) => !f.get(c.codePointAt(0)));
      console.log(`  常用符号缺失   ${miss.length ? miss.join(' ') : '无'}`);
    }
    if (text) {
      const bad = Array.from(new Set(Array.from(text.replace(/\s/g, '')))).filter(
        (c) => !fonts.some((f) => f.get(c.codePointAt(0)))
      );
      console.log(bad.length ? `文本缺字: ${bad.join(' ')}` : '文本全部覆盖');
    }
    return;
  }

  if (!text.trim()) { console.error('没有要写的文字（--text 或 --file）'); return; }

  // 命令行覆盖风格
  if (args.size) st.size = Number(args.size);
  if (args['line-spacing']) st.lineSpacing = Number(args['line-spacing']);
  if (args.speed) st.speed = Number(args.speed);

  const opt = {
    latinFont,
    width: args.width ? Number(args.width) : 0,
    minStep: args['min-step'] !== undefined ? Number(args['min-step']) : 0.02,
    minStroke: 0.35,
    penUp: args['pen-up'] !== undefined ? Number(args['pen-up']) : 0.0,
    penDown: args['pen-down'] !== undefined ? Number(args['pen-down']) : 4.0,
    zFeed: args['z-feed'] !== undefined ? Number(args['z-feed']) : 10000,
    travel: args['travel-feed'] !== undefined ? Number(args['travel-feed']) : 4000,
    margin: args.margin !== undefined ? Number(args.margin) : 2,
    flipY: !!args['flip-y'],
    seed: args.seed !== undefined ? args.seed : undefined,
    entryEase: st.entryEase,
    exitEase: st.exitEase,
    easeLen: st.easeLen,
    zDrift: st.zDrift,
    cornerSlow: st.cornerSlow,
    dirPressure: st.dirPressure,
    entryTaper: st.entryTaper,
    liftTaper: st.liftTaper,
    speedWave: st.speedWave,
    lengthSpeed: st.lengthSpeed,
    // 新一批真实感参数：顿笔、笔压-速度、转折提笔、出锋、空走弧线等
    entryPress: st.entryPress,
    pressureSpeed: st.pressureSpeed,
    curvePressure: st.curvePressure,
    exitFlare: st.exitFlare,
    dotPress: st.dotPress,
    longStrokeLift: st.longStrokeLift,
    penUpJitter: st.penUpJitter,
    travelArc: st.travelArc,
    punctPause: st.punctPause,
    // 这一轮新增：竖画提锋/横画顿笔、中段加压、转折抖动、曲率减速、磨损等
    verticalTaper: st.verticalTaper,
    horizStop: st.horizStop,
    crossPress: st.crossPress,
    cornerZJitter: st.cornerZJitter,
    midAccel: st.midAccel,
    curvatureFeed: st.curvatureFeed,
    strokeFeedWander: st.strokeFeedWander,
    lineBreathFeed: st.lineBreathFeed,
    liftByLength: st.liftByLength,
    travelSlow: st.travelSlow,
    wear: st.wear,
    inkFade: st.inkFade,
    entryHold: st.entryHold,
    exitRelease: st.exitRelease,
    // 第三批：笔压曲线、加减速、墨色与机械细节
    pressureCurve: st.pressureCurve,
    pressureNoise: st.pressureNoise,
    speedNoise: st.speedNoise,
    accelRamp: st.accelRamp,
    decelRamp: st.decelRamp,
    cornerDip: st.cornerDip,
    entryBlob: st.entryBlob,
    zSlew: st.zSlew,
    feedFloor: st.feedFloor,
    feedSlew: st.feedSlew,
    charFirstSlow: st.charFirstSlow,
    charLastSlow: st.charLastSlow,
    lineMidSlow: st.lineMidSlow,
    refillEvery: st.refillEvery,
    refillAmount: st.refillAmount,
    inkStartBias: st.inkStartBias,
    inkEndBias: st.inkEndBias,
    inkPulse: st.inkPulse,
    dryPatch: st.dryPatch,
    wearTrend: st.wearTrend,
    pressureWander: st.pressureWander,
    zByX: st.zByX,
    thinAtEnd: st.thinAtEnd,
    zBySpeed: st.zBySpeed,
    foldBump: st.foldBump,
    pageInkReset: st.pageInkReset,
    zLag: st.zLag,
    motorRipple: st.motorRipple,
    backlash: st.backlash,
    penFlex: st.penFlex,
    jerkLimit: st.jerkLimit,
    feedQuantize: st.feedQuantize,
    liftQuantize: st.liftQuantize,
    // 第四批：起收笔压力、纸边墨色、运笔随机与机械细节
    lineEndLift: st.lineEndLift,
    dotPressVar: st.dotPressVar,
    pressRamp: st.pressRamp,
    entryDip: st.entryDip,
    exitRise: st.exitRise,
    midSlow: st.midSlow,
    shortRush: st.shortRush,
    cornerFeedVar: st.cornerFeedVar,
    curveFeedNoise: st.curveFeedNoise,
    strokeFeedTrend: st.strokeFeedTrend,
    travelJitter: st.travelJitter,
    zStepMax: st.zStepMax,
    edgeTaper: st.edgeTaper,
    inkWaveX: st.inkWaveX,
    inkWaveY: st.inkWaveY,
    inkPageStart: st.inkPageStart,
    inkPageEnd: st.inkPageEnd,
    inkBloom: st.inkBloom,
    inkThinFast: st.inkThinFast,
    inkDarkSlow: st.inkDarkSlow,
    inkEndPool: st.inkEndPool,
    inkStrokeLen: st.inkStrokeLen,
    inkTrendWave: st.inkTrendWave,
    feedAccel: st.feedAccel,
    axisBacklashY: st.axisBacklashY,
    dirPressureY: st.dirPressureY,
    travelMin: st.travelMin,
    penUpFast: st.penUpFast,
    zLandingSlow: st.zLandingSlow,
    speedJitterLow: st.speedJitterLow,
    zCurve: st.zCurve,
    // 第五批：短笔起收笔、速度压力与机械输出
    entryPressShortGuard: st.entryPressShortGuard,
    exitLiftShortGuard: st.exitLiftShortGuard,
    exitFlareShortGuard: st.exitFlareShortGuard,
    shortRushLimit: st.shortRushLimit,
    cjkFeedSlew: st.cjkFeedSlew,
    landingZSteps: st.landingZSteps,
    liftZSteps: st.liftZSteps,
    zLagShortGuard: st.zLagShortGuard,
    pressureSpeedShortGuard: st.pressureSpeedShortGuard,
    feedSlewShortGuard: st.feedSlewShortGuard,
    endZStepGuard: st.endZStepGuard,
    dotPressureCeiling: st.dotPressureCeiling,
    zLagFeedAdapt: st.zLagFeedAdapt,
    travelArcLimit: st.travelArcLimit,
    travelArcShortGuard: st.travelArcShortGuard,
    repeatXYGuard: st.repeatXYGuard,
    travelBoundaryGuard: st.travelBoundaryGuard,
    penUpCeiling: st.penUpCeiling,
  };
  if (args.origin) {
    const m = String(args.origin).split(',');
    opt.origin = [Number(m[0]) || 0, Number(m[1]) || 0];
  }

  const { strokes, missing, seed, box } = compose(text, fonts, st, opt);
  if (!strokes.length) { console.error('没有生成任何笔画，检查字体与文本'); return; }
  const meta = {
    font: fonts.map((f) => f.name).join(', '),
    style: typeof styleSpec === 'string' ? styleSpec : 'custom',
    seed,
    size: st.size.toFixed(2),
    lineSpacing: st.lineSpacing.toFixed(2),
  };
  const { gcode, pathLen } = toGcode(strokes, opt, meta);

  const out = args.out
    ? path.resolve(String(args.out))
    : path.resolve(path.join(__dirname, `hw_${String(seed).replace(/[^\w-]/g, '').slice(-8)}.gcode`));
  fs.writeFileSync(out, gcode, 'utf8');

  let svgPath = '';
  if (args.preview) {
    svgPath = path.resolve(String(args.preview));
    fs.writeFileSync(svgPath, toSvg(strokes, box, 5, st), 'utf8');
  }

  const chars = Array.from(text.replace(/\s/g, '')).length;
  const lines = text.split('\n').length;
  const points = strokes.reduce((n, s) => n + s.pts.length, 0);
  const gcodeLines = gcode.split('\n').length;
  const minutes = pathLen / 2000 + strokes.length * 0.004; // 估算：走线 + 抬落笔
  const mm = (v) => v.toFixed(1);

  console.log(`字体    ${meta.font}`);
  console.log(`文本    ${chars} 字 / ${lines} 行`);
  console.log(`笔画    ${strokes.length} 笔, ${points} 点, G-code ${gcodeLines} 行`);
  console.log(`尺寸    ${mm(box.maxX - box.minX)} × ${mm(box.maxY - box.minY)} mm  (${mm(box.minX)},${mm(box.minY)}) → (${mm(box.maxX)},${mm(box.maxY)})`);
  console.log(`路径    ${mm(pathLen)} mm, 预计 ${Math.floor(minutes)} 分 ${Math.round((minutes % 1) * 60)} 秒`);
  console.log(`种子    ${seed}   （复现加 --seed "${seed}"）`);
  console.log(`输出    ${out}`);
  if (svgPath) console.log(`预览    ${svgPath}`);
  if (missing.size) {
    const list = Array.from(missing.entries()).map(([c, n]) => `${c}×${n}`).join(' ');
    console.warn(`缺字    ${list}  （已跳过）`);
  }

  const sizeMax = 200;
  if (box.maxX > sizeMax || box.maxY > sizeMax) {
    console.warn(`[warn] 超出 200mm 行程（X ${mm(box.maxX)} / Y ${mm(box.maxY)}），请减小字号或折行`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`错误: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  loadFont,
  parseGlyph,
  compose,
  layout,
  bboxOf,
  toGcode,
  toSvg,
  svgInkPaths,
  resolveStyle,
  Rng,
  hash32,
  BASE_STYLE,
  PROFILES,
  FONT_DIR,
  EM,
};
