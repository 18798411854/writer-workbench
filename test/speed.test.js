'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-speed-test-'));

const test = require('node:test');
const assert = require('node:assert');
const { _internal } = require('../server');

const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const BASE = {
  fonts: [FONT],
  text: '一二三',
  size: 6,
  lineSpacing: 1.7,
  paperW: 210,
  paperH: 297,
  margin: 15,
  profile: 'neat',
  seed: 1,
  layoutMode: 'text',
};

test('书写速度按滑块值校准，实际平均速度不再明显偏低', () => {
  const r = _internal.generate({ ...BASE, speed: 2000 });
  assert.ok(r.style.speed > 2800, `2000 的滑块值应校准到接近 2900，实际 ${r.style.speed}`);
  assert.ok(r.style.speed <= 7000);
});

test('抬笔完成后再空走，避免笔尖拖动纸面', () => {
  const r = _internal.generate({ ...BASE, speed: 3000, penDown: 8, zFeed: 10000, jogFeed: 4000 });
  const lines = r.gcode.split('\n');
  assert.ok(!lines.some((l) => /^G0 X[-+\d.]+ Y[-+\d.]+ Z[-+\d.]+$/.test(l)), '抬笔与空走不能合并成一个三轴移动');
  const pairs = [];
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i - 1].match(/^G1 Z([-+\d.]+)/);
    if (!m) continue;
    // 抬笔到位后先有 G4 停留，再空走；G4 可关闭，所以这里两种顺序都接受
    const next = /^G4 /.test(lines[i]) ? i + 1 : i;
    if (/^G0 X[-+\d.]+ Y[-+\d.]+$/.test(lines[next])) {
      pairs.push(Number(m[1]));
    }
  }
  assert.ok(pairs.length > 0, '应有抬笔完成后才进行的空走定位');
  for (const z of pairs) {
    assert.ok(Math.abs(z) < 0.001, `空走前应回到设定抬笔位 Z=0，实际 Z=${z}`);
  }
});
