'use strict';
const path = require('path');
const fs = require('fs');

function create(deps) {
  const sendJson = deps.sendJson;
  const readRaw = deps.readRaw;
  const scanFonts = deps.scanFonts;
  const fontDirs = deps.fontDirs;
  const fontDeletable = deps.fontDeletable;
  const fontService = deps.fontService;
  const FONT_EXT = deps.FONT_EXT;
  const resetPreviewPool = deps.resetPreviewPool;
  const applyMachineCfg = deps.applyMachineCfg;
  const ttf2gfont = deps.ttf2gfont;
  const fontConvert = deps.fontConvert;
  const TTF_MODULE = deps.TTF_MODULE;
  const DATA_DIR = deps.DATA_DIR;
  const logger = deps.logger;

  return {
    'fonts': async ({ res, url }) => {
      applyMachineCfg();
      return sendJson(res, 200, {
        fonts: scanFonts(url.searchParams.get('refresh') === '1'),
        dirs: fontDirs,
      });
    },

    'fonts-delete': async ({ res, body }) => {
      const input = Array.isArray(body.files) ? body.files : [body.file];
      const files = input.filter((f) => typeof f === 'string' && f.trim());
      if (!files.length) throw new Error('没有指定要删除的字体');

      const removed = [];
      const failed = [];
      for (const f of files) {
        const abs = path.resolve(f);
        if (!FONT_EXT.test(abs)) {
          failed.push({ file: abs, error: '不是 .gfont 字体文件' });
          continue;
        }
        if (!fontDeletable(abs)) {
          failed.push({ file: abs, error: '不在字体目录内，已拒绝删除' });
          continue;
        }
        try {
          fs.unlinkSync(abs);
          // 清掉字形缓存，否则删掉的字体还能继续预览
          fontService.invalidate(abs);
          removed.push(abs);
        } catch (e) {
          failed.push({ file: abs, error: e.message });
        }
      }
      if (removed.length) console.log('[fonts] 已删除字体: ' + removed.join(', '));
      if (removed.length) resetPreviewPool();
      return sendJson(res, 200, { ok: true, removed, failed, fonts: scanFonts(true) });
    },

    'fonts-import': async ({ req, url, res }) => {
      const rawName = decodeURIComponent(String(url.searchParams.get('name') || req.headers['x-font-name'] || 'font.gfont'));
      const name = rawName.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '') || 'font.gfont';
      const isTtf = /\.(ttf|ttc)$/i.test(name);
      if (!/\.gfont$/i.test(name) && !isTtf) throw new Error('只支持 .gfont 或 .ttf/.ttc 字体文件');

      const buf = await readRaw(req);
      if (!buf || buf.length < 256) throw new Error('文件为空或不是有效的字体');

      let outBuf = buf;
      let outName = name;
      let converted = false;
      let stats = null;

      if (isTtf) {
        if (!ttf2gfont) throw new Error('字体转换模块缺失，请重新安装程序');
        if (buf.readUInt32BE(0) === 0x4f54544f) {
          throw new Error('这是 OTF/CFF 字体，暂不支持，请改用 TTF 字体');
        }
        const convOpt = { charset: 'common', step: 2.0, eps: 0.4 };
        const t0 = Date.now();
        let r;
        try {
          // CPU 密集，放到 Worker 里，转换期间预览/串口轮询不受影响
          r = await fontConvert.convertInWorker(buf, convOpt, TTF_MODULE);
        } catch (e) {
          logger.warn('字体 Worker 转换失败，回退同步转换', e.message);
          r = ttf2gfont.convert(buf, convOpt);
        }
        outBuf = r.buffer;
        outName = name.replace(/\.[^.]+$/, '') + '.gfont';
        converted = true;
        stats = r.stats;
        logger.info('字体转换完成', name, `${Date.now() - t0}ms`);
      }

      const dir = path.join(DATA_DIR, 'fonts');
      fs.mkdirSync(dir, { recursive: true });
      let dst = path.join(dir, outName);
      if (fs.existsSync(dst)) {
        const stem = outName.replace(/\.gfont$/i, '');
        dst = path.join(dir, `${stem}_${Date.now().toString(36)}.gfont`);
      }
      fs.writeFileSync(dst, outBuf);
      const list = scanFonts(true);
      resetPreviewPool();
      return sendJson(res, 200, {
        ok: true,
        file: dst,
        name: path.basename(dst),
        converted,
        stats,
        fonts: list,
      });
    },
  };
}

module.exports = { create };
