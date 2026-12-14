'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-merge-test-'));

const test = require('node:test');
const assert = require('node:assert');
const { docxTables, docxBlocks } = require('../lib/docx');
const { _internal } = require('../server');

const FIXTURE = path.join(__dirname, 'fixtures', 'merged-table.docx');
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

test('docx 表头横向合并与首列纵向合并都能识别', () => {
  const t = docxTables(fs.readFileSync(FIXTURE))[0];
  assert.strictEqual(t.rows, 4);
  assert.strictEqual(t.cols, 3);
  assert.deepStrictEqual(t.merges, [
    { r: 0, c: 0, rs: 1, cs: 2 },
    { r: 1, c: 0, rs: 2, cs: 1 },
  ]);
  assert.strictEqual(t.cells[0][0], '合并标题');
  assert.strictEqual(t.cells[0][2], '右列');
  assert.strictEqual(t.cells[2][0], '', '纵向合并的延续格应为空');
});

test('docxBlocks 的表格块保留合并信息', () => {
  const blocks = docxBlocks(fs.readFileSync(FIXTURE));
  const table = blocks.find((b) => b.type === 'table');
  assert.ok(table);
  assert.deepStrictEqual(table.table.merges, [
    { r: 0, c: 0, rs: 1, cs: 2 },
    { r: 1, c: 0, rs: 2, cs: 1 },
  ]);
});

test('合并表格参与文档排版时文字不重复、表格线减少', () => {
  const table = docxTables(fs.readFileSync(FIXTURE))[0];
  const blocks = [
    { type: 'text', text: '表前' },
    { type: 'table', table },
    { type: 'text', text: '表后' },
  ];
  const merged = _internal.generate({ ...BASE, layoutMode: 'doc', blocks });
  const hits = _internal.hitBoxes(merged.strokes);
  assert.ok(hits.length > 20, '合并表格里的文字都应写出来');

  const plainTable = JSON.parse(JSON.stringify(table));
  plainTable.merges = [];
  const plain = _internal.generate({
    ...BASE,
    layoutMode: 'doc',
    blocks: [
      { type: 'text', text: '表前' },
      { type: 'table', table: plainTable },
      { type: 'text', text: '表后' },
    ],
  });
  const lineLength = (r) => r.strokes
    .filter((s) => s.charId === -1)
    .reduce((total, s) => {
      let len = 0;
      for (let i = 1; i < s.pts.length; i++) {
        len += Math.hypot(s.pts[i][0] - s.pts[i - 1][0], s.pts[i][1] - s.pts[i - 1][1]);
      }
      return total + len;
    }, 0);
  assert.ok(
    lineLength(merged) < lineLength(plain) - 20,
    `合并后应少画格子内部线（合并 ${lineLength(merged).toFixed(1)} < 普通 ${lineLength(plain).toFixed(1)}）`
  );
});
