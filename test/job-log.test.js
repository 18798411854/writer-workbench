'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JobStore, STATUS } = require('../lib/job-store');
const { createLogger } = require('../lib/logger');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
}

test('作业：begin 落盘并可重新加载', () => {
  const dir = tmpDir();
  const s = new JobStore(dir);
  s.begin({ gcodeFile: 'a.gcode', total: 100 });
  assert.strictEqual(s.current().status, STATUS.PREPARED);

  const s2 = new JobStore(dir);
  const j = s2.load();
  assert.ok(j);
  assert.strictEqual(j.gcodeFile, 'a.gcode');
  assert.strictEqual(j.total, 100);
  assert.strictEqual(j.status, STATUS.PREPARED);
});

test('作业：running 状态重启后被标记为 interrupted', () => {
  const dir = tmpDir();
  const s = new JobStore(dir);
  s.begin({ total: 50 });
  s.update({ status: STATUS.RUNNING, sent: 12 }, true);

  const s2 = new JobStore(dir);
  const j = s2.load();
  assert.strictEqual(j.status, STATUS.INTERRUPTED);
  assert.ok(j.interruptedAt);
  assert.strictEqual(j.sent, 12);
});

test('作业：进度写入有节流，force 立即写入', () => {
  const dir = tmpDir();
  const s = new JobStore(dir, { throttleMs: 60000 });
  s.begin({ total: 10 });
  s.update({ sent: 1 });
  const file = path.join(dir, 'last-job.json');
  const first = JSON.parse(fs.readFileSync(file, 'utf8')).sent;

  s.update({ sent: 2 });
  const afterThrottle = JSON.parse(fs.readFileSync(file, 'utf8')).sent;
  assert.strictEqual(first, 0);
  assert.strictEqual(afterThrottle, 0);

  s.update({ sent: 3 }, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).sent, 3);
});

test('作业：finish 记录结束时间与错误', () => {
  const dir = tmpDir();
  const s = new JobStore(dir);
  s.begin({ total: 5 });
  const j = s.finish({ status: STATUS.STOPPED, error: '串口断开' });
  assert.strictEqual(j.status, STATUS.STOPPED);
  assert.strictEqual(j.error, '串口断开');
  assert.ok(j.finishedAt);
});

test('日志：按天写文件并保留信息', () => {
  const dir = tmpDir();
  const log = createLogger(dir, { keepDays: 7 });
  log.info('hello', { a: 1 });
  log.error('boom', new Error('x'));

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log'));
  assert.strictEqual(files.length, 1);
  const content = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.ok(content.includes('[INFO] hello'));
  assert.ok(content.includes('[ERROR] boom'));
  assert.ok(content.includes('Error: x'));
});

test('日志：超出保留天数时清理最旧文件', () => {
  const dir = tmpDir();
  for (const d of ['2020-01-01', '2020-01-02', '2020-01-03']) {
    fs.writeFileSync(path.join(dir, `app-${d}.log`), 'old\n', 'utf8');
  }
  const log = createLogger(dir, { keepDays: 2 });
  log.info('now');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
  assert.ok(files.length <= 2, `应只保留 2 个文件，实际 ${files.join(',')}`);
  assert.ok(!files.includes('app-2020-01-01.log'));
});
