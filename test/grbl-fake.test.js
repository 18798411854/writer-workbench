'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { Grbl } = require('../lib/grbl');

// 假串口：实现 open/close/write/isOpen 和 data/close 事件，充当双工流
class FakeSerialPort extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.path = opts.path || 'FAKE';
    this.baudRate = opts.baudRate || 115200;
    this.isOpen = false;
    this.writes = [];
    this.autoOk = false;
  }

  open(cb) {
    this.isOpen = true;
    setImmediate(() => cb && cb(null));
  }

  close(cb) {
    this.isOpen = false;
    if (cb) setImmediate(() => cb(null));
    this.emit('close');
  }

  write(buf) {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    this.writes.push(text);
    // 普通指令自动回 ok；实时指令（? ! ~ 和 Ctrl-X）不回
    if (this.autoOk && /^(G|\$|M)/.test(text.trim())) {
      setImmediate(() => this.emit('data', Buffer.from('ok\n')));
    }
    return true;
  }

  feed(text) {
    this.emit('data', Buffer.from(text));
  }
}

async function connected(fakeOpts = {}) {
  let fake = null;
  const g = new Grbl(
    { penUp: 0, penDown: 4, zFeed: 10000, jogFeed: 4000, dwellDown: 0.08, dwellUp: 0.05, window: 3 },
    {
      serialFactory(opts) {
        fake = new FakeSerialPort(opts);
        fake.autoOk = !!fakeOpts.autoOk;
        return fake;
      },
    }
  );
  await g.connect('FAKE', 115200);
  g._clearPoll();
  fake.writes = [];
  return { g, fake };
}

function lines(fake) {
  return fake.writes.map((s) => s.trim()).filter(Boolean);
}

test('串口工厂可注入假设备，连接后状态正常', async () => {
  const { g, fake } = await connected();
  assert.strictEqual(g.connected, true);
  assert.strictEqual(g.port, fake);
  assert.strictEqual(g.state, 'Idle');
});

test('三行窗口：在途行数不超过 3', async () => {
  const { g, fake } = await connected();
  g.run(['L1', 'L2', 'L3', 'L4', 'L5']);
  assert.strictEqual(g.inflight, 3);
  assert.deepStrictEqual(lines(fake), ['G21', 'G90', 'G94']);
  for (let i = 0; i < 6; i++) {
    fake.feed('ok\n');
    assert.ok(g.inflight <= 3, `第 ${i + 1} 个 ok 后在途行数 ${g.inflight}`);
  }
});

test('ok 计数：半包不跳行，收齐 ok 才放行下一条', async () => {
  const { g, fake } = await connected();
  g.run(['L1', 'L2', 'L3', 'L4']);
  assert.strictEqual(g.inflight, 3);
  assert.strictEqual(fake.writes.length, 3);

  fake.feed('o');
  assert.strictEqual(fake.writes.length, 3, '半个 ok 不能放行');
  fake.feed('k\n');
  assert.strictEqual(fake.writes.length, 4, '收齐 ok 后应补一行');
  assert.strictEqual(g.inflight, 3);
});

test('连续第 3 次 error 立即中止并写 0x18 软复位', async () => {
  const { g, fake } = await connected();
  g.run(['L1', 'L2', 'L3', 'L4']);
  for (let i = 1; i <= 2; i++) {
    fake.feed('error:1\n');
    assert.strictEqual(g.running, true, `第 ${i} 次 error 后应仍在运行`);
    assert.strictEqual(g.retries, i);
  }
  fake.feed('error:1\n');
  assert.strictEqual(g.running, false);
  assert.strictEqual(g.retries, 0);
  assert.strictEqual(g.inflight, 0);
  assert.ok(fake.writes.includes('\x18'), '中止必须写 Ctrl-X 软复位');
});

test('暂停写 ! 且不收新行，恢复写 ~ 并继续放行', async () => {
  const { g, fake } = await connected();
  g.run(['L1', 'L2', 'L3', 'L4', 'L5']);
  assert.strictEqual(g.pause(), 'paused');
  assert.strictEqual(fake.writes[fake.writes.length - 1], '!');

  const before = fake.writes.length;
  fake.feed('ok\n');
  assert.strictEqual(fake.writes.length, before, '暂停期间收到 ok 不能放行新行');
  assert.strictEqual(g.inflight, 2);

  assert.strictEqual(g.resume(), 'running');
  assert.strictEqual(fake.writes[before], '~');
  assert.ok(fake.writes.length > before + 1, '恢复后应补齐三行窗口');
});

test('断线后把未确认行回填到队列头部并暂停', async () => {
  const { g, fake } = await connected();
  g.run(['L1', 'L2', 'L3', 'L4', 'L5']);
  const unacked = g.inflightLines.slice();
  assert.strictEqual(unacked.length, 3);
  const queueBefore = g.queue.length;
  const sentBefore = g.sent;

  fake.isOpen = false;
  fake.emit('close');

  assert.strictEqual(g.connected, false);
  assert.strictEqual(g.paused, true);
  assert.strictEqual(g.inflight, 0);
  assert.deepStrictEqual(g.queue.slice(0, unacked.length), unacked);
  assert.strictEqual(g.queue.length, queueBefore + unacked.length);
  assert.strictEqual(g.sent, sentBefore - unacked.length);
  assert.strictEqual(g.penState, 'unknown');
});

test('stop 后抬笔并停留，不把笔留在纸面', async () => {
  const { g, fake } = await connected({ autoOk: true });
  g.run(['L1', 'L2', 'L3', 'L4', 'L5']);
  await g.stop();

  assert.strictEqual(g.running, false);
  assert.strictEqual(g.penState, 'up');
  const sent = lines(fake);
  assert.ok(sent.includes('G90 G1 Z0 F10000'), '停止后必须抬笔');
  assert.ok(sent.includes('G4 P0.05'), '抬笔后必须有停留');
});

test('试运行剔除 G4 停留与纯 Z 指令，只保留 XY 轨迹', async () => {
  const { g, fake } = await connected();
  g.run(
    [
      'G1 Z8.37 F2000',
      'G4 P0.08',
      'G1 X10.000 Y20.000 F1500',
      'G1 X11.000 Y20.500 Z8.382 F1700',
      'G1 Z0 F10000',
      'G4 P0.05',
      'G0 X30.000 Y40.000',
    ],
    { dryRun: true }
  );
  for (let i = 0; i < 12; i++) fake.feed('ok\n');
  assert.deepStrictEqual(lines(fake), [
    'G21',
    'G90',
    'G94',
    'G0 Z0',
    'G1 X10.000 Y20.000 F1500',
    'G1 X11.000 Y20.500 F1700',
    'G0 X30.000 Y40.000',
  ]);
});
