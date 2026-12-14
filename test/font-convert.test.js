'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { convertInWorker } = require('../lib/font-convert');

const TTF_MODULE = path.join(__dirname, '..', 'vendor', 'ttf2gfont.js');

test('无效字体数据在 Worker 中报错而不是卡死', async () => {
  await assert.rejects(
    () => convertInWorker(Buffer.from('this is not a ttf'), { charset: 'common' }, TTF_MODULE, 20000),
    (err) => typeof err.message === 'string' && err.message.length > 0
  );
});

test('转换模块不存在时给出可读错误', async () => {
  await assert.rejects(
    () => convertInWorker(Buffer.alloc(512), {}, path.join(__dirname, '..', 'vendor', 'missing-module.js'), 20000),
    (err) => typeof err.message === 'string' && err.message.length > 0
  );
});

test('转换期间主线程事件循环不被阻塞', async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  await convertInWorker(Buffer.from('x'), {}, TTF_MODULE, 20000).catch(() => {});
  clearInterval(timer);
  assert.ok(ticks >= 1, `转换期间定时器应至少触发一次，实际 ${ticks}`);
});
