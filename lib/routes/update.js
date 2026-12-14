'use strict';

function create(deps) {
  let updateBusy = false;

  const sendJson = deps.sendJson;
  const updater = deps.updater;
  const APP_VERSION = deps.APP_VERSION;
  const UPDATE_DATA_DIR = deps.UPDATE_DATA_DIR;

  return {
    'update/check': async ({ res }) => {
      return sendJson(res, 200, await updater.checkUpdate(APP_VERSION));
    },

    'update/apply': async ({ req, res, body }) => {
      if (req.method !== 'POST') throw new Error('请使用 POST');
      if (updateBusy) throw new Error('更新正在处理中，请稍候');
      updateBusy = true;
      try {
        const info = await updater.checkUpdate(APP_VERSION);
        if (!info.update) throw new Error('当前已是最新版本');
        if (body.kind === 'hot') {
          if (!info.hot) throw new Error('云端没有提供热更新包');
          const r = await updater.applyHot(info.hot, info.latest, UPDATE_DATA_DIR);
          return sendJson(res, 200, { ok: true, kind: 'hot', ...r });
        }
        if (body.kind === 'installer') {
          if (!info.installer) throw new Error('云端没有提供安装包');
          const r = await updater.downloadInstaller(info.installer, info.latest, UPDATE_DATA_DIR);
          return sendJson(res, 200, { ok: true, kind: 'installer', ...r });
        }
        throw new Error('未知更新类型');
      } finally {
        updateBusy = false;
      }
    },
  };
}

module.exports = { create };
