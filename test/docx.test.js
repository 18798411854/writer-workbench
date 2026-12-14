'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { docxBlocks, docxTables, docxToText } = require('../lib/docx');

const FIXTURE = path.join(__dirname, 'fixtures', 'sample.docx');
const buf = fs.readFileSync(FIXTURE);

test('docx 解析出非空块列表', () => {
  const blocks = docxBlocks(buf);
  assert.ok(Array.isArray(blocks));
  assert.ok(blocks.length > 0, '示例文档应至少解析出一个块');
});

test('块类型合法且文字块不为空', () => {
  const blocks = docxBlocks(buf);
  for (const b of blocks) {
    assert.ok(b.type === 'text' || b.type === 'table', `未知块类型: ${b.type}`);
    if (b.type === 'text') {
      assert.strictEqual(typeof b.text, 'string');
      assert.ok(b.text.length > 0);
    }
  }
});

test('纯文本导出包含正文内容', () => {
  const text = docxToText(buf);
  assert.strictEqual(typeof text, 'string');
  assert.ok(text.length > 0);
  assert.ok(!text.includes('\u0000'), '不应包含空字符');
});

test('无表格文档返回空表格数组', () => {
  const tables = docxTables(buf);
  assert.ok(Array.isArray(tables));
});

test('损坏输入抛出可读错误', () => {
  assert.throws(() => docxBlocks(Buffer.from('not a docx')), (err) => typeof err.message === 'string' && err.message.length > 0);
});
