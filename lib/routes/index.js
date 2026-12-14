'use strict';

const machine = require('./machine');
const fonts = require('./fonts');
const layout = require('./layout');
const configRoutes = require('./config');
const files = require('./files');
const update = require('./update');

function createRouter(deps) {
  const readBody = deps.readBody;

  const table = new Map();
  for (const mod of [machine, fonts, layout, configRoutes, files, update]) {
    const routes = mod.create(deps);
    for (const seg of Object.keys(routes)) {
      if (table.has(seg)) throw new Error('重复的接口: ' + seg);
      table.set(seg, routes[seg]);
    }
  }

  return async function api(req, res, url) {
    const seg = url.pathname.replace(/^\/api\//, '');

    // Word 等大文件走原始字节上传，避免 base64 多占 33% 内存
    const isRawUpload = /^application\/octet-stream/i.test(String(req.headers['content-type'] || ''));
    // 字体导入走原始字节，不能按 JSON 解析
    const body = req.method === 'POST' && !isRawUpload && seg !== 'fonts-import'
      ? await readBody(req)
      : {};

    const handler = table.get(seg);
    if (!handler) throw new Error('未知接口: ' + seg);

    return handler({ req, res, url, body, query: url.searchParams, isRawUpload, deps });
  };
}

module.exports = { createRouter };
