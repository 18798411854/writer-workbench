'use strict';
/*
  font-worker.js —— TTF → gfont 转换的 Worker 入口

  TTF 光栅化 + 细化 + 描线是纯 CPU 活，放在主线程会把 HTTP 服务、
  串口轮询和预览请求全部堵住，所以挪到 worker_threads 里跑。
*/

const { parentPort, workerData } = require('worker_threads');

try {
  const mod = require(workerData.modulePath);
  const out = mod.convert(Buffer.from(workerData.buffer), workerData.options || {});
  parentPort.postMessage({ ok: true, buffer: out.buffer, stats: out.stats });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e && e.message ? e.message : String(e) });
}
