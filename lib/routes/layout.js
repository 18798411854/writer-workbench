'use strict';
const path = require('path');
const fs = require('fs');

function create(deps) {
  let previewWorkerFailures = 0;

  const sendJson = deps.sendJson;
  const hw = deps.hw;
  const num = deps.num;
  const prepare = deps.prepare;
  const generate = deps.generate;
  const svgOf = deps.svgOf;
  const hitBoxes = deps.hitBoxes;
  const fitLayout = deps.fitLayout;
  const fitLayoutPreferred = deps.fitLayoutPreferred;
  const normalizeLayoutBody = deps.normalizeLayoutBody;
  const layoutSignature = deps.layoutSignature;
  const LayoutCache = deps.LayoutCache;
  const PreviewPool = deps.PreviewPool;
  const layoutBlocks = deps.layoutBlocks;
  const previewCache = deps.previewCache;
  const getPreviewPool = deps.getPreviewPool;
  const setPreviewPool = deps.setPreviewPool;
  const resetPreviewPool = deps.resetPreviewPool;
  const jobs = deps.jobs;
  const STATUS = deps.STATUS;
  const OUT_DIR = deps.OUT_DIR;
  const logger = deps.logger;
  const state = deps.state;

  return {
    'regions/fill': async ({ res, body }) => {
      const { text, fonts, st, opt } = prepare(body);
      if (!text.trim()) throw new Error('左侧没有正文可以分配');
      const regions = layoutBlocks.sanitizeRegions(body.regions, st, opt);
      if (!regions.length) throw new Error('请先识别空白区');
      const r = layoutBlocks.fillRegions(hw, text, fonts, st, opt, regions);
      return sendJson(res, 200, {
        regions: r.regions,
        remaining: r.remaining,
        warnings: r.warnings,
        missing: Array.from(r.missing.entries()).map(([c, n]) => `${c}×${n}`),
      });
    },

    'layout/fit': async ({ res, body }) => {
      const targetPages = Math.max(1, Math.min(99, Math.round(num(body.targetPages, 1))));
      const preferred = body.preferred && typeof body.preferred === 'object' ? body.preferred : null;
      const r = preferred ? fitLayoutPreferred(body, targetPages, preferred) : fitLayout(body, targetPages);
      return sendJson(res, 200, r);
    },

    'preview': async ({ res, body }) => {
      normalizeLayoutBody(body);
      const sig = layoutSignature(body);
      const cacheKey = LayoutCache.keyOf({
        sig,
        page: body.page,
        startChar: body.startChar,
        showRegions: body.showRegions !== false,
      });
      const cached = previewCache.get(cacheKey);
      if (cached) {
        logger.info('预览响应命中', cacheKey.slice(0, 8));
        return sendJson(res, 200, cached);
      }

      const t0 = Date.now();
      let payload = null;
      // 排查问题时可用 WB_PREVIEW_WORKER=0 强制走主线程
      const useWorker = process.env.WB_PREVIEW_WORKER !== '0' && previewWorkerFailures < 2;
      if (useWorker && !getPreviewPool()) setPreviewPool(new PreviewPool({ timeout: 120000 }));
      if (useWorker) {
        try {
          // 重活在 Worker 里算：主线程照常响应串口状态、暂停/停止
          payload = await getPreviewPool().run(body);
        } catch (e) {
          // 排版本身的可操作错误（如表格行超高）直接返回给用户，不算 Worker 故障
          if (e && e.code === 'ETABLE_ROW_TOO_TALL') throw e;
          previewWorkerFailures++;
          logger.warn('预览 Worker 不可用，回退主线程', `第 ${previewWorkerFailures} 次`, e.message);
          resetPreviewPool();
        }
      }

      if (!payload) {
        const r = generate({ ...body, showRegions: body.showRegions !== false });
        payload = {
          svg: svgOf(r),
          stats: r.stats,
          seed: r.seed,
          hits: hitBoxes(r.strokes),
          edit: r.edit,
        };
        logger.info('预览主线程完成', `${Date.now() - t0}ms`);
      }

      previewCache.set(cacheKey, payload, payload.svg.length + payload.hits.length * 20);
      return sendJson(res, 200, payload);
    },

    'gcode': async ({ res, body }) => {
      const r = generate({ ...body, showRegions: false });
      state.lastGcode = r.gcode;
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const file = path.join(OUT_DIR, `hw_${stamp}.gcode`);
      await fs.promises.writeFile(file, r.gcode, 'utf8');
      state.lastGcodeFile = file;
      jobs.begin({
        gcodeFile: file,
        name: path.basename(file),
        stats: r.stats,
        seed: r.seed,
        total: r.gcode.split('\n').length,
        status: STATUS.PREPARED,
      });
      logger.info('生成 G-code', path.basename(file), `${r.gcode.split('\n').length} 行`);
      return sendJson(res, 200, {
        file,
        name: path.basename(file),
        stats: r.stats,
        seed: r.seed,
        svg: svgOf(r),
        hits: hitBoxes(r.strokes),
      });
    },
  };
}

module.exports = { create };
