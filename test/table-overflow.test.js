'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 先指向临时数据目录，避免测试往项目 data/ 里写日志和作业
process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-table-overflow-'));

const test = require('node:test');
const assert = require('node:assert');
const { _internal } = require('../server');

const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const BASE = {
  fonts: [FONT],
  size: 6,
  lineSpacing: 1.7,
  paperW: 60,
  paperH: 60,
  margin: 5,
  profile: 'neat',
  seed: 2024,
};

test('表格单行缩到 0.7 倍仍超高时明确失败，不返回越界笔画', () => {
  const table = {
    rows: 1,
    cols: 1,
    header: false,
    cells: [['甲'.repeat(800)]],
  };

  let err = null;
  try {
    // 预览与 G-code 共用 generate，这里直接覆盖同一条排版入口
    _internal.generate({ ...BASE, layoutMode: 'table', table });
  } catch (e) {
    err = e;
  }

  assert.ok(err, '超长单元格必须失败，而不是继续画到纸外');
  assert.strictEqual(err.code, 'ETABLE_ROW_TOO_TALL');
  assert.match(err.message, /第 1 行内容太长/);
  assert.match(err.message, /70%/);
  assert.match(err.message, /拆成多行/);
  assert.strictEqual(err.row, 1);
  assert.ok(err.height > err.limit, `行高 ${err.height} 应超过可用高度 ${err.limit}`);
});
