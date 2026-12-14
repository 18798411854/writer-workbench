'use strict';

function create(deps) {
  const grbl = deps.grbl;
  const Grbl = deps.Grbl;
  const jobs = deps.jobs;
  const STATUS = deps.STATUS;
  const layoutCache = deps.layoutCache;
  const previewCache = deps.previewCache;
  const getPreviewPool = deps.getPreviewPool;
  const applyMachineCfg = deps.applyMachineCfg;
  const saveConfig = deps.saveConfig;
  const getConfig = deps.getConfig;
  const sendJson = deps.sendJson;
  const logger = deps.logger;
  const state = deps.state;

  return {
    'ports': async ({ res }) => {
      const ports = await Grbl.list();
      return sendJson(res, 200, { ports, serial: Grbl.available(), error: Grbl.loadError() });
    },

    'connect': async ({ res, body }) => {
      applyMachineCfg();
      const port = body.port || getConfig().machine.port;
      const snap = await grbl.connect(port, body.baud || getConfig().machine.baud);
      getConfig().machine.port = port;
      saveConfig();
      return sendJson(res, 200, snap);
    },

    'disconnect': async ({ res }) => {
      await grbl.disconnect();
      return sendJson(res, 200, grbl.snapshot());
    },

    'status': async ({ res }) => {
      const pool = getPreviewPool();
      return sendJson(res, 200, {
        ...grbl.snapshot(),
        progress: grbl.progress(),
        job: jobs.current(),
        layoutCache: layoutCache.stats(),
        previewCache: previewCache.stats(),
        previewPool: pool ? pool.stats() : { alive: false, pending: 0 },
      });
    },

    'jog': async ({ res, body }) => {
      const r = await grbl.jog({ x: body.x, y: body.y, z: body.z, feed: body.feed });
      return sendJson(res, 200, { ok: true, result: r, status: grbl.snapshot() });
    },

    'pen': async ({ res, body }) => {
      await grbl.pen(!!body.down);
      return sendJson(res, 200, { ok: true, status: grbl.snapshot() });
    },

    'zero': async ({ res, body }) => {
      await grbl.zero({ confirmPenUp: body.confirmPenUp === true });
      return sendJson(res, 200, { ok: true, status: grbl.snapshot() });
    },

    'unlock': async ({ res }) => {
      await grbl.unlock();
      return sendJson(res, 200, { ok: true, status: grbl.snapshot() });
    },

    'command': async ({ res, body }) => {
      const out = await grbl.command(String(body.line || ''));
      return sendJson(res, 200, { ok: true, result: out });
    },

    'run': async ({ res, body }) => {
      applyMachineCfg();
      const gcode = body.gcode || state.lastGcode;
      if (!gcode) throw new Error('还没有生成 G-code');
      // 开始书写时把笔当前位置设为纸面左上角；界面的确认文案已要求笔抬起
      if (!body.dryRun) await grbl.zero({ confirmPenUp: true });
      const r = grbl.run(gcode.split('\n'), { dryRun: !!body.dryRun });
      jobs.update({
        status: STATUS.RUNNING,
        dryRun: !!body.dryRun,
        total: r.total,
        sent: 0,
        startedAt: Date.now(),
        finishedAt: null,
        error: '',
      }, true);
      logger.info('开始书写', body.dryRun ? '(试运行)' : '', `${r.total} 行`);
      return sendJson(res, 200, { ok: true, ...r, status: grbl.snapshot() });
    },

    'pause': async ({ res }) => sendJson(res, 200, { ok: true, result: grbl.pause(), status: grbl.snapshot() }),

    'resume': async ({ res }) => {
      // 断线自动暂停后，点「继续」时先把串口接回来，再从断开处接着发
      if (!grbl.connected && grbl.running && grbl.paused) {
        applyMachineCfg();
        const port = getConfig().machine.port;
        try {
          await grbl.connect(port, getConfig().machine.baud);
        } catch (e) {
          const ports = await Grbl.list().catch(() => []);
          if (ports.length === 1) {
            await grbl.connect(ports[0].path, getConfig().machine.baud);
            getConfig().machine.port = ports[0].path;
            saveConfig();
          } else {
            throw new Error(`无法连接 ${port}，请确认机器已插好；也可以先在端口列表里选好端口点「连接」再点「继续」（${e.message}）`);
          }
        }
      }
      return sendJson(res, 200, { ok: true, result: grbl.resume(), status: grbl.snapshot() });
    },

    'stop': async ({ res }) => {
      await grbl.stop();
      return sendJson(res, 200, { ok: true, status: grbl.snapshot() });
    },
  };
}

module.exports = { create };
