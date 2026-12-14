'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hw = require('../vendor/hwgen');

const SNAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'layout.snapshot.json'), 'utf8'));
const FONT_FILE = path.join(__dirname, '..', 'fonts', SNAP.font);

const font = hw.loadFont(FONT_FILE);

const st = hw.resolveStyle('neat');
st.size = SNAP.size;
st.lineSpacing = SNAP.lineSpacing;

const opt = {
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
  seed: SNAP.seed,
  flipY: false,
  mirrorX: false,
  mirrorY: false,
  chem: false,
  autoFormula: true,
  origin: [0, 0],
};

function compose() {
  return hw.compose(SNAP.text, [font], st, opt);
}

function sha(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

test('固定参数下排版结果与快照一致', () => {
  const r = compose();
  assert.strictEqual(r.strokes.length, SNAP.strokes, '笔画数应与快照一致');
  assert.strictEqual(sha(r.strokes), SNAP.sha256, '笔画几何应与快照一致');
});

test('同一 seed 重复排版完全一致', () => {
  assert.strictEqual(sha(compose().strokes), sha(compose().strokes));
});

test('示例文本无缺字', () => {
  const r = compose();
  assert.ok(r.missing instanceof Map);
  assert.strictEqual(r.missing.size, 0, '示例文本在标准字体里应全部有字形');
});

test('G-code 结构合法', () => {
  const r = compose();
  const g = hw.toGcode(r.strokes, opt, { title: 'test', size: '6.00', lineSpacing: '1.70' });
  assert.strictEqual(typeof g.gcode, 'string');
  assert.ok(g.pathLen > 0, '路径长度应大于 0');
  const lines = g.gcode.split('\n');
  assert.ok(lines[0].startsWith(';'), '应以注释行开头');
  assert.ok(lines.some((l) => l.trim() === 'G21'), '应包含单位设置 G21');
  assert.ok(lines.some((l) => l.trim() === 'G90'), '应包含绝对坐标 G90');
  assert.ok(lines.some((l) => /^G0/.test(l.trim())), '应包含快速移动 G0');
  assert.ok(lines.some((l) => /^G1/.test(l.trim())), '应包含描边 G1');
  assert.ok(!/undefined|NaN/.test(g.gcode), 'G-code 不应出现 undefined / NaN');
});

test('空文本不产生笔画', () => {
  const r = hw.compose('', [font], st, opt);
  assert.strictEqual(r.strokes.length, 0);
});
