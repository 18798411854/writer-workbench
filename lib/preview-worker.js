'use strict';
/*
  preview-worker.js —— 预览计算 Worker 入口

  直接复用 server.js 里的 generate / svgOf / hitBoxes，
  保证 Worker 与主线程算出来的 SVG、统计、字框完全一致。
*/

const { parentPort } = require('worker_threads');
const { _internal } = require('../server');

parentPort.on('message', (msg) => {
  const id = msg && msg.id;
  const body = (msg && msg.body) || {};
  try {
    const r = _internal.generate({ ...body, showRegions: body.showRegions !== false });
    parentPort.postMessage({
      id,
      ok: true,
      payload: {
        svg: _internal.svgOf(r),
        stats: r.stats,
        seed: r.seed,
        hits: _internal.hitBoxes(r.strokes),
        edit: r.edit,
      },
    });
  } catch (e) {
    parentPort.postMessage({
      id,
      ok: false,
      error: e && e.message ? e.message : String(e),
      code: e && e.code ? String(e.code) : '',
    });
  }
});
