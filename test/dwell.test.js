'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const test = require('node:test');
const assert = require('node:assert');
const hw = require('../vendor/hwgen');

const BASE = {
  penUp: 0,
  penDown: 4,
  zFeed: 10000,
  travel: 4000,
  width: 170,
  margin: 2,
  paperW: 210,
  paperH: 297,
  softLanding: true,
};

function stroke(pts, extra) {
  return Object.assign({ pts, z: 4, feed: 2000, page: 0 }, extra || {});
}

function gcode(strokes, extra) {
  const opt = Object.assign({}, BASE, extra || {});
  return hw.toGcode(strokes, opt, {}).gcode.split('\n').filter(Boolean);
}

test('默认不插 G4 停留，避免每笔停顿造成顿挫', () => {
  const lines = gcode([stroke([[20, 20], [30, 20]]), stroke([[40, 40], [50, 40]])]);
  const g4 = lines.filter((l) => l.startsWith('G4 '));
  assert.strictEqual(g4.length, 0);
});

test('显式开启停留时落笔后、抬笔后都插 G4', () => {
  const lines = gcode([stroke([[20, 20], [30, 20]])], { dwellDown: 0.08, dwellUp: 0.05 });
  const g4 = lines.filter((l) => l.startsWith('G4 '));
  assert.deepStrictEqual(g4, ['G4 P0.08', 'G4 P0.05']);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('G4 ')) {
      assert.match(lines[i - 1], /^G1 Z/, 'G4 必须紧跟 Z 动作之后');
    }
  }
});

test('停留时间可由排版参数覆盖', () => {
  const lines = gcode([stroke([[20, 20], [30, 20]])], { dwellDown: 0.12, dwellUp: 0.03 });
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('G4 ')), ['G4 P0.12', 'G4 P0.03']);
});

test('停留设为 0 时完全关闭', () => {
  const lines = gcode([stroke([[20, 20], [30, 20]])], { dwellDown: 0, dwellUp: 0 });
  assert.strictEqual(lines.filter((l) => l.startsWith('G4 ')).length, 0);
});

test('线稿图形显式开启停留时同样有落笔、抬笔停留', () => {
  const lines = gcode([stroke([[10, 10], [15, 15], [20, 10]], { figure: true, feed: 900 })], {
    dwellDown: 0.08,
    dwellUp: 0.05,
  });
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('G4 ')), ['G4 P0.08', 'G4 P0.05']);
});

test('G4 不改变 Z 与 XY 分离，空走不带 Z', () => {
  const lines = gcode(
    [stroke([[20, 20], [30, 20]]), stroke([[40, 40], [50, 40]])],
    { dwellDown: 0.08, dwellUp: 0.05 }
  );
  assert.ok(!lines.some((l) => /^G0\s+.*X.*Y.*Z/.test(l)), '空走不能与 Z 同时移动');
  const g4 = lines.filter((l) => l.startsWith('G4 '));
  assert.strictEqual(g4.length, 4, '两笔应各有一落一抬两次停留');
});

test('旧配置的默认停留 0.08/0.05 迁移为 0，生成 G-code 不再含 G4', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dwell-test-'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'data', 'config.json'),
    JSON.stringify({ machine: { dwellDown: 0.08, dwellUp: 0.05 } }),
    'utf8'
  );
  process.env.WB_DATA_DIR = tmp;
  const { grbl, _internal } = require('../server');
  assert.strictEqual(grbl.cfg.dwellDown, 0);
  assert.strictEqual(grbl.cfg.dwellUp, 0);
  const r = _internal.generate({
    fonts: [path.join(__dirname, '..', 'fonts', '标准字体.gfont')],
    text: '一二三',
    size: 6,
    lineSpacing: 1.7,
    paperW: 210,
    paperH: 297,
    margin: 15,
    profile: 'neat',
    seed: 1,
    layoutMode: 'text',
  });
  assert.strictEqual((r.gcode.match(/^G4 /gm) || []).length, 0);
});
