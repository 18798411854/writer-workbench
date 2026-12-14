'use strict';
/*
  job-store.js —— 作业持久化

  每次生成 G-code、开始书写、写入进度时落盘到 data/jobs/last-job.json。
  软件崩溃或更新后重启，能知道「上次写到哪一行、用的哪份内容」，
  不必重新生成整个作业。
*/

const fs = require('fs');
const path = require('path');

const STATUS = {
  PREPARED: 'prepared',
  RUNNING: 'running',
  PAUSED: 'paused',
  DONE: 'done',
  STOPPED: 'stopped',
  ERROR: 'error',
  INTERRUPTED: 'interrupted',
};

class JobStore {
  constructor(dir, options) {
    this.dir = dir;
    this.file = path.join(dir, 'last-job.json');
    this.throttleMs = Math.max(0, Number((options && options.throttleMs) || 3000));
    this.state = null;
    this.lastSaveAt = 0;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const j = JSON.parse(raw);
      if (j && typeof j === 'object') this.state = j;
    } catch (e) {
      this.state = null;
    }
    // 上次退出时还在写，标记为中断，界面可提示「上次作业未完成」
    if (this.state && (this.state.status === STATUS.RUNNING || this.state.status === STATUS.PAUSED)) {
      this.state.status = STATUS.INTERRUPTED;
      this.state.interruptedAt = new Date().toISOString();
      this.save(true);
    }
    return this.state;
  }

  current() {
    return this.state;
  }

  save(force) {
    if (!this.state) return;
    const now = Date.now();
    if (!force && now - this.lastSaveAt < this.throttleMs) return;
    this.lastSaveAt = now;
    this.state.updatedAt = new Date(now).toISOString();
    const tmp = this.file + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    }
  }

  begin(meta) {
    this.state = {
      id: 'job-' + Date.now().toString(36),
      status: STATUS.PREPARED,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      gcodeFile: '',
      name: '',
      stats: null,
      seed: null,
      dryRun: false,
      total: 0,
      sent: 0,
      startedAt: null,
      finishedAt: null,
      elapsed: 0,
      error: '',
      ...meta,
    };
    this.save(true);
    return this.state;
  }

  update(patch, force) {
    if (!this.state) return null;
    Object.assign(this.state, patch || {});
    this.save(!!force);
    return this.state;
  }

  finish(patch) {
    if (!this.state) return null;
    Object.assign(this.state, patch || {});
    this.state.finishedAt = new Date().toISOString();
    this.save(true);
    return this.state;
  }
}

module.exports = { JobStore, STATUS };
