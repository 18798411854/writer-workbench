'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { sanitizeStyle, RANGES } = require('../lib/style');

test('超范围数值被夹到区间内', () => {
  const out = sanitizeStyle({ size: 999, lineSpacing: 0, speed: -5 });
  assert.strictEqual(out.size, RANGES.size[1]);
  assert.strictEqual(out.lineSpacing, RANGES.lineSpacing[0]);
  assert.strictEqual(out.speed, RANGES.speed[0]);
});

test('未知字段与非法值被丢弃', () => {
  const out = sanitizeStyle({ size: 5, hack: 1, lineJitter: 'x', lineDrift: NaN, wobble: Infinity });
  assert.deepStrictEqual(Object.keys(out), ['size']);
  assert.strictEqual(out.size, 5);
});

test('非对象输入返回空对象', () => {
  assert.deepStrictEqual(sanitizeStyle(null), {});
  assert.deepStrictEqual(sanitizeStyle('abc'), {});
  assert.deepStrictEqual(sanitizeStyle(undefined), {});
});

test('结果保留 4 位小数以内', () => {
  const out = sanitizeStyle({ track: 0.123456789 });
  assert.strictEqual(out.track, 0.1235);
});
