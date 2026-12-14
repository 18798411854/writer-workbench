'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { isInside } = require('../lib/path-safety');

const PUB = path.resolve('/tmp/wb/public');
const OUT = path.resolve('/tmp/wb/out');

test('path.relative 严格判定：目录内部文件允许', () => {
  assert.strictEqual(isInside(PUB, path.join(PUB, 'index.html')), true);
  assert.strictEqual(isInside(PUB, path.join(PUB, 'sub', 'app.js')), true);
  assert.strictEqual(isInside(OUT, path.join(OUT, 'hw_1.gcode')), true);
});

test('path.relative 严格判定：拒绝 ../ traversal', () => {
  assert.strictEqual(isInside(PUB, path.join(PUB, '..', 'package.json')), false);
  assert.strictEqual(isInside(OUT, path.join(OUT, '..', 'package.json')), false);
  assert.strictEqual(isInside(PUB, path.join(PUB, '..', 'public-secret', 'x')), false);
});

test('path.relative 严格判定：拒绝同名前缀兄弟目录', () => {
  assert.strictEqual(isInside(PUB, path.resolve('/tmp/wb/public-evil/index.html')), false);
  assert.strictEqual(isInside(OUT, path.resolve('/tmp/wb/out-evil/hw.gcode')), false);
  assert.strictEqual(isInside(PUB, path.resolve('/tmp/wb/public2/index.html')), false);
});

test('path.relative 严格判定：目录本身不算内部文件', () => {
  assert.strictEqual(isInside(PUB, PUB), false);
  assert.strictEqual(isInside(OUT, OUT), false);
});
