'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 先指向临时数据目录，避免测试往项目 data/ 里写日志和作业
process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-edit-test-'));

const test = require('node:test');
const assert = require('node:assert');
const { _internal } = require('../server');

const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const BASE = {
  fonts: [FONT],
  size: 6,
  lineSpacing: 1.7,
  paperW: 210,
  paperH: 297,
  margin: 12,
  profile: 'neat',
  seed: 2024,
  handIndent: false,
};

function lastLineAt(lines, charId) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].c <= charId) return lines[i];
  }
  return null;
}

test('普通文字模式返回每行起点', () => {
  const r = _internal.generate({ ...BASE, text: '甲乙丙\n丁戊' });
  assert.strictEqual(r.edit.mode, 'text');
  assert.deepStrictEqual(r.edit.lines, [
    { l: 0, c: 0 },
    { l: 1, c: 4 },
  ]);
});

test('普通文字模式按排版文本计算行起点，行号仍与原文一致', () => {
  // 严格导入默认关闭自动缩进；这里显式关闭严格模式，验证旧缩进行为
  const r = _internal.generate({ ...BASE, text: '甲\n乙', handIndent: true, strictImport: false });
  assert.strictEqual(r.edit.lines.length, 2);
  assert.deepStrictEqual(r.edit.lines.map((x) => x.c), [0, 4]);
  assert.deepStrictEqual(r.edit.lines.map((x) => x.l), [0, 1]);
});

test('文档模式返回块内行映射，并可按命中字回查', () => {
  const r = _internal.generate({
    ...BASE,
    layoutMode: 'doc',
    blocks: [
      { type: 'text', text: '一段第一行\n一段第二行' },
      { type: 'text', text: '二段' },
    ],
  });
  assert.strictEqual(r.edit.mode, 'doc');
  assert.deepStrictEqual(r.edit.lines, [
    { b: 0, l: 0, c: 0 },
    { b: 0, l: 1, c: 6 },
    { b: 1, l: 0, c: 15 },
  ]);

  const hits = _internal.hitBoxes(r.strokes);
  const second = hits.find((h) => h.c >= 15);
  assert.ok(second, '第二块应有可点击的字');
  const entry = lastLineAt(r.edit.lines, second.c);
  assert.deepStrictEqual({ b: entry.b, l: entry.l }, { b: 1, l: 0 });
});

test('文档模式中表格不产生可编辑行，后续文本行偏移正确', () => {
  const r = _internal.generate({
    ...BASE,
    layoutMode: 'doc',
    blocks: [
      { type: 'text', text: '甲' },
      { type: 'table', table: { rows: 1, cols: 1, cells: [['格']], header: false } },
      { type: 'text', text: '乙' },
    ],
  });
  assert.strictEqual(r.edit.mode, 'doc');
  assert.deepStrictEqual(r.edit.lines, [
    { b: 0, l: 0, c: 0 },
    { b: 2, l: 0, c: 6 },
  ]);
  assert.deepStrictEqual(r.edit.skip, [{ from: 5, to: 6 }]);

  const hits = _internal.hitBoxes(r.strokes);
  assert.strictEqual(hits.length, 3, '两段正文加一个表格单元格');
  const cell = hits.find((h) => r.edit.skip.some((s) => h.c >= s.from && h.c < s.to));
  assert.ok(cell, '表格单元格的字应落在不可编辑区间');
  const second = hits.find((h) => h.c >= 6);
  assert.ok(second);
  const entry = lastLineAt(r.edit.lines, second.c);
  assert.strictEqual(entry.b, 2);
});
