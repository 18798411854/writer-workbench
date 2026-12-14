'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.WB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-strict-'));

const test = require('node:test');
const assert = require('node:assert');
const hw = require('../vendor/hwgen');
const { createLayoutParams } = require('../lib/layout-params');
const { sanitizeStyle } = require('../lib/style');
const fmt = require('../lib/machine-format');
const { docxBlocks } = require('../lib/docx');
const { _internal } = require('../server');

const FIXTURE = path.join(__dirname, 'fixtures', 'strict-import.docx');
const FONT = path.join(__dirname, '..', 'fonts', '标准字体.gfont');
const params = createLayoutParams({
  hw,
  getConfig: () => ({ style: {}, machine: {} }),
  sanitizeStyle,
});

function imported(strict) {
  const raw = docxBlocks(fs.readFileSync(FIXTURE));
  const tidy = params.tidyBlocks(JSON.parse(JSON.stringify(raw)), { strict });
  return fmt.convertBlocks(tidy, { flattenMath: true, strict }).blocks;
}

test('严格导入保留中文<tab>英文、连续空行和无缩进段落', () => {
  const blocks = imported(true);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(
    blocks[0].text,
    '无缩进段落\n中文\tEnglish\n空行前\n\n\n\n\n空行后'
  );
  assert.ok(blocks[0].text.includes('中文\tEnglish'), '中文与英文之间的制表符应保留');
  assert.ok(blocks[0].text.includes('空行前\n\n\n\n\n空行后'), '4 个连续空行应原样保留');
  assert.ok(blocks[0].text.startsWith('无缩进段落'), '无缩进段落不应被补空格');
});

test('关闭严格导入后恢复旧行为：清中英制表符、压缩连续空行', () => {
  const blocks = imported(false);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].text, '无缩进段落\n中文English\n空行前\n\n空行后');
});

test('排版默认不自动补段首缩进，显式关闭严格模式后恢复旧行为', () => {
  const base = {
    fonts: [FONT],
    size: 6,
    lineSpacing: 1.7,
    paperW: 210,
    paperH: 297,
    margin: 12,
    profile: 'neat',
    seed: 2024,
    handIndent: true,
  };
  const byDefault = _internal.generate({ ...base, text: '无缩进段落' });
  const strict = _internal.generate({ ...base, text: '无缩进段落', strictImport: true });
  const old = _internal.generate({ ...base, text: '无缩进段落', strictImport: false });
  assert.strictEqual(byDefault.stats.maxX, strict.stats.maxX, '默认应与严格模式一致');
  assert.ok(old.stats.maxX > byDefault.stats.maxX + 6, '关闭严格模式后段首应向右缩进约两格');
});
