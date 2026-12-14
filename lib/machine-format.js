'use strict';
/*
  machine-format.js —— 把导入的文档整理成写字机能稳定书写的格式

  写字机依赖字库逐字取笔画：字库里没有的字符会成为缺字，
  文档模式也不做公式排版。导入后统一做一轮只改写法、不改语义的整理：
  - Unicode 上下标还原成普通字符：H₂O → H2O、Fe³⁺ → Fe3+
  - 兼容单位、特殊符号换成字库常见的写法：㎡ → m2、• → ·
  - 全角字母数字转半角，公式和单位更容易被正确识别
  - 去掉零宽字符、控制符和表情符号
  - 行尾空白、连续空行整理
  - 表格单元格逐格整理
  返回 { text/blocks, report }，report 记录改动项供界面提示。
*/

const LABELS = {
  sup: '上标还原',
  sub: '下标还原',
  compat: '兼容字符',
  symbol: '特殊符号',
  width: '全角字母数字',
  paren: '公式括号',
  emoji: '表情符号',
  invisible: '不可见字符',
  space: '特殊空白',
  lineEnd: '行尾空白',
  blank: '多余空行',
  cell: '表格单元格',
};
const ORDER = ['sup', 'sub', 'compat', 'symbol', 'width', 'paren', 'emoji', 'invisible', 'space', 'lineEnd', 'blank'];

const SUP_MAP = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
  '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', '⁼': '=',
};
const SUB_MAP = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
  '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '₊': '+', '₋': '-', '₌': '=',
};

// CJK 兼容字符：单码位单位在多数手写字体里没有字形
const COMPAT_MAP = {
  '㎜': 'mm', '㎝': 'cm', '㎞': 'km', '㎎': 'mg', '㎏': 'kg',
  '㎐': 'Hz', '㎑': 'kHz', '㎒': 'MHz', '㎓': 'GHz',
  '㎖': 'mL', '㎗': 'dL', '㎘': 'kL', '㎛': 'µm', '㎚': 'nm',
  '㎡': 'm2', '㎥': 'm3', '㎠': 'cm2', '㎤': 'cm3', '㎢': 'km2', '㎦': 'km3',
  '㎧': 'm/s', '㎨': 'm/s2', '㎩': 'Pa', '㎪': 'kPa', '㎫': 'MPa', '㎬': 'GPa',
  '㎅': 'kB', '㎆': 'MB', '㎇': 'GB', '㎈': 'cal', '㎉': 'kcal',
  '㏑': 'ln', '㏒': 'log', '㏓': 'lg', '㏄': 'cc', '㏖': 'mol', '㏙': 'ppm',
};

// 看起来很接近、但字库里经常缺字的符号，统一成常见写法
const SYMBOL_MAP = {
  '−': '-', '–': '-', '‒': '-', '―': '-', '－': '-', '﹣': '-',
  '＋': '+', '﹢': '+', '＝': '=', '％': '%',
  '•': '·', '‧': '·', '・': '·',
  '✓': '√', '✔': '√', '☑': '√',
  '✗': '×', '✘': '×', '☐': '□',
};

// 不换行空格等会绕开排版引擎的空格判断，直接当普通空格
const SPACE_MAP = {
  '\u00A0': ' ', '\u2007': ' ', '\u2009': ' ', '\u202F': ' ',
};

const INVISIBLE_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u206A-\u206F\uFEFF]/g;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\uFE0F\u20E3]/gu;
const SUP_RUN_CHAR_RE = /[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼]/;
const SUB_RUN_CHAR_RE = /[₀₁₂₃₄₅₆₇₈₉₊₋₌]/;
const FULLWIDTH_ALNUM_RE = /[Ａ-Ｚａ-ｚ０-９]/g;

function reportFromItems(items) {
  const list = items.filter((it) => it && it.count > 0);
  return {
    total: list.reduce((n, it) => n + it.count, 0),
    items: list,
  };
}

function mergeReports(reports) {
  const map = new Map();
  for (const r of Array.isArray(reports) ? reports : []) {
    if (!r || !Array.isArray(r.items)) continue;
    for (const it of r.items) {
      const cur = map.get(it.key);
      if (cur) cur.count += it.count;
      else map.set(it.key, { key: it.key, label: it.label, count: it.count });
    }
  }
  return reportFromItems(Array.from(map.values()));
}

function textReport(counts) {
  return reportFromItems(ORDER.map((key) => (counts[key]
    ? { key, label: LABELS[key], count: counts[key] }
    : null)));
}

function bump(counts, key, n) {
  if (n > 0) counts[key] = (counts[key] || 0) + n;
}

function stripRe(text, re, counts, key) {
  let n = 0;
  const out = text.replace(re, () => {
    n++;
    return '';
  });
  bump(counts, key, n);
  return out;
}

function escapeClass(ch) {
  return ch.replace(/[\\\]^\-]/g, '\\$&');
}

function mapChars(text, map, counts, key) {
  const keys = Object.keys(map);
  if (!keys.length) return text;
  const re = new RegExp('[' + keys.map(escapeClass).join('') + ']', 'g');
  let n = 0;
  const out = text.replace(re, (ch) => {
    n++;
    return map[ch] !== undefined ? map[ch] : ch;
  });
  bump(counts, key, n);
  return out;
}

function halfWidthAlnum(text, counts) {
  let n = 0;
  const out = text.replace(FULLWIDTH_ALNUM_RE, (ch) => {
    n++;
    return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
  });
  bump(counts, 'width', n);
  return out;
}

// 公式里的全角括号：（NH4）2S2O8 统一成半角，括号里的下标和电荷才能被公式排版识别
function halfWidthFormulaParens(text, counts) {
  let n = 0;
  const out = text.replace(/（([0-9]*[A-Z][A-Za-z0-9+\-·]*?)）(?=\d)/g, (m, body) => {
    n++;
    return '(' + body + ')';
  });
  bump(counts, 'paren', n);
  return out;
}

/*
  Unicode 上下标还原成普通字符。
  紧跟字母/数字/右括号的角标（H⁺、10⁻³、mol·L⁻¹、H₂O）前面补 ^ / _ 标记，
  交给公式排版抬成上标或压成下标；中文脚注（注¹）只还原字符，不补标记，
  避免中文后面出现一个裸 ^。
*/
function flattenMathText(text, counts) {
  let sup = 0;
  let sub = 0;
  let out = '';
  for (let i = 0; i < text.length;) {
    const isSup = SUP_RUN_CHAR_RE.test(text[i]);
    const isSub = SUB_RUN_CHAR_RE.test(text[i]);
    if (!isSup && !isSub) {
      out += text[i];
      i++;
      continue;
    }
    const map = isSup ? SUP_MAP : SUB_MAP;
    let body = '';
    let j = i;
    while (j < text.length && (isSup ? SUP_RUN_CHAR_RE : SUB_RUN_CHAR_RE).test(text[j])) {
      body += map[text[j]] || text[j];
      j++;
    }
    if (/[A-Za-z0-9)\]]$/.test(out)) out += isSup ? '^' : '_';
    out += body;
    if (isSup) sup++;
    else sub++;
    i = j;
  }
  bump(counts, 'sup', sup);
  bump(counts, 'sub', sub);
  return out;
}

function cleanupLines(text, counts, strict) {
  let lineEnd = 0;
  let out = text.split('\n').map((line) => {
    const t = line.replace(/[ \t]+$/, '');
    if (t !== line) lineEnd++;
    return t;
  }).join('\n');
  bump(counts, 'lineEnd', lineEnd);

  let blank = 0;
  // 严格导入模式保留原文的连续空行；旧行为把 3 个以上换行压成一个空行
  if (!strict) {
    out = out.replace(/\n{3,}/g, () => {
      blank++;
      return '\n\n';
    });
  }
  bump(counts, 'blank', blank);

  return out.replace(/^\n+|\n+$/g, '');
}

/*
  整理一段文字。
  flattenMath=true 时还原 Unicode 上下标，供文档模式 / 表格模式使用；
  false 时保留上下标，交给 hwgen 的公式排版。
*/
function convertText(input, options) {
  const flattenMath = !!(options && options.flattenMath);
  const strict = !!(options && options.strict);
  const counts = Object.create(null);
  let text = String(input == null ? '' : input).replace(/\r\n?/g, '\n');
  text = stripRe(text, INVISIBLE_RE, counts, 'invisible');
  text = stripRe(text, CONTROL_RE, counts, 'invisible');
  text = stripRe(text, EMOJI_RE, counts, 'emoji');
  text = halfWidthAlnum(text, counts);
  text = halfWidthFormulaParens(text, counts);
  text = mapChars(text, COMPAT_MAP, counts, 'compat');
  text = mapChars(text, SYMBOL_MAP, counts, 'symbol');
  text = mapChars(text, SPACE_MAP, counts, 'space');
  if (flattenMath) text = flattenMathText(text, counts);
  text = cleanupLines(text, counts, strict);
  return { text, report: textReport(counts) };
}

// 表格逐格整理；其它字段（行列、列宽、表头、字号）原样保留
function convertTable(table, options) {
  const src = table && typeof table === 'object' ? table : {};
  const rows = Array.isArray(src.cells) ? src.cells : [];
  const reports = [];
  let changed = 0;
  const cells = rows.map((row) => {
    const line = Array.isArray(row) ? row : [];
    return line.map((cell) => {
      const original = String(cell == null ? '' : cell);
      const r = convertText(original, {
        flattenMath: true,
        strict: !!(options && options.strict),
      });
      reports.push(r.report);
      if (r.text !== original) changed++;
      return r.text;
    });
  });
  reports.push(reportFromItems([{ key: 'cell', label: LABELS.cell, count: changed }]));
  return {
    table: { ...src, cells },
    report: mergeReports(reports),
  };
}

/*
  文档混排块：文字块与表格块分别整理，顺序不变。
  整理后为空的文字块直接丢弃，避免纸面上留下空段。
*/
function convertBlocks(blocks, options) {
  const flattenMath = !!(options && options.flattenMath);
  const out = [];
  const reports = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'table') {
      const r = convertTable(b.table, { strict: !!(options && options.strict) });
      reports.push(r.report);
      out.push({ type: 'table', table: r.table });
      continue;
    }
    if (b.type === 'text') {
      const r = convertText(b.text, {
        flattenMath,
        strict: !!(options && options.strict),
      });
      reports.push(r.report);
      if (r.text.trim()) out.push({ type: 'text', text: r.text });
      continue;
    }
    out.push(b);
  }
  return { blocks: out, report: mergeReports(reports) };
}

module.exports = {
  convertText,
  convertTable,
  convertBlocks,
  mergeReports,
};
