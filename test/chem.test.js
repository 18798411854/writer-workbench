'use strict';
/*
  化学式排版回归：文档模式与文字模式都要把 S2O82- 写成 S₂O₈²⁻ 的样子，
  括号基团、方括号指数也不能掉成普通字符。
*/
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-chem-test-'));

const test = require('node:test');
const assert = require('node:assert');
const hw = require('../vendor/hwgen');
const { convertText } = require('../lib/machine-format');
const { _internal } = require('../server');

const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const font = hw.loadFont(FONT);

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
};

// 按 charId 汇总每个字的墨迹边界
function charBoxes(text, autoFormula) {
  const opt = autoFormula === false ? { ...OPT, autoFormula: false } : OPT;
  const r = hw.compose(text, [font], st, opt);
  const map = new Map();
  for (const s of r.strokes) {
    const id = Number(s.charId);
    if (!Number.isFinite(id) || !s.pts || !s.pts.length) continue;
    let g = map.get(id);
    if (!g) { g = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }; map.set(id, g); }
    for (const p of s.pts) {
      if (p[0] < g.minX) g.minX = p[0];
      if (p[0] > g.maxX) g.maxX = p[0];
      if (p[1] < g.minY) g.minY = p[1];
      if (p[1] > g.maxY) g.maxY = p[1];
    }
  }
  return map;
}

test('化学式里的下标数字落在基线下', () => {
  const text = 'S2O82-';
  const box = charBoxes(text);
  const s = box.get(0); // S
  const two = box.get(1); // S2 的 2
  assert.ok(s && two, '字母和下标都要有笔画');
  assert.ok(two.minY > s.minY + 1.2, `下标要明显低于基线（S 顶 ${s.minY.toFixed(1)}，2 顶 ${two.minY.toFixed(1)}）`);
  assert.ok(two.maxY > s.maxY, '下标底边应低于字母底边');
});

test('化学式里的电荷排成上标', () => {
  const text = 'S2O82-';
  const box = charBoxes(text);
  const s = box.get(0);
  const chargeNum = box.get(4); // 电荷数 2
  const chargeSign = box.get(5); // 电荷负号
  assert.ok(chargeNum && chargeSign, '电荷数和负号都要写出来');
  assert.ok(chargeNum.maxY < s.maxY - 1.0, `电荷数应在字母上半部（S 底 ${s.maxY.toFixed(1)}，电荷底 ${chargeNum.maxY.toFixed(1)}）`);
  assert.ok(chargeSign.maxY < s.maxY - 1.0, '电荷负号也应抬到上标位置');
});

test('括号基团后面的数字是下标', () => {
  const text = '(NH4)2S2O8';
  const box = charBoxes(text);
  const n = box.get(1);
  const afterParen = box.get(5); // (NH4) 后面的 2
  assert.ok(n && afterParen, '括号内和括号后的数字都要写出来');
  assert.ok(afterParen.minY > n.minY + 1.2, '括号后的 2 应排成下标，而不是与字母同高');
});

test('方括号后的 ^m 排成上标且不画出 ^', () => {
  const text = 'k[c(S2O82-)]^m';
  const box = charBoxes(text);
  const k = box.get(0);
  const m = box.get(13);
  assert.ok(k && m, '指数 m 要写出来');
  assert.ok(!box.has(12), '^ 只作为标记，不能真的写出来');
  assert.ok(m.maxY < k.maxY - 1.2, `m 应抬到上标位置（k 底 ${k.maxY.toFixed(1)}，m 底 ${m.maxY.toFixed(1)}）`);
});

test('Word 下标字母排成角标（K_a）', () => {
  const text = 'K_a^θ';
  const box = charBoxes(text);
  const k = box.get(0);
  const a = box.get(2);
  const theta = box.get(4);
  assert.ok(k && a && theta, 'K、a、θ 都要有笔画');
  assert.ok(!box.has(1) && !box.has(3), '_ 和 ^ 只是标记，不能写出来');
  assert.ok(a.minY > k.minY + 1.2, `a 应压到基线下（K 顶 ${k.minY.toFixed(1)}，a 顶 ${a.minY.toFixed(1)}）`);
  assert.ok(theta.maxY < k.maxY - 1.0, `θ 应抬到上标位置（K 底 ${k.maxY.toFixed(1)}，θ 底 ${theta.maxY.toFixed(1)}）`);
});

test('负指数里的字母整体抬成上标', () => {
  const text = '10^-pH';
  const box = charBoxes(text);
  const one = box.get(0);
  const p = box.get(4);
  const h = box.get(5);
  assert.ok(one && p && h, '10、p、H 都要有笔画');
  assert.ok(p.maxY < one.maxY - 1.0 && h.maxY < one.maxY - 1.0, 'pH 都要在上标位置，不能掉回基线');
});

test('希腊字母 α 有手绘字形，不会漏字', () => {
  const box = charBoxes('α = 3');
  const alpha = box.get(0);
  assert.ok(alpha, 'α 必须写出来');
  assert.ok(alpha.maxY - alpha.minY > 1.5, 'α 的字形高度应正常');
});

test('关闭公式识别后电荷不再变小抬升', () => {
  const text = 'S2O82-';
  const on = charBoxes(text);
  const off = charBoxes(text, false);
  const onCharge = on.get(4);
  const offCharge = off.get(4);
  assert.ok(onCharge && offCharge);
  assert.ok(offCharge.maxY > onCharge.maxY + 1.0, '关掉公式后数字应与字母同底');
});

test('全角括号的化学式整理成半角', () => {
  const r = convertText('（NH4）2S2O8', { flattenMath: true });
  assert.strictEqual(r.text, '(NH4)2S2O8');
  assert.ok(r.report.items.some((it) => it.label === '公式括号'));
});

test('文档模式默认也会排化学式', () => {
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
  const blocks = [{ type: 'text', text: '浓度S2O82-随时间变化' }];
  const sha = (r) => crypto.createHash('sha256').update(JSON.stringify(r.strokes)).digest('hex');
  const on = _internal.generate({ ...BASE, layoutMode: 'doc', blocks });
  const off = _internal.generate({ ...BASE, layoutMode: 'doc', blocks, autoFormula: false });
  assert.notStrictEqual(sha(on), sha(off), '文档模式应默认启用化学式排版');
});

/*
  科学计数法：正文里写成 1.54×10-3、3.71×10 -5 时，指数要补成上标。
  补出来的 ^ 只是标记，charId 仍按原文计数：
  1.54×10-3 里下标 6 是 10 的 0，7 是负号，8 是指数，且不能多出第 9 个字。
*/
test('科学计数法裸写的指数排成上标', () => {
  const box = charBoxes('1.54×10-3');
  const zero = box.get(6);
  const sign = box.get(7);
  const exp = box.get(8);
  assert.ok(zero && sign && exp, '10、负号、指数都要写出来');
  assert.ok(!box.has(9), '补出来的 ^ 只是标记，不能多写一个字');
  assert.ok(exp.maxY < zero.maxY - 1.0, `指数应抬到上标位置（0 底 ${zero.maxY.toFixed(1)}，3 底 ${exp.maxY.toFixed(1)}）`);
  assert.ok(sign.maxY < zero.maxY - 1.0, '指数负号也应抬到上标位置');
});

test('指数与 10 之间有空格时同样排成上标', () => {
  const box = charBoxes('3.71×10 -5');
  const zero = box.get(6);
  const exp = box.get(9);
  assert.ok(zero && exp, '10 和指数都要写出来');
  assert.ok(!box.has(10), '补出来的 ^ 不能写出来');
  assert.ok(exp.maxY < zero.maxY - 1.0, '带空格的写法也要把指数抬到上标位置');
});

test('关闭公式识别后不补 ^，指数留在基线', () => {
  const box = charBoxes('1.54×10-3', false);
  const zero = box.get(6);
  const exp = box.get(8);
  assert.ok(zero && exp, '10 和指数都要写出来');
  assert.ok(!box.has(9), '关掉公式识别时不能多写一个 ^');
  assert.ok(exp.maxY > zero.maxY - 1.0, '关掉公式识别后指数应与数字同底');
});

test('指数后紧跟单位时补空格：指数抬起、单位留在基线', () => {
  const box = charBoxes('2×10-3mol');
  const zero = box.get(3);
  const exp = box.get(5);
  const unit = box.get(6); // m
  assert.ok(zero && exp && unit, '10、指数、单位都要写出来');
  assert.ok(!box.has(9), '补出来的 ^ 和空格不能多写一个字');
  assert.ok(exp.maxY < zero.maxY - 1.0, '指数要抬到上标位置');
  assert.ok(unit.maxY > zero.maxY - 1.0, '单位 mol 要留在基线，不能被一起抬成上标');
});

test('没有乘号的区间数字不能当成指数', () => {
  assert.ok(!charBoxes('取10-20 mL').has(9), '10-20 这类区间数字保持原样');
});

test('小数指数 10^-3.20 整体排成上标', () => {
  // c(H^+) = 10^-3.20：^ 后第 3 位起分别是 3、.、2、0
  const box = charBoxes('c(H^+) = 10^-3.20');
  const zero = box.get(10); // 10 的 0
  const three = box.get(13);
  const dot = box.get(14);
  const two = box.get(15);
  const last = box.get(16);
  assert.ok(zero && three && dot && two && last, '.20 都要写出来');
  assert.ok(three.maxY < zero.maxY - 1.0, '指数首位的 3 抬到上标位置');
  assert.ok(two.maxY < zero.maxY - 1.0, `小数点后的 2 也要抬着（0 底 ${zero.maxY.toFixed(1)}，2 底 ${two.maxY.toFixed(1)}）`);
  assert.ok(last.maxY < zero.maxY - 1.0, '小数点后的 0 也要抬着');
  assert.ok(dot.maxY < zero.maxY - 1.0, '指数里的小数点也画在上标高度');
});

test('根号顶横盖住圆括号里的整个被开方数', () => {
  // s = √(0.003748/3)：原来按 0.40em/字估算，顶横只盖到 (0.0
  const box = charBoxes('s = √(0.003748/3)');
  const root = box.get(4);
  const lastDigit = box.get(15);
  assert.ok(root && lastDigit, '根号和被开方数都要写出来');
  assert.ok(root.maxX > lastDigit.maxX, `顶横要盖过最后一个 3（顶横右端 ${root.maxX.toFixed(1)}，3 右端 ${lastDigit.maxX.toFixed(1)}）`);
});

test('根号顶横盖住方括号里的求和式，外层方括号不画出来', () => {
  // s = √[∑Δi^2 / (n - 1)]：√ 后是方括号，顶横罩住整段；外层方括号只用于分组，不再和顶横叠在一起
  const box = charBoxes('s = √[∑Δi^2 / (n - 1)]');
  const root = box.get(4);
  const lastIn = box.get(19);
  const sup2 = box.get(10);
  assert.ok(root && lastIn && sup2, '根号、被开方数末位和平方上标都要写出来');
  assert.ok(!box.get(5) && !box.get(21), '根号外层方括号不应画出来，顶横已罩住整段');
  assert.ok(root.maxX > lastIn.maxX, `顶横要盖过被开方数末位（顶横右端 ${root.maxX.toFixed(1)}，1 右端 ${lastIn.maxX.toFixed(1)}）`);
  // 顶横要在平方上标上方，不能穿过 2
  const r = hw.compose('s = √[∑Δi^2 / (n - 1)]', [font], st, OPT);
  const rootPts = r.strokes.filter((s) => Number(s.charId) === 4).flatMap((s) => s.pts);
  const rightMost = Math.max(...rootPts.map((p) => p[0]));
  const barTop = Math.min(...rootPts.filter((p) => p[0] > rightMost - 0.5).map((p) => p[1]));
  assert.ok(barTop < sup2.minY - 0.1, `顶横要高于平方上标（横 y=${barTop.toFixed(2)}，2 顶 ${sup2.minY.toFixed(2)}）`);
});
