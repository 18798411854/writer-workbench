'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fmt = require('../lib/machine-format');

test('上下标：文档模式还原字符并补角标标记', () => {
  const r = fmt.convertText('H₂O 和 Fe³⁺ 以及 CO₂', { flattenMath: true });
  assert.strictEqual(r.text, 'H_2O 和 Fe^3+ 以及 CO_2');
  assert.ok(r.report.items.some((it) => it.key === 'sup'));
  assert.ok(r.report.items.some((it) => it.key === 'sub'));
});

test('角标：单位与指数保留上标标记', () => {
  const r = fmt.convertText('1.3×10⁻³ mol·L⁻¹', { flattenMath: true });
  assert.strictEqual(r.text, '1.3×10^-3 mol·L^-1');
});

test('角标：中文脚注不留下裸 ^', () => {
  const r = fmt.convertText('见注¹', { flattenMath: true });
  assert.strictEqual(r.text, '见注1');
});

test('上下标：公式模式保留原字符', () => {
  const r = fmt.convertText('H₂O', { flattenMath: false });
  assert.strictEqual(r.text, 'H₂O');
});

test('全角字母数字转半角', () => {
  const r = fmt.convertText('ＡＢＣａｂｃ１２３');
  assert.strictEqual(r.text, 'ABCabc123');
});

test('兼容单位与特殊符号替换', () => {
  const r = fmt.convertText('面积 5㎡，角度 −30°，间隔 •');
  assert.strictEqual(r.text, '面积 5m2，角度 -30°，间隔 ·');
});

test('不可见字符与表情被清除', () => {
  const r = fmt.convertText('a\u200Bb\uFEFFc😀d');
  assert.strictEqual(r.text, 'abcd');
  assert.ok(r.report.items.some((it) => it.key === 'invisible'));
  assert.ok(r.report.items.some((it) => it.key === 'emoji'));
});

test('行尾空白裁剪、连续空行压成一行空行', () => {
  const r = fmt.convertText('第一段   \n\n\n\n第二段\t\n');
  assert.strictEqual(r.text, '第一段\n\n第二段');
});

test('CRLF 统一为 LF', () => {
  const r = fmt.convertText('a\r\nb\rc');
  assert.strictEqual(r.text, 'a\nb\nc');
});

test('表格：逐格整理且保留其它字段', () => {
  const src = { rows: 2, cols: 2, width: [10, 20], cells: [['Ｈ₂Ｏ', '  x  '], ['', 'ok']] };
  const r = fmt.convertTable(src);
  assert.strictEqual(r.table.rows, 2);
  assert.deepStrictEqual(r.table.width, [10, 20]);
  assert.strictEqual(r.table.cells[0][0], 'H_2O');
  assert.strictEqual(r.table.cells[0][1], '  x');
});

test('文档块：空文字块被丢弃，表格块保留', () => {
  const r = fmt.convertBlocks([
    { type: 'text', text: '正文' },
    { type: 'text', text: '   \n  ' },
    { type: 'table', table: { cells: [['Ａ']] } },
  ]);
  assert.strictEqual(r.blocks.length, 2);
  assert.strictEqual(r.blocks[0].type, 'text');
  assert.strictEqual(r.blocks[1].type, 'table');
});

test('mergeReports 合并同类计数', () => {
  const a = fmt.convertText('Ｈ２Ｏ');
  const b = fmt.convertText('ＡＢ');
  const merged = fmt.mergeReports([a.report, b.report]);
  const width = merged.items.find((it) => it.key === 'width');
  assert.ok(width && width.count >= 4);
  assert.strictEqual(merged.total, merged.items.reduce((n, it) => n + it.count, 0));
});
