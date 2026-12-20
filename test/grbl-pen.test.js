'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Grbl } = require('../lib/grbl');

function machine(cfg) {
  const g = new Grbl(Object.assign({ penUp: 0, penDown: 4, zFeed: 10000, dwellDown: 0.08, dwellUp: 0.05 }, cfg));
  g.connected = true;
  g.writes = [];
  g.port = {
    isOpen: true,
    write(buf) {
      g.writes.push(String(buf).trim());
      setImmediate(() => g._onLine('ok'));
    },
  };
  return g;
}

test('手动落笔、抬笔后都插 G4 停留', async () => {
  const g = machine();
  await g.pen(true);
  assert.deepStrictEqual(g.writes, ['G90 G1 Z4 F10000', 'G4 P0.08']);
  g.writes = [];
  await g.pen(false);
  assert.deepStrictEqual(g.writes, ['G90 G1 Z0 F10000', 'G4 P0.05']);
});

test('手动落笔/抬笔的停留可关闭', async () => {
  const g = machine({ dwellDown: 0, dwellUp: 0 });
  await g.pen(true);
  assert.deepStrictEqual(g.writes, ['G90 G1 Z4 F10000']);
  g.writes = [];
  await g.pen(false);
  assert.deepStrictEqual(g.writes, ['G90 G1 Z0 F10000']);
});

test('未配置停留时默认关闭，不发 G4', async () => {
  const g = new Grbl({ penUp: 0, penDown: 4, zFeed: 10000 });
  g.connected = true;
  g.writes = [];
  g.port = {
    isOpen: true,
    write(buf) {
      g.writes.push(String(buf).trim());
      setImmediate(() => g._onLine('ok'));
    },
  };
  await g.pen(true);
  assert.deepStrictEqual(g.writes, ['G90 G1 Z4 F10000']);
  g.writes = [];
  await g.pen(false);
  assert.deepStrictEqual(g.writes, ['G90 G1 Z0 F10000']);
});
