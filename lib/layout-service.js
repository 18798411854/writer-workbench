'use strict';
const fs = require('fs');
const path = require('path');
const { LayoutCache } = require('./layout-cache');

function createLayoutService(deps) {
  const hw = deps.hw;
  const getConfig = deps.getConfig;
  const clampNum = deps.clampNum;
  const fontApi = deps.fontApi;        // { scan, load, resolve }
  const params = deps.params;          // { num, normMarginSet, buildStyle, buildOpt, applyStyleParams, tidySpaces, tidyBlock, tidyBlocks, pickSeed }
  const layoutBlocks = deps.layoutBlocks;
  const equipment = deps.equipment;
  const logger = deps.logger;
  const layoutCache = deps.layoutCache;
  const SIDE_GAP = 6;

  function loadLatinFont(body, opt) {
    // 英文/拉丁字体：混排方案指定的优先，没指定时用 Caveat（开源手写拉丁字体）
    let latinFile = '';
    if (body.latinFont) {
      const want = path.resolve(String(body.latinFont));
      const hit = fontApi.scan().find((f) => path.resolve(f.file) === want);
      if (hit) latinFile = hit.file;
    }
    if (!latinFile) {
      const latin = fontApi.scan().find((f) => /^caveat\.gfont$/i.test(f.name));
      if (latin) latinFile = latin.file;
    }
    if (latinFile) {
      try { opt.latinFont = fontApi.load(latinFile); } catch (e) { /* 忽略 */ }
    }
  }

  function prepare(body) {
    const text = String(body.text || '').replace(/\r\n?/g, '\n');
    const fontFiles = fontApi.resolve(body.fonts);
    const fonts = fontFiles.map(fontApi.load);
    const st = params.buildStyle(body);
    const opt = params.buildOpt(body);
    params.applyStyleParams(st, opt);
    loadLatinFont(body, opt);
    return { text, fontFiles, fonts, st, opt };
  }

  function composeWithFallback(text, fonts, fontFiles, st, opt) {
    let composed = hw.compose(text, fonts, st, opt);
    let missing = composed.missing;
    // 当前字体缺字时，从已安装字库里找包含该字的字体补上，避免纸上出现空档
    const extraFonts = [];
    if (missing && missing.size) {
      const used = new Set(fontFiles.map((f) => path.resolve(f).toLowerCase()));
      // 缺字用其它手写字体补；标准字体不参与自动补字（可在字体列表里手动选用）
      const installed = fontApi.scan(false).filter((ent) => !/标准字体|standard/i.test(ent.name));
      for (const ch of missing.keys()) {
        const cp = ch.codePointAt(0);
        if (extraFonts.some((f) => f.get(cp))) continue;
        for (const ent of installed) {
          const abs = path.resolve(ent.file);
          if (used.has(abs.toLowerCase())) continue;
          let f;
          try { f = fontApi.load(abs); } catch (e) { continue; }
          if (f.get(cp)) {
            extraFonts.push(f);
            used.add(abs.toLowerCase());
            break;
          }
        }
      }
      if (extraFonts.length) {
        composed = hw.compose(text, fonts.concat(extraFonts), st, opt);
        missing = composed.missing;
      }
    }
    return { composed, missing, allFonts: fonts.concat(extraFonts), extraFonts };
  }

  // 区域 / 表格在排版前先按字符覆盖情况补字体，避免每个小框各自补一遍
  function extendFontsForText(text, fonts, fontFiles) {
    const missing = new Map();
    const seen = new Set();
    for (const ch of Array.from(String(text).replace(/\r\n?/g, '\n'))) {
      if (/\s/.test(ch) || seen.has(ch)) continue;
      seen.add(ch);
      const cp = ch.codePointAt(0);
      if (!fonts.some((f) => f.get(cp))) missing.set(ch, 1);
    }
    if (!missing.size) return fonts;

    const extraFonts = [];
    const used = new Set(fontFiles.map((f) => path.resolve(f).toLowerCase()));
    const installed = fontApi.scan(false).filter((ent) => !/标准字体|standard/i.test(ent.name));
    for (const ch of missing.keys()) {
      const cp = ch.codePointAt(0);
      if (extraFonts.some((f) => f.get(cp))) continue;
      for (const ent of installed) {
        const abs = path.resolve(ent.file);
        if (used.has(abs.toLowerCase())) continue;
        let f;
        try { f = fontApi.load(abs); } catch (e) { continue; }
        if (f.get(cp)) {
          extraFonts.push(f);
          used.add(abs.toLowerCase());
          break;
        }
      }
    }
    return extraFonts.length ? fonts.concat(extraFonts) : fonts;
  }

  function countPages(strokes) {
    let totalPages = 1;
    for (const s of strokes) {
      const p = (s.page || 0) + 1;
      if (p > totalPages) totalPages = p;
    }
    return totalPages;
  }

  // 只排版、不生成 G-code：预览、导出和 AI 优化共用同一套排版结果
  function blocksPlainText(blocks) {
    return (Array.isArray(blocks) ? blocks : [])
      .map((b) => {
        if (!b) return '';
        if (b.type === 'table') return layoutBlocks.tableText(layoutBlocks.normTable(b.table));
        if (b.type === 'figure') return String(b.caption || '');
        return String(b.text || '');
      })
      .join('\n');
  }

  // 从 startPage 起，把每页右侧留出器材栏，正文自动在左栏重新折行
  function sidePageOpt(opt, startPage, inset, endPage) {
    const last = Number.isFinite(endPage) ? endPage : Infinity;
    const base = opt.pageProfiles && opt.pageProfiles.length ? opt.pageProfiles : [{
      paperW: opt.paperW || 210,
      paperH: opt.paperH || 297,
      top: opt.margin || 0,
      bottom: opt.margin || 0,
      left: opt.margin || 0,
      right: opt.margin || 0,
    }];
    const profiles = [];
    // 多留几页，文档很长时仍沿用最后一页的右侧栏
    const count = Math.max(32, startPage + 1);
    for (let i = 0; i < count; i++) {
      const src = base[Math.min(i, base.length - 1)];
      const pr = {
        paperW: src.paperW,
        paperH: src.paperH,
        top: src.top || 0,
        bottom: src.bottom || 0,
        left: src.left || 0,
        right: src.right || 0,
      };
      if (i >= startPage && i <= last) pr.right += inset;
      profiles.push(pr);
    }
    return { ...opt, pageProfiles: profiles };
  }

  /*
    决定右侧器材栏从哪一页开始。
    先按整幅版心试排，拿到正文自然结束页；末页太空就往前挪一页，
    器材本身需要多页时也提前开始，让文字和器材大致一起收尾。
  */
  function planEquipmentSide(hw, blocks, fonts, st, opt, count) {
    if (!count) return null;
    const probe = layoutBlocks.buildDocFlow(hw, blocks, fonts, st, opt);
    const endPage = probe.end.page;
    const gEnd = layoutBlocks.pageGeom(opt, endPage);
    const metrics = equipment.sideMetrics(st, gEnd.w, gEnd.h, count);
    if (!metrics) return null;
    // 左栏至少要留出一行十来个字，太窄就退回文末图集
    if (gEnd.w - metrics.colW - SIDE_GAP < 55) return null;

    const used = Math.max(0, probe.end.y - gEnd.top);
    let start = endPage;
    if (used < gEnd.h * 0.35 && endPage > 0) start--;
    start = Math.max(0, Math.min(start, endPage - metrics.pages + 1));
    // 表格跨页时宽度不能中途改变：器材从跨页表格结束后的下一页开始，
    // 避免整幅表格续写到器材页压住右栏
    for (const sp of (probe.tableSpans || [])) {
      if (sp && sp.start < start && sp.end >= start) start = sp.end + 1;
    }
    if (start > endPage) return null;

    const gStart = layoutBlocks.pageGeom(opt, start);
    if (gStart.h < metrics.titleH + metrics.rowH) return null;
    // 只有表格可能从前一页整幅续写过来；没有表格或从首页开始时无需检查
    const hasTable = blocks.some((b) => b && b.type === 'table');
    if (start === 0 || !hasTable) {
      return { start, metrics, opt: sidePageOpt(opt, start, metrics.colW + SIDE_GAP) };
    }
    // 跨页表格的宽度不能中途改变：如果表格从上一页续写到器材起始页，
    // 会整幅压到右栏。这里逐页检查，遇到伸进器材栏的内容就把起始页往后顺延。
    for (let attempt = 0; attempt < 6; attempt++) {
      const sideOpt = sidePageOpt(opt, start, metrics.colW + SIDE_GAP);
      const laid = layoutBlocks.buildDocFlow(hw, blocks, fonts, st, sideOpt);
      let badPage = -1;
      for (const s of laid.strokes) {
        const pg = Number(s.page) || 0;
        if (pg < start) continue;
        const g = layoutBlocks.pageGeom(sideOpt, pg);
        // 正常文字行尾允许少许出格（lineRightLoose / docRightWave），
        // 这里只拦明显伸进器材栏的内容，如整幅表格
        const limit = g.left + g.w + Math.max(2.5, st.size * 0.8);
        for (const p of s.pts) {
          if (p[0] > limit) { badPage = Math.max(badPage, pg); break; }
        }
      }
      if (badPage < 0) return { start, metrics, opt: sideOpt };
      start = badPage + 1;
      if (start > endPage) return null;
    }
    return null;
  }

  // 检查最终版面里是否有正文/表格伸进器材栏（跨页表格最常见）
  function sideIntrudes(r, side, st, endPage) {
    const tol = Math.max(2.5, st.size * 0.8);
    for (const s of r.strokes) {
      const pg = Number(s.page) || 0;
      if (pg < side.start || pg > endPage) continue;
      const g = layoutBlocks.pageGeom(side.opt, pg);
      const limit = g.left + g.w + tol;
      for (const p of s.pts) {
        if (p[0] > limit) return true;
      }
    }
    return false;
  }

  // 统一正文/分块/分区/表格的写法：缓存签名与实际排版必须处理同一份数据
  function normalizeLayoutBody(body) {
    const strict = body.strictImport !== false;
    body.text = params.tidySpaces(body.text, { strict });
    if (Array.isArray(body.blocks)) body.blocks = params.tidyBlocks(body.blocks, { strict });
    if (Array.isArray(body.regions)) {
      body.regions = body.regions.map((r) => (r && typeof r === 'object'
        ? { ...r, text: params.tidySpaces(r.text, { strict }) }
        : r));
    }
    if (body.table && typeof body.table === 'object') {
      body.table = params.tidyBlock({ type: 'table', table: body.table }, { strict }).table;
    }
  }

  // 影响排版结果的全部输入：内容、版式、字体文件（含修改时间）与已装字库
  function layoutSignature(body) {
    const { fontFiles, st, opt } = prepare(body);
    const fonts = fontFiles.map((f) => {
      try {
        const s = fs.statSync(f);
        return [f, s.size, s.mtimeMs];
      } catch (e) {
        return [f, 0, 0];
      }
    });
    const installed = fontApi.scan(false).map((e) => [e.file, e.bytes]);
    return LayoutCache.keyOf({
      v: 1,
      mode: ['regions', 'table', 'doc'].includes(body.layoutMode) ? body.layoutMode : 'text',
      text: String(body.text == null ? '' : body.text),
      blocks: body.blocks || null,
      regions: body.regions || null,
      table: body.table || null,
      equipmentKeys: body.equipmentKeys || null,
      equipmentInclude: body.equipmentInclude,
      equipmentSide: body.equipmentSide,
      handIndent: body.strictImport === false && body.handIndent !== false,
      strictImport: body.strictImport !== false,
      showRegions: body.showRegions === true,
      continueAfterRegions: body.continueAfterRegions,
      regionRemainder: body.regionRemainder,
      st,
      opt,
      fonts,
      installed,
    });
  }

  function composeLayout(body) {
    normalizeLayoutBody(body);
    const sig = layoutSignature(body);
    const hit = layoutCache.get(sig);
    if (hit) {
      logger.info('排版缓存命中', sig.slice(0, 8));
      return hit;
    }
    const result = composeLayoutCore(body);
    let points = 0;
    for (const s of result.strokes) points += s.pts.length;
    layoutCache.set(sig, result, points);
    return result;
  }

  function composeLayoutCore(body) {
    // 导入或粘贴的中文文档去掉中英/数字之间的手打空格，避免字距被撑大
    normalizeLayoutBody(body);
    const mode = ['regions', 'table', 'doc'].includes(body.layoutMode) ? body.layoutMode : 'text';
    const { text, fontFiles, fonts, st, opt } = prepare(body);
    const base = { mode, text, st, opt };
    const handIndent = body.strictImport === false && body.handIndent !== false;
    // 短方程式居中按首页正文宽度计算；后续页纸张不同时仍以首页为准
    const geom0 = layoutBlocks.pageGeom(opt, 0);
    const flowWidth = opt.width > 0 ? Math.min(opt.width, geom0.w) : geom0.w;

    if (mode === 'text') {
      if (!text.trim()) throw new Error('没有要写的文字');
      const laidText = handIndent ? layoutBlocks.indentParagraphs(text) : text;
      const centeredText = layoutBlocks.centerEquationLines(laidText, flowWidth, st.size);
      const kept = composeWithFallback(centeredText, fonts, fontFiles, st, opt);
      if (!kept.composed.strokes.length) throw new Error('没有生成任何笔画，请检查字体是否包含这些字');
      return {
        ...base,
        text: centeredText,
        strokes: kept.composed.strokes,
        missing: kept.missing,
        allFonts: kept.allFonts,
        extraFonts: kept.extraFonts,
        seed: kept.composed.seed,
      };
    }

    // 文档混排：正文段落与 Word 里的表格按导入顺序连续排版
    if (mode === 'doc') {
      const blocks = (Array.isArray(body.blocks) ? body.blocks : [])
        .filter((b) => b && typeof b === 'object')
        .map((b, bi) => {
          if (b.type === 'table') return { type: 'table', table: layoutBlocks.normTable(b.table) };
          if (b.type === 'figure') {
            return {
              type: 'figure',
              image: String(b.image || ''),
              mime: b.mime || 'image/png',
              widthMm: Number(b.widthMm) || 0,
              heightMm: Number(b.heightMm) || 0,
              float: b.float === 'right' ? 'right' : '',
              frameWmm: Number(b.frameWmm) || 0,
              caption: String(b.caption || ''),
            };
          }
          const raw = String(b.text == null ? '' : b.text);
          return {
            type: 'text',
            text: layoutBlocks.formatDocText(hw, raw, fonts, st, opt, flowWidth, {
              handIndent,
              // 同一篇文档同一个 seed：公式组左右位置稳定，换 seed 才重新错落
              seed: (opt.seed === null || opt.seed === undefined ? '' : String(opt.seed)) + '|doc|' + bi,
            }),
          };
        });
      if (!blocks.length) throw new Error('文档里还没有内容，请先导入 Word');
      const allText = blocks
        .map((b) => (b.type === 'table'
          ? layoutBlocks.tableText(b.table)
          : (b.type === 'text' ? b.text : (b.type === 'figure' ? b.caption : ''))))
        .join('\n');
      const hasFigure = blocks.some((b) => b.type === 'figure');
      if (!allText.replace(/\s/g, '') && !hasFigure) throw new Error('文档里还没有内容，请先导入 Word');
      // 文末器材图：前端传入选中的器材，按文档顺序画在最后一个字之后
      const eqKeys = (Array.isArray(body.equipmentKeys) ? body.equipmentKeys : [])
        .map(String)
        .filter((k, i, arr) => equipment.has(k) && arr.indexOf(k) === i)
        .slice(0, 60);
      const eqOn = body.equipmentInclude !== false && eqKeys.length > 0;
      const eqNames = eqOn ? eqKeys.map((k) => equipment.nameOf(k)).join('') : '';
      const allFonts = extendFontsForText(allText + '\n' + eqNames, fonts, fontFiles);
      // 左文右图：右侧留出器材栏，正文在左栏重新折行；纸张太窄时自动退回文末
      let layoutOpt = opt;
      let side = null;
      if (eqOn && body.equipmentSide === true) {
        side = planEquipmentSide(hw, blocks, allFonts, st, opt, eqKeys.length);
        if (side) layoutOpt = side.opt;
      }
      let r = layoutBlocks.buildDocFlow(hw, blocks, allFonts, st, layoutOpt);
      let equipmentCount = 0;
      let eqResult = null;
      if (eqOn) {
        eqResult = side
          ? equipment.build(hw, eqKeys, allFonts, st, layoutOpt, null, {
            mode: 'side',
            page: side.start,
            w: side.metrics.colW,
            gap: SIDE_GAP,
            // 正文写完后，器材续页改用整幅宽度，避免左侧一直空着
            fullFromPage: Math.max(side.start, r.end.page + 1),
            cols: side.metrics.cols,
            iconMax: side.metrics.iconMax,
            capSize: side.metrics.capSize,
            titleSize: side.metrics.titleSize,
            gapX: side.metrics.gapX,
            gapY: side.metrics.gapY,
            capH: side.metrics.capH,
          })
          : equipment.build(hw, eqKeys, allFonts, st, layoutOpt, r.end);
        // 器材在最后一页往往只占上半页：右栏只留到器材底部，
        // 下方的正文和表格恢复整幅宽度，后续页也不再收窄
        if (side && r.end.page >= eqResult.end.page) {
          const inset = side.metrics.colW + SIDE_GAP;
          const floatPage = eqResult.end.page;
          const tailOpt = sidePageOpt(opt, side.start, inset, floatPage - 1);
          tailOpt.sideFloat = { page: floatPage, bottom: eqResult.end.y, inset };
          r = layoutBlocks.buildDocFlow(hw, blocks, allFonts, st, tailOpt);
        }
        // 整幅恢复后若仍有内容压到器材栏，直接退回文末，宁可少用右栏也不重叠
        const eqEndPage = eqResult.end.page;
        if (side && sideIntrudes(r, side, st, eqEndPage)) {
          side = null;
          r = layoutBlocks.buildDocFlow(hw, blocks, allFonts, st, opt);
          eqResult = equipment.build(hw, eqKeys, allFonts, st, opt, r.end);
        }
        equipmentCount = eqResult.count;
      }
      const strokes = r.strokes.concat(eqResult ? eqResult.strokes : []);
      if (eqResult) {
        for (const [ch, n] of eqResult.missing) r.missing.set(ch, (r.missing.get(ch) || 0) + n);
      }
      const warnings = r.warnings.concat(eqResult ? eqResult.warnings : []);
      if (!strokes.length) throw new Error('没有生成任何笔画，请检查字体是否包含这些字');
      return {
        ...base,
        strokes,
        missing: r.missing,
        allFonts,
        extraFonts: allFonts.length > fonts.length ? allFonts.slice(fonts.length) : [],
        seed: params.pickSeed(opt, mode + '|' + allText + '|' + eqKeys.join(',') + '|' + JSON.stringify(st)),
        contentBounds: false,
        tableOverflow: r.tableOverflow,
        warnings,
        equipmentCount,
        editLines: r.editLines,
        skipRanges: r.skipRanges,
      };
    }

    if (mode === 'regions') {
      const regions = layoutBlocks.sanitizeRegions(body.regions, st, opt);
      const remainder = body.continueAfterRegions === false ? '' : String(body.regionRemainder || '');
      if (!regions.some((r) => r.text.trim()) && !remainder.trim()) {
        throw new Error('图片分区里还没有文字');
      }
      const allText = regions.map((r) => r.text).join('\n') + '\n' + remainder;
      const allFonts = extendFontsForText(allText, fonts, fontFiles);
      const r = layoutBlocks.composeRegions(hw, regions, allFonts, st, opt, remainder);
      if (!r.strokes.length) throw new Error('没有生成任何笔画，请检查字体是否包含这些字');
      return {
        ...base,
        strokes: r.strokes,
        missing: r.missing,
        allFonts,
        extraFonts: allFonts.length > fonts.length ? allFonts.slice(fonts.length) : [],
        seed: params.pickSeed(opt, mode + '|' + allText + '|' + JSON.stringify(st)),
        regions: r.regions,
        showRegions: body.showRegions === true,
        contentBounds: false,
        warnings: r.warnings,
      };
    }

    const table = layoutBlocks.normTable(body.table);
    const tableTxt = layoutBlocks.tableText(table);
    if (!tableTxt.replace(/\s/g, '')) throw new Error('表格里还没有文字');
    const allFonts = extendFontsForText(tableTxt, fonts, fontFiles);
    const r = layoutBlocks.buildTable(hw, table, allFonts, st, opt);
    if (!r.strokes.length) throw new Error('没有生成任何笔画，请检查字体是否包含这些字');
    return {
      ...base,
      strokes: r.strokes,
      missing: r.missing,
      allFonts,
      extraFonts: allFonts.length > fonts.length ? allFonts.slice(fonts.length) : [],
      seed: params.pickSeed(opt, mode + '|' + tableTxt + '|' + JSON.stringify(st)),
      contentBounds: false,
      tableOverflow: r.tableOverflow,
      warnings: r.warnings,
    };
  }

  function finalize(opts) {
    const {
      composed, missing, allFonts, extraFonts, seed, text, st, opt, body, mode,
      regions, showRegions, tableOverflow, warnings, equipmentCount, editLines, skipRanges,
    } = opts;

    // 从预览里点中的字开始写：丢掉它前面的笔画，页号保持不变
    let source = composed.strokes;
    const startChar = Number(body.startChar);
    if (body.startChar !== undefined && body.startChar !== null && body.startChar !== ''
      && Number.isFinite(startChar)) {
      source = source.filter((s) => Number.isFinite(s.charId) && s.charId >= startChar);
    }

    // 分页：引擎按纸张高度自动换页，每页坐标都从本页顶部重新计算
    let totalPages = 1;
    for (const s of source) {
      const p = (s.page || 0) + 1;
      if (p > totalPages) totalPages = p;
    }
    const page = Math.min(Math.max(0, Math.floor(params.num(body.page, 0))), totalPages - 1);
    // 预览和越界检查都用当前页自己的纸张与留白
    const pageProfile = opt.pageProfiles[Math.min(page, opt.pageProfiles.length - 1)];
    const pagePaperW = pageProfile.paperW;
    const pagePaperH = pageProfile.paperH;
    const strokes = source.filter((s) => (s.page || 0) === page);
    const box = strokes.length ? hw.bboxOf(strokes) : { minX: 0, maxX: 0, minY: 0, maxY: 0 };

    const meta = {
      font: allFonts.map((f) => f.name).join(', '),
      style: body.profile || getConfig().style.profile || 'natural',
      seed,
      size: st.size.toFixed(2),
      lineSpacing: st.lineSpacing.toFixed(2),
    };
    const { gcode, pathLen } = hw.toGcode(strokes, opt, meta);

    let points = 0;
    for (const s of strokes) points += s.pts.length;

    // 估算里计入必须的落笔/抬笔停留，避免预计时间明显偏短
    const dwellPerStroke = Math.max(0, Number(opt.dwellDown) || 0)
      + Math.max(0, Number(opt.dwellUp) || 0);
    const minutes = pathLen / 2000 + strokes.length * (0.004 + dwellPerStroke / 60);
    // 普通文字按版心判断越界；图片分区 / 表格的坐标本身就是按纸面排的，按纸张判断
    const boundX = opts.contentBounds === false ? pagePaperW : pagePaperW - (pageProfile.right || 0);
    const boundY = opts.contentBounds === false ? pagePaperH : pagePaperH - (pageProfile.bottom || 0);
    const overflow = box.maxX > boundX + 0.6 || box.maxY > boundY + 0.6;
    let charCount = Array.from(text.replace(/\s/g, '')).length;
    if (mode === 'text' && Number.isFinite(startChar) && startChar > 0) {
      charCount = Array.from(text).slice(startChar).join('').replace(/\s/g, '').length;
    }
    const stats = {
      chars: charCount,
      lines: text.split('\n').length,
      strokes: strokes.length,
      points,
      gcodeLines: gcode.split('\n').length,
      pathLen: Math.round(pathLen * 10) / 10,
      width: Math.round((box.maxX - box.minX) * 10) / 10,
      height: Math.round((box.maxY - box.minY) * 10) / 10,
      maxX: Math.round(box.maxX * 10) / 10,
      maxY: Math.round(box.maxY * 10) / 10,
      minutes: Math.round(minutes * 10) / 10,
      paperW: pagePaperW,
      paperH: pagePaperH,
      page,
      totalPages,
      overflow,
      missing: Array.from((missing || new Map()).entries()).map(([c, n]) => `${c}×${n}`),
      substituted: (extraFonts || []).map((f) => f.name),
      fonts: allFonts.map((f) => f.name),
    };
    if (regions && regions.length) stats.regions = regions.length;
    if (mode === 'text' && Number.isFinite(startChar) && startChar > 0) stats.startChar = startChar + 1;
    if (tableOverflow !== undefined) stats.tableOverflow = !!tableOverflow;
    if (equipmentCount) stats.equipment = equipmentCount;
    if (warnings && warnings.length) stats.warnings = warnings;

    return {
      strokes,
      missing,
      style: st,
      seed,
      box,
      gcode,
      page,
      totalPages,
      paper: {
        w: pagePaperW,
        h: pagePaperH,
        margin: Math.min(pageProfile.left || 0, pageProfile.top || 0),
        margins: {
          top: pageProfile.top || 0,
          bottom: pageProfile.bottom || 0,
          left: pageProfile.left || 0,
          right: pageProfile.right || 0,
        },
      },
      stats,
      regions: showRegions ? regions : undefined,
      showRegions: !!showRegions,
      // 预览改字：charId → 文本行（普通模式）/ 文档块内行（文档模式）
      edit: mode === 'text'
        ? { mode: 'text', lines: layoutBlocks.lineStartsOf(text).map((c, l) => ({ l, c })) }
        : (mode === 'doc' && Array.isArray(editLines) && editLines.length
          ? { mode: 'doc', lines: editLines, skip: Array.isArray(skipRanges) ? skipRanges : [] }
          : undefined),
    };
  }

  function generate(body) {
    const c = composeLayout(body);
    return finalize({
      composed: { strokes: c.strokes },
      missing: c.missing,
      allFonts: c.allFonts,
      extraFonts: c.extraFonts,
      seed: c.seed,
      text: c.text,
      st: c.st,
      opt: c.opt,
      body,
      mode: c.mode,
      regions: c.regions,
      showRegions: c.showRegions,
      contentBounds: c.contentBounds,
      tableOverflow: c.tableOverflow,
      warnings: c.warnings,
      equipmentCount: c.equipmentCount,
      editLines: c.editLines,
      skipRanges: c.skipRanges,
    });
  }

  /* ------------------------------------------------------------------ */
  /* AI 优化排版：自动压缩字号 / 行距 / 页边距，把内容排进目标页数         */
  /* ------------------------------------------------------------------ */

  // 缩到的最紧参数：字号 3mm、行距 1.2 倍、页边距 5mm
  const FIT = {
    minSize: 3,
    minLineSpacing: 1.2,
    minMargin: 5,
    sizeStep: 0.2,
    lineStep: 0.05,
    levels: [0.2, 0.4, 0.6, 0.8],
  };

  function fitPages(body) {
    // 优化按整篇统计，忽略「从这个字开始写」造成的截断
    const c = composeLayout({ ...body, startChar: undefined });
    return countPages(c.strokes);
  }

  function shrinkMargin(m, t) {
    const from = Math.max(0, params.num(m, 0));
    const to = Math.min(from, FIT.minMargin);
    return Math.round(from + (to - from) * t);
  }

  function fitCandidate(body, t) {
    const size0 = Math.max(FIT.minSize, params.num(body.size, 6));
    const line0 = Math.max(FIT.minLineSpacing, params.num(body.lineSpacing, 1.7));
    const sizeRaw = size0 + (FIT.minSize - size0) * t;
    const size = Math.max(FIT.minSize, Math.round(sizeRaw / FIT.sizeStep) * FIT.sizeStep);
    const lineRaw = line0 + (FIT.minLineSpacing - line0) * t;
    const lineSpacing = Math.max(
      FIT.minLineSpacing,
      Math.round(lineRaw / FIT.lineStep) * FIT.lineStep
    );

    const src = params.normMarginSet(body.margins, params.num(body.margin, 2));
    const margins = {
      top: shrinkMargin(src.top, t),
      bottom: shrinkMargin(src.bottom, t),
      left: shrinkMargin(src.left, t),
      right: shrinkMargin(src.right, t),
    };

    const paperW = Math.max(40, params.num(body.paperW, 210));
    const profileSrc = Array.isArray(body.pageProfiles) ? body.pageProfiles : null;
    let pageProfiles = null;
    if (profileSrc && profileSrc.length) {
      pageProfiles = profileSrc.slice(0, 20).map((raw) => {
        const mg = raw && raw.margins && typeof raw.margins === 'object' ? raw.margins : raw;
        const pm = params.normMarginSet(mg, params.num(body.margin, 2));
        return {
          paperW: Math.max(40, params.num(raw && raw.paperW, paperW)),
          paperH: Math.max(40, params.num(raw && raw.paperH, 297)),
          margins: {
            top: shrinkMargin(pm.top, t),
            bottom: shrinkMargin(pm.bottom, t),
            left: shrinkMargin(pm.left, t),
            right: shrinkMargin(pm.right, t),
          },
        };
      });
    }

    const firstSrc = body.firstPage && typeof body.firstPage === 'object' ? body.firstPage : null;
    let firstPage = firstSrc;
    if (firstSrc) {
      const fm = params.normMarginSet(firstSrc.margins, params.num(body.margin, 2));
      firstPage = {
        ...firstSrc,
        margins: {
          top: shrinkMargin(fm.top, t),
          bottom: shrinkMargin(fm.bottom, t),
          left: shrinkMargin(fm.left, t),
          right: shrinkMargin(fm.right, t),
        },
      };
    }

    // 留白缩小后，折行宽度可以放宽到新的版心；图片分区的文字按区域宽度排，不改折行宽度
    const restW = paperW - margins.left - margins.right - 2;
    const firstW = firstPage
      ? Math.max(40, params.num(firstPage.paperW, paperW)) - firstPage.margins.left - firstPage.margins.right - 2
      : 0;
    const profileW = pageProfiles
      ? Math.max(0, ...pageProfiles.map((p) => p.paperW - p.margins.left - p.margins.right - 2))
      : 0;
    const width0 = Math.max(40, params.num(body.width, 0));
    const widthTo = body.layoutMode === 'regions'
      ? width0
      : Math.max(width0, Math.round(Math.max(restW, firstW, profileW, 40)));
    const width = Math.max(40, Math.min(widthTo, Math.round((width0 + (widthTo - width0) * t) / 5) * 5));

    return { ...body, size, lineSpacing, width, margins, firstPage, pageProfiles: pageProfiles || undefined };
  }

  function fitLayout(body, target) {
    const currentPages = fitPages(body);
    if (currentPages <= target) {
      return { ok: true, unchanged: true, target, currentPages, pages: currentPages, params: null };
    }

    const tight = fitCandidate(body, 1);
    const minPages = fitPages(tight);

    let hit = null;
    let lo = 0;
    for (const t of FIT.levels) {
      const cand = fitCandidate(body, t);
      const pages = fitPages(cand);
      if (pages <= target) {
        hit = { t, cand, pages };
        break;
      }
      lo = t;
    }
    if (!hit && minPages <= target) hit = { t: 1, cand: tight, pages: minPages };

    // 在「最后一个不满足的档位」和「第一个满足的档位」之间再逼近两次，
    // 尽量保留较大的字号，而不是一步压到最紧
    if (hit) {
      let hi = hit.t;
      for (let i = 0; i < 2; i++) {
        const mid = (lo + hi) / 2;
        const cand = fitCandidate(body, mid);
        const pages = fitPages(cand);
        if (pages <= target) {
          hit = { t: mid, cand, pages };
          hi = mid;
        } else {
          lo = mid;
        }
      }
    }

    if (hit) {
      return {
        ok: true,
        unchanged: false,
        target,
        currentPages,
        pages: hit.pages,
        minPages,
        params: layoutParamsOf(hit.cand),
      };
    }

    return {
      ok: false,
      target,
      currentPages,
      pages: minPages,
      minPages,
      params: layoutParamsOf(tight),
      message: `已经压到最紧（字号 ${tight.size.toFixed(1)}mm、行距 ${tight.lineSpacing.toFixed(2)} 倍、页边距 ${FIT.minMargin}mm），仍需 ${minPages} 页`,
    };
  }

  function layoutParamsOf(cand) {
    return {
      size: Number(params.num(cand.size, 6).toFixed(1)),
      lineSpacing: Number(params.num(cand.lineSpacing, 1.7).toFixed(2)),
      width: Math.round(params.num(cand.width, 170)),
      margins: params.normMarginSet(cand.margins, params.num(cand.margin, 2)),
      firstPageMargins: cand.firstPage ? params.normMarginSet(cand.firstPage.margins, params.num(cand.margin, 2)) : null,
      pageProfiles: cand.pageProfiles
        ? cand.pageProfiles.map((p) => ({ paperW: p.paperW, paperH: p.paperH, margins: p.margins }))
        : null,
    };
  }

  // AI 视觉诊断建议的参数：只接收字号/行距/折行宽度/页边距
  function preferredParams(p, body) {
    const src = p && typeof p === 'object' ? p : {};
    return {
      size: Number(clampNum(src.size, 3, 12, params.num(body.size, 6)).toFixed(1)),
      lineSpacing: Number(clampNum(src.lineSpacing, 1.1, 2.6, params.num(body.lineSpacing, 1.7)).toFixed(2)),
      width: Math.round(clampNum(src.width, 40, 190, params.num(body.width, 170))),
      margins: params.normMarginSet(src.margins, params.num(body.margin, 2)),
    };
  }

  function blendLayoutParams(a, b, t) {
    const at = (x, y) => x + (y - x) * t;
    return {
      size: Number(Math.max(3, Math.min(12, Math.round(at(a.size, b.size) / 0.2) * 0.2)).toFixed(1)),
      lineSpacing: Number(Math.max(1.1, Math.min(2.6, Math.round(at(a.lineSpacing, b.lineSpacing) / 0.05) * 0.05)).toFixed(2)),
      width: Math.max(40, Math.min(190, Math.round(at(a.width, b.width) / 5) * 5)),
      margins: {
        top: Math.round(at(a.margins.top, b.margins.top)),
        right: Math.round(at(a.margins.right, b.margins.right)),
        bottom: Math.round(at(a.margins.bottom, b.margins.bottom)),
        left: Math.round(at(a.margins.left, b.margins.left)),
      },
    };
  }

  /*
    AI 视觉诊断专用：在用户设定的目标页数内应用建议。
    1. AI 参数恰好目标页数：直接返回；
    2. 超出目标页数：从 AI 参数继续压缩到目标页数；
    3. 少于目标页数：向原始排版回退放大，尽量恢复到目标页数。
  */
  function fitLayoutPreferred(body, target, preferred) {
    const base = { ...body, ...preferredParams(preferred, body) };
    const basePages = fitPages(base);

    if (basePages === target) {
      return {
        ok: true,
        exact: true,
        unchanged: false,
        target,
        currentPages: basePages,
        pages: basePages,
        params: layoutParamsOf(base),
      };
    }

    if (basePages > target) {
      const r = fitLayout(base, target);
      r.exact = !!r.ok && r.pages === target;
      r.fromPreferred = basePages;
      return r;
    }

    // basePages < target：向原始参数插值放大，找回用户设定的页数
    const loosePages = fitPages(body);
    if (loosePages < target) {
      return {
        ok: true,
        exact: false,
        short: true,
        target,
        currentPages: basePages,
        pages: basePages,
        params: layoutParamsOf(base),
        message: `内容不足以排满 ${target} 页，AI 建议方案为 ${basePages} 页`,
      };
    }

    const baseParams = layoutParamsOf(base);
    const looseParams = layoutParamsOf(body);
    let best = null;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 12; i++) {
      const t = (lo + hi) / 2;
      const p = blendLayoutParams(baseParams, looseParams, t);
      const cand = { ...body, ...p };
      const pages = fitPages(cand);
      if (pages <= target) {
        best = { pages, params: p };
        lo = t;
      } else {
        hi = t;
      }
    }
    if (!best) best = { pages: basePages, params: baseParams };
    return {
      ok: true,
      exact: best.pages === target,
      target,
      currentPages: basePages,
      pages: best.pages,
      params: best.params,
    };
  }

  // 预览点击定位：按字符汇总包围盒，顺带给出该字第一笔的起点
  function hitBoxes(strokes) {
    const map = new Map();
    for (const s of strokes) {
      const id = Number(s.charId);
      if (!Number.isFinite(id) || id < 0 || !s.pts || !s.pts.length) continue;
      let h = map.get(id);
      if (!h) {
        h = {
          c: id,
          l: Number.isFinite(s.lineId) ? s.lineId : 0,
          minX: Infinity,
          minY: Infinity,
          maxX: -Infinity,
          maxY: -Infinity,
          sx: s.pts[0][0],
          sy: s.pts[0][1],
        };
        map.set(id, h);
      }
      for (const p of s.pts) {
        if (p[0] < h.minX) h.minX = p[0];
        if (p[1] < h.minY) h.minY = p[1];
        if (p[0] > h.maxX) h.maxX = p[0];
        if (p[1] > h.maxY) h.maxY = p[1];
      }
    }
    return Array.from(map.values()).map((h) => ({
      c: h.c,
      l: h.l,
      x: +h.minX.toFixed(2),
      y: +h.minY.toFixed(2),
      w: +(h.maxX - h.minX).toFixed(2),
      h: +(h.maxY - h.minY).toFixed(2),
      sx: +h.sx.toFixed(2),
      sy: +h.sy.toFixed(2),
    }));
  }

  function svgOf(result) {
    const paper = result.paper || { w: 0, h: 0, margin: 0 };
    const box = result.box;
    const pad = 3;
    const usePaper = paper.w > 0 && paper.h > 0;
    const vx = usePaper ? -pad : box.minX - pad;
    const vy = usePaper ? -pad : box.minY - pad;
    const vw = usePaper ? paper.w + pad * 2 : Math.max(10, box.maxX - box.minX) + pad * 2;
    const vh = usePaper ? paper.h + pad * 2 : Math.max(10, box.maxY - box.minY) + pad * 2;

    // 与命令行预览共用墨迹渲染：压力和速度会反映为轻微粗细、浓淡变化
    const d = hw.svgInkPaths(result.strokes, (p) => p, 0.36, result.style);

    let bg = '';
    if (usePaper) {
      bg = `<rect x="0" y="0" width="${fmt(paper.w)}" height="${fmt(paper.h)}" fill="#ffffff"/>`;
      const mg = paper.margins || {
        top: paper.margin || 0, bottom: paper.margin || 0, left: paper.margin || 0, right: paper.margin || 0,
      };
      const bw = paper.w - mg.left - mg.right;
      const bh = paper.h - mg.top - mg.bottom;
      if (bw > 0 && bh > 0) {
        bg += `<rect x="${fmt(mg.left)}" y="${fmt(mg.top)}" width="${fmt(bw)}" height="${fmt(bh)}"`
          + ' fill="none" stroke="#dfe3ea" stroke-width="0.3" stroke-dasharray="2 2"/>';
      }
    }

    // 图片分区只在首页画虚线框，方便对照照片里的空白区
    let regionLayer = '';
    if (usePaper && result.showRegions && result.page === 0 && Array.isArray(result.regions) && result.regions.length) {
      regionLayer += '<g fill="rgba(47,107,255,0.05)" stroke="#2f6bff" stroke-width="0.35" stroke-dasharray="2 1.5">';
      for (const r of result.regions) {
        regionLayer += `<rect x="${fmt(r.x)}" y="${fmt(r.y)}" width="${fmt(r.w)}" height="${fmt(r.h)}"/>`;
      }
      regionLayer += '</g><g fill="#2f6bff" font-size="3" font-family="sans-serif">';
      for (const r of result.regions) {
        regionLayer += `<text x="${fmt(r.x + 0.8)}" y="${fmt(r.y + 3.4)}">${Number(r.index) || ''}</text>`;
      }
      regionLayer += '</g>';
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vx)} ${fmt(vy)} ${fmt(vw)} ${fmt(vh)}"`
      + ` width="${Math.round(vw * 3)}" height="${Math.round(vh * 3)}">`
      + bg
      + regionLayer
      + `<g fill="none" stroke="#16181c" stroke-linecap="round" stroke-linejoin="round">${d}</g>`
      + '</svg>';
  }

  function fmt(v) {
    return Number(Number(v).toFixed(3));
  }

  return { loadLatinFont, prepare, composeWithFallback, extendFontsForText, countPages, blocksPlainText, sidePageOpt, planEquipmentSide, sideIntrudes, normalizeLayoutBody, layoutSignature, composeLayout, composeLayoutCore, finalize, generate, fitPages, shrinkMargin, fitCandidate, fitLayout, layoutParamsOf, preferredParams, blendLayoutParams, fitLayoutPreferred, svgOf, hitBoxes };
}

module.exports = { createLayoutService };
