'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 先指向临时数据目录，避免测试往项目 data/ 里写日志和作业
process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-preview-test-'));

const test = require('node:test');
const assert = require('node:assert');
const { PreviewPool } = require('../lib/preview-pool');
const { _internal } = require('../server');

const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const BODY = {
  text: '你好，写字机。\n第二行 ABC 123',
  fonts: [FONT],
  size: 6,
  lineSpacing: 1.7,
  paperW: 210,
  paperH: 297,
  margin: 12,
  profile: 'neat',
  seed: 1234,
};

test('Worker 预览与主线程输出完全一致', { timeout: 120000 }, async () => {
  const r = _internal.generate({ ...BODY, showRegions: true });
  const local = {
    svg: _internal.svgOf(r),
    stats: r.stats,
    seed: r.seed,
    hits: _internal.hitBoxes(r.strokes),
    edit: r.edit,
  };

  const pool = new PreviewPool({ timeout: 120000 });
  try {
    const remote = await pool.run(BODY);
    assert.strictEqual(remote.svg, local.svg, 'SVG 应完全一致');
    assert.deepStrictEqual(remote.stats, local.stats, '统计应完全一致');
    assert.strictEqual(remote.seed, local.seed);
    assert.deepStrictEqual(remote.hits, local.hits, '字框应完全一致');
    assert.deepStrictEqual(remote.edit, local.edit, '改字行映射应完全一致');
  } finally {
    pool.stop();
  }
});

test('Worker 计算失败时回传可读错误', { timeout: 60000 }, async () => {
  const pool = new PreviewPool({ timeout: 60000 });
  try {
    await assert.rejects(
      () => pool.run({ text: '   \n  ', fonts: [FONT] }),
      (err) => typeof err.message === 'string' && err.message.length > 0
    );
  } finally {
    pool.stop();
  }
});

test('连续请求串行复用同一个 Worker', { timeout: 120000 }, async () => {
  const pool = new PreviewPool({ timeout: 120000 });
  try {
    const [a, b] = await Promise.all([pool.run(BODY), pool.run(BODY)]);
    assert.strictEqual(a.svg, b.svg);
    assert.strictEqual(a.svg, (await pool.run(BODY)).svg);
  } finally {
    pool.stop();
  }
});
