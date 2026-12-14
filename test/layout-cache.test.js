'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { LayoutCache, stableStringify } = require('../lib/layout-cache');

test('相同输入生成相同签名，键顺序不影响', () => {
  const a = LayoutCache.keyOf({ mode: 'text', st: { size: 6, speed: 1000 }, text: '你好' });
  const b = LayoutCache.keyOf({ text: '你好', st: { speed: 1000, size: 6 }, mode: 'text' });
  assert.strictEqual(a, b);
});

test('内容变化时签名变化', () => {
  const a = LayoutCache.keyOf({ text: '你好' });
  const b = LayoutCache.keyOf({ text: '你坏' });
  assert.notStrictEqual(a, b);
});

test('命中后返回同一个对象并累计统计', () => {
  const c = new LayoutCache({ maxEntries: 2, maxPoints: 1000 });
  const value = { strokes: [{ pts: [[0, 0], [1, 1]] }] };
  assert.strictEqual(c.get('k1'), null);
  assert.strictEqual(c.set('k1', value, 2), true);
  assert.strictEqual(c.get('k1'), value);
  const s = c.stats();
  assert.strictEqual(s.hits, 1);
  assert.strictEqual(s.misses, 1);
  assert.strictEqual(s.entries, 1);
});

test('超过条数上限时淘汰最久未使用的', () => {
  const c = new LayoutCache({ maxEntries: 2, maxPoints: 100000 });
  c.set('a', { id: 'a', strokes: [] }, 1);
  c.set('b', { id: 'b', strokes: [] }, 1);
  c.get('a'); // a 变成最近使用
  c.set('c', { id: 'c', strokes: [] }, 1);
  assert.strictEqual(c.get('a') !== null, true);
  assert.strictEqual(c.get('b'), null);
  assert.strictEqual(c.get('c') !== null, true);
});

test('超过点数上限时不缓存或按总点数淘汰', () => {
  const c = new LayoutCache({ maxEntries: 5, maxPoints: 100 });
  assert.strictEqual(c.set('big', { strokes: [] }, 200), false);
  assert.strictEqual(c.get('big'), null);

  c.set('s1', { strokes: [] }, 60);
  c.set('s2', { strokes: [] }, 60);
  // s1 被淘汰，s2 保留
  assert.strictEqual(c.get('s1'), null);
  assert.strictEqual(c.get('s2') !== null, true);
});

test('stableStringify 处理 undefined 与嵌套结构', () => {
  assert.strictEqual(stableStringify(undefined), 'null');
  assert.strictEqual(stableStringify({ a: 1, b: [1, { c: 2 }] }), '{"a":1,"b":[1,{"c":2}]}');
});
