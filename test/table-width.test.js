'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { normTable, tableColumnWidths } = require('../lib/layout-blocks');

function widths(table, tableW) {
  return tableColumnWidths(normTable(table), 4.8, tableW, 1.44, new Array(table.cols).fill(tableW / table.cols));
}

test('多列表格：第一列不再独占近一半宽度', () => {
  const table = {
    rows: 6,
    cols: 5,
    header: true,
    cells: [
      ['实验编号', '4', '6', '7', '8'],
      ['T/K', '298', '313', '323', '333'],
      ['c/s', '3.53', '2.35', '1.75', '1.39'],
      ['v/(10^-5 mol/(L·s))', '2.19', '3.27', '4.39', '5.55'],
      ['k/(10^-3 L/mol/s)', '7.91', '1.13', '1.48', '1.88'],
      ['ln k', '-4.91', '-4.50', '-4.21', '-3.98'],
    ],
  };
  const w = widths(table, 170);
  const total = w.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 170) < 0.01, `列宽总和应为表格宽度，实际 ${total}`);
  assert.ok(w[0] / 170 <= 0.34, `第一列占比应不超过约 1/3，实际 ${(w[0] / 170 * 100).toFixed(1)}%`);
  for (let i = 1; i < w.length; i++) {
    assert.ok(w[i] / 170 >= 0.14, `数据列不应被挤得太窄，第 ${i + 1} 列 ${(w[i] / 170 * 100).toFixed(1)}%`);
  }
});

test('六列表格：第一列占比继续收紧', () => {
  const table = {
    rows: 3,
    cols: 6,
    header: true,
    cells: [
      ['实验编号', '1', '2', '3', '4', '5'],
      ['0.20 mol/L K2S2O8', '10.0', '10.0', '10.0', '5.00', '2.50'],
      ['0.10 mol/L Na2S2O3', '9.00', '9.00', '9.00', '9.00', '9.00'],
    ],
  };
  const w = widths(table, 180);
  assert.ok(w[0] / 180 <= 0.29, `六列时第一列占比应不超过约 28%，实际 ${(w[0] / 180 * 100).toFixed(1)}%`);
  assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 180) < 0.01);
});

test('单列表格仍占满整个宽度', () => {
  const table = { rows: 1, cols: 1, header: false, cells: [['只有一列']] };
  const w = widths(table, 160);
  assert.ok(Math.abs(w[0] - 160) < 0.01, `单列表格应占满 160mm，实际 ${w[0]}`);
});
