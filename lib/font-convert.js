'use strict';
/*
  font-convert.js —— 在 Worker 里执行字体转换

  每次转换开一个独立线程，转换完成即退出，不占常驻内存。
  失败或超时由调用方决定是否回退到同步转换。
*/

const path = require('path');
const { Worker } = require('worker_threads');

const WORKER = path.join(__dirname, 'font-worker.js');
const DEFAULT_TIMEOUT = 120000;

function convertInWorker(buffer, options, modulePath, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let worker;
    try {
      worker = new Worker(WORKER, {
        workerData: { buffer, options: options || {}, modulePath },
      });
    } catch (e) {
      reject(e);
      return;
    }

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { worker.terminate(); } catch (e) { /* ignore */ }
      fn(arg);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error('字体转换超时，请换一个更小的 TTF 字体'));
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT));

    worker.once('message', (m) => {
      if (m && m.ok) {
        finish(resolve, { buffer: Buffer.from(m.buffer), stats: m.stats });
      } else {
        finish(reject, new Error((m && m.error) || '字体转换失败'));
      }
    });
    worker.once('error', (e) => finish(reject, e));
    worker.once('exit', (code) => {
      if (!settled && code !== 0) finish(reject, new Error(`字体转换进程异常退出（${code}）`));
    });
  });
}

module.exports = { convertInWorker };
