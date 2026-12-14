'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { tracePng } = require('../lib/lineart');

const FIXTURE = path.join(__dirname, 'fixtures', 'lineart.png');
const buf = fs.readFileSync(FIXTURE);

test('真实线稿追踪出足够多的路径与点', () => {
  const r = tracePng(buf);
  assert.strictEqual(r.w, 1300);
  assert.strictEqual(r.h, 1904);
  assert.ok(Array.isArray(r.paths));
  assert.ok(r.paths.length > 100, `路径数应大于 100，实际 ${r.paths.length}`);
  let points = 0;
  for (const p of r.paths) points += p.length;
  assert.ok(points > 300, `点数应大于 300，实际 ${points}`);
});

test('路径坐标归一化到 0..1', () => {
  const r = tracePng(buf);
  for (const p of r.paths) {
    assert.ok(p.length >= 2);
    for (const [x, y] of p) {
      assert.ok(x >= 0 && x <= 1, `x 越界: ${x}`);
      assert.ok(y >= 0 && y <= 1, `y 越界: ${y}`);
    }
  }
});

test('二次调用命中缓存，耗时显著低于首次', () => {
  // 末尾多加一个字节改变 sha1，避免被前面测试的缓存预热
  const variant = Buffer.concat([buf, Buffer.from([0])]);
  const t0 = process.hrtime.bigint();
  const first = tracePng(variant);
  const firstMs = Number(process.hrtime.bigint() - t0) / 1e6;

  const t1 = process.hrtime.bigint();
  const second = tracePng(variant);
  const secondMs = Number(process.hrtime.bigint() - t1) / 1e6;

  assert.strictEqual(second, first, '缓存命中应返回同一个结果对象');
  assert.ok(secondMs * 2 < firstMs,
    `缓存命中应显著更快：首次 ${firstMs.toFixed(1)}ms，二次 ${secondMs.toFixed(1)}ms`);
});

test('不支持的 PNG 颜色类型抛出中文错误', () => {
  // 调色板 PNG（颜色类型 3）：只给签名 + IHDR，解码阶段就应拒绝
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(10, 0);
  ihdr.writeUInt32BE(10, 4);
  ihdr[8] = 8;
  ihdr[9] = 3;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13);
  const chunk = Buffer.concat([len, Buffer.from('IHDR', 'ascii'), ihdr, Buffer.alloc(4)]);
  assert.throws(() => tracePng(Buffer.concat([sig, chunk])), /不支持的 PNG 格式/);
});
