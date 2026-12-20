'use strict';
/*
  区域排版与表格绘制。

  思路：把一个空白区 / 一个单元格当成一张很小的纸，交给 hwgen 的 compose()
  正常排版，再把坐标平移到纸张上的目标位置。这样字迹、折行、缺字处理
  都和普通正文完全一致，不需要另写一套排版器。
*/

const lineart = require('./lineart');

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function clamp(v, a, b) {
  return v < a ? a : v > b ? b : v;
}

function addMissing(acc, src) {
  if (!src) return;
  for (const [ch, n] of src) acc.set(ch, (acc.get(ch) || 0) + n);
}

// 每行第一个字符在文本里的位置（按码点计数，与 hwgen 的 charId 一致）
function lineStartsOf(text) {
  const chars = Array.from(String(text == null ? '' : text).replace(/\r\n?/g, '\n'));
  const starts = [0];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

/*
  段首空两格：只补没有缩进的段落，已经带空格 / 全角空格的行保持原样。
  幂等，重复调用不会叠加。
*/
function indentParagraphs(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.trim() && !/^[\s\u3000\u00a0]/.test(line) ? '\u3000\u3000' + line : line))
    .join('\n');
}

/* ---------------- 短方程式居中 ---------------- */

// 去掉行首编号：1. / 1、 / （1） / ① / 一、，方便判断整行是不是方程式
function stripEqNumber(line) {
  return String(line == null ? '' : line).replace(
    /^[\s\u3000]*(?:[（(]\s*\d+\s*[）)]|\d+\s*[.、．]|[①-⑳]|[一二三四五六七八九十]{1,3}[、.．])\s*/,
    ''
  );
}

/*
  整行都是化学方程式时才返回 true。
  行里一旦出现“现象是”“生成”等叙述文字，就不当方程式，避免把正文居中。
*/
function isEquationLine(line) {
  const core = stripEqNumber(line).trim();
  if (!core) return false;
  if (!/[=→←⇌⇄⇋]/.test(core) && !/->/.test(core)) return false;
  // 只允许化学式、系数、电荷、状态符号、括号和少量条件字
  const rest = core
    .replace(/[\s\u3000]/g, '')
    .replace(/[0-9A-Za-z+\-=→←⇌⇄⇋↑↓·.()\[\]/%,，。；;:：、（）△Δ浓稀固液气加热高温点燃催化剂]/g, '');
  if (rest) return false;
  if (!/[A-Z]/.test(core)) return false;
  // 折行后的残段（以 + = → 开头）不单独居中
  const first = core[0];
  if (!first || /[+\-=→←⇌⇄⇋↑↓]/.test(first)) return false;
  return true;
}

/*
  方程式自身的宽度估算：空格按 0.45 字宽、箭头按 1.25 字宽，
  比通用 textUnits 更接近实际落笔宽度，避免把长方程式误判成“短行”。
*/
function eqUnits(str) {
  let n = 0;
  for (const ch of Array.from(String(str || ''))) {
    if (ch === '\u3000') n += 1;
    else if (/\s/.test(ch)) n += 0.45;
    else if (/[→←⇌⇄⇋↑↓]/.test(ch)) n += 1.25;
    else if (/[+\-=]/.test(ch)) n += 0.6;
    else if (/[A-Za-z0-9]/.test(ch)) n += 0.6;
    else n += charUnits(ch);
  }
  return n;
}

/*
  表题（表3-13 ...）：人写报告时会把表名写在表格正上方并居中，
  这里同样用全角空格推到版心中间；图题、公式行保持各自原有规则。
*/
function isTableCaptionLine(line) {
  const core = String(line == null ? '' : line).replace(/^[\s\u3000]*/, '').trim();
  if (!/^表\s*\d/.test(core)) return false;
  // 只认短表题：正文里引用表格的句子（带句读、较长）不居中
  if (core.length > 30 || /[。！？；，、]/.test(core)) return false;
  return true;
}

/*
  短化学方程式居中：用全角空格把整行推到行宽中间。
  - 只处理整行都是方程式的行，普通正文不动
  - 超过行宽 75% 的长方程式不居中，避免居中后反而折行
  - 行首已有较多手工缩进（超过两格）时保持原样
  - 不写入文档，只在排版时生成居中副本，改字号/纸张后会重新计算
*/
function centerEquationLines(text, width, size) {
  const w = Math.max(1, Number(width) || 0);
  const sz = Math.max(1, Number(size) || 1);
  const avail = w / sz;
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const caption = isTableCaptionLine(line);
      if (!caption && !isEquationLine(line)) return line;
      const lead = (line.match(/^[\s\u3000]*/) || [''])[0];
      if (/\t/.test(lead) || textUnits(lead) > 2.2) return line;
      const core = line.slice(lead.length).replace(/[ \t]+$/, '');
      const u = caption ? textUnits(core) : eqUnits(core);
      if (!u || u > avail * (caption ? 0.94 : 0.75)) return line;
      const pad = Math.max(0, (avail - u) / 2);
      const full = Math.floor(pad);
      const rest = pad - full;
      return '\u3000'.repeat(full) + (rest >= 0.5 ? ' ' : '') + core;
    })
    .join('\n');
}

/* ---------------- 文档模式：标题 / 公式 / 式号 / 引导句排版 ---------------- */

const DOC_HEADING_RE = /^[一二三四五六七八九十]+、/;

// 文档模式下判断一行是不是独占一行的展示公式
function isDisplayFormulaLine(core) {
  const t = String(core || '').trim();
  if (!t || t.length > 120) return false;
  if (DOC_HEADING_RE.test(t)) return false;
  if (/^[（(]\s*\d+\s*[）)]/.test(t) || /^\d+\s*[.、．]/.test(t)) return false;
  if (/^(答|解|证明|注)[：:]/.test(t)) return false;
  if (/[。！？；，、：]/.test(t)) return false;
  if (!/[=→←⇌⇄⇋≈]/.test(t)) return false;
  if (!/[A-Za-z0-9α-ωΑ-ΩΔΣ]/.test(t)) return false;
  if (/^(式中|其中|因为|所以|由于|根据|由式|将|代入|整理得|解得|可得)/.test(t)) return false;
  let cjk = 0;
  for (const ch of t) if (/[\u4e00-\u9fff]/.test(ch)) cjk++;
  return cjk <= 8;
}

/*
  文档模式的整行版式处理：
  - 标题行去掉缩进（字号放大由 buildDocFlow 负责）
  - 表题按实测墨迹宽度居中
  - 展示公式居中；带式号 (3-7) 的公式居中、式号统一靠右
  - 「以……为例：」前面补两格缩进，和正文一致
  其他正文行保持导入时的缩进。量宽用 hw.compose 实测，比按字格估算准确。
*/
function formatDocText(hw, text, fonts, st, opt, width, opts) {
  const o = opts || {};
  const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const base = o.handIndent ? indentParagraphs(raw) : raw;
  const w = Math.max(10, Number(width) || 0);
  const size = Math.max(1, Number(st.size) || 1);
  // 量宽用去掉随机字号/宽度抖动的样式，否则同一条公式换一行就会量出 5% 的差别，
  // 留白算不准、式号容易被挤到下一行
  const measureSt = {
    ...st,
    scaleDrift: 0,
    charScale: 0,
    charWidthVar: 0,
    charAspect: 0,
    charSizeTrend: 0,
    trackJitter: 0,
    trackWander: 0,
  };
  const measureCache = new Map();
  const measure = (str) => {
    if (!str) return { width: 0, minX: 0 };
    if (measureCache.has(str)) return measureCache.get(str);
    let res = { width: 0, minX: 0 };
    try {
      const boxH = Math.max(size * 5, size * (st.lineSpacing || 1.5) * 2 + 6);
      const r = hw.compose(str, fonts, boxStyle(measureSt), boxOpt(opt, Math.max(1200, w * 2), boxH, 7));
      const bb = hw.bboxOf(r.strokes || []);
      if (Number.isFinite(bb.minX) && Number.isFinite(bb.maxX)) {
        res = { width: Math.max(0, bb.maxX - bb.minX), minX: bb.minX };
      }
    } catch (e) { /* 量宽失败就退回原行 */ }
    measureCache.set(str, res);
    return res;
  };
  // 用全角空格（1em）和半角空格（约 0.45em）拼出接近目标 em 的缩进；宁少勿多，避免把行顶到下一行
  const padChoices = (em) => {
    const out = [];
    const baseFull = Math.max(0, Math.floor(em + 1e-6));
    for (let full = Math.max(0, baseFull - 1); full <= baseFull + 1; full++) {
      for (let sp = 0; sp <= 4; sp++) {
        const val = full + 0.45 * sp;
        if (val < 0 || val > em + 0.8) continue;
        const str = '\u3000'.repeat(full) + ' '.repeat(sp);
        if (!out.some((x) => Math.abs(x.val - val) < 1e-6)) out.push({ str, val });
      }
    }
    if (!out.some((x) => x.val <= em + 1e-6)) out.push({ str: '\u3000'.repeat(baseFull), val: baseFull });
    return out;
  };
  const padStr = (em) => {
    if (!(em > 0.08)) return '';
    let best = null;
    for (const c of padChoices(em)) {
      if (c.val > em + 1e-6) continue;
      if (!best || c.val > best.val) best = c;
    }
    return best ? best.str : '';
  };
  const lines = base.split('\n');
  const formatted = lines.map((line) => {
    if (!line.trim()) return line;
    const lead = (line.match(/^[\s\u3000]*/) || [''])[0];
    const core = line.slice(lead.length).replace(/[ \t]+$/, '');
    const trimmed = core.trim();
    if (!trimmed) return '';
    // 标题：保持顶格，字号由 buildDocFlow 放大
    if (DOC_HEADING_RE.test(trimmed) && trimmed.length <= 30) return trimmed;
    // 表题：实测宽度后居中
    if (isTableCaptionLine(trimmed)) {
      const mc = measure(trimmed);
      if (mc.width > 0 && mc.width <= w - size * 0.9) {
        return padStr((w - mc.width) / 2 / size - mc.minX / size) + trimmed;
      }
      return trimmed;
    }
    // 「以……为例：」这类引导句与正文一样缩进两格
    if (/^以.{1,40}为例[：:]$/.test(trimmed)) {
      const leadEm = Array.from(lead).reduce((n, c) => n + (c === '\u3000' ? 1 : c === ' ' ? 0.45 : 0), 0);
      return leadEm >= 1.8 ? line : '\u3000\u3000' + trimmed;
    }
    // 展示公式
    if (isDisplayFormulaLine(trimmed)) {
      let formula = trimmed;
      let eqNum = '';
      const mNum = trimmed.match(/^(.*?)[ \t\u3000]+([（(]\s*\d+\s*[-–—]\s*\d+\s*[）)])$/);
      if (mNum && mNum[1].trim()) {
        formula = mNum[1].trim();
        eqNum = mNum[2];
      }
      const mf = measure(formula);
      const mn = eqNum ? measure(eqNum) : { width: 0, minX: 0 };
      if (!mf.width) return formula + (eqNum ? ' ' + eqNum : '');
      if (eqNum) {
        const gapMin = size * 0.8;
        // 行首/行尾的随机漂移 + 每个字实测宽度的随机浮动，统一留出余量，
        // 避免实测偏窄时最后一位式号被挤到下一行
        const jitterSafe = size * (1.0 + Math.max(0, Number(st.lineRightLoose) || 0))
          + Math.max(0, Number(st.edgeJitter) || 0) * 1.5;
        const mfAdv = mf.width + size * 0.05;
        const mnAdv = mn.width + size * 0.05;
        const totalEm = (w - jitterSafe - mfAdv - mnAdv) / size;
        if (totalEm < 0.6) return formula + ' ' + eqNum;
        const centerL = Math.max(0, ((w - mf.width) / 2 - mf.minX) / size);
        const targetL = Math.min(centerL, totalEm - gapMin / size);
        let best = null;
        for (const lc of padChoices(Math.max(0, targetL))) {
          const rightEm = Math.max(0, totalEm - lc.val);
          for (const rc of padChoices(rightEm)) {
            if (lc.val + rc.val > totalEm + 1e-6) continue;
            const err = Math.abs(lc.val - targetL) + Math.abs(lc.val + rc.val - totalEm) * 1.6;
            if (!best || err < best.err) best = { l: lc.str, r: rc.str, err };
          }
        }
        if (!best) return formula + ' ' + eqNum;
        return best.l + formula + best.r + eqNum;
      }
      if (mf.width <= w - size * 2.8) {
        return padStr(((w - mf.width) / 2 - mf.minX) / size) + formula;
      }
      // 一行放不下的长公式：在运算符前折成两行，各自居中，避免自然折行后第二行顶到最左边
      const maxW = w - size * 2.6;
      const splits = [];
      for (let k = 1; k < formula.length - 1; k++) {
        if (formula[k] !== ' ') continue;
        let j = k + 1;
        while (j < formula.length && formula[j] === ' ') j++;
        if (!/[=/+\-×·≈→]/.test(formula[j] || '')) continue;
        const left = formula.slice(0, k).trim();
        const right = formula.slice(j).trim();
        if (!left || !right) continue;
        const ml = measure(left).width;
        const mr = measure(right).width;
        if (ml > maxW || mr > maxW) continue;
        splits.push({ left, right, score: Math.max(ml, mr) + Math.abs(ml - mr) * 0.15 });
      }
      if (splits.length) {
        splits.sort((a, b) => a.score - b.score);
        const { left, right } = splits[0];
        const ml = measure(left);
        const mr = measure(right);
        const l1 = padStr(((w - ml.width) / 2 - ml.minX) / size) + left;
        const l2 = padStr(((w - mr.width) / 2 - mr.minX) / size) + right;
        return l1 + '\n' + l2;
      }
      return formula;
    }
    return line;
  }).join('\n');
  return alignFormulaGroups(formatted, {
    w,
    size,
    measure,
    padChoices,
    padStr,
    seedKey: o.seed,
    lineRightLoose: st.lineRightLoose,
    edgeJitter: st.edgeJitter,
  });
}

/*
  公式组对齐：
  - 连续的展示公式行（含式号主公式和无号续算行）作为一组，共用一个组中心；
  - 组中心由 seed 做 ±0.3em 的确定性偏移，避免每行、每组都在正中间像印刷体；
  - 无号续行按主公式的等号位置对齐，没有等号时与主公式同一左起笔；
  - 带号公式仍居中并让式号靠右，行宽不够时自动往左让。
*/
function hashOffsetEm(key) {
  let h = 2166136261;
  const s = String(key == null ? 'doc' : key);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const v = ((h >>> 0) % 997) / 996;
  return (v * 2 - 1) * 0.3;
}

function alignFormulaGroups(text, ctx) {
  const { w, size, measure, padChoices, padStr, seedKey } = ctx;
  const arr = String(text == null ? '' : text).split('\n');
  const info = arr.map((line) => {
    const lead = (line.match(/^[\s\u3000]*/) || [''])[0];
    const trimmed = line.slice(lead.length).trim();
    if (!trimmed) return null;
    if (DOC_HEADING_RE.test(trimmed)) return null;
    if (isTableCaptionLine(trimmed)) return null;
    if (/^以.{1,40}为例[：:]$/.test(trimmed)) return null;
    if (!isDisplayFormulaLine(trimmed)) return null;
    let formula = trimmed;
    let eqNum = '';
    const mNum = trimmed.match(/^(.*?)[ \t\u3000]+([（(]\s*\d+\s*[-–—]\s*\d+\s*[）)])$/);
    if (mNum && mNum[1].trim()) {
      formula = mNum[1].trim();
      eqNum = mNum[2];
    }
    const mf = measure(formula);
    const mn = eqNum ? measure(eqNum) : { width: 0, minX: 0 };
    if (!mf.width) return null;
    const eqAt = formula.indexOf('=');
    const preW = eqAt > 0 ? measure(formula.slice(0, eqAt)).width : -1;
    return { formula, eqNum, mf, mn, preW };
  });

  const maxEmFor = (mf) => Math.max(0, (w - mf.width - size * 0.7) / size);
  const padEm = (em, capEm) => {
    if (!(em > 0.08)) return '';
    let best = null;
    for (const c of padChoices(em + 0.5)) {
      if (c.val > capEm + 1e-6) continue;
      const err = Math.abs(c.val - em);
      if (!best || err < best.err) best = { str: c.str, val: c.val, err };
    }
    if (best) return best.str;
    return padStr(Math.min(em, capEm));
  };

  let i = 0;
  while (i < arr.length) {
    if (!info[i]) { i++; continue; }
    let j = i;
    const group = [];
    while (j < arr.length && info[j]) {
      group.push({ idx: j, ...info[j] });
      j++;
    }
    const offEm = hashOffsetEm((seedKey || 'doc') + '|g' + i);
    const centerMid = w / 2 + offEm * size;
    const anchor = group.find((g) => g.eqNum)
      || group.reduce((a, b) => (b.mf.width > a.mf.width ? b : a), group[0]);
    const centerLOf = (g) => Math.max(0, (centerMid - g.mf.width / 2 - g.mf.minX) / size);
    const anchorLead = centerLOf(anchor);
    const anchorEqEm = anchor.preW >= 0 ? anchorLead + anchor.preW / size : -1;

    group.forEach((g) => {
      const capEm = maxEmFor(g.mf);
      if (g.eqNum) {
        const gapMin = size * 0.8;
        const jitterSafe = size * (1.0 + Math.max(0, Number(ctx.lineRightLoose) || 0))
          + Math.max(0, Number(ctx.edgeJitter) || 0) * 1.5;
        const mfAdv = g.mf.width + size * 0.05;
        const mnAdv = g.mn.width + size * 0.05;
        const totalEm = (w - jitterSafe - mfAdv - mnAdv) / size;
        if (totalEm < 0.6) { arr[g.idx] = g.formula + ' ' + g.eqNum; return; }
        const targetL = Math.min(centerLOf(g), Math.max(0, totalEm - gapMin / size));
        let best = null;
        for (const lc of padChoices(Math.max(0, targetL))) {
          const rightEm = Math.max(0, totalEm - lc.val);
          for (const rc of padChoices(rightEm)) {
            if (lc.val + rc.val > totalEm + 1e-6) continue;
            const err = Math.abs(lc.val - targetL) + Math.abs(lc.val + rc.val - totalEm) * 1.6;
            if (!best || err < best.err) best = { l: lc.str, r: rc.str, err };
          }
        }
        arr[g.idx] = best ? best.l + g.formula + best.r + g.eqNum : g.formula + ' ' + g.eqNum;
        return;
      }
      // 折行的后半段以运算符开头（/ × + -）：它是同一公式的延续，跟组中心对齐而不做等号对齐
      const contLine = /^[\/×·+*\-–]/.test(g.formula);
      // 无号续行：按锚行的等号位置对齐（wantEm 在版心内时）
      const wantEm = !contLine && anchorEqEm >= 0 && g !== anchor && g.preW >= 0
        ? anchorEqEm - g.preW / size : -1;
      if (wantEm >= 0 && wantEm <= capEm) {
        arr[g.idx] = padEm(wantEm, capEm) + g.formula;
        return;
      }
      if (g === anchor) {
        arr[g.idx] = padEm(centerLOf(g), capEm) + g.formula;
        return;
      }
      // 没有等号、或按等号对齐会缩到版心外（长公式折行的后半段）：跟组中心对齐，不能顶到最左
      if (g.preW < 0 || wantEm < 0) {
        arr[g.idx] = padEm(centerLOf(g), capEm) + g.formula;
        return;
      }
      if (anchorLead <= capEm) {
        arr[g.idx] = padEm(anchorLead, capEm) + g.formula;
        return;
      }
      arr[g.idx] = padEm(centerLOf(g), capEm) + g.formula;
    });
    i = j;
  }
  return arr.join('\n');
}

// 小区域排版时关掉会让文字漂出框的随机量：页边抖动、页首随机下移
// orphanLineGuard 会把最后一行强行留在页底，在表格/分区里会压出纸边，这里一并关掉
function boxStyle(st) {
  return {
    ...st,
    pageMarginJitter: 0,
    pageMarginDrift: 0,
    docMarginTrend: 0,
    pageTopClear: 0,
    pageHeadGap: 0,
    pageLeftJitter: 0,
    orphanLineGuard: 0,
  };
}

/*
  整页正文：保留小框排版的安全限制，但允许每段/每页起笔位置
  有很小的上下浮动，避免每页都从同一个高度下笔。
*/
function flowStyle(st) {
  return {
    ...boxStyle(st),
    pageMarginJitter: 0.9,
    pageTopClear: 0.12,
  };
}

function boxOpt(baseOpt, w, h, seed) {
  const width = Math.max(2, num(w, 2));
  const height = Math.max(2, num(h, 2));
  return {
    ...baseOpt,
    width,
    margin: 0,
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
    paperW: width,
    paperH: height,
    pageProfiles: [{ paperW: width, paperH: height, top: 0, bottom: 0, left: 0, right: 0 }],
    seed: seed === undefined ? baseOpt.seed : seed,
    chem: false,
    // 小框里同样要认化学式：文档里的 S2O82-、I- 不能退化成普通字符
    autoFormula: baseOpt.autoFormula !== false,
    docTransform: false,
    origin: [0, 0],
  };
}

function composeBox(hw, text, fonts, st, opt, w, h, seed, style) {
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const composed = hw.compose(src, fonts, style || boxStyle(st), boxOpt(opt, w, h, seed));
  const strokes = composed.strokes || [];
  let pages = 1;
  for (const s of strokes) {
    const p = (s.page || 0) + 1;
    if (p > pages) pages = p;
  }
  return {
    strokes,
    missing: composed.missing || new Map(),
    seed: composed.seed,
    box: composed.box,
    pages,
  };
}

function seedFor(opt, key) {
  const base = opt.seed;
  return (base === undefined || base === null || base === '')
    ? 'box|' + key
    : String(base) + '|' + key;
}

function baseProfile(opt) {
  if (opt.pageProfiles && opt.pageProfiles.length) return opt.pageProfiles[0];
  return {
    paperW: opt.paperW || 210,
    paperH: opt.paperH || 297,
    top: opt.margin || 0,
    bottom: opt.margin || 0,
    left: opt.margin || 0,
    right: opt.margin || 0,
  };
}

// 当前页的版心：每页可以有不同纸张与留白
function pageGeom(opt, pg) {
  const profiles = opt.pageProfiles && opt.pageProfiles.length ? opt.pageProfiles : null;
  const pr = profiles ? profiles[Math.min(Math.max(0, pg | 0), profiles.length - 1)] : null;
  const left = pr ? (pr.left || 0) : (opt.margin || 0);
  const top = pr ? (pr.top || 0) : (opt.margin || 0);
  const paperW = pr ? (pr.paperW || 210) : (opt.paperW || 210);
  const paperH = pr ? (pr.paperH || 297) : (opt.paperH || 297);
  const right = pr ? (pr.right || 0) : (opt.margin || 0);
  const bottom = pr ? (pr.bottom || 0) : (opt.margin || 0);
  return {
    left,
    top,
    right,
    bottom,
    paperW,
    paperH,
    w: Math.max(10, paperW - left - right),
    h: Math.max(10, paperH - top - bottom),
  };
}

function sanitizeRegions(input, st, opt) {
  const arr = Array.isArray(input) ? input : [];
  const prof = baseProfile(opt);
  const out = [];
  for (const raw of arr) {
    if (out.length >= 60) break;
    if (!raw || typeof raw !== 'object') continue;
    if (raw.enabled === false) continue;
    const x = clamp(num(raw.x, 0), 0, prof.paperW);
    const y = clamp(num(raw.y, 0), 0, prof.paperH);
    const w = clamp(num(raw.w, 0), 0, prof.paperW - x);
    const h = clamp(num(raw.h, 0), 0, prof.paperH - y);
    if (w < 2 || h < 2) continue;
    out.push({
      x,
      y,
      w,
      h,
      text: String(raw.text == null ? '' : raw.text),
      enabled: true,
      index: out.length + 1,
    });
  }
  return out;
}

// 阅读顺序：先按行（y 差 < 2mm 视为同一行），再按 x
function readingOrder(regions) {
  const idx = regions.map((r, i) => i);
  idx.sort((a, b) => {
    const A = regions[a];
    const B = regions[b];
    if (Math.abs(A.y - B.y) > 2) return A.y - B.y;
    return A.x - B.x;
  });
  return idx;
}

/*
  自动把正文分配进空白区：每区最多做一次 compose。
  超出区域的内容按分页后的最小 charId 切开，留给下一个区域。
*/
function fillRegions(hw, text, fonts, st, opt, regions) {
  const list = regions.map((r) => ({ ...r, text: '' }));
  const order = readingOrder(list);
  const warnings = [];
  const missing = new Map();
  let remaining = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/^\s+/, '');

  for (const i of order) {
    if (!remaining.trim()) break;
    const r = list[i];
    const perLine = Math.max(1, Math.floor((r.w - 0.4) / Math.max(1, st.size)));
    const lineCount = Math.max(1, Math.floor(r.h / Math.max(1, st.size * st.lineSpacing)));
    const cap = Math.min(1200, Math.max(2, Math.floor(perLine * lineCount * 1.2) + 4));

    const chars = Array.from(remaining);
    if (!chars.length) break;
    const candidate = chars.slice(0, cap).join('');
    if (!candidate.trim()) {
      remaining = remaining.replace(/^\s+/, '');
      continue;
    }

    const box = composeBox(hw, candidate, fonts, st, opt, r.w, r.h, seedFor(opt, 'fill|' + i));
    addMissing(missing, box.missing);

    let cut = 0;
    if (box.pages <= 1) {
      cut = chars.length < cap ? chars.length : cap;
    } else {
      let minId = Infinity;
      for (const s of box.strokes) {
        if ((s.page || 0) >= 1 && Number.isFinite(s.charId)) minId = Math.min(minId, s.charId);
      }
      if (Number.isFinite(minId) && minId > 0) cut = Math.min(minId, chars.length);
      else cut = Math.max(1, Math.floor(chars.length * 0.85));

      // 尽量在空白 / 换行前切开，避免把词或句子劈成两半
      let back = cut;
      while (back > 0 && !/\s/.test(chars[back - 1])) back--;
      if (back > 0 && back > cut * 0.25) cut = back;
    }

    if (cut <= 0) {
      warnings.push(`第 ${i + 1} 区太小，放不下文字`);
      continue;
    }

    const assigned = chars.slice(0, cut).join('').replace(/\s+$/, '');
    if (!assigned) {
      remaining = chars.slice(cut).join('').replace(/^\s+/, '');
      continue;
    }
    list[i].text = assigned;
    remaining = chars.slice(cut).join('').replace(/^\s+/, '');
  }

  if (remaining.trim()) warnings.push(`还有 ${Array.from(remaining.replace(/\s/g, '')).length} 字会写到续页`);
  return { regions: list, remaining, warnings, missing };
}

/*
  按区域文字生成笔画：首页区域 + 可选续页正文。
  区域文字只取第 0 页；超出区域的部分丢弃并给出提示。
*/
function composeRegions(hw, regions, fonts, st, opt, remainder) {
  const strokes = [];
  const missing = new Map();
  const warnings = [];
  const used = [];
  let charBase = 0;
  let lineBase = 0;

  regions.forEach((r, i) => {
    used.push({ x: r.x, y: r.y, w: r.w, h: r.h, index: i + 1 });
    if (!String(r.text || '').trim()) return;

    const box = composeBox(hw, r.text, fonts, st, opt, r.w, r.h, seedFor(opt, 'region|' + i));
    addMissing(missing, box.missing);
    if (box.pages > 1) warnings.push(`第 ${i + 1} 区文字超出区域，只写了放得下的部分`);

    let kept = 0;
    for (const s of box.strokes) {
      if ((s.page || 0) !== 0) continue;
      for (const p of s.pts) {
        p[0] += r.x;
        p[1] += r.y;
      }
      s.page = 0;
      s.charId = (s.charId === undefined ? 0 : s.charId) + charBase;
      s.lineId = (s.lineId === undefined ? 0 : s.lineId) + lineBase;
      s.regionId = i + 1;
      strokes.push(s);
      kept++;
    }
    if (!kept) warnings.push(`第 ${i + 1} 区没有写出笔画，请检查字体`);
    charBase += Array.from(String(r.text)).length + 4;
    lineBase += 64;
  });

  const rest = String(remainder || '').replace(/\r\n?/g, '\n');
  if (rest.trim()) {
    const seed = seedFor(opt, 'remainder');
    // 续页要用「续页纸张」排版，而不是首页纸张；把续页 profile 当作第 0 页，
    // 生成后统一把 page + 1。
    const rp = (opt.pageProfiles && opt.pageProfiles[1])
      || (opt.pageProfiles && opt.pageProfiles[0])
      || { paperW: opt.paperW, paperH: opt.paperH, top: opt.margin, bottom: opt.margin, left: opt.margin, right: opt.margin };
    const restW = Math.max(10, (rp.paperW || 210) - (rp.left || 0) - (rp.right || 0));
    const restOpt = {
      ...opt,
      paperW: rp.paperW || 210,
      paperH: rp.paperH || 297,
      width: restW,
      margin: 0,
      margins: {
        top: rp.top || 0,
        bottom: rp.bottom || 0,
        left: rp.left || 0,
        right: rp.right || 0,
      },
      pageProfiles: [{
        paperW: rp.paperW || 210,
        paperH: rp.paperH || 297,
        top: rp.top || 0,
        bottom: rp.bottom || 0,
        left: rp.left || 0,
        right: rp.right || 0,
      }],
      seed,
    };
    const composed = hw.compose(rest, fonts, st, restOpt);
    addMissing(missing, composed.missing);
    for (const s of composed.strokes) {
      s.page = (s.page || 0) + 1;
      s.charId = (s.charId === undefined ? 0 : s.charId) + charBase;
      s.lineId = (s.lineId === undefined ? 0 : s.lineId) + lineBase;
      s.regionId = 0;
      strokes.push(s);
    }
  }

  return { strokes, missing, regions: used, warnings };
}

// 合并区域：只保留左上角格子有内容，其余格子留空；越界或重叠的记录直接丢弃
function normMerges(src, rows, cols) {
  const out = [];
  if (!Array.isArray(src)) return out;
  const used = Array.from({ length: rows }, () => new Array(cols).fill(false));
  for (const item of src) {
    if (!item || typeof item !== 'object') continue;
    const r = Math.round(num(item.r, -1));
    const c = Math.round(num(item.c, -1));
    if (r < 0 || c < 0 || r >= rows || c >= cols) continue;
    const rs = clamp(Math.round(num(item.rs, 1)), 1, rows - r);
    const cs = clamp(Math.round(num(item.cs, 1)), 1, cols - c);
    if (rs <= 1 && cs <= 1) continue;
    let overlap = false;
    for (let i = r; i < r + rs && !overlap; i++) {
      for (let j = c; j < c + cs; j++) {
        if (used[i][j]) { overlap = true; break; }
      }
    }
    if (overlap) continue;
    for (let i = r; i < r + rs; i++) {
      for (let j = c; j < c + cs; j++) used[i][j] = true;
    }
    out.push({ r, c, rs, cs });
  }
  return out;
}

function normTable(t) {
  const src = t && typeof t === 'object' ? t : {};
  const rows = clamp(Math.round(num(src.rows, 4)), 1, 20);
  const cols = clamp(Math.round(num(src.cols, 5)), 1, 10);
  const cells = [];
  for (let r = 0; r < rows; r++) {
    const line = src.cells && Array.isArray(src.cells[r]) ? src.cells[r] : [];
    cells.push(Array.from({ length: cols }, (_, c) => String(line[c] == null ? '' : line[c])));
  }
  // Word 表格的列宽比例：长度对得上且都为正数时才采用，否则各列等宽
  const rawW = Array.isArray(src.colWidths) ? src.colWidths.map((v) => Number(v)) : [];
  const colWidths = rawW.length === cols && rawW.every((w) => Number.isFinite(w) && w > 0) ? rawW : null;
  return {
    rows,
    cols,
    cells,
    merges: normMerges(src.merges, rows, cols),
    colWidths,
    header: src.header !== false,
    repeatHeader: src.repeatHeader !== false,
    width: Math.max(0, num(src.width, 0)),
    fontSize: Math.max(0, num(src.fontSize, 0)),
  };
}

function tableText(t) {
  return t.cells.map((row) => row.join(' ')).join('\n');
}

function jitterLine(rng, x1, y1, x2, y2, amp) {
  const len = Math.hypot(x2 - x1, y2 - y1) || 1;
  const nx = -(y2 - y1) / len;
  const ny = (x2 - x1) / len;
  const n = Math.max(3, Math.min(5, Math.round(len / 60) + 3));
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    let off = 0;
    if (i > 0 && i < n - 1) off = (rng.next() * 2 - 1) * amp;
    let end = 0;
    if (i === 0 || i === n - 1) end = (rng.next() * 2 - 1) * 0.2;
    pts.push([
      x1 + (x2 - x1) * t + nx * (off + end),
      y1 + (y2 - y1) * t + ny * (off + end),
    ]);
  }
  return pts;
}

function clipStrokes(list, maxY) {
  const out = [];
  for (const s of list) {
    const pts = [];
    for (const p of s.pts) {
      if (p[1] <= maxY + 1e-6) pts.push(p);
      else break;
    }
    if (pts.length >= 2) out.push({ ...s, pts });
  }
  return out;
}

/* 横向截断：超长且无法换行的片段不让它压到下一列或纸外 */
function clipStrokesX(list, maxX) {
  const out = [];
  for (const s of list) {
    const pts = [];
    for (let i = 0; i < s.pts.length; i++) {
      const p = s.pts[i];
      if (p[0] <= maxX + 1e-6) {
        pts.push(p);
        continue;
      }
      const prev = pts[pts.length - 1];
      if (prev && p[0] > prev[0]) {
        const t = (maxX - prev[0]) / (p[0] - prev[0]);
        pts.push([maxX, prev[1] + (p[1] - prev[1]) * t]);
      }
      break;
    }
    if (pts.length >= 2) out.push({ ...s, pts });
  }
  return out;
}

/* 估算文字宽度（以字号为 1 单位）：中文/全角按 1，英文数字按 0.56，空格按 0.3 */
function charUnits(ch) {
  const cp = ch.codePointAt(0);
  if ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x3000 && cp <= 0x303f)
    || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)) {
    return 1;
  }
  if (/\s/.test(ch)) return 0.3;
  if (/[A-Za-z0-9]/.test(ch)) return 0.56;
  return 0.5;
}

function textUnits(str) {
  let n = 0;
  for (const ch of Array.from(String(str || ''))) n += charUnits(ch);
  return n;
}

// 最长不可断开的片段：中文可以逐字换行，英文单词/公式尽量整体保留
function tokenUnits(str) {
  let best = 0;
  let run = 0;
  for (const ch of Array.from(String(str || ''))) {
    const cp = ch.codePointAt(0);
    const wide = (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x3040 && cp <= 0x30ff)
      || (cp >= 0xac00 && cp <= 0xd7af);
    if (/\s/.test(ch) || wide) {
      best = Math.max(best, run, wide ? 1 : 0);
      run = 0;
    } else {
      run += charUnits(ch);
    }
  }
  return Math.max(best, run);
}

/*
  表格列宽按内容分配：数字列、短列收紧，长文字列放宽。
  这样 Word 里原本平均分的列不会把长内容挤成很多行、白白撑高整张表。
*/
function tableColumnWidths(t, size, tableW, pad, wordShare) {
  const headRow = t.header && t.rows > 1 ? 0 : -1;
  const needs = [];
  const floors = [];
  // 横向合并的格子跨多列，不能只把内容算到第一列，否则那一列会被撑得很宽
  const wideMerged = new Set();
  for (const m of t.merges || []) {
    if (m.cs <= 1) continue;
    for (let r = m.r; r < m.r + m.rs; r++) {
      for (let c = m.c; c < m.c + m.cs; c++) wideMerged.add(r + ',' + c);
    }
  }
  for (let c = 0; c < t.cols; c++) {
    let dataUnits = 0;
    let headUnits = 0;
    let token = 0;
    for (let r = 0; r < t.rows; r++) {
      if (wideMerged.has(r + ',' + c)) continue;
      const txt = t.cells[r][c];
      if (!String(txt || '').trim()) continue;
      const u = textUnits(txt);
      if (r === headRow) headUnits = Math.max(headUnits, u);
      else dataUnits = Math.max(dataUnits, u);
      token = Math.max(token, tokenUnits(txt));
    }
    const dataNeed = dataUnits * size + pad * 2;
    // 表头允许折成两行，权重放低，避免「pH 计算值」这类表头把数字列撑得很宽
    const headNeed = headUnits * size * 0.55 + pad * 2;
    let need = Math.max(10, dataNeed, headNeed);
    if (dataUnits === 0 && headUnits === 0) {
      need = Math.max(need, wordShare[c] || 10);
    }
    needs.push(need);
    // 最小宽度要能放下最长单词，避免英文/公式被硬切开
    const tokenFloor = token * size + pad * 2;
    floors.push(Math.min(tableW, Math.max(6, tokenFloor)));
  }

  // 先按需求比例分配；低于最小宽度的列固定住，剩下的再分给其他列
  let totalFloor = 0;
  for (const f of floors) totalFloor += f;
  if (totalFloor >= tableW) {
    return floors.map((f) => (f * tableW) / totalFloor);
  }

  const out = new Array(t.cols).fill(0);
  const fixed = new Array(t.cols).fill(false);
  let remain = tableW;
  for (let iter = 0; iter <= t.cols; iter++) {
    let changed = false;
    let needSum = 0;
    for (let i = 0; i < t.cols; i++) if (!fixed[i]) needSum += needs[i];
    if (!needSum) needSum = 1;
    for (let i = 0; i < t.cols; i++) {
      if (fixed[i]) continue;
      const share = (remain * needs[i]) / needSum;
      if (share < floors[i] - 1e-6) {
        out[i] = floors[i];
        fixed[i] = true;
        remain -= floors[i];
        changed = true;
      }
    }
    if (!changed) {
      for (let i = 0; i < t.cols; i++) {
        if (!fixed[i]) out[i] = (remain * needs[i]) / needSum;
      }
      break;
    }
  }

  // 浮点误差修正，保证总宽正好等于 tableW
  const sum = out.reduce((a, b) => a + b, 0);
  if (sum > 0) {
    const k = tableW / sum;
    for (let i = 0; i < out.length; i++) out[i] *= k;
  }

  // 单列占比上限：列多时长文字列（常见是第一列）容易把数据列挤得太窄。
  // 超出上限的宽度按内容需求分给其余列，仍保留最长单词的最小宽度。
  // 只有一列时没有别的列可分，保持原宽。
  const maxW = tableW * Math.min(0.5, 1.65 / t.cols);
  for (let iter = 0; t.cols > 1 && iter < 4; iter++) {
    let excess = 0;
    for (let i = 0; i < t.cols; i++) {
      const cap = Math.max(maxW, floors[i]);
      if (out[i] > cap + 1e-6) {
        excess += out[i] - cap;
        out[i] = cap;
      }
    }
    if (excess <= 1e-6) break;
    const open = [];
    let weight = 0;
    for (let i = 0; i < t.cols; i++) {
      const cap = Math.max(maxW, floors[i]);
      if (out[i] < cap - 1e-6) {
        open.push(i);
        weight += Math.max(needs[i], 1);
      }
    }
    if (!open.length) break;
    for (const i of open) out[i] += (excess * Math.max(needs[i], 1)) / weight;
  }
  return out;
}

/*
  表格：按内容计算行高，行不跨页；可重复表头；表格线是手绘感折线，
  放在文字笔画之前，保证先画格子再写字。
  cursor 可选：{page, y} 表示接着已有内容往下排；返回值里的 end 是排完后的位置。
*/
function buildTable(hw, table, fonts, st, opt, cursor) {
  const t = normTable(table);
  const missing = new Map();
  const warnings = [];
  const seenWarning = new Set();

  // 每个网格位置属于哪个合并区（普通格子为 null）
  const anchorOf = Array.from({ length: t.rows }, () => new Array(t.cols).fill(null));
  const mergeId = new Map();
  t.merges.forEach((m, i) => {
    mergeId.set(m, i);
    for (let r = m.r; r < m.r + m.rs; r++) {
      for (let c = m.c; c < m.c + m.cs; c++) anchorOf[r][c] = m;
    }
  });
  const isCovered = (r, c) => {
    const m = anchorOf[r][c];
    return !!m && (m.r !== r || m.c !== c);
  };
  // 相邻格是否属于同一个合并区；普通格用坐标区分
  const ownerKey = (r, c) => {
    const m = anchorOf[r][c];
    return m ? 'm' + mergeId.get(m) : 'c' + r + ',' + c;
  };
  const vEdge = (r, c) => c <= 0 || c >= t.cols || ownerKey(r, c - 1) !== ownerKey(r, c);
  const hEdge = (r, c) => r <= 0 || r >= t.rows || ownerKey(r - 1, c) !== ownerKey(r, c);

  const cellStyle = { ...st };
  if (t.fontSize > 0) cellStyle.size = clamp(t.fontSize, 3, 14);
  else if (opt.tableInDoc || opt.tableWidth > 0) {
    // Word 表格比正文略小一号即可；缩得太多会像缩印，和手写正文反差过大
    cellStyle.size = clamp(st.size * 0.86, 3.6, st.size);
  }
  // 表格里用略紧的行距，但两行表头不能贴在一起
  cellStyle.lineSpacing = Math.min(cellStyle.lineSpacing, 1.25);
  // 格子内不做行尾随机：刚好占满的单元格不会因右边界收紧而被迫折行
  cellStyle.lineRightLoose = Math.min(cellStyle.lineRightLoose || 0, 0.06);
  cellStyle.docRightWave = 0;
  // 内边距和最小行高跟着字号走，表格上下留白接近人手写时的余量
  const pad = clamp(cellStyle.size * 0.3, 1, 2.4);
  const minRowH = Math.max(5, cellStyle.size * 1.45);

  const geomAt = (pg) => pageGeom(opt, pg);
  const g0 = geomAt(0);
  let minBodyW = g0.w;
  let minBodyH = g0.h;
  const profiles = opt.pageProfiles && opt.pageProfiles.length ? opt.pageProfiles : null;
  if (profiles) {
    for (let i = 1; i < profiles.length; i++) {
      const g = geomAt(i);
      minBodyW = Math.min(minBodyW, g.w);
      minBodyH = Math.min(minBodyH, g.h);
    }
  }

  // 表格从哪一行开始，就按那一行可用的宽度排版；
  // 左文右图时，器材下方的表格要恢复整幅宽度，不能再被右栏限制
  const startPage = cursor && Number.isFinite(cursor.page) ? Math.max(0, cursor.page | 0) : 0;
  const startGeo = geomAt(startPage);
  const startY = cursor && Number.isFinite(cursor.y) ? Math.max(startGeo.top, cursor.y) : startGeo.top;
  const flo = opt.sideFloat;
  const floatNarrow = !!(flo && startPage === flo.page && startY < flo.bottom - 0.01);
  const naturalW = opt.tableWidth > 0 ? Math.min(opt.tableWidth, startGeo.w) : startGeo.w;
  const widthCap = flo
    ? Math.max(10, floatNarrow ? Math.min(naturalW, startGeo.w - flo.inset) : naturalW)
    : minBodyW;

  // 文档混排时表格跟正文同宽；单独画表格时默认占满版心
  const bodyW = opt.tableWidth > 0 ? Math.min(opt.tableWidth, widthCap) : widthCap;
  let tableW = t.width > 0 ? Math.min(t.width, widthCap) : bodyW;
  tableW = Math.max(10, tableW);

  // Word 列宽只在某列完全没有内容时作为比例参考；有内容时按内容分配
  const wordShare = [];
  {
    const weights = t.colWidths && t.colWidths.length === t.cols ? t.colWidths : null;
    const wsum = weights ? weights.reduce((a, b) => a + b, 0) || 1 : 0;
    for (let c = 0; c < t.cols; c++) {
      wordShare.push(weights ? (tableW * weights[c]) / wsum : tableW / t.cols);
    }
  }
  const colWs = tableColumnWidths(t, cellStyle.size, tableW, pad, wordShare);
  const colX = [];
  let accX = 0;
  for (let c = 0; c < t.cols; c++) {
    colX.push(accX);
    accX += colWs[c];
  }
  // 文档混排时表格与正文左对齐；单独画表格时保持居中
  const tableX0 = (g) => g.left + (opt.tableWidth > 0 ? 0 : Math.max(0, (g.w - tableW) / 2));
  const seedBase = opt.seed === undefined || opt.seed === null || opt.seed === ''
    ? 'table'
    : String(opt.seed);

  let charBase = 0;
  const rowInfo = [];
  for (let r = 0; r < t.rows; r++) {
    let scale = 1;
    let attempt = 0;
    let layouts = [];
    let rowH = minRowH;
    const scales = [1, 0.9, 0.8, 0.7];

    for (;;) {
      layouts = [];
      let maxContentH = 0;
      const effSize = cellStyle.size * scale;
      for (let c = 0; c < t.cols; c++) {
        if (isCovered(r, c)) {
          layouts.push(null);
          continue;
        }
        const text = t.cells[r][c];
        if (!text.trim()) {
          layouts.push(null);
          continue;
        }
        const m = anchorOf[r][c];
        const cs = m ? m.cs : 1;
        const rs = m ? m.rs : 1;
        let spanW = 0;
        for (let k = 0; k < cs; k++) spanW += colWs[c + k];
        const cst = { ...cellStyle, size: effSize };
        // 表头用单倍行距，多行表头不会把首行撑得太高
        if (r === 0 && t.header) cst.lineSpacing = Math.min(cst.lineSpacing, 1.05);
        const box = composeBox(
          hw, text, fonts, cst, opt, Math.max(4, spanW - pad * 2), 10000,
          seedBase + '|cell|' + r + '|' + c + '|' + attempt
        );
        addMissing(missing, box.missing);
        // 单行内容的格子按人手写习惯居中，多行文字仍从左边起笔
        const lineIds = new Set();
        for (const s of box.strokes) {
          if (Number.isFinite(s.lineId) && s.lineId >= 0) lineIds.add(s.lineId);
        }
        layouts.push({
          text,
          strokes: box.strokes,
          height: box.box ? box.box.maxY : 0,
          box: box.box || null,
          oneLine: lineIds.size <= 1,
          cs,
          rs,
        });
        maxContentH = Math.max(maxContentH, box.box ? box.box.maxY : 0);
      }
      rowH = Math.max(minRowH, maxContentH + pad * 2);
      if (attempt >= scales.length - 1 || rowH <= minBodyH) break;
      attempt++;
      scale = scales[attempt];
    }

    if (rowH > minBodyH) {
      // 已经缩到 0.7 倍仍超过整页可用高度，继续画必然越出纸面或压到下一行；
      // 直接失败，让预览和 G-code 都返回可操作提示，而不是只给一条 warning。
      const err = new Error(
        `第 ${r + 1} 行内容太长：字号缩到 70% 仍超过纸张可用高度`
        + `（${rowH.toFixed(1)}mm > ${minBodyH.toFixed(1)}mm）。`
        + '请把该单元格拆成多行/多个单元格，或减小表格字号、增大纸张后重试。'
      );
      err.code = 'ETABLE_ROW_TOO_TALL';
      err.row = r + 1;
      err.height = rowH;
      err.limit = minBodyH;
      throw err;
    }
    for (const L of layouts) {
      if (!L) continue;
      L.charBase = charBase;
      L.scale = scale;
      charBase += Array.from(L.text).length + 4;
    }
    rowInfo.push({ h: rowH, layouts, scale });
  }

  // 分页：行不拆开；续页先重复表头
  const placements = [];
  let page = cursor && Number.isFinite(cursor.page) ? Math.max(0, cursor.page | 0) : 0;
  let geo = geomAt(page);
  let y = cursor && Number.isFinite(cursor.y) ? Math.max(geo.top, cursor.y) : geo.top;
  // 起笔位置已经在页底（上一段正好写满）时直接从下一页开始，
  // 否则第一行还会再触发一次翻页，并在旧页留下多余的空表格线
  if (y > geo.top + geo.h - 1 && pageGeom(opt, page + 1).h > 0) {
    page++;
    geo = geomAt(page);
    y = geo.top;
  }
  let placed = y > geo.top + 0.001;
  {
    let totalH = 0;
    for (const info of rowInfo) totalH += info.h;
    // 本页剩余空间能放下多少行：只在拆页后两边都还有两行以上时才拆，
    // 避免续页只剩孤零零一行（或本页只剩一行就翻页）
    let fitRows = 0;
    let accH = 0;
    const remainH = geo.top + geo.h - y;
    for (const info of rowInfo) {
      if (accH + info.h > remainH + 0.001) break;
      accH += info.h;
      fitRows++;
    }
    const tailRows = t.rows - fitRows;
    const orphanSplit = y > geo.top + 1 && fitRows < t.rows && (fitRows <= 1 || tailRows <= 1);
    if (opt.tableKeepTogether) {
      // 整表能放进一页、但当前页剩余空间不够时，整体从下一页开始
      if (totalH <= geo.h * 0.92 && totalH > remainH + 0.5 && y > geo.top + 1) {
        page++;
        geo = geomAt(page);
        y = geo.top;
        placed = false;
      }
    } else if (orphanSplit && totalH <= geo.h * 0.95) {
      page++;
      geo = geomAt(page);
      y = geo.top;
      placed = false;
    }
  }
  for (let r = 0; r < t.rows; r++) {
    const info = rowInfo[r];
    geo = geomAt(page);
    if (placed && y + info.h > geo.top + geo.h + 0.001) {
      page++;
      geo = geomAt(page);
      y = geo.top;
      placed = false;
      if (t.repeatHeader && t.header && r > 0 && rowInfo[0].h + info.h <= geo.h + 0.001) {
        const hi = rowInfo[0];
        placements.push({ page, r: 0, y, h: hi.h, info: hi, header: true });
        y += hi.h;
        placed = true;
      }
    }
    placements.push({ page, r, y, h: info.h, info });
    y += info.h;
    placed = true;
  }

  const pageBlocks = new Map();
  const textStrokes = [];
  // 列内如果都是短内容（数字、编号）就居中；含长文字说明的列保持左对齐，
  // 免得每格文字都往中间挪、左边缘参差不齐
  const colAlign = [];
  for (let c = 0; c < t.cols; c++) {
    let longest = 0;
    for (let r = 0; r < t.rows; r++) {
      const raw = t.cells && t.cells[r] ? t.cells[r][c] : '';
      longest = Math.max(longest, textUnits(raw == null ? '' : raw));
    }
    colAlign.push(longest <= 8 ? 'center' : 'left');
  }
  for (const p of placements) {
    const g = geomAt(p.page);
    const bottomLimit = g.top + g.h;
    const block = pageBlocks.get(p.page) || { top: Infinity, bottom: -Infinity };
    block.top = Math.max(g.top, Math.min(block.top, p.y));
    block.bottom = Math.min(bottomLimit, Math.max(block.bottom, p.y + p.h));
    pageBlocks.set(p.page, block);

    const x0 = tableX0(g);
    for (let c = 0; c < t.cols; c++) {
      const L = p.info.layouts[c];
      if (!L) continue;
      const cs = L.cs || 1;
      let spanW = 0;
      for (let k = 0; k < cs; k++) spanW += colWs[c + k];
      const cellW = Math.max(4, spanW - pad * 2);
      // 单行内容的格子按人手写习惯居中；多行文字仍从左边起笔
      const bb = L.box;
      const inkW = bb ? Math.max(0, bb.maxX - bb.minX) : 0;
      const inkH = bb ? Math.max(0, bb.maxY - bb.minY) : 0;
      const dx = colAlign[c] === 'center' && L.oneLine && inkH > 0 && inkW < cellW - 0.2
        ? (cellW - inkW) / 2 - bb.minX
        : 0;
      // 纵向按行高居中，文字不会贴着上边线、下方空出一大截
      const dy = inkH > 0
        ? Math.max(pad * 0.6, (p.h - inkH) / 2) - bb.minY
        : pad;
      const cellX = x0 + colX[c] + pad + dx;
      const cellY = p.y + dy;
      const clipH = bottomLimit - cellY;
      let src = L.strokes;
      let maxLx = 0;
      for (const s of src) {
        for (const pt of s.pts) if (pt[0] > maxLx) maxLx = pt[0];
      }
      if (maxLx > cellW + 0.5) src = clipStrokesX(src, cellW);
      if (L.height > clipH) {
        src = clipStrokes(src, clipH);
        const key = 'clip|' + p.r + '|' + c;
        if (!seenWarning.has(key)) {
          seenWarning.add(key);
          warnings.push(`第 ${p.r + 1} 行第 ${c + 1} 列超出纸张，已截断`);
        }
      }
      for (const s of src) {
        const pts = s.pts.map(([x, yy]) => [x + cellX, yy + cellY]);
        textStrokes.push({
          ...s,
          pts,
          page: p.page,
          charId: (s.charId === undefined ? 0 : s.charId) + L.charBase,
          lineId: p.r,
          regionId: 0,
        });
      }
    }
  }

  const lineStrokes = [];
  const lineFeed = clamp(st.speed * 0.8, 300, 7000);
  const pushLine = (pg, pts) => {
    lineStrokes.push({
      pts,
      feed: lineFeed,
      z: opt.penDown,
      page: pg,
      lineId: -1,
      charId: -1,
    });
  };
  for (const [pg, block] of pageBlocks) {
    const g = geomAt(pg);
    if (block.bottom <= block.top + 0.001) continue;
    const x0 = tableX0(g);
    const rng = new hw.Rng(seedBase + '|lines|' + pg);
    const list = placements.filter((p) => p.page === pg).sort((a, b) => a.y - b.y);
    if (!list.length) continue;
    const xAt = (c) => x0 + (c < t.cols ? colX[c] : tableW);
    const clampX = (v) => Math.min(Math.max(v, g.left), g.left + g.w);

    // 竖线：合并区内部不画；按行分段后相邻段自然连成一条
    for (let c = 0; c <= t.cols; c++) {
      let start = null;
      let end = null;
      for (const p of list) {
        if (vEdge(p.r, c)) {
          if (start === null) start = p.y;
          end = p.y + p.h;
        } else if (start !== null) {
          const pts = jitterLine(rng, xAt(c), start, xAt(c), end, 0.15)
            .map(([px, py]) => [clampX(px), py]);
          pushLine(pg, pts);
          start = null;
          end = null;
        }
      }
      if (start !== null) {
        const pts = jitterLine(rng, xAt(c), start, xAt(c), end, 0.15)
          .map(([px, py]) => [clampX(px), py]);
        pushLine(pg, pts);
      }
    }

    // 横线：沿行边界逐列检查，跨列合并的格子中间不画
    const drawHBoundary = (y, boundary) => {
      let run = null;
      const flush = (endCol) => {
        if (run === null) return;
        pushLine(pg, jitterLine(rng, xAt(run), y, xAt(endCol), y, 0.15));
        run = null;
      };
      for (let c = 0; c < t.cols; c++) {
        const edge = hEdge(boundary, c);
        if (edge && run === null) run = c;
        if (!edge && run !== null) flush(c);
      }
      flush(t.cols);
    };
    drawHBoundary(list[0].y, list[0].r);
    for (const p of list) drawHBoundary(p.y + p.h, p.r + 1);
  }

  return {
    strokes: lineStrokes.concat(textStrokes),
    missing,
    warnings,
    tableOverflow: warnings.length > 0,
    end: { page, y },
    span: { start: placements.length ? placements[0].page : startPage, end: page },
  };
}

/*
  在页面上从 cursor 处接着排一段正文：放不下的部分顺延到下一页。
  每页只排「剩余高度」这么多，所以正文和表格可以按文档顺序交替出现。
*/
function composeTextBlock(hw, text, fonts, st, opt, cursor, key) {
  const strokes = [];
  const missing = new Map();
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  let chars = Array.from(src);
  let page = cursor && Number.isFinite(cursor.page) ? Math.max(0, cursor.page | 0) : 0;
  let g = pageGeom(opt, page);
  let y = cursor && Number.isFinite(cursor.y) ? Math.max(g.top, cursor.y) : g.top;
  const lineH = Math.max(1, st.size * st.lineSpacing);
  // flowStyle 会把整块文字随机下移一点；给页底预留这段空间，
  // 避免只剩一行时因下移被裁掉而丢字
  const topSlack = 1.8 + st.size * 0.12;
  const gap = Math.max(0.4, st.size * 0.35);
  let step = 0;
  let lineBase = 0;
  // 预览改字：记录每批已写入字符的 charId 与块内字符偏移，供点击文字定位到行
  const ranges = [];
  let consumed = 0;

  while (chars.length && step++ < 800) {
    // 每轮剩下的 chars 都从 consumed 处开始，全局字符号直接用 consumed 对齐，
    // 不能按上一轮最后画到的字重算，否则行首空格/换行会造成错位
    const chunkBase = consumed;
    const chunkStart = consumed;
    g = pageGeom(opt, page);
    // 剩余高度不够一整行（含起笔下移余量）就换页，避免最后一行压出纸张下边
    const lineNeed = Math.min(lineH + topSlack, g.h);
    if (y + lineNeed > g.top + g.h + 0.001) {
      page++;
      y = pageGeom(opt, page).top;
      continue;
    }
    // 左文右图：器材只占用右栏到 bottom，器材下方的文字恢复整幅宽度
    const flo = opt.sideFloat;
    if (flo && page === flo.page && y < flo.bottom - 0.01) {
      if (flo.bottom - y < lineNeed) {
        y = flo.bottom + Math.max(0.6, st.size * 0.18);
        if (y + lineNeed > g.top + g.h + 0.001) {
          page++;
          y = pageGeom(opt, page).top;
          continue;
        }
      }
    }
    const inFloat = !!(flo && page === flo.page && y < flo.bottom - 0.01);
    const availH = Math.min(g.top + g.h, inFloat ? flo.bottom : g.top + g.h) - y;
    const fullW = Math.max(10, opt.width > 0 ? Math.min(opt.width, g.w) : g.w);
    // 浮栏内按侧栏宽度收窄；文档浮动图以实际书写宽度为准（可能小于纸张版心）
    const width = Math.max(10, inFloat
      ? (flo.bodyW ? Math.min(fullW, flo.bodyW - flo.inset) : Math.min(fullW, g.w - flo.inset))
      : fullW);
    const perLine = Math.max(1, Math.floor((width - 0.4) / Math.max(1, st.size)));
    const lineCount = Math.max(1, Math.floor(availH / lineH));
    const cap = Math.min(4000, Math.max(2, Math.floor(perLine * lineCount * 1.2) + 4));
    // 候选文本不能切在一行中间：否则行尾的公式/标点会先被截断排一次，
    // 剩下的半截又从新一行行首排起（如 (6.31×10^-4)^2 的 )^2 掉到下一行最左边）
    let capEnd = Math.min(cap, chars.length);
    if (capEnd < chars.length && chars[capEnd - 1] !== '\n') {
      const nl = chars.indexOf('\n', capEnd);
      capEnd = nl >= 0 ? nl + 1 : chars.length;
    }
    const candidate = chars.slice(0, capEnd).join('');
    const box = composeBox(hw, candidate, fonts, st, opt, width, availH, seedFor(opt, (key || 'doc') + '|' + step), flowStyle(st));
    addMissing(missing, box.missing);

    let cut = Math.min(capEnd, chars.length);
    let kept = box.strokes.filter((s) => (s.page || 0) === 0);
    if (box.pages > 1) {
      // 本页最后写到的字之后切一刀，剩下的从下一页重新开始，正好在整行末尾
      let maxId = -1;
      for (const s of kept) {
        const id = Number(s.charId);
        if (Number.isFinite(id) && id > maxId) maxId = id;
      }
      cut = maxId >= 0 ? Math.min(maxId + 1, cut) : Math.max(1, Math.floor(cut * 0.8));
    }
    // hwgen 对不足 3 倍字号高的框会把页底放宽到 3 倍字号；
    // 这里按实际剩余高度再切一次，超出的整字挪到下一页，避免压出纸张下边
    let overId = -1;
    for (const s of kept) {
      const id = Number(s.charId);
      if (!Number.isFinite(id) || id < 0 || id >= cut) continue;
      if (s.pts.some((p) => p[1] > availH + 0.001) && (overId < 0 || id < overId)) overId = id;
    }
    if (overId >= 0) cut = Math.max(1, Math.min(cut, overId));
    // 按行切：只要某一行有任何笔画越过可用高度，整行都移到下一轮，
    // 避免半行留在页底、下一轮又从页底继续造成重叠。
    if (box.pages > 1 || overId >= 0) {
      const badLines = new Set();
      for (const s of kept) {
        if (Number.isFinite(s.lineId) && s.lineId >= 0 && s.pts.some((p) => p[1] > availH + 0.001)) {
          badLines.add(s.lineId);
        }
      }
      if (badLines.size) {
        let firstBadId = Infinity;
        for (const s of kept) {
          if (badLines.has(s.lineId) && Number.isFinite(s.charId) && s.charId >= 0) {
            firstBadId = Math.min(firstBadId, s.charId);
          }
        }
        if (Number.isFinite(firstBadId)) {
          // 这一行开头如果有前导空格（全角缩进/公式前的留白），空格本身没有笔画，
          // 回溯到行内第一个非空白字符前的空白起点，避免切页后把公式前的缩进丢掉
          let lineCut = Math.max(1, firstBadId);
          while (lineCut > 0 && /[ \t\u3000]/.test(chars[lineCut - 1] || '')) lineCut--;
          cut = Math.min(cut, lineCut);
        }
      }
    }
    // 页尾孤行保护：下一页开头只剩很短的一小段（如「表 3-4。」）时，
    // 把本页最后一行也一起带到下一页，避免上一行和这半句被拆到两页
    let orphanBreak = false;
    if ((box.pages > 1 || overId >= 0) && cut < chars.length) {
      let ns = cut;
      while (ns < chars.length && chars[ns] === '\n') ns++;
      const nextNl = chars.indexOf('\n', ns);
      const nextLen = (nextNl < 0 ? chars.length : nextNl) - ns;
      if (nextLen > 0 && nextLen <= Math.min(12, perLine * 0.5)) {
        const lineStart = new Map();
        for (const s of kept) {
          const id = Number(s.charId);
          const lid = Number(s.lineId);
          if (!Number.isFinite(id) || id < 0 || id >= cut || !Number.isFinite(lid) || lid < 0) continue;
          const prev = lineStart.get(lid);
          if (prev === undefined || id < prev) lineStart.set(lid, id);
        }
        const lids = [...lineStart.keys()].sort((a, b) => a - b);
        if (lids.length >= 2) {
          const lastStart = lineStart.get(lids[lids.length - 1]);
          if (lastStart > 0) {
            cut = lastStart;
            // 被带回下一行的这一行必须真的从新页开始写：如果本页还留着一点高度，
            // 下一轮会把它又排回本页，短行依然孤零零落到下一页
            orphanBreak = true;
          }
        }
      }
    }
    kept = kept.filter((s) => {
      const id = Number(s.charId);
      return !(Number.isFinite(id) && id >= 0 && id >= cut);
    });
    if (overId === 0) kept = clipStrokes(kept, availH);
    // contentH 只用于推进光标：少量超出框底的笔画不能把光标推到离页底
    // 很远的位置，否则下一段会在旧页留下大片空白。几何本身不裁剪，
    // 避免把字的笔画切断。
    let contentH = 0;
    let maxChar = -1;
    let maxLine = -1;
    for (const s of kept) {
      for (const p of s.pts) {
        // 光标推进只统计框内墨迹；框外的零星溢出不参与，
        // 否则 y 会被推到页底以下，下一段直接翻页留下空白
        if (p[1] <= availH + 0.001 && p[1] > contentH) contentH = p[1];
        p[0] += g.left;
        p[1] += y;
      }
      s.page = page;
      if (Number.isFinite(s.charId) && s.charId >= 0) {
        s.charId += chunkBase;
        if (s.charId > maxChar) maxChar = s.charId;
      }
      if (Number.isFinite(s.lineId) && s.lineId >= 0) {
        s.lineId += lineBase;
        if (s.lineId > maxLine) maxLine = s.lineId;
      }
      strokes.push(s);
    }
    if (maxChar >= chunkBase) {
      ranges.push({ base: chunkBase, start: chunkStart, len: maxChar - chunkBase + 1 });
    }
    lineBase = maxLine + 1;
    y += contentH + gap;
    chars = chars.slice(cut);
    consumed += cut;
    // 分页正好切在换行符后时，不要在新页开头留出一整行空白
    while (chars.length && chars[0] === '\n') {
      chars.shift();
      consumed += 1;
    }
    if (orphanBreak && chars.length) {
      page++;
      y = pageGeom(opt, page).top;
    }
  }

  return { strokes, missing, end: { page, y }, ranges };
}

/*
  文档混排：正文块与表格块按导入顺序依次排在纸上。
*/
function buildDocFlow(hw, blocks, fonts, st, opt) {
  const strokes = [];
  const missing = new Map();
  const warnings = [];
  let cursor = { page: 0, y: pageGeom(opt, 0).top };
  let tableOverflow = false;
  let tableCount = 0;
  const tableSpans = [];
  // 预览改字：每一行正文在全局 charId 里的起点；表格单元格的 charId 区间不可编辑
  const editLines = [];
  const skipRanges = [];
  let charOffset = 0;
  let lineOffset = 0;
  const isLeadText = (b) => {
    if (!b || b.type !== 'text') return false;
    const t = String(b.text || '').trim();
    return (/^[一二三四五六七八九十]+、/.test(t) && t.length <= 30)
      || (/^表\s*\d/.test(t) && t.length <= 60);
  };
  // 右侧/左侧浮动图占用的竖向区间：区间内正文收窄绕排，区间外恢复满宽
  let sideFloat = null;
  const list = Array.isArray(blocks) ? blocks : [];

  list.forEach((b, i) => {
    if (!b || typeof b !== 'object') return;
    if (b.type === 'table') {
      const t = normTable(b.table);
      const txt = tableText(t);
      if (!txt.replace(/\s/g, '')) return;
      tableCount++;
      // 浮动图还没绕完时，表格先移到图下方，避免压住图形
      if (sideFloat && cursor.page === sideFloat.page && cursor.y < sideFloat.bottom - 0.01) {
        cursor = { page: cursor.page, y: sideFloat.bottom + Math.max(0.6, st.size * 0.25) };
      }
      sideFloat = null;
      // 表格前留一点空隙，避免紧贴上一段文字；紧跟在表题后面时只留很小一点，
      // 题注和表格要挨近，否则中间空出一行像断开了
      const prevBlk = list[i - 1];
      const afterCaption = !!(prevBlk && prevBlk.type === 'text'
        && isTableCaptionLine(String(prevBlk.text || '').split('\n')[0]));
      cursor = {
        page: cursor.page,
        y: cursor.y + (afterCaption ? Math.max(0.3, st.size * 0.12) : Math.max(0.4, st.size * 0.4)),
      };
      // 表格与正文同宽，排在一起时左右边界对齐
      const tableOpt = { ...opt, tableInDoc: true, tableWidth: opt.width > 0 ? opt.width : 0 };
      const r = buildTable(hw, t, fonts, st, tableOpt, cursor);
      addMissing(missing, r.missing);
      for (const w of r.warnings) warnings.push(w);
      if (r.tableOverflow) tableOverflow = true;
      if (r.span) tableSpans.push(r.span);
      const editFrom = charOffset;
      let tableMax = -1;
      for (const s of r.strokes) {
        if (Number.isFinite(s.charId) && s.charId >= 0) {
          s.charId += charOffset;
          if (s.charId > tableMax) tableMax = s.charId;
        }
        if (Number.isFinite(s.lineId) && s.lineId >= 0) s.lineId += lineOffset;
        strokes.push(s);
      }
      if (tableMax >= 0) {
        skipRanges.push({ from: editFrom, to: tableMax + 1 });
        charOffset = tableMax + 1;
      }
      lineOffset += t.rows + 4;
      // 表格底部与后文之间留出半行，避免正文紧贴表格下线
      cursor = { page: r.end.page, y: r.end.y + Math.max(0.5, st.size * 0.7) };
      return;
    }

    if (b.type === 'figure') {
      const image = typeof b.image === 'string' ? b.image.replace(/^data:[^;]+;base64,/, '') : '';
      if (!image) return;
      if (b.mime && b.mime !== 'image/png') {
        warnings.push('只支持 PNG 线稿图形，已跳过一张图片');
        return;
      }
      let art;
      try {
        art = lineart.tracePng(Buffer.from(image, 'base64'));
      } catch (e) {
        warnings.push(`线稿图形无法识别：${e.message}`);
        return;
      }
      if (!art.paths.length) {
        warnings.push('线稿图形里没有找到线条，已跳过');
        return;
      }

      const ar = art.w > 0 && art.h > 0 ? art.h / art.w : 1;
      // 优先按文档里的显示尺寸（widthMm），最大不超过正文宽度
      const wantW = Number(b.widthMm) > 0 ? Number(b.widthMm) : 0;
      // Word 浮动图（framePr + wrap=around）：图贴右侧，正文在左侧绕排，
      // 写到图底后自动恢复满宽，不再像嵌入图那样把后文整体下移
      if (b.float === 'right' && !opt.sideFloat) {
        let g = pageGeom(opt, cursor.page);
        const bodyW = Math.max(10, opt.width > 0 ? Math.min(opt.width, g.w) : g.w);
        const bodyRight = g.left + bodyW;
        const frameW = Number(b.frameWmm) > 0 ? Number(b.frameWmm) : 0;
        const colW = Math.max(24, Math.min(bodyW * 0.62, frameW > 0 ? frameW : (wantW > 0 ? wantW + 4 : 44)));
        let w = wantW > 0 ? Math.min(wantW, colW) : colW;
        let h = w * ar;
        const maxH = Math.max(20, g.h * 0.7);
        if (h > maxH) {
          h = maxH;
          w = h / ar;
        }
        const caption = String(b.caption || '').replace(/\r\n?/g, '\n').trim();
        const capLines = caption ? caption.split('\n') : [];
        const capSt = { ...st, size: Math.max(3, Math.min(st.size * 0.6, 3.6)), lineSpacing: 1.25 };
        const capW = Math.max(18, colW + 4);
        const capLineH = Math.max(3.4, capSt.size * capSt.lineSpacing);
        let capLineCount = 0;
        for (const ln of capLines) {
          const units = Array.from(ln).reduce((n, ch) => n + (/[\x00-\x7f]/.test(ch) ? 0.58 : 1), 0);
          capLineCount += Math.max(1, Math.ceil((units * capSt.size) / capW));
        }
        const capH = capLineCount ? capLineCount * capLineH + Math.max(1.2, capSt.size * 0.3) : 0;
        let page = cursor.page;
        let y0 = Math.max(g.top, cursor.y);
        if (y0 + h + capH > g.top + g.h - 0.5 && y0 > g.top + 0.5) {
          page++;
          g = pageGeom(opt, page);
          y0 = g.top;
        }
        const x0 = bodyRight - w;
        const total = art.paths.length;
        let idx = 0;
        for (const path of art.paths) {
          if (!path || path.length < 2) continue;
          const pts = path.map(([nx, ny]) => [x0 + nx * w, y0 + ny * h]);
          let rawLen = 0;
          for (let k = 1; k < pts.length; k++) {
            rawLen += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
          }
          strokes.push({
            pts,
            z: opt.penDown,
            feed: st.speed * 0.9,
            page,
            lp: 0,
            first: idx === 0,
            last: idx === total - 1,
            charId: -1,
            lineId: -1,
            strokeIndex: idx,
            cjk: false,
            mainStroke: true,
            rawLen,
            figure: true,
          });
          idx++;
        }
        // 图题/图例属于图框：在图下方按框宽居中书写，不占左侧正文行
        let capBottom = y0 + h;
        if (caption) {
          const capBoxH = Math.max(10, capH + 4);
          const capOpt = boxOpt(opt, capW, capBoxH, seedFor(opt, 'figcap|' + i));
          const box = composeBox(hw, caption, fonts, capSt, capOpt, capW, capBoxH, capOpt.seed, boxStyle(capSt));
          addMissing(missing, box.missing);
          const capX = bodyRight - capW;
          const capY = y0 + h + 1.2;
          for (const s of box.strokes) {
            for (const p of s.pts) {
              p[0] += capX;
              p[1] += capY;
              // 图注占用的真实下边界；下面不再重复加 capY
              capBottom = Math.max(capBottom, p[1]);
            }
            s.page = page;
            s.charId = -1;
            s.lineId = -1;
            s.figureCaption = true;
            strokes.push(s);
          }
        }
        // 正文从图顶起笔，宽度收窄到图框左侧；绕排持续到图题图例结束
        cursor = { page, y: y0 };
        sideFloat = {
          page,
          bottom: capBottom + Math.max(1.2, st.size * 0.35),
          inset: Math.min(bodyW * 0.75, colW + Math.max(4, st.size * 0.7)),
          bodyW,
        };
        return;
      }
      // 与 composeTextBlock 相同的正文宽度推导；右栏器材页也按满宽处理，不绕开器材
      // 浮动图还在绕排时，后面的嵌入图先移到图下方，避免两张图叠在一起
      if (sideFloat && cursor.page === sideFloat.page && cursor.y < sideFloat.bottom - 0.01) {
        cursor = { page: cursor.page, y: sideFloat.bottom + Math.max(0.6, st.size * 0.25) };
        sideFloat = null;
      }
      const fitSize = (geom) => {
        const bodyW = Math.max(10, opt.width > 0 ? Math.min(opt.width, geom.w) : geom.w);
        let w = wantW > 0 ? Math.min(wantW, bodyW) : bodyW;
        let h = w * ar;
        const maxH = Math.max(10, geom.h * 0.85);
        if (h > maxH) {
          h = maxH;
          w = h / ar;
        }
        return { w, h, bodyW };
      };

      let g = pageGeom(opt, cursor.page);
      let size = fitSize(g);
      // 当前页剩余高度放不下就换页（页面上还没落笔时不必换）
      if (cursor.y > g.top + 0.001 && cursor.y + size.h > g.top + g.h - 0.001) {
        cursor = { page: cursor.page + 1, y: pageGeom(opt, cursor.page + 1).top };
        g = pageGeom(opt, cursor.page);
        size = fitSize(g);
      }

      const x0 = g.left + Math.max(0, (size.bodyW - size.w) / 2);
      const y0 = Math.max(g.top, cursor.y);
      const gap = Math.max(0.4, st.size * 0.35);
      const total = art.paths.length;
      let idx = 0;
      for (const path of art.paths) {
        if (!path || path.length < 2) continue;
        const pts = path.map(([nx, ny]) => [x0 + nx * size.w, y0 + ny * size.h]);
        let rawLen = 0;
        for (let k = 1; k < pts.length; k++) {
          rawLen += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
        }
        strokes.push({
          pts,
          z: opt.penDown,
          feed: st.speed * 0.9,
          page: cursor.page,
          lp: 0,
          first: idx === 0,
          last: idx === total - 1,
          charId: -1,
          lineId: -1,
          strokeIndex: idx,
          cjk: false,
          mainStroke: true,
          rawLen,
          figure: true,
        });
        idx++;
      }
      cursor = { page: cursor.page, y: y0 + size.h + gap };
      return;
    }

    const text = String(b.text == null ? '' : b.text);
    if (!text.trim()) return;
    // 图框已结束但光标还停在图顶时，先清除绕排状态，避免后续段落被无谓收窄
    if (sideFloat && cursor.page === sideFloat.page && cursor.y >= sideFloat.bottom - 0.01) {
      sideFloat = null;
    }
    // 章节标题、表题前留出自然的段落空隙：人写报告时标题不会贴着上一段
    const pure = text.trim();
    const isHeading = DOC_HEADING_RE.test(pure) && pure.length <= 30;
    const headGap = isHeading
      ? st.size * st.lineSpacing * 0.55
      : 0;
    if (headGap > 0) {
      const gTopNow = pageGeom(opt, cursor.page);
      // composeTextBlock 已在上一个块末尾留了一段尾距，标题前只补差额，避免间距叠加成大片空白
      const tailGap = Math.max(0.4, st.size * 0.35);
      if (cursor.y > gTopNow.top + 0.6) cursor = { page: cursor.page, y: cursor.y + Math.max(0, headGap - tailGap) };
    }
    // 章节标题 + 表题 + 紧跟的表格视为一组：当前页放不下时，
    // 在组开始前整体翻页，避免标题留在上一页、表格从下一页顶部开始
    const prevBlock = list[i - 1];
    const atLeadRunStart = isLeadText(b) && !(prevBlock && isLeadText(prevBlock));
    if (atLeadRunStart) {
      let j = i;
      let leadLines = 0;
      while (j < list.length && list[j] && list[j].type === 'text' && isLeadText(list[j])) {
        leadLines += Math.max(1, String(list[j].text || '').split('\n').length);
        j++;
      }
      const nextBlock = list[j];
      if (nextBlock && nextBlock.type === 'table') {
        const gNow = pageGeom(opt, cursor.page);
        const rows = Math.max(1, Number(nextBlock.table && nextBlock.table.rows) || 1);
        // 只保证「标题 + 表题 + 至少三行」落在同一页；剩下的行可以正常续页，
        // 免得为了不拆表把大半页留空
        const rowH = Math.max(5.5, st.size * 1.9);
        const keepH = leadLines * Math.max(5, st.size * st.lineSpacing) + Math.min(3, rows) * rowH;
        const leftH = gNow.top + gNow.h - cursor.y;
        if (cursor.y > gNow.top + 1 && leftH < keepH) {
          cursor = { page: cursor.page + 1, y: pageGeom(opt, cursor.page + 1).top };
          sideFloat = null;
        }
      }
    }
    const textOpt = sideFloat ? { ...opt, sideFloat } : opt;
    // 章节标题字号放大一档（约 1.16 倍），并避免标题孤零零留在页底
    const headSt = isHeading ? { ...st, size: st.size * 1.16 } : st;
    if (isHeading) {
      const gH = pageGeom(opt, cursor.page);
      const needH = headSt.size * st.lineSpacing + st.size * st.lineSpacing + 0.4;
      if (cursor.y > gH.top + 1 && cursor.y + needH > gH.top + gH.h + 0.001) {
        cursor = { page: cursor.page + 1, y: pageGeom(opt, cursor.page + 1).top };
        sideFloat = null;
      }
    }
    const r = composeTextBlock(hw, text, fonts, headSt, textOpt, cursor, 'doc|' + i);
    addMissing(missing, r.missing);
    for (const s of r.strokes) {
      if (Number.isFinite(s.charId) && s.charId >= 0) s.charId += charOffset;
      if (Number.isFinite(s.lineId) && s.lineId >= 0) s.lineId += lineOffset;
      strokes.push(s);
    }
    const starts = lineStartsOf(text);
    for (let ln = 0; ln < starts.length; ln++) {
      const off = starts[ln];
      for (const rg of r.ranges || []) {
        if (off >= rg.start && off < rg.start + rg.len) {
          editLines.push({ b: i, l: ln, c: charOffset + rg.base + (off - rg.start) });
          break;
        }
      }
    }
    charOffset += Array.from(text).length + 4;
    lineOffset += text.split('\n').length + 4;
    cursor = r.end;
    // 标题后多留一点空隙，和正文拉开层次
    if (isHeading) cursor = { page: cursor.page, y: cursor.y + st.size * 0.22 };
  });

  return {
    strokes,
    missing,
    warnings,
    tableOverflow,
    tables: tableCount,
    tableSpans,
    editLines,
    skipRanges,
    end: cursor,
  };
}

module.exports = {
  boxOpt,
  boxStyle,
  composeBox,
  sanitizeRegions,
  fillRegions,
  composeRegions,
  normTable,
  tableColumnWidths,
  tableText,
  indentParagraphs,
  centerEquationLines,
  formatDocText,
  isDisplayFormulaLine,
  isEquationLine,
  lineStartsOf,
  buildTable,
  pageGeom,
  composeTextBlock,
  buildDocFlow,
};
