'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Grbl } = require('../lib/grbl');

function machine() {
  const g = new Grbl({ penUp: 0, penDown: 4, zFeed: 10000, dwellDown: 0.08, dwellUp: 0.05 });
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

test('运行中禁止设零点', async () => {
  const g = machine();
  g.running = true;
  await assert.rejects(g.zero({ confirmPenUp: true }), /正在书写/);
  assert.strictEqual(g.writes.length, 0, '拒绝时不能向设备发送任何指令');
});

test('笔在低位（刚手动落笔）时禁止设零点', async () => {
  const g = machine();
  await g.pen(true);
  assert.strictEqual(g.penState, 'down');
  g.writes = [];
  await assert.rejects(g.zero({ confirmPenUp: true }), /笔还在纸面上/);
  assert.strictEqual(g.writes.length, 0, '拒绝时不能发送 G10');
});

test('笔抬起状态未知时必须显式确认', async () => {
  const g = machine();
  await assert.rejects(g.zero({}), /确认笔已抬起/);
  assert.strictEqual(g.writes.length, 0);
});

test('笔已抬起并二次确认后正常设零点', async () => {
  const g = machine();
  await g.pen(false);
  assert.strictEqual(g.penState, 'up');
  g.writes = [];
  await g.zero({ confirmPenUp: true });
  assert.deepStrictEqual(g.writes, ['G90', 'G10 L20 P1 X0 Y0 Z0']);
  assert.strictEqual(g.penState, 'up');
  assert.deepStrictEqual(g.wpos, { x: 0, y: 0, z: 0 });
});

test('状态未知但用户确认抬笔后允许设零点', async () => {
  const g = machine();
  await g.zero({ confirmPenUp: true });
  assert.strictEqual(g.penState, 'up');
  assert.ok(g.writes.includes('G10 L20 P1 X0 Y0 Z0'));
});
