'use strict';
/*
  原始 Word 实验报告导入排版问题的回归：
  小数点 / 乘号间隔点 / 电荷上标 / 10^(...) / 根号顶横、
  字形辨识（α、Δ 下标、带圈数字、罗马数字）、
  文档模式标题层级、缩进、式号对齐、分页断行与长公式拆行。
*/
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-import-fix-test-'));

const test = require('node:test');
const assert = require('node:assert');
const hw = require('../vendor/hwgen');
const LB = require('../lib/layout-blocks');
const { createLayoutParams } = require('../lib/layout-params');
const { sanitizeStyle } = require('../lib/style');
const { _internal } = require('../server');

const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const LATIN = path.join(__dirname, '..', 'fonts', 'Caveat.gfont');
const font = hw.loadFont(FONT);
const latin = fs.existsSync(LATIN) ? hw.loadFont(LATIN) : null;

const st = hw.resolveStyle('neat');
st.size = 6;
st.lineSpacing = 1.7;

const OPT = {
  width: 186,
  minStep: 0.02,
  minStroke: 0.35,
  penUp: 0,
  penDown: 4,
  softLanding: true,
  zFeed: 10000,
  travel: 4000,
  margin: 12,
  margins: { top: 12, bottom: 12, left: 12, right: 12 },
  paperW: 210,
  paperH: 297,
  pageProfiles: [{ paperW: 210, paperH: 297, top: 12, bottom: 12, left: 12, right: 12 }],
  seed: 2024,
  flipY: false,
  mirrorX: false,
  mirrorY: false,
  chem: false,
  autoFormula: true,
  origin: [0, 0],
  latinFont: latin,
};

const BASE = {
  fonts: [FONT],
  size: 6,
  lineSpacing: 1.7,
  paperW: 210,
  paperH: 297,
  margin: 12,
  profile: 'neat',
  seed: 2024,
  handIndent: false,
};

function charBoxes(text, opt = OPT) {
  const r = hw.compose(text, [font], st, opt);
  const map = new Map();
  for (const s of r.strokes) {
    const id = Number(s.charId);
    if (!Number.isFinite(id) || !s.pts || !s.pts.length) continue;
    let g = map.get(id);
    if (!g) {
      g = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
      map.set(id, g);
    }
    for (const p of s.pts) {
      if (p[0] < g.minX) g.minX = p[0];
      if (p[0] > g.maxX) g.maxX = p[0];
      if (p[1] < g.minY) g.minY = p[1];
      if (p[1] > g.maxY) g.maxY = p[1];
    }
  }
  return { map, strokes: r.strokes };
}

function strokeTexts(text, id, opt = OPT) {
  return hw.compose(text, [font], st, opt).strokes.filter((s) => Number(s.charId) === id);
}

function docGenerate(blocks, base = BASE) {
  return _internal.generate({ ...base, layoutMode: 'doc', blocks });
}

test('小数点：公式和正文路径都画出可见的小数点', () => {
  const formula = charBoxes('4.6815').map.get(1);
  assert.ok(formula, '公式里的 4.6815 应有小数点笔画');
  assert.ok(formula.maxX - formula.minX >= 0.3 && formula.maxY - formula.minY >= 0.25,
    `公式小数点不能缩成一个点/消失（宽 ${(formula.maxX - formula.minX).toFixed(2)}）`);

  const text = charBoxes('25.00').map.get(2);
  assert.ok(text, '正文数字 25.00 应有小数点笔画');
  assert.ok(text.maxX - text.minX >= 0.3 && text.maxY - text.minY >= 0.25,
    `正文小数点应可见（宽 ${(text.maxX - text.minX).toFixed(2)}）`);
});

test('乘号间隔点：mol·L⁻¹ 的点在字母中间且完整留在公式里', () => {
  const { map } = charBoxes('mol·L⁻¹');
  const l = map.get(2);
  const dot = map.get(3);
  const L = map.get(4);
  assert.ok(l && dot && L, 'l、·、L 都要有笔画');
  assert.ok(dot.maxX - dot.minX >= 0.35 && dot.maxY - dot.minY >= 0.35, '间隔点不能糊没');
  assert.ok(dot.minX > l.maxX + 0.15, `间隔点应在 l 右侧（l 右 ${l.maxX.toFixed(1)}，点左 ${dot.minX.toFixed(1)}）`);
  assert.ok(dot.maxX < L.minX - 0.4, `间隔点不能压到 L 上（点右 ${dot.maxX.toFixed(1)}，L 左 ${L.minX.toFixed(1)}）`);
});

test('电荷上标：H⁺ 的加号、Ac⁻ 的减号足够大并抬到上标位置', () => {
  const plus = charBoxes('H^+').map;
  const H = plus.get(0);
  const p = plus.get(2);
  assert.ok(H && p, 'H⁺ 应有加号笔画');
  assert.ok(p.maxX - p.minX >= 1.0 && p.maxY - p.minY >= 1.0, '上标加号不能小到看不见');
  assert.ok(p.maxY < H.maxY - 0.8, '加号应在上标高度');

  const minus = charBoxes('Ac^-').map;
  const A = minus.get(0);
  const m = minus.get(3);
  assert.ok(A && m, 'Ac⁻ 应有负号笔画');
  assert.ok(m.maxX - m.minX >= 1.0, '上标负号应足够长');
  assert.ok(m.maxY < A.maxY - 0.8, '负号也应在上标高度');
});

test('10^(−3.20)：括号不写出来，指数和小数点整体排成上标', () => {
  const { map } = charBoxes('10^(−3.20)');
  const base = map.get(1); // 10 的 0 底边更低，用来比较
  assert.ok(base, '底数应有笔画');
  assert.ok(!map.has(3) && !map.has(9), '指数两侧的括号不应画出来');
  for (const id of [4, 5, 6, 7, 8]) {
    const b = map.get(id);
    assert.ok(b, `指数部分字符 ${id} 应有笔画`);
    assert.ok(b.maxY < base.maxY - 0.8, `指数字符 ${id} 应整体高于底数`);
  }
  const dot = map.get(6);
  assert.ok(dot.maxX - dot.minX >= 0.3 && dot.maxY - dot.minY >= 0.25, '指数里的 3.20 小数点不能丢');
});

test('根号顶横只盖住被开方部分，不会延伸到等号和结果上', () => {
  const text = 's = √(0.003748/3) = 0.0353';
  const { map } = charBoxes(text);
  const roots = strokeTexts(text, 4);
  assert.ok(roots.length, '应找到根号笔画');
  const rootMaxX = Math.max(...roots.flatMap((s) => s.pts.map((p) => p[0])));
  const lastIn = map.get(15); // 被开方数最后一位 3
  const eq = map.get(18); // 根号后的 =
  assert.ok(lastIn && eq, '被开方数和等号应有笔画');
  assert.ok(rootMaxX > lastIn.maxX, '顶横要盖住被开方数');
  assert.ok(rootMaxX < eq.minX - 0.4,
    `顶横不能越过等号（顶横右端 ${rootMaxX.toFixed(1)}，等号左 ${eq.minX.toFixed(1)}）`);
});

test('字形辨识：Δ₁ 的 1 是真正下标，α、带圈数字与罗马数字可分辨', () => {
  const { map } = charBoxes('Δ1 = 4.6815');
  const delta = map.get(0);
  const sub = map.get(1);
  assert.ok(delta && sub, 'Δ 和下标 1 都要有笔画');
  assert.ok(sub.minY > delta.minY + 0.4 && sub.maxY > delta.maxY + 0.4,
    'Δ₁ 的 1 应缩小并沉到 Δ 的基线下方');
  assert.ok(sub.maxY - sub.minY < (delta.maxY - delta.minY) * 0.8, '下标 1 应明显小于 Δ');

  // α 要是一个独立的希腊字母字形，宽度不能缩成普通小写字母
  const alpha = charBoxes('α = 2').map.get(0);
  assert.ok(alpha && alpha.maxX - alpha.minX >= 2.5 && alpha.maxY - alpha.minY >= 2.5, 'α 字形应清晰可辨');

  // 带圈数字：圈要够大，里面数字还分得开（笔画数 ≥ 2）
  const circled = charBoxes('①②③④⑤');
  for (let id = 0; id < 5; id++) {
    const b = circled.map.get(id);
    assert.ok(b, `带圈数字 ${id + 1} 应有笔画`);
    assert.ok(b.maxX - b.minX >= 4.5 && b.maxY - b.minY >= 4.5,
      `带圈数字 ${id + 1} 不能糊成小黑团（${(b.maxX - b.minX).toFixed(1)}×${(b.maxY - b.minY).toFixed(1)}mm）`);
    assert.ok(circled.strokes.filter((s) => Number(s.charId) === id).length >= 2, '圈和圈内数字要分开写');
  }

  // 罗马数字 Ⅰ Ⅱ Ⅲ 的宽度要递增，不能前两个都像单竖线
  const roman = charBoxes('ⅠⅡⅢ').map;
  const w1 = roman.get(0).maxX - roman.get(0).minX;
  const w2 = roman.get(1).maxX - roman.get(1).minX;
  const w3 = roman.get(2).maxX - roman.get(2).minX;
  assert.ok(w2 > w1 * 1.5 && w3 > w2 * 1.3,
    `罗马数字宽度应依次增加（${w1.toFixed(1)} / ${w2.toFixed(1)} / ${w3.toFixed(1)}mm）`);
});

test('文档模式：标题放大、引导句缩进、公式居中且式号靠右', () => {
  const blocks = [
    { type: 'text', text: '　　　　　　　一、实验目的' },
    { type: 'text', text: '　　实验目的正文实验目的正文实验目的正文实验目的正文实验目的正文实验目的正文实验目的正文实验目的正文实验目的正文' },
    { type: 'text', text: '以第Ⅰ组为例：' },
    { type: 'text', text: '　　　　　　　K°(HAc) = [c(H^+)/c°]·[c(Ac^-)/c°]　　　(3-7)' },
  ];
  const r = docGenerate(blocks);
  const hits = _internal.hitBoxes(r.strokes);
  const off = (b) => r.edit.lines.find((x) => x.b === b).c;

  // 同一个「实」字：标题要比正文明显大，且标题顶格（去掉原来的全角缩进）
  const headHit = hits.find((h) => h.c === 2);
  const bodyHit = hits.find((h) => h.c === off(1) + 2);
  assert.ok(headHit && bodyHit, '标题和正文的「实」字都应有命中框');
  assert.ok(headHit.h > bodyHit.h * 1.08,
    `标题字号应明显大于正文（标题 ${headHit.h.toFixed(2)} / 正文 ${bodyHit.h.toFixed(2)}）`);
  assert.ok(hits.find((h) => h.c === 0).x < 15, '标题应顶格排，不能保留原稿的大段缩进');

  // 引导句「以第Ⅰ组为例：」要缩进两个字
  const guideHits = hits.filter((h) => h.c >= off(2) && h.c < off(3));
  const guideMinX = Math.min(...guideHits.map((h) => h.x));
  assert.ok(guideMinX > 21 && guideMinX < 40, `引导句应缩进 2 字（起始 x=${guideMinX.toFixed(1)}mm）`);

  // 带式号的公式：公式居中，式号贴右边界
  const formulaHits = hits.filter((h) => h.c >= off(3)).sort((a, b) => a.x - b.x);
  let gapAt = -1;
  let gapW = 0;
  for (let i = 1; i < formulaHits.length; i++) {
    const g = formulaHits[i].x - (formulaHits[i - 1].x + formulaHits[i - 1].w);
    if (g > gapW) { gapW = g; gapAt = i; }
  }
  assert.ok(gapW > 12 && gapAt > 0, '公式和式号之间应有明显留白');
  const left = formulaHits.slice(0, gapAt);
  const right = formulaHits.slice(gapAt);
  const fMin = Math.min(...left.map((h) => h.x));
  const fMax = Math.max(...left.map((h) => h.x + h.w));
  const fCenter = (fMin + fMax) / 2;
  const numMax = Math.max(...right.map((h) => h.x + h.w));
  assert.ok(Math.abs(fCenter - 105) < 12, `公式应大致居中（中心 x=${fCenter.toFixed(1)}mm）`);
  assert.ok(numMax > 180, `式号应靠右对齐（右端 x=${numMax.toFixed(1)}mm）`);
});

test('长公式自动在运算符前折成两行并分别居中，页底不会被截成半行', () => {
  const lp = createLayoutParams({ hw, getConfig: () => ({ style: { profile: 'neat' }, machine: {} }), sanitizeStyle });
  const lSt = lp.buildStyle(BASE);
  const lOpt = lp.buildOpt(BASE);
  lp.applyStyleParams(lSt, lOpt);
  if (latin) lOpt.latinFont = latin;

  const longLine = 'K°(HAc) = c(H^+)^2 / (c_1 - c(H^+)) = (6.31×10^-4)^2 / (0.02065 - 6.31×10^-4) = 1.99×10^-5';
  const fmt = LB.formatDocText(hw, longLine, [font], lSt, lOpt, lOpt.width, { handIndent: false });
  const lines = fmt.split('\n');
  assert.equal(lines.length, 2, '超宽公式应拆成两行');
  assert.ok(lines[0].trim().endsWith(')^2'), '第一行应在运算符前断开');
  assert.ok(lines[1].trim().startsWith('/ (0.02065'), '第二行应从除号继续');
  assert.ok(lines[0].startsWith('\u3000') && lines[1].startsWith('\u3000'), '两行都应带居中留白');

  // 整段文档里这两行都应居中，而不是第二行顶到最左边
  const r = docGenerate([{ type: 'text', text: longLine }]);
  const hits = _internal.hitBoxes(r.strokes);
  const arr = Array.from(fmt);
  const nl = arr.indexOf('\n');
  const line1 = hits.filter((h) => h.c >= 0 && h.c < nl);
  const line2 = hits.filter((h) => h.c > nl && h.c < arr.length);
  for (const [name, group] of [['第一行', line1], ['第二行', line2]]) {
    assert.ok(group.length, `${name}应有笔画`);
    const minX = Math.min(...group.map((h) => h.x));
    const maxX = Math.max(...group.map((h) => h.x + h.w));
    const center = (minX + maxX) / 2;
    assert.ok(minX > 40, `${name}不能顶格（左端 ${minX.toFixed(1)}mm）`);
    assert.ok(Math.abs(center - 105) < 15, `${name}应居中（中心 ${center.toFixed(1)}mm）`);
  }

  // 页底分块时不能把行尾的 )^2 切到下一行行首（候选文本不能按字数硬切在一行中间）
  const closeAt = arr.findIndex((c, i) => c === ')' && arr[i + 1] === '^' && arr[i + 2] === '2');
  assert.ok(closeAt > 0, '应找到行尾的 )^2');
  const rb = LB.composeTextBlock(hw, lines[0], [font], lSt, lOpt, { page: 0, y: 273 }, 'cap-cut');
  const tail = rb.strokes.filter((s) => Number(s.charId) === closeAt || Number(s.charId) === closeAt + 2);
  assert.ok(tail.length, '行尾应有笔画');
  assert.ok(Math.min(...tail.flatMap((s) => s.pts.map((p) => p[0]))) > 40,
    '行尾的 ) 和 ^2 不能被截成下一行行首');
});

test('分页孤行保护：页尾的短句不会单独掉到下一页开头', () => {
  const lp = createLayoutParams({ hw, getConfig: () => ({ style: { profile: 'neat' }, machine: {} }), sanitizeStyle });
  const lSt = lp.buildStyle(BASE);
  const lOpt = lp.buildOpt(BASE);
  lp.applyStyleParams(lSt, lOpt);
  if (latin) lOpt.latinFont = latin;

  const text = '　　第一行测试文字测试文字测试文字\n　　第二行测试文字测试文字测试文字\n表 3-4。';
  const r = LB.composeTextBlock(hw, text, [font], lSt, lOpt, { page: 0, y: 258 }, 'orphan');
  const idsByPage = new Map();
  for (const s of r.strokes) {
    const pg = s.page || 0;
    if (!idsByPage.has(pg)) idsByPage.set(pg, new Set());
    idsByPage.get(pg).add(Number(s.charId));
  }
  const p0 = idsByPage.get(0) || new Set();
  const p1 = idsByPage.get(1) || new Set();
  assert.ok(p0.has(2) && p0.has(16) && !p0.has(20), '第一页只应保留第一行');
  assert.ok(p1.has(20) && p1.has(38) && p1.has(41), '第二页应同时有上一行和短句，短句不能孤行');
});

test('断行保护：pH = 6.86 与 (3-9) 都不会被拆成两半', () => {
  const { strokes } = charBoxes('一二三四五六七八九十 pH = 6.86', { ...OPT, width: 80 });
  const byId = new Map();
  for (const s of strokes) {
    const id = Number(s.charId);
    if (!Number.isFinite(id)) continue;
    if (!byId.has(id)) byId.set(id, []);
    for (const p of s.pts) byId.get(id).push(p[1]);
  }
  const means = [11, 12, 14, 16, 17, 18].map((id) => {
    const ys = byId.get(id);
    assert.ok(ys && ys.length, `pH = 6.86 的字符 ${id} 应有笔画`);
    return ys.reduce((a, b) => a + b, 0) / ys.length;
  });
  assert.ok(Math.max(...means) - Math.min(...means) < 4,
    'pH = 6.86 应完整地在同一行');

  const second = charBoxes('一二三四五六七八九十式 (3-9)', { ...OPT, width: 75 });
  const byId2 = new Map();
  for (const s of second.strokes) {
    const id = Number(s.charId);
    if (!Number.isFinite(id)) continue;
    if (!byId2.has(id)) byId2.set(id, []);
    for (const p of s.pts) byId2.get(id).push(p[1]);
  }
  const means2 = [12, 13, 14, 15, 16].map((id) => {
    const ys = byId2.get(id);
    assert.ok(ys && ys.length, `(3-9) 的字符 ${id} 应有笔画`);
    return ys.reduce((a, b) => a + b, 0) / ys.length;
  });
  assert.ok(Math.max(...means2) - Math.min(...means2) < 4,
    '(3-9) 应完整地在同一行，不能拆成 (3- 和 9)');
});

test('整行公式：]^2 的单字符指数排成上标，脱字符不再画在纸上', () => {
  const text = 'K°(HAc) = [c(H^+)/c°]^2 / [(c - c(H^+))/c°]';
  const { map } = charBoxes(text);
  const chars = Array.from(text);
  const caret = chars.indexOf('^', chars.indexOf(']'));
  assert.ok(caret > 0, '应找到 ] 后的 ^');
  assert.ok(!map.has(caret), ']^2 的 ^ 不应作为普通字符画出来');
  const two = map.get(caret + 1);
  const k = map.get(0);
  assert.ok(two && k, '上标 2 和 K 都应有笔画');
  assert.ok(two.maxY - two.minY < (k.maxY - k.minY) * 0.8, '2 应缩小成上标');
  assert.ok(two.maxY < k.maxY - 1.0, '2 应抬到基线上方');
});

test('长上标 10^-4.6815 的数字依次排开，不再叠成墨团', () => {
  const text = 'K°(HAc)平均 = 10^(-4.6815) = 2.08×10^-5';
  const { map } = charBoxes(text);
  const chars = Array.from(text);
  const start = text.indexOf('-4.6815');
  const ids = [0, 1, 2, 3, 4, 5, 6].map((k) => start + k); // - 4 . 6 8 1 5
  let prev = null;
  for (const id of ids) {
    const b = map.get(id);
    assert.ok(b, `指数第 ${id} 个字符应有笔画`);
    if (prev) {
      assert.ok(b.minX >= prev.maxX - 0.15,
        `相邻上标字符不能重叠（${chars[prev.id] || ''} 右 ${prev.maxX.toFixed(2)}，下一个左 ${b.minX.toFixed(2)}）`);
    }
    prev = { ...b, id };
  }
  const baseId = chars.lastIndexOf('1', start); // 底数 10 的 1
  const base = map.get(baseId);
  assert.ok(base, '底数 10 应有笔画');
  assert.ok(base.maxY - base.minY > (map.get(start + 1).maxY - map.get(start + 1).minY) * 1.3,
    '指数应明显小于底数');
});

test('表格小字号（3mm）下 0.90、25.00 的小数点仍然可见', () => {
  const small = { ...st, size: 3 };
  const r = hw.compose('0.90 25.00', [font], small, OPT);
  const map = new Map();
  for (const s of r.strokes) {
    const id = Number(s.charId);
    if (!Number.isFinite(id)) continue;
    let g = map.get(id);
    if (!g) { g = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }; map.set(id, g); }
    for (const p of s.pts) {
      g.minX = Math.min(g.minX, p[0]); g.maxX = Math.max(g.maxX, p[0]);
      g.minY = Math.min(g.minY, p[1]); g.maxY = Math.max(g.maxY, p[1]);
    }
  }
  const INK = 0.36; // 预览/纸面墨线宽：落到纸上的圆点直径 = 笔画路径直径 + 墨线宽
  for (const id of [1, 7]) {
    const b = map.get(id);
    assert.ok(b, `小数点 ${id} 应有笔画`);
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    assert.ok(w >= 0.20 && h >= 0.20, `小字号小数点不能缩没（路径 ${w.toFixed(2)}×${h.toFixed(2)}mm）`);
    assert.ok(w + INK >= 0.52 && h + INK >= 0.52,
      `小字号小数点带墨线后仍应清晰（墨点 ${(w + INK).toFixed(2)}×${(h + INK).toFixed(2)}mm）`);
  }
});

test('小数点与相邻数字留有空隙：小字号 25.70 不会被 7 的起笔压住读成 2570', () => {
  const small = { ...st, size: 3 };
  const r = hw.compose('25.70', [font], small, OPT);
  const map = new Map();
  for (const s of r.strokes) {
    const id = Number(s.charId);
    if (!Number.isFinite(id)) continue;
    let g = map.get(id);
    if (!g) { g = { minX: Infinity, maxX: -Infinity }; map.set(id, g); }
    for (const p of s.pts) {
      g.minX = Math.min(g.minX, p[0]); g.maxX = Math.max(g.maxX, p[0]);
    }
  }
  const five = map.get(1);
  const dot = map.get(2);
  const seven = map.get(3);
  assert.ok(five && dot && seven, '25.70 的每个字符都应有笔画');
  assert.ok(dot.minX - five.maxX >= 0.34,
    `小数点与 5 的路径间隙太小（${(dot.minX - five.maxX).toFixed(2)}mm）`);
  assert.ok(seven.minX - dot.maxX >= 0.36,
    `小数点与 7 的路径间隙太小（${(seven.minX - dot.maxX).toFixed(2)}mm）`);
});

test('圆点粗细：正文/公式的小数点与间隔点直径约 0.8mm，不会比笔画粗一倍', () => {
  const INK = 0.36;
  const cases = [
    ['4.6815', 1, '公式小数点'],
    ['25.00', 2, '正文小数点'],
    ['mol·L⁻¹', 3, '间隔点'],
    ['10^(−3.20)', 6, '指数小数点'],
  ];
  for (const [text, id, name] of cases) {
    const b = charBoxes(text).map.get(id);
    assert.ok(b, `${text} 的第 ${id} 个字符应有点笔画`);
    const dia = Math.max(b.maxX - b.minX, b.maxY - b.minY) + INK;
    assert.ok(dia >= 0.60, `${name}不能小到看不见（墨点直径 ${dia.toFixed(2)}mm）`);
    assert.ok(dia <= 0.95, `${name}太粗（墨点直径 ${dia.toFixed(2)}mm，应约 0.8mm）`);
  }
});

test('度数/标准态符号 ° 画成空心小圆圈，K°、c° 不会变成实心点', () => {
  const INK = 0.36;
  const { map } = charBoxes('K°(HAc) = [c(H+)/c°]^2');
  for (const id of [1, 18]) {
    const b = map.get(id);
    assert.ok(b, `第 ${id} 个字符 ° 应有圆圈笔画`);
    const dia = Math.min(b.maxX - b.minX, b.maxY - b.minY);
    assert.ok(dia + INK >= 1.25, `° 外径太小（${(dia + INK).toFixed(2)}mm）`);
    assert.ok(dia - INK >= 0.55, `° 内孔被墨线糊死，看起来像实心点（内径 ${(dia - INK).toFixed(2)}mm）`);
  }
});

test('标准态符号 ⊖：公式和正文都画成空心圆圈内加一横，内孔留白清晰（⦵ 同样归一）', () => {
  const INK = 0.36;
  const cases = [
    ['K⊖(HAc) = [c(H+)/c⊖]^2', [1, 18]], // 公式路径
    ['K⊖(HAc)', [1]],                      // 正文路径
    ['K⦵(HAc)', [1]],                      // U+29B5 归一到 ⊖
  ];
  for (const [text, ids] of cases) {
    const { strokes } = charBoxes(text);
    for (const id of ids) {
      const parts = strokes
        .filter((s) => Number(s.charId) === id)
        .map((s) => {
          const xs = s.pts.map((p) => p[0]);
          const ys = s.pts.map((p) => p[1]);
          return { n: s.pts.length, minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
        });
      assert.equal(parts.length, 2, `${text} 的 ⊖ 应由圆圈和横线两笔组成`);
      const ring = parts.find((p) => p.n > 8);
      const bar = parts.find((p) => p !== ring);
      assert.ok(ring && bar, '圆圈和横线都要有');
      const dia = ring.maxX - ring.minX;
      const rr = dia / 2;
      assert.ok(Math.abs((ring.maxY - ring.minY) - dia) <= 0.12, '圆圈要接近正圆');
      const barY = (bar.minY + bar.maxY) / 2;
      const ringCy = (ring.minY + ring.maxY) / 2;
      assert.ok(Math.abs(barY - ringCy) <= 0.06, '横线要在圆心高度');
      assert.ok(bar.maxX - bar.minX >= dia * 0.75, '横线要够长（⊖ 的横）');
      assert.ok(bar.maxY - bar.minY <= 0.10, '横线要是水平的一横');
      // 墨线宽 0.36mm：外径要够大，横线上下仍露出可见白缝，不能糊成实心点
      assert.ok(dia + INK >= 1.75, `${text} 的 ⊖ 外径太小（${(dia + INK).toFixed(2)}mm）`);
      assert.ok(rr - INK >= 0.30, `${text} 的 ⊖ 横线上下白缝被糊死（${(rr - INK).toFixed(2)}mm）`);
    }
  }
});

test('下标 i（Δi）：圆点与竖干之间留有空隙，不会糊成逗号或分号', () => {
  const { strokes } = charBoxes('Δi = 1');
  const parts = strokes
    .filter((s) => Number(s.charId) === 1)
    .map((s) => {
      const ys = s.pts.map((p) => p[1]);
      return { n: s.pts.length, top: Math.min(...ys), bottom: Math.max(...ys) };
    });
  assert.equal(parts.length, 2, '下标 i 应由竖干和圆点两笔组成');
  const stem = parts.find((p) => p.n <= 3);
  const dot = parts.find((p) => p !== stem);
  assert.ok(stem && dot, '竖干和圆点都要有');
  const gap = stem.top - dot.bottom;
  assert.ok(gap >= 0.62, `圆点与竖干之间的路径空隙太小（${gap.toFixed(2)}mm，减去墨线宽后几乎粘住）`);
  assert.ok(dot.bottom - dot.top >= 0.18, '圆点不能缩成一个点');
});

test('α 手绘为标准希腊字母：圆肚 + 右上方起笔的长竖穿出基线并向右上勾尾（不会写成拉丁 a）', () => {
  const { map, strokes } = charBoxes('α = c');
  const alpha = map.get(0);
  const c = map.get(4);
  assert.ok(alpha && c, 'α 和参照字母 c 都要有笔画');
  assert.ok(alpha.maxX - alpha.minX >= 3.4, `α 应足够舒展（宽 ${(alpha.maxX - alpha.minX).toFixed(2)}mm）`);
  assert.ok(alpha.maxY > c.maxY + 0.45,
    `α 的尾巴应伸到基线下方（α 底 ${alpha.maxY.toFixed(2)}，c 底 ${c.maxY.toFixed(2)}）`);
  // 两笔：圆肚 + 右侧长竖。长竖从圆肚顶部高度（右上方）起笔，沿圆肚右缘下行穿出基线，
  // 末端向右上勾起——这是 α 区别于拉丁 a（尾巴从圆肚右下角接出）的关键
  const parts = strokes.filter((s) => Number(s.charId) === 0).map((s) => {
    const xs = s.pts.map((p) => p[0]);
    const ys = s.pts.map((p) => p[1]);
    let lowIdx = 0;
    for (let k = 1; k < ys.length; k++) if (ys[k] > ys[lowIdx]) lowIdx = k;
    return {
      n: s.pts.length,
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
      lowX: xs[lowIdx],
      lowY: ys[lowIdx],
      lastX: xs[xs.length - 1],
      lastY: ys[ys.length - 1],
    };
  });
  assert.equal(parts.length, 2, 'α 应由圆肚和右侧长竖两笔组成');
  parts.sort((a, b) => b.maxY - a.maxY);
  const stem = parts[0];
  const loop = parts[1];
  assert.ok(stem.minY <= loop.minY + 0.3,
    `长竖要从圆肚顶部高度起笔，不能只从右下角接出（长竖顶 ${stem.minY.toFixed(2)}，圆肚顶 ${loop.minY.toFixed(2)}）`);
  assert.ok(stem.maxY >= loop.maxY + 0.5, '长竖要穿出圆肚底部并伸到基线下方');
  assert.ok(stem.lastX - stem.lowX >= 0.4, '尾巴最低点之后要向右勾出');
  assert.ok(stem.lastY <= stem.lowY - 0.35, '尾巴末端要向上勾起');
});

test('可逆箭头 ⇌：上右下左两支鱼叉箭头（单侧倒钩），不是两支满箭头', () => {
  const text = 'HAc(aq) ⇌ H+(aq)';
  const revId = Array.from(text).indexOf('⇌');
  const { strokes } = charBoxes('HAc(aq) ⇌ H+(aq)');
  const arrow = strokes.filter((s) => Number(s.charId) === revId);
  assert.ok(arrow.length >= 4, '⇌ 应有上下两支箭头');
  const spanX = (s) => Math.max(...s.pts.map((p) => p[0])) - Math.min(...s.pts.map((p) => p[0]));
  const rods = arrow.slice().sort((a, b) => spanX(b) - spanX(a)).slice(0, 2);
  const barbs = arrow.filter((s) => !rods.includes(s));
  assert.equal(barbs.length, 2, '每支箭头只应有单侧的一条倒钩（鱼叉形），不能再补成两臂满箭头');
  const yOf = (s) => s.pts.reduce((sum, p) => sum + p[1], 0) / s.pts.length;
  const topRod = yOf(rods[0]) < yOf(rods[1]) ? rods[0] : rods[1];
  const botRod = rods.find((r) => r !== topRod);
  const topBarb = barbs.find((b) => yOf(b) < yOf(botRod));
  const botBarb = barbs.find((b) => b !== topBarb);
  assert.ok(topBarb && botBarb, '上、下各要有一条倒钩');
  assert.ok(Math.max(...topBarb.pts.map((p) => p[1])) <= yOf(topRod) + 0.12,
    '上半支鱼叉的倒钩只能朝上（在杆外侧）');
  assert.ok(Math.min(...botBarb.pts.map((p) => p[1])) >= yOf(botRod) - 0.12,
    '下半支鱼叉的倒钩只能朝下（在杆外侧）');
  const tipRight = Math.max(...topRod.pts.map((p) => p[0]));
  assert.ok(Math.max(...topBarb.pts.map((p) => p[0])) >= tipRight - 0.25, '上半支箭头尖在右端');
  const tipLeft = Math.min(...botRod.pts.map((p) => p[0]));
  assert.ok(Math.min(...botBarb.pts.map((p) => p[0])) <= tipLeft + 0.25, '下半支箭头尖在左端');
});

test('行首禁则：逗号、句号在任何版心宽度下都不落到下一行行首', () => {
  for (let w = 36; w <= 70; w += 2) {
    const { map } = charBoxes('一二三四五六七八九十，丁戊。', { ...OPT, width: w });
    // 标点本来就在字格下方：同行时标点顶边 ≈ 前一个字的底边附近；换行后会低一整行（10mm 以上）
    const back = (id) => { const b = map.get(id); return b ? [b.minY, b.maxY] : [NaN, NaN]; };
    const gapAfter = (punctId, prevId) => back(punctId)[0] - back(prevId)[1];
    assert.ok(gapAfter(10, 9) < 3.5,
      `版心 ${w}mm 时逗号被挤到下一行行首（标点比前字低 ${gapAfter(10, 9).toFixed(1)}mm）`);
    assert.ok(gapAfter(13, 12) < 3.5,
      `版心 ${w}mm 时句号被挤到下一行行首（标点比前字低 ${gapAfter(13, 12).toFixed(1)}mm）`);
  }
});

test('数字不拆行：4.7570 在任何宽度下都完整地留在同一行', () => {
  for (let w = 36; w <= 80; w += 2) {
    const { map } = charBoxes('一二三四五六七八九十 4.7570', { ...OPT, width: w });
    const ys = [11, 12, 13, 14, 15].map((id) => {
      const b = map.get(id);
      return b ? (b.minY + b.maxY) / 2 : NaN;
    });
    const span = Math.max(...ys) - Math.min(...ys);
    assert.ok(span < 2, `版心 ${w}mm 时 4.7570 被拆成两行（y 极差 ${span.toFixed(1)}mm）`);
  }
});

test('公式组：续行按等号对齐成组，组位置随 seed 轻微错落', () => {
  const lp = createLayoutParams({ hw, getConfig: () => ({ style: { profile: 'neat' }, machine: {} }), sanitizeStyle });
  const lSt = lp.buildStyle(BASE);
  const lOpt = lp.buildOpt(BASE);
  lp.applyStyleParams(lSt, lOpt);
  if (latin) lOpt.latinFont = latin;
  const group = 'pK°(HAc)平均 = ΣpK°(HAc)实验 / n　　(3-10)\nΔi = pK°(HAc)平均 - pK°(HAc)实验\ns = √[ΣΔi^2 / (n - 1)]　　(3-11)';
  const leadEm = (l) => Array.from(l.match(/^[\s\u3000]*/)[0])
    .reduce((a, c) => a + (c === '\u3000' ? 1 : 0.45), 0);
  const fmt = LB.formatDocText(hw, group, [font], lSt, lOpt, lOpt.width, { handIndent: false, seed: 'seedA|doc|0' });
  const lines = fmt.split('\n');
  assert.equal(lines.length, 3, '三行公式应保持三行');
  // 后两行是续算行：缩进到主公式等号处，而不是各自独立居中
  assert.ok(leadEm(lines[1]) > leadEm(lines[0]) + 2.5,
    `Δi 续行应与主公式等号对齐（主 ${leadEm(lines[0]).toFixed(2)}em，续 ${leadEm(lines[1]).toFixed(2)}em）`);
  assert.ok(leadEm(lines[2]) > leadEm(lines[0]) + 2.0,
    `s 续行应与主公式等号对齐（主 ${leadEm(lines[0]).toFixed(2)}em，续 ${leadEm(lines[2]).toFixed(2)}em）`);
  assert.ok(Math.abs(leadEm(lines[1]) - leadEm(lines[2])) < 1.6,
    '两条续行的起点应大致在同一列');
  // 轻微错落：不同 seed 下整组水平位置有变化
  const leads = ['a', 'b', 'c', 'd', 'e'].map((s) => leadEm(LB.formatDocText(
    hw, group, [font], lSt, lOpt, lOpt.width, { handIndent: false, seed: s + '|doc|0' }).split('\n')[0]));
  assert.ok(new Set(leads.map((v) => v.toFixed(2))).size > 1, '不同 seed 的公式组位置应略有不同');
});
