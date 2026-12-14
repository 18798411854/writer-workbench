'use strict';
const path = require('path');
const { isInside } = require('../path-safety');

function create(deps) {
  const sendJson = deps.sendJson;
  const readRaw = deps.readRaw;
  const serveFile = deps.serveFile;
  const machineFormat = deps.machineFormat;
  const docxTables = deps.docxTables;
  const docxBlocks = deps.docxBlocks;
  const equipment = deps.equipment;
  const tidySpaces = deps.tidySpaces;
  const tidyBlocks = deps.tidyBlocks;
  const blocksPlainText = deps.blocksPlainText;
  const OUT_DIR = deps.OUT_DIR;
  const state = deps.state;

  return {
    'table/import': async ({ res, body }) => {
      const name = String(body.name || '');
      const b64 = String(body.data || '').replace(/^data:[^;]+;base64,/, '');
      if (!b64) throw new Error('没有收到 Word 文件');
      const buf = Buffer.from(b64, 'base64');
      const strict = body.strictImport !== false;
      const tables = docxTables(buf);
      if (!tables.length) throw new Error('这个 Word 文档里没有找到表格（只支持 .docx）');
      const converted = tables.map((t) => machineFormat.convertTable(t, { strict }));
      return sendJson(res, 200, {
        name,
        tables: converted.map((c) => c.table),
        report: machineFormat.mergeReports(converted.map((c) => c.report)),
      });
    },

    // 手动把当前内容整理成写字机格式；导入时 /api/extract 已自动执行一遍
    'convert': async ({ res, body }) => {
      const mode = String(body.mode || 'text');
      const strict = body.strictImport !== false;
      if (mode === 'doc') {
        const r = machineFormat.convertBlocks(body.blocks, { flattenMath: true, strict });
        return sendJson(res, 200, { blocks: r.blocks, report: r.report });
      }
      if (mode === 'table') {
        const r = machineFormat.convertTable(body.table, { strict });
        return sendJson(res, 200, { table: r.table, report: r.report });
      }
      if (mode === 'regions') {
        const list = Array.isArray(body.regions) ? body.regions : [];
        const reports = [];
        const regions = list.map((raw) => {
          const r = raw && typeof raw === 'object' ? raw : {};
          const c = machineFormat.convertText(r.text, { flattenMath: true, strict });
          reports.push(c.report);
          return { ...r, text: c.text };
        });
        const rem = machineFormat.convertText(
          body.remainder !== undefined ? body.remainder : body.regionRemainder,
          { flattenMath: true, strict }
        );
        reports.push(rem.report);
        return sendJson(res, 200, {
          regions,
          remainder: rem.text,
          report: machineFormat.mergeReports(reports),
        });
      }
      const r = machineFormat.convertText(body.text, { flattenMath: false, strict });
      return sendJson(res, 200, { text: r.text, report: r.report });
    },

    'extract': async ({ req, res, url, body, isRawUpload }) => {
      const name = String(body.name || url.searchParams.get('name') || '');
      const strict = body.strictImport !== false && url.searchParams.get('strictImport') !== '0';
      let buf;
      if (isRawUpload) {
        buf = await readRaw(req);
      } else {
        const b64 = String(body.data || '').replace(/^data:[^;]+;base64,/, '');
        if (!b64) throw new Error('缺少文件内容');
        buf = Buffer.from(b64, 'base64');
      }
      if (!buf || !buf.length) throw new Error('缺少文件内容');
      if (/\.docx$/i.test(name)) {
        // blocks 按文档顺序给出正文段落与表格，前端据此进入「文档」混排。
        // 导入即转换为写字机格式：文档块还原上下标，文本域保留上下标交给公式排版。
        const blocks = tidyBlocks(docxBlocks(buf), { strict });
        const hasTable = blocks.some((b) => b.type === 'table');
        const converted = machineFormat.convertBlocks(blocks, { flattenMath: true, strict });
        const rawText = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
        const textConv = machineFormat.convertText(rawText, { flattenMath: false, strict });
        return sendJson(res, 200, {
          text: textConv.text,
          blocks: converted.blocks,
          converted: true,
          report: hasTable ? converted.report : textConv.report,
          equipment: equipment.detect(blocksPlainText(converted.blocks) || textConv.text),
        });
      }
      const textConv = machineFormat.convertText(
        tidySpaces(buf.toString('utf8').replace(/^\uFEFF/, ''), { strict }),
        { flattenMath: false, strict }
      );
      // 纯文字默认走文字模式，公式排版会处理上下标；
      // 若正文识别到器材会转成文档模式，这里同时给出已还原上下标的文档块。
      const docText = machineFormat.convertText(textConv.text, { flattenMath: true, strict }).text;
      return sendJson(res, 200, {
        text: textConv.text,
        blocks: docText.trim() ? [{ type: 'text', text: docText }] : [],
        converted: true,
        report: textConv.report,
        equipment: equipment.detect(textConv.text),
      });
    },

    // 正文或文档块改动后重新识别器材
    'equipment/detect': async ({ res, body }) => {
      const text = tidySpaces(body.text);
      const blocks = tidyBlocks(body.blocks);
      return sendJson(res, 200, {
        items: equipment.detect(blocksPlainText(blocks) + '\n' + text),
      });
    },

    'download': async ({ res, url }) => {
      const file = url.searchParams.get('file') || state.lastGcodeFile;
      const abs = path.resolve(file);
      if (!isInside(OUT_DIR, abs)) throw new Error('只能下载 out 目录内的文件');
      return serveFile(res, abs, path.basename(abs));
    },
  };
}

module.exports = { create };
