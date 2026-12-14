'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');
const { docxBlocks, docxTables, docxToText } = require('../lib/docx');

const FILE = path.join(__dirname, 'fixtures', 'import-fidelity.docx');
const buf = fs.readFileSync(FILE);
const INDENT2 = '\u3000\u3000';

test('Word 样本按原始顺序拆块，保留空行、制表符、软换行和段首缩进', () => {
  const blocks = docxBlocks(buf);
  assert.deepStrictEqual(blocks.map((b) => b.type), ['text', 'table', 'text', 'figure', 'text']);

  const first = blocks[0].text;
  assert.strictEqual(
    first,
    `第一段：导入保真\n\n${INDENT2}第二段：缩进两字符\t制表符\n软换行后续`
  );
  // 空段落保留为段间空行
  assert.ok(first.includes('导入保真\n\n'), '第一段与第二段之间应保留空行');
  // 制表符不被替换成普通空格
  assert.ok(first.includes('\t制表符'), '制表符应原样保留');
  // <w:br/> 软换行保留为段内换行
  assert.ok(first.endsWith('\n软换行后续'), '软换行应保留为段内换行');
  // firstLineChars=200 → 两个全角空格
  assert.ok(first.includes(`${INDENT2}第二段`), '段首缩进应保留两个全角空格');
  assert.ok(!first.startsWith(INDENT2), '未设置缩进的段落不应被补缩进');
});

test('Word 样本的段落顺序稳定，图片不混进正文', () => {
  const blocks = docxBlocks(buf);
  const text = docxToText(buf);
  assert.strictEqual(
    text,
    `第一段：导入保真\n\n${INDENT2}第二段：缩进两字符\t制表符\n软换行后续`
    + `\n\n${INDENT2}表格后段落\n\n图片后结尾`
  );
  assert.ok(text.indexOf('第一段') < text.indexOf('第二段'));
  assert.ok(text.indexOf('第二段') < text.indexOf('表格后段落'));
  assert.ok(text.indexOf('表格后段落') < text.indexOf('图片后结尾'));

  // 另一处 firstLine=480 twip → 2 个字符，同样保留
  assert.strictEqual(blocks[2].text, `${INDENT2}表格后段落`);
});

test('Word 样本的表格合并信息完整：横向 2 列、纵向 2 行', () => {
  const tables = docxTables(buf);
  assert.strictEqual(tables.length, 1);
  const t = tables[0];
  assert.strictEqual(t.rows, 3);
  assert.strictEqual(t.cols, 3);
  assert.deepStrictEqual(t.cells, [
    ['横向合并', '', 'C1'],
    ['纵向合并', 'B2', 'C2'],
    ['', 'B3', 'C3'],
  ]);
  assert.strictEqual(t.header, true);

  const h = t.merges.find((m) => m.r === 0 && m.c === 0);
  assert.deepStrictEqual(h, { r: 0, c: 0, rs: 1, cs: 2 });
  const v = t.merges.find((m) => m.r === 1 && m.c === 0);
  assert.deepStrictEqual(v, { r: 1, c: 0, rs: 2, cs: 1 });
});

test('Word 样本的 PNG 图片被识别为 figure 块并保留尺寸', () => {
  const fig = docxBlocks(buf).find((b) => b.type === 'figure');
  assert.ok(fig, '应识别到图片块');
  assert.strictEqual(fig.mime, 'image/png');
  assert.strictEqual(fig.widthMm, 40);
  assert.strictEqual(fig.heightMm, 20);
  assert.strictEqual(fig.float, '');
  const image = Buffer.from(fig.image, 'base64');
  assert.ok(image.length > 0);
  assert.deepStrictEqual([...image.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});
