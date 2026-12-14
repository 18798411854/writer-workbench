'use strict';

function create(deps) {
  const sendJson = deps.sendJson;
  const hw = deps.hw;
  const RANGES = deps.RANGES;
  const sanitizeStyle = deps.sanitizeStyle;
  const deepMerge = deps.deepMerge;
  const aiService = deps.aiService;
  const getConfig = deps.getConfig;
  const setConfig = deps.setConfig;
  const saveConfig = deps.saveConfig;
  const applyMachineCfg = deps.applyMachineCfg;
  const APP_VERSION = deps.APP_VERSION;
  const state = deps.state;

  return {
    'ai/config': async ({ req, res, body }) => {
      if (req.method === 'GET') return sendJson(res, 200, aiService.publicConfig());
      const baseUrl = String(body.baseUrl || '').trim();
      const model = String(body.model || '').trim();
      if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('接口地址需要以 http:// 或 https:// 开头');
      if (baseUrl.length > 300 || model.length > 120) throw new Error('接口地址或模型名称过长');
      if (baseUrl) getConfig().ai.baseUrl = baseUrl;
      if (model) getConfig().ai.model = model;
      if (body.clearKey) getConfig().ai.apiKey = '';
      else if (typeof body.apiKey === 'string' && body.apiKey.trim()) getConfig().ai.apiKey = body.apiKey.trim();
      saveConfig();
      return sendJson(res, 200, aiService.publicConfig());
    },

    'ai/diagnose': async ({ req, res, body }) => {
      if (req.method !== 'POST') throw new Error('请使用 POST');
      return sendJson(res, 200, await aiService.diagnose(body));
    },

    'config': async ({ req, res, body }) => {
      if (req.method === 'GET') {
        const safe = JSON.parse(JSON.stringify(getConfig()));
        delete safe.ai;
        return sendJson(res, 200, safe);
      }
      const patch = { ...body };
      delete patch.ai;
      if (patch.style && patch.style.overrides) {
        patch.style.overrides = sanitizeStyle(patch.style.overrides);
      }
      setConfig(deepMerge(getConfig(), patch));
      saveConfig();
      applyMachineCfg();
      const safe = JSON.parse(JSON.stringify(getConfig()));
      delete safe.ai;
      return sendJson(res, 200, safe);
    },

    'meta': async ({ res }) => {
      const styles = {};
      for (const name of Object.keys(hw.PROFILES)) styles[name] = hw.resolveStyle(name);
      return sendJson(res, 200, {
        version: APP_VERSION,
        profiles: Object.keys(hw.PROFILES),
        defaults: hw.BASE_STYLE,
        styles,
        ranges: RANGES,
        fontDir: hw.FONT_DIR,
        gcodeFile: state.lastGcodeFile,
      });
    },
  };
}

module.exports = { create };
