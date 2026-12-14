'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { readBody, readRaw, sendJson, serveFile } = require('../lib/http');

function mockRes() {
  const rec = { code: 0, headers: null, body: null };
  return {
    rec,
    writeHead(code, headers) { rec.code = code; rec.headers = headers; },
    end(body) { rec.body = body; },
  };
}

function streamOf(...chunks) {
  return Readable.from(chunks.map((c) => Buffer.from(c)));
}

test('readBody 解析 JSON', async () => {
  const out = await readBody(streamOf('{"a":1,"b":"中文"}'));
  assert.deepStrictEqual(out, { a: 1, b: '中文' });
});

test('readBody 空请求体返回空对象', async () => {
  assert.deepStrictEqual(await readBody(streamOf('')), {});
});

test('readBody 非法 JSON 报错', async () => {
  await assert.rejects(() => readBody(streamOf('{bad json')), /JSON 解析失败/);
});

test('readBody 超限时报错', async () => {
  await assert.rejects(() => readBody(streamOf(Buffer.alloc(64)), 8), /请求体过大/);
});

test('readRaw 返回原始字节', async () => {
  const buf = await readRaw(streamOf('abc', 'def'));
  assert.strictEqual(buf.toString('utf8'), 'abcdef');
});

test('readRaw 超限时报错', async () => {
  await assert.rejects(() => readRaw(streamOf(Buffer.alloc(64)), 8), /文件过大/);
});

test('sendJson 写入状态码与 JSON 头', () => {
  const res = mockRes();
  sendJson(res, 201, { ok: true });
  assert.strictEqual(res.rec.code, 201);
  assert.strictEqual(res.rec.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.strictEqual(res.rec.headers['Content-Length'], Buffer.byteLength('{"ok":true}'));
  assert.deepStrictEqual(JSON.parse(res.rec.body.toString('utf8')), { ok: true });
});

function serveAndWait(file, downloadName) {
  return new Promise((resolve) => {
    const res = mockRes();
    const originalEnd = res.end;
    res.end = (body) => {
      originalEnd(body);
      resolve(res.rec);
    };
    serveFile(res, file, downloadName);
  });
}

test('serveFile 按扩展名给出 MIME', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-http-'));
  const file = path.join(dir, 'a.svg');
  fs.writeFileSync(file, '<svg/>');
  const rec = await serveAndWait(file);
  assert.strictEqual(rec.code, 200);
  assert.strictEqual(rec.headers['Content-Type'], 'image/svg+xml; charset=utf-8');
  assert.strictEqual(rec.body.toString('utf8'), '<svg/>');
});

test('serveFile 下载时带文件名', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-http-'));
  const file = path.join(dir, 'a.gcode');
  fs.writeFileSync(file, 'G0 X0');
  const rec = await serveAndWait(file, '作业.gcode');
  assert.ok(rec.headers['Content-Disposition'].includes(encodeURIComponent('作业.gcode')));
});

test('serveFile 文件不存在返回 404', async () => {
  const rec = await serveAndWait(path.join(os.tmpdir(), 'missing-xyz.bin'));
  assert.strictEqual(rec.code, 404);
  assert.deepStrictEqual(JSON.parse(rec.body.toString('utf8')), { error: '文件不存在' });
});
