'use strict';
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

test('默认落笔后、抬笔后都插 G4 停留', () => {
  const lines = gcode([stroke([[20, 20], [30, 20]])]);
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

test('线稿图形同样有落笔、抬笔停留', () => {
  const lines = gcode([stroke([[10, 10], [15, 15], [20, 10]], { figure: true, feed: 900 })]);
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('G4 ')), ['G4 P0.08', 'G4 P0.05']);
});

test('G4 不改变 Z 与 XY 分离，空走不带 Z', () => {
  const lines = gcode([
    stroke([[20, 20], [30, 20]]),
    stroke([[40, 40], [50, 40]]),
  ]);
  assert.ok(!lines.some((l) => /^G0\s+.*X.*Y.*Z/.test(l)), '空走不能与 Z 同时移动');
  const g4 = lines.filter((l) => l.startsWith('G4 '));
  assert.strictEqual(g4.length, 4, '两笔应各有一落一抬两次停留');
});
