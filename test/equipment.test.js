'use strict';
const test = require('node:test');
const assert = require('node:assert');
const equipment = require('../lib/equipment');

test('空文本不识别器材', () => {
  assert.deepStrictEqual(equipment.detect(''), []);
  assert.deepStrictEqual(equipment.detect('   \n  '), []);
  assert.deepStrictEqual(equipment.detect(null), []);
});

test('识别中文器材名并计数', () => {
  const items = equipment.detect('取一只烧杯，向烧杯中加水。');
  const beaker = items.find((it) => it.key === 'beaker');
  assert.ok(beaker, '应识别出烧杯');
  assert.ok(beaker.count >= 2);
  assert.strictEqual(beaker.name, '烧杯');
});

test('长别名优先，避免被短别名重复占用', () => {
  const items = equipment.detect('用量筒量取 10mL 水，倒入锥形瓶。');
  const keys = items.map((it) => it.key);
  assert.ok(keys.includes('graduated-cylinder'));
  assert.ok(keys.includes('erlenmeyer'));
  assert.strictEqual(keys.filter((k) => k === 'graduated-cylinder').length, 1);
});

test('英文别名同样可识别', () => {
  const items = equipment.detect('Put the beaker on the table.');
  assert.ok(items.some((it) => it.key === 'beaker'));
});

test('未提及器材时返回空数组', () => {
  assert.deepStrictEqual(equipment.detect('今天天气很好。'), []);
});

test('CATALOG 结构完整', () => {
  assert.ok(Array.isArray(equipment.CATALOG));
  assert.ok(equipment.CATALOG.length >= 10);
  for (const item of equipment.CATALOG) {
    assert.ok(item.key && item.name, '每项都要有 key 与 name');
    assert.ok(Array.isArray(item.aliases) && item.aliases.length > 0);
    assert.ok(equipment.has(item.key));
    assert.strictEqual(equipment.nameOf(item.key), item.name);
  }
});
