'use strict';
/*
  preview-pool.js —— 预览计算 Worker 池

  预览最重的是 compose（长文档 1~2 秒）和 finalize，放在主线程会把
  串口轮询、暂停/停止、状态推送全部堵住。这里用一个常驻 Worker 承载预览，
  字体和排版缓存都留在 Worker 内存里，第二次起不用重复加载。

  Worker 崩溃或超时由调用方决定是否回退主线程计算。
*/

const path = require('path');
const { Worker } = require('worker_threads');

class PreviewPool {
  constructor(options) {
    const o = options || {};
    this.workerPath = o.workerPath || path.join(__dirname, 'preview-worker.js');
    this.timeout = Math.max(1000, Number(o.timeout) || 120000);
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    // 串行执行：同一时刻只让 Worker 算一个预览，避免互相抢 CPU
    this.chain = Promise.resolve();
  }

  _ensure() {
    if (this.worker) return this.worker;
    const w = new Worker(this.workerPath);
    w.on('message', (m) => {
      const p = this.pending.get(m && m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.payload);
      else {
        const err = new Error(m.error || '预览进程返回错误');
        if (m.code) err.code = m.code;
        p.reject(err);
      }
    });
    w.on('error', (err) => {
      if (this.worker === w) this.worker = null;
      this._failAll(err);
    });
    w.on('exit', (code) => {
      if (this.worker === w) this.worker = null;
      this._failAll(new Error(`预览进程退出（${code}）`));
    });
    this.worker = w;
    return w;
  }

  _failAll(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  run(body) {
    const task = () => this._run(body);
    this.chain = this.chain.then(task, task);
    return this.chain;
  }

  _run(body) {
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = this._ensure();
      } catch (e) {
        reject(e);
        return;
      }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error('预览计算超时'));
        this.stop();
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ id, body });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  stop() {
    const w = this.worker;
    this.worker = null;
    if (w) {
      try { w.terminate(); } catch (e) { /* ignore */ }
    }
  }

  stats() {
    return { alive: !!this.worker, pending: this.pending.size };
  }
}

module.exports = { PreviewPool };
