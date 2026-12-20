'use strict';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

const state = {
  fonts: [],
  selected: new Set(),
  latinFont: '',
  profile: 'natural',
  presets: {},
  config: null,
  step: 1,
  overrides: {},
  mode: 'free',
  connected: false,
  running: false,
  paused: false,
  lastFile: '',
  reqId: 0,
  previewTimer: null,
  page: 0,
  totalPages: 1,
  paper: { preset: 'A4', w: 210, h: 297 },
  // 第 1 页的四边留白；第 2 页起在 extraPages 里逐页设置
  margins: { top: 2, bottom: 2, left: 2, right: 2 },
  // 第 2 页起的单独纸张，每项对应一页；未继续添加时沿用最后一页
  extraPages: [],
  paperScope: 'p1',
  importing: false,
  // 排版方式：text 普通文字 / regions 图片分区 / table 表格
  layoutMode: 'text',
  regions: [],
  regionRemainder: '',
  regionPaper: null,
  table: null,
  // 导入的 Word 文档：正文段落与表格按顺序排在一起
  docBlocks: [],
  docName: '',
  // 文档里识别到的实验器材：{key,name,count,enabled}
  equipment: [],
  // 器材排版：true 左文右图，false 统一排在文末
  equipmentSide: true,
  // 最近一次「转换为写字机格式」的报告；仅当前会话有效
  convertReport: null,
  // 从文档里编辑表格时，记录表格块下标；平时为 null
  tableTarget: null,
  tableBackup: null,
  // 预览点击定位：打开后点文字，机器移动到该字并从该字开始写
  pickStart: false,
  previewHits: [],
  // 预览改字：打开后点文字，弹出该行编辑器并写回原文
  editText: false,
  previewEdit: null,
  editTarget: null,
  // AI 优化的试算结果：用户点「应用并预览」后才写入版式参数
  fitResult: null,
  // AI 视觉诊断返回的建议参数
  aiFitResult: null,
  aiConfig: { baseUrl: '', model: '', hasKey: false },
  // 云端更新信息：发现新版本后由顶栏提示
  updateInfo: null,
};

state.table = emptyTable(4, 5);

const PAPER_PRESETS = {
  A4: [210, 297],
  A5: [148, 210],
  B5: [176, 250],
  '16K': [185, 260],
  Letter: [216, 279],
};

/*
  文稿模式：只调整字迹手感与纸张，绝不改动当前选中的字体。
  每个模式的 overrides 会叠加在风格预设之上，写出来的"文字感"不同。
*/
const MODES = {
  free: {
    label: '自由', profile: 'natural', size: 6, lineSpacing: 1.7,
    paper: [210, 297], margin: 20, overrides: { zJitter: 0.12 },
  },
  report: {
    label: '实验报告', profile: 'neat', size: 5.2, lineSpacing: 1.9,
    paper: [210, 297], margin: 20,
    overrides: { wobble: 0.014, charScale: 0.018, charRotate: 0.8, charShear: 0.4, lineJitter: 0.04, speed: 2000, zJitter: 0.05 },
  },
  application: {
    label: '申请书', profile: 'neat', size: 6.2, lineSpacing: 1.85,
    paper: [210, 297], margin: 25,
    overrides: { wobble: 0.02, charScale: 0.025, charRotate: 1.2, speed: 2400, zJitter: 0.05 },
  },
  letter: {
    label: '书信', profile: 'natural', size: 6.4, lineSpacing: 1.75,
    paper: [148, 210], margin: 15,
    overrides: { wobble: 0.035, charScale: 0.05, charRotate: 2.4, speed: 2700, zJitter: 0.12 },
  },
  note: {
    label: '笔记', profile: 'casual', size: 4.6, lineSpacing: 1.5,
    paper: [148, 210], margin: 12,
    overrides: { wobble: 0.05, charScale: 0.08, charRotate: 3.6, lineJitter: 0.14, speed: 3000, zJitter: 0.22 },
  },
  card: {
    label: '便签', profile: 'casual', size: 7, lineSpacing: 1.6,
    paper: [100, 150], margin: 8,
    overrides: { wobble: 0.045, charScale: 0.07, charRotate: 3, speed: 2900, zJitter: 0.22 },
  },
};

/* ---------------- 基础工具 ---------------- */

function toast(msg, kind) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show' + (kind ? ' ' + kind : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.className = 'toast'; }, kind === 'err' ? 5200 : 2600);
}

async function api(path, body) {
  const opt = body === undefined
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const resp = await fetch('/api/' + path, opt);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) throw new Error(data.error || ('请求失败 ' + resp.status));
  return data;
}

/* ---------------- 排版方式（文字 / 图片分区 / 表格） ---------------- */

function emptyTable(rows, cols) {
  const r = clamp(Math.round(Number(rows) || 4), 1, 20);
  const c = clamp(Math.round(Number(cols) || 5), 1, 10);
  return {
    rows: r,
    cols: c,
    cells: Array.from({ length: r }, () => Array(c).fill('')),
    merges: [],
    colWidths: null,
    header: true,
    repeatHeader: true,
    width: 0,
    fontSize: 0,
  };
}

// 合并单元格：只保留左上角有内容的格子，越界或重叠的记录丢弃
function normMergesState(src, rows, cols) {
  const out = [];
  if (!Array.isArray(src)) return out;
  const used = Array.from({ length: rows }, () => new Array(cols).fill(false));
  for (const item of src) {
    if (!item || typeof item !== 'object') continue;
    const r = Math.round(Number(item.r));
    const c = Math.round(Number(item.c));
    if (!Number.isFinite(r) || !Number.isFinite(c) || r < 0 || c < 0 || r >= rows || c >= cols) continue;
    const rs = clamp(Math.round(Number(item.rs) || 1), 1, rows - r);
    const cs = clamp(Math.round(Number(item.cs) || 1), 1, cols - c);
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

function normTableState(t) {
  const src = t && typeof t === 'object' ? t : {};
  const rows = clamp(Math.round(Number(src.rows) || 4), 1, 20);
  const cols = clamp(Math.round(Number(src.cols) || 5), 1, 10);
  const cells = [];
  for (let r = 0; r < rows; r++) {
    const line = Array.isArray(src.cells && src.cells[r]) ? src.cells[r] : [];
    cells.push(Array.from({ length: cols }, (_, c) => String(line[c] == null ? '' : line[c])));
  }
  // Word 导入的列宽比例要保留，编辑表格后重新应用时列宽不会被拉平
  const rawW = Array.isArray(src.colWidths) ? src.colWidths.map((v) => Number(v)) : [];
  const colWidths = rawW.length === cols && rawW.every((w) => Number.isFinite(w) && w > 0) ? rawW : null;
  return {
    rows,
    cols,
    cells,
    merges: normMergesState(src.merges, rows, cols),
    colWidths,
    header: src.header !== false,
    repeatHeader: src.repeatHeader !== false,
    width: Math.max(0, Number(src.width) || 0),
    fontSize: Math.max(0, Number(src.fontSize) || 0),
  };
}

function tableHasText() {
  const t = state.table;
  return !!t && t.cells.some((row) => row.some((c) => String(c || '').trim()));
}

// 后端返回的文档块：文字块原样保留，表格块统一成编辑器用的结构
function normalizeDocBlock(b) {
  if (b && b.type === 'table') {
    return { type: 'table', table: normTableState(b.table) };
  }
  if (b && b.type === 'figure') {
    return {
      type: 'figure',
      image: String(b.image || ''),
      mime: b.mime || 'image/png',
      widthMm: Math.max(0, Number(b.widthMm) || 0),
      heightMm: Math.max(0, Number(b.heightMm) || 0),
      float: b.float === 'right' ? 'right' : '',
      frameWmm: Math.max(0, Number(b.frameWmm) || 0),
      caption: String(b.caption || ''),
    };
  }
  return { type: 'text', text: String((b && b.text) || '') };
}

function layoutHasText(payload) {
  if (payload.layoutMode === 'regions') {
    return (payload.regions || []).some((r) => r.text && r.text.trim())
      || (payload.continueAfterRegions && String(payload.regionRemainder || '').trim());
  }
  if (payload.layoutMode === 'table') {
    const t = payload.table;
    return !!t && t.cells.some((row) => row.some((c) => String(c || '').trim()));
  }
  if (payload.layoutMode === 'doc') {
    return (payload.blocks || []).some((b) => {
      if (b.type === 'figure') return !!b.image;
      if (b.type === 'table') {
        return b.table && b.table.cells.some((row) => row.some((c) => String(c || '').trim()));
      }
      return !!String(b.text || '').trim();
    });
  }
  return !!String(payload.text || '').trim();
}

function enabledRegions() {
  return state.regions.filter((r) => r.enabled !== false);
}

function currentRegionPaper() {
  return { w: state.paper.w, h: state.paper.h };
}

function checkRegionPaper(scope) {
  if (scope && extraPageIndex(scope) >= 0) return;
  if (state.layoutMode !== 'regions' || !state.regionPaper) return;
  const p = currentRegionPaper();
  if (Math.abs(p.w - state.regionPaper.w) > 0.5 || Math.abs(p.h - state.regionPaper.h) > 0.5) {
    toast('纸张尺寸已变化，图片分区是按旧纸张识别的，请重新识别或编辑', 'err');
  }
}

function saveRegionsLocal() {
  try {
    localStorage.setItem('wm.regions', JSON.stringify({
      regions: state.regions,
      remainder: state.regionRemainder,
      paper: state.regionPaper,
    }));
  } catch (e) { /* 忽略 */ }
}

function saveTableLocal() {
  // 正在编辑文档里的表格时，不覆盖「表格」模式下的手写表格草稿
  if (state.tableTarget !== null) return;
  try { localStorage.setItem('wm.table', JSON.stringify(state.table)); } catch (e) { /* 忽略 */ }
}

function saveDocLocal() {
  try {
    localStorage.setItem('wm.doc', JSON.stringify({
      name: state.docName,
      blocks: state.docBlocks,
    }));
  } catch (e) { /* 忽略 */ }
}

function saveEquipmentLocal() {
  try { localStorage.setItem('wm.equipment', JSON.stringify(state.equipment)); } catch (e) { /* 忽略 */ }
}

function saveEquipmentSide() {
  try { localStorage.setItem('wm.equipmentSide', state.equipmentSide ? '1' : '0'); } catch (e) { /* 忽略 */ }
}

function docBlocksPayload() {
  return state.docBlocks.map((b) => {
    if (b.type === 'table') return { type: 'table', table: b.table };
    if (b.type === 'figure') {
      return {
        type: 'figure',
        image: b.image,
        mime: b.mime || 'image/png',
        widthMm: b.widthMm,
        heightMm: b.heightMm,
        float: b.float || '',
        frameWmm: b.frameWmm || 0,
        caption: b.caption || '',
      };
    }
    return { type: 'text', text: b.text };
  });
}

function saveLayoutMode() {
  try { localStorage.setItem('wm.layoutMode', state.layoutMode); } catch (e) { /* 忽略 */ }
}

function docCounts() {
  const texts = state.docBlocks.filter((b) => b.type === 'text');
  const tables = state.docBlocks.filter((b) => b.type === 'table');
  const figures = state.docBlocks.filter((b) => b.type === 'figure');
  const chars = texts.reduce((n, b) => n + Array.from(String(b.text || '').replace(/\s/g, '')).length, 0);
  return { texts: texts.length, tables: tables.length, figures: figures.length, chars };
}

/* ---------------- 写字机格式转换 ---------------- */

function reportText(report) {
  if (!report) return '';
  if (!Array.isArray(report.items) || !report.items.length) return '格式已符合写字机书写';
  return report.items.map((it) => `${it.label} ${it.count} 处`).join('、');
}

function setConvertReport(report) {
  state.convertReport = report || null;
  const hint = $('convertHint');
  if (hint) {
    hint.textContent = report && report.total
      ? '已转换：' + reportText(report)
      : (report ? '格式已符合写字机书写' : '');
  }
  if (state.docBlocks.length && !$('docModal').hidden) renderDocList();
}

function clearConvertReport() {
  if (!state.convertReport) return;
  state.convertReport = null;
  const hint = $('convertHint');
  if (hint) hint.textContent = '';
  const dh = $('docConvertHint');
  if (dh) {
    dh.hidden = true;
    dh.textContent = '';
  }
}

/* ---------------- 实验器材 ---------------- */

function equipmentOnCount() {
  return state.equipment.filter((e) => e.enabled !== false).length;
}

// keepSelection=true 时保留原来勾选状态，用于重新识别；新导入的器材默认不勾选，避免自动插入不需要的图
function applyDetectedEquipment(items, keepSelection) {
  const old = new Map(state.equipment.map((e) => [e.key, e.enabled !== false]));
  const seen = new Set();
  const next = [];
  for (const it of Array.isArray(items) ? items : []) {
    const key = String((it && it.key) || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push({
      key,
      name: String((it && it.name) || key),
      count: Math.max(0, Number(it && it.count) || 0),
      enabled: keepSelection && old.has(key) ? old.get(key) : false,
    });
  }
  state.equipment = next;
  saveEquipmentLocal();
  renderLayoutMode();
  const modal = $('equipmentModal');
  if (modal && !modal.hidden) renderEquipmentList();
}

function renderEquipmentList() {
  const box = $('equipmentList');
  if (!box) return;
  if (!state.equipment.length) {
    box.innerHTML = '<div class="hint pad">没有从文档里识别到器材。可以点「重新识别」，或先在正文/文档里写上器材名称。</div>';
  } else {
    box.innerHTML = state.equipment.map((e, i) => `<label class="equipment-item">
      <input type="checkbox" data-i="${i}"${e.enabled !== false ? ' checked' : ''}>
      <span class="equipment-name">${escapeHtml(e.name)}</span>
      <span class="hint">${e.count > 1 ? `出现 ${e.count} 次` : '已识别'}</span>
    </label>`).join('');
  }
  const on = equipmentOnCount();
  const sel = $('equipmentSideSel');
  if (sel) sel.value = state.equipmentSide ? 'side' : 'bottom';
  $('equipmentHint').textContent = state.equipment.length
    ? '已选 ' + on + ' / ' + state.equipment.length + ' 件，'
      + (state.equipmentSide ? '会排在正文右侧' : '会画在正文之后')
    : '文档里暂未识别到常见实验器材';
}

function openEquipmentModal() {
  if (!state.equipment.length) {
    toast('文档里还没有识别到器材，请先导入带器材名称的文档', 'err');
    return;
  }
  renderEquipmentList();
  $('equipmentModal').hidden = false;
}

function setAllEquipment(on) {
  if (!state.equipment.length) return;
  for (const e of state.equipment) e.enabled = !!on;
  saveEquipmentLocal();
  renderLayoutMode();
  renderEquipmentList();
  schedulePreview(0);
}

async function refreshEquipmentDetect(silent) {
  try {
    const blocks = state.docBlocks.length ? docBlocksPayload() : undefined;
    const text = $('text').value;
    if (!String(text || '').trim() && !blocks) {
      if (!silent) toast('正文和文档都是空的，没有可识别的器材', 'err');
      return [];
    }
    const r = await api('equipment/detect', { text, blocks });
    const items = Array.isArray(r.items) ? r.items : [];
    applyDetectedEquipment(items, true);
    if (!silent && items.length && state.layoutMode === 'doc') schedulePreview(0);
    if (!silent) {
      toast(items.length ? `识别到 ${items.length} 件器材` : '没有识别到常见实验器材', items.length ? '' : 'err');
    }
    return items;
  } catch (e) {
    if (!silent) toast(e.message, 'err');
    return [];
  }
}

function renderLayoutMode() {
  const tabs = $('layoutMode');
  if (!tabs) return;
  tabs.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.layout === state.layoutMode);
  });
  $('regionBar').hidden = state.layoutMode !== 'regions';
  $('tableBar').hidden = state.layoutMode !== 'table';
  $('docBar').hidden = state.layoutMode !== 'doc';
  $('layoutDocTab').hidden = !state.docBlocks.length;

  const n = enabledRegions().length;
  const rest = state.regionRemainder.replace(/\s/g, '').length;
  $('regionLabel').textContent = `已识别 ${n} 个空白区` + (rest ? ` · 续页 ${rest} 字` : '');
  $('tableLabel').textContent = `表格 ${state.table.rows} × ${state.table.cols}`;
  const dc = docCounts();
  const eqOn = equipmentOnCount();
  $('docLabel').textContent = `正文 ${dc.chars} 字 · 表格 ${dc.tables} 个`
    + (state.equipment.length ? ` · 器材 ${eqOn} 件` : '');
  $('btnEquipment').hidden = !state.equipment.length;
  $('btnEquipment').textContent = `器材图 ${eqOn}/${state.equipment.length}`;
  $('layoutHint').textContent = state.layoutMode === 'regions'
    ? (state.regionRemainder.trim() ? '首页分区 + 续页正文' : '只写空白区')
    : state.layoutMode === 'table'
      ? '画表格并在格内写字'
      : state.layoutMode === 'doc'
        ? (state.equipment.length
          ? (state.equipmentSide ? '正文在左，器材图在右同页编排' : '正文、表格与器材按顺序书写')
          : '按文档顺序排正文与表格')
        : '整篇文字';
}

function setLayoutMode(mode, silent) {
  const next = ['text', 'regions', 'table', 'doc'].includes(mode) ? mode : 'text';
  if (next === 'doc' && !state.docBlocks.length) return;
  if (next !== state.layoutMode) state.page = 0;
  state.layoutMode = next;
  // 文档混排以导入的 blocks 为准，正文输入框置灰，避免看起来还能改
  $('text').disabled = next === 'doc';
  saveLayoutMode();
  renderLayoutMode();
  if (!silent) schedulePreview(0);
}

/* ---------------- 参数收集 ---------------- */

function numVal(id) { return Number($(id).value); }

// 每页纸张：第 1 页 + 第 2 页起的分页；最后一页的设置沿用到后面的页
// 每页纸张：第 1 页 + 第 2 页起的分页；最后一页的设置沿用到后面的页
function pageProfilesForBody() {
  const list = [{ paperW: state.paper.w, paperH: state.paper.h, ...state.margins }];
  for (const p of state.extraPages) {
    list.push({ paperW: p.w, paperH: p.h, ...p.margins });
  }
  return list;
}

function collectStyle() {
  const payload = {
    text: $('text').value,
    fonts: Array.from(state.selected),
    latinFont: state.latinFont || undefined,
    profile: state.profile,
    size: numVal('size'),
    lineSpacing: numVal('lineSpacing'),
    width: numVal('width'),
    margins: { ...state.margins },
    pageProfiles: pageProfilesForBody(),
    paperW: state.paper.w,
    paperH: state.paper.h,
    page: state.page,
    seed: $('seed').value.trim() || null,
    // 下笔力度：在机器落笔深度上额外压深，轻放笔降低起笔冲击
    penPressure: numVal('penPressure'),
    softLanding: $('softLanding').checked,
    // 镜像只作用于 G-code，纸面预览保持正常方向
    flipY: false,
    mirrorY: $('flipY').checked,
    chem: $('chem').checked,
    overrides: { ...state.overrides },
    mode: state.mode || 'free',
    handIndent: $('paraIndentOn').checked,
    strictImport: $('strictImportOn').checked,
  };

  if (state.layoutMode === 'regions') {
    payload.layoutMode = 'regions';
    payload.regions = state.regions.map((r) => ({
      x: r.x, y: r.y, w: r.w, h: r.h,
      text: r.text || '',
      enabled: r.enabled !== false,
    }));
    payload.continueAfterRegions = !!(state.regionRemainder && state.regionRemainder.trim());
    payload.regionRemainder = state.regionRemainder || '';
    payload.showRegions = true;
  } else if (state.layoutMode === 'table') {
    payload.layoutMode = 'table';
    payload.table = state.table;
  } else if (state.layoutMode === 'doc') {
    payload.layoutMode = 'doc';
    payload.blocks = docBlocksPayload();
    // 文末器材图：只把勾选的器材发给后端
    const eqKeys = state.equipment.filter((e) => e.enabled !== false).map((e) => e.key);
    payload.equipmentInclude = eqKeys.length > 0;
    payload.equipmentKeys = eqKeys;
    payload.equipmentSide = state.equipmentSide;
  }
  return payload;
}

// 严格保留原文时不允许再自动补段首缩进，避免两个开关语义冲突
function syncStrictImport() {
  const strict = $('strictImportOn').checked;
  $('paraIndentOn').disabled = strict;
  $('paraIndentWrap').title = strict
    ? '严格保留原文已开启：不会自动补段首缩进；取消「严格保留原文」后可单独开启'
    : '正文每段自动空两格；已有缩进的段落不会重复';
}

function syncOverride(key, value, labelId, digits) {
  state.overrides[key] = value;
  if (labelId) $(labelId).textContent = digits ? value.toFixed(digits) : String(value);
}

// 「字迹加深」的当前档位提示
function updateDarkerHint() {
  const p = Number($('penPressure').value) || 0;
  const s = Number($('speed').value) || 0;
  $('darkerHint').textContent = p > 0
    ? `下笔加重 ${p.toFixed(2)} mm · 速度 ${s}`
    : '点一次加深一档';
}

/* ---------------- 预览 ---------------- */

function schedulePreview(delay = 700) {
  clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(refreshPreview, delay);
}

function setPreviewMeta(text) {
  const el = $('previewMeta');
  if (el) el.textContent = text;
}

async function refreshPreview() {
  const payload = collectStyle();
  if (!layoutHasText(payload)) {
    const hint = payload.layoutMode === 'regions'
      ? '先在「编辑图片分区」里识别空白区、填写文字'
      : payload.layoutMode === 'table'
        ? '先在「编辑表格」里填写单元格内容'
        : payload.layoutMode === 'doc'
          ? '先导入带表格的 Word 文档'
          : '左侧输入文字，点击「刷新预览」';
    $('paper').innerHTML = '<div class="empty">' + hint + '</div>';
    $('stats').innerHTML = '';
    setPreviewMeta('尚未生成');
    return null;
  }
  if (!payload.fonts.length) {
    if (state.fonts.length) payload.fonts = [state.fonts[0].file];
    else return null;
  }

  const id = ++state.reqId;
  setPreviewMeta('生成中…');
  try {
    const r = await api('preview', payload);
    if (id !== state.reqId) return null;
    $('paper').innerHTML = r.svg;
    state.previewHits = Array.isArray(r.hits) ? r.hits : [];
    state.previewEdit = r.edit || null;
    $('seedLabel').textContent = '种子 ' + r.seed;
    state.totalPages = r.stats.totalPages || 1;
    state.page = r.stats.page || 0;
    updatePager();
    setPreviewMeta(`${r.stats.width} × ${r.stats.height} mm · 纸 ${r.stats.paperW} × ${r.stats.paperH}`);
    renderStats(r.stats);
    return r;
  } catch (e) {
    console.error('[preview]', e);
    if (id !== state.reqId) return null;
    setPreviewMeta('失败：' + e.message.slice(0, 60));
    toast(e.message, 'err');
    return null;
  }
}

/* ---------------- AI 优化排版 ---------------- */

function openFitModal() {
  const payload = collectStyle();
  if (!layoutHasText(payload)) {
    toast('先导入或填写要写的内容', 'err');
    return;
  }
  state.fitResult = null;
  $('fitResult').hidden = true;
  $('btnFitApply').disabled = true;
  $('btnFitApply').textContent = '应用并预览';
  $('fitStatus').textContent = '';
  $('fitPages').value = String(Math.max(1, state.totalPages || 1));
  const modeName = state.layoutMode === 'regions'
    ? '图片分区'
    : state.layoutMode === 'table'
      ? '表格'
      : state.layoutMode === 'doc'
        ? '文档'
        : '文字';
  $('fitCurrent').textContent = `当前 ${state.totalPages || 1} 页 · ${modeName}`;
  $('fitModal').hidden = false;
  clearAiResult();
  loadAiConfig();
  $('fitPages').focus();
}

function renderFitResult(r) {
  const el = $('fitResult');
  el.hidden = false;
  el.classList.toggle('bad', !r.ok);
  const p = r.params;
  const changes = [];
  if (p) {
    const curSize = Number($('size').value);
    const curLine = Number($('lineSpacing').value);
    const curW = Number($('width').value);
    if (Math.abs(p.size - curSize) >= 0.05) changes.push(`字号 ${curSize.toFixed(1)} → ${p.size.toFixed(1)} mm`);
    if (Math.abs(p.lineSpacing - curLine) >= 0.01) changes.push(`行距 ${curLine.toFixed(2)} → ${p.lineSpacing.toFixed(2)} 倍`);
    const m = state.margins;
    const mm = p.margins || m;
    const changedMargin = ['top', 'bottom', 'left', 'right'].some((k) => mm[k] !== m[k]);
    if (changedMargin) {
      changes.push(`页边距 上${m.top}/下${m.bottom}/左${m.left}/右${m.right} → 上${mm.top}/下${mm.bottom}/左${mm.left}/右${mm.right} mm`);
    }
    if (Math.abs(p.width - curW) >= 1) changes.push(`折行宽度 ${curW} → ${p.width} mm`);
  }

  if (r.unchanged) {
    el.innerHTML = `<div class="fit-line">当前已经是 ${r.pages} 页，不需要压缩。</div>
      <div class="hint">如果希望更少页数，把目标页数改小再试。</div>`;
    $('btnFitApply').disabled = true;
    $('btnFitApply').textContent = '应用并预览';
    $('fitStatus').textContent = '无需调整';
    return;
  }

  const head = r.ok
    ? `当前 ${r.currentPages} 页 → 预计 ${r.pages} 页（目标 ${r.target} 页）`
    : `达不到 ${r.target} 页：最紧方案仍需 ${r.pages} 页`;
  el.innerHTML = `<div class="fit-line">${head}</div>`
    + (changes.length ? `<div class="fit-changes">${changes.map((s) => `<span>${s}</span>`).join('')}</div>` : '')
    + (!r.ok ? `<div class="hint">${r.message || ''}</div>` : '');
  $('btnFitApply').disabled = !p;
  $('btnFitApply').textContent = r.ok ? '应用并预览' : '应用最紧方案';
  $('fitStatus').textContent = r.ok ? '找到可行方案' : '可应用最紧方案';
}

async function runFit() {
  const payload = collectStyle();
  if (!layoutHasText(payload)) {
    toast('先导入或填写要写的内容', 'err');
    return;
  }
  if (!payload.fonts.length) {
    if (state.fonts.length) payload.fonts = [state.fonts[0].file];
    else {
      toast('先在右侧选一个字体', 'err');
      return;
    }
  }
  const target = clamp(Math.round(Number($('fitPages').value) || 1), 1, 99);
  $('fitPages').value = target;
  $('btnFitRun').disabled = true;
  $('btnFitApply').disabled = true;
  $('fitResult').hidden = true;
  $('fitStatus').textContent = '正在试排，内容多时需要几秒…';
  try {
    const r = await api('layout/fit', { ...payload, targetPages: target });
    state.fitResult = r;
    renderFitResult(r);
  } catch (e) {
    $('fitStatus').textContent = '优化失败：' + e.message;
  } finally {
    $('btnFitRun').disabled = false;
  }
}

function applyFitParams(p, pages, message) {
  state.margins = normMargins(p.margins || state.margins);
  // 分页纸张：第 1 项是第 1 页，之后依次对应第 2 页起的分页设置
  if (Array.isArray(p.pageProfiles)) {
    state.extraPages.forEach((pg, i) => {
      const src = p.pageProfiles[1 + i];
      if (src && src.margins) pg.margins = normMargins(src.margins);
    });
    if (p.pageProfiles[0] && p.pageProfiles[0].margins) {
      state.margins = normMargins(p.pageProfiles[0].margins);
    }
  }
  syncPaperPanel();

  const sizeEl = $('size');
  sizeEl.value = String(clamp(p.size, Number(sizeEl.min) || 3, Number(sizeEl.max) || 12));
  $('vSize').textContent = Number(sizeEl.value).toFixed(1);

  const lineEl = $('lineSpacing');
  lineEl.value = String(clamp(p.lineSpacing, Number(lineEl.min) || 1.2, Number(lineEl.max) || 2.4));
  $('vLine').textContent = Number(lineEl.value).toFixed(2);

  // 留白变化会更新折行宽度上限，最后再应用宽度
  const widthEl = $('width');
  widthEl.value = String(clamp(p.width, Number(widthEl.min) || 40, Number(widthEl.max) || 190));
  $('vWidth').textContent = String(widthEl.value);

  $('fitModal').hidden = true;
  toast(message || `已应用优化方案，预计 ${pages || state.totalPages || 1} 页`, 'ok');
  schedulePreview(0);
}

function applyFitResult() {
  const r = state.fitResult;
  if (!r || !r.params) return;
  applyFitParams(r.params, r.pages);
}

async function applyAiResult() {
  const r = state.aiFitResult;
  if (!r || !r.params) return;
  const btn = $('btnAiApply');
  const target = clamp(Math.round(Number($('fitPages').value) || r.target || r.pages || 1), 1, 99);
  btn.disabled = true;
  $('aiStatus').textContent = `正在按 ${target} 页校准版式…`;
  try {
    // 以 AI 建议为起点再排一次，确保应用后仍保持用户设定的页数
    const payload = collectStyle();
    const fit = await api('layout/fit', { ...payload, targetPages: target, preferred: r.params });
    if (fit && fit.params) {
      let note;
      if (fit.exact) note = `已应用 AI 建议，保持 ${target} 页`;
      else if (fit.pages < target) note = `已应用 AI 建议，内容只能排 ${fit.pages} 页（目标 ${target} 页）`;
      else note = `已应用 AI 建议，最紧仍需 ${fit.pages} 页（目标 ${target} 页）`;
      applyFitParams(fit.params, fit.pages, note);
    } else {
      applyFitParams(r.params, r.pages, `已应用 AI 建议，预计 ${r.pages || target} 页`);
    }
  } catch (e) {
    applyFitParams(r.params, r.pages, '已应用 AI 建议（页数校准失败，未保持目标页数）');
  } finally {
    btn.disabled = false;
    $('aiStatus').textContent = '';
  }
}

/* ---------------- AI 视觉诊断 ---------------- */

const AI_PRESETS = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  bailian: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-max-latest' },
  ark: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: '' },
};

function aiPresetOf(baseUrl) {
  const b = String(baseUrl || '').replace(/\/+$/, '').toLowerCase();
  if (b === AI_PRESETS.openai.baseUrl.toLowerCase()) return 'openai';
  if (b === AI_PRESETS.bailian.baseUrl.toLowerCase()) return 'bailian';
  if (b === AI_PRESETS.ark.baseUrl.toLowerCase()) return 'ark';
  return 'custom';
}

function applyAiPreset() {
  const preset = AI_PRESETS[$('aiPreset').value];
  if (!preset) return;
  $('aiBaseUrl').value = preset.baseUrl;
  if (preset.model) $('aiModel').value = preset.model;
  if ($('aiPreset').value === 'ark') {
    $('aiModel').placeholder = 'ep-...（火山方舟接入点 ID）';
  } else {
    $('aiModel').placeholder = 'gpt-4o-mini';
  }
}

async function loadAiConfig() {
  try {
    const r = await api('ai/config');
    state.aiConfig = r;
    $('aiBaseUrl').value = r.baseUrl || '';
    $('aiModel').value = r.model || '';
    $('aiKey').value = '';
    $('aiKey').placeholder = r.hasKey ? '已保存，留空不修改' : 'sk-...';
    $('aiConfigState').textContent = r.hasKey ? '已保存 Key' : '未配置';
    const preset = aiPresetOf(r.baseUrl);
    $('aiPreset').value = preset;
    if (preset === 'ark') $('aiModel').placeholder = 'ep-...（火山方舟接入点 ID）';
  } catch (e) {
    $('aiConfigState').textContent = '未配置';
  }
}

async function saveAiConfig() {
  const baseUrl = $('aiBaseUrl').value.trim();
  const model = $('aiModel').value.trim();
  if (!baseUrl || !model) {
    toast('请填写接口地址和模型', 'err');
    return;
  }
  $('btnAiSave').disabled = true;
  try {
    const r = await api('ai/config', { baseUrl, model, apiKey: $('aiKey').value });
    state.aiConfig = r;
    $('aiKey').value = '';
    $('aiKey').placeholder = r.hasKey ? '已保存，留空不修改' : 'sk-...';
    $('aiConfigState').textContent = r.hasKey ? '已保存 Key' : '未配置';
    $('aiStatus').textContent = r.hasKey ? '配置已保存' : '已保存接口，但还没有 API Key';
    toast(r.hasKey ? 'AI 配置已保存' : '还没有填写 API Key', r.hasKey ? 'ok' : 'err');
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  } finally {
    $('btnAiSave').disabled = false;
  }
}

function svgImage(svg) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('缩略图生成失败'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}

async function buildAiContactSheet(svgs, picks, total) {
  const imgs = await Promise.all(svgs.map(svgImage));
  const cols = imgs.length > 1 ? 2 : 1;
  const rows = Math.ceil(imgs.length / cols);
  const gap = 16;
  const labelH = 26;
  // 控制在约 1100px 宽，尽量压低上传体积
  const cellW = cols === 2 ? 520 : 720;
  const maxAspect = Math.max(...imgs.map((img) => (img.height || 1) / (img.width || 1)));
  const cellH = Math.round(cellW * maxAspect);
  const canvas = document.createElement('canvas');
  canvas.width = cols * cellW + gap * (cols + 1);
  canvas.height = rows * (cellH + labelH) + gap * (rows + 1);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'top';
  imgs.forEach((img, i) => {
    const x = gap + (i % cols) * (cellW + gap);
    const y = gap + Math.floor(i / cols) * (cellH + labelH + gap);
    ctx.drawImage(img, x, y, cellW, cellH);
    ctx.fillStyle = '#606a78';
    ctx.font = '15px "Microsoft YaHei", sans-serif';
    ctx.fillText(`第 ${picks[i] + 1} 页 / 共 ${total} 页`, x + 2, y + cellH + 5);
  });
  return canvas.toDataURL('image/jpeg', 0.72);
}

function renderAiResult(r) {
  const el = $('aiResult');
  el.hidden = false;
  const issues = (r.issues || []).map((it) => (
    `<li>第 ${it.page} 页 · ${escapeHtml(it.type)}：${escapeHtml(it.detail)}</li>`
  )).join('');
  let changes = '';
  if (r.params) {
    const cur = {
      size: Number($('size').value),
      lineSpacing: Number($('lineSpacing').value),
      width: Number($('width').value),
    };
    const p = r.params;
    const bits = [];
    if (Math.abs(p.size - cur.size) > 0.05) bits.push(`字号 ${cur.size}→${p.size} mm`);
    if (Math.abs(p.lineSpacing - cur.lineSpacing) > 0.01) bits.push(`行距 ${cur.lineSpacing}→${p.lineSpacing}`);
    if (Math.abs(p.width - cur.width) > 0.5) bits.push(`宽度 ${cur.width}→${p.width} mm`);
    const cm = state.margins;
    if (p.margins.top !== cm.top || p.margins.bottom !== cm.bottom || p.margins.left !== cm.left || p.margins.right !== cm.right) {
      bits.push(`留白 ${cm.top}/${cm.right}/${cm.bottom}/${cm.left}→${p.margins.top}/${p.margins.right}/${p.margins.bottom}/${p.margins.left} mm`);
    }
    changes = bits.length
      ? `<div class="fit-changes">${bits.map((b) => `<span>${escapeHtml(b)}</span>`).join('')}</div>`
      : '<div class="hint">AI 建议的参数与当前一致。</div>';
  }
  el.innerHTML = `
    <div class="fit-line">${escapeHtml(r.diagnosis || '诊断完成')}</div>
    ${issues ? `<ul class="ai-issues">${issues}</ul>` : ''}
    ${changes || '<div class="hint">AI 认为当前排版没有需要调整的地方。</div>'}
    <div class="hint">预计 ${Number(r.expectedPages) || state.totalPages || 1} 页 · 目标 ${clamp(Math.round(Number($('fitPages').value) || 1), 1, 99)} 页（应用时会按目标页数校准） · 置信度 ${Math.round((Number(r.confidence) || 0) * 100)}%${r.cached ? ' · 使用缓存' : ''}</div>`;
  $('aiActions').hidden = false;
  $('btnAiApply').disabled = !r.params;
}

function clearAiResult() {
  state.aiFitResult = null;
  $('aiResult').hidden = true;
  $('aiResult').innerHTML = '';
  $('aiActions').hidden = true;
  $('aiStatus').textContent = '';
}

async function runAiDiagnose() {
  if (!state.aiConfig.hasKey) {
    toast('请先填写并保存 API Key', 'err');
    $('aiKey').focus();
    return;
  }
  const payload = collectStyle();
  if (!payload.fonts.length) {
    toast('还没有可用字体，无法生成诊断图', 'err');
    return;
  }
  if (!layoutHasText(payload)) {
    toast('没有可诊断的内容', 'err');
    return;
  }
  delete payload.startChar;
  const btn = $('btnAiDiagnose');
  btn.disabled = true;
  $('btnAiSave').disabled = true;
  $('aiResult').hidden = true;
  $('aiActions').hidden = true;
  $('aiStatus').textContent = '正在生成缩略图…';
  try {
    // 先排第 1 页，顺便拿到真实页数，避免状态里的页数过期
    const first = await api('preview', { ...payload, page: 0 });
    const total = Math.max(1, (first.stats && first.stats.totalPages) || state.totalPages || 1);
    const picks = total <= 4
      ? Array.from({ length: total }, (_, i) => i)
      : [0, 1, 2, total - 1];
    const svgs = [first.svg];
    for (const p of picks.slice(1)) {
      const r = await api('preview', { ...payload, page: p });
      svgs.push(r.svg);
    }
    $('aiStatus').textContent = '正在请求 AI 诊断…';
    const image = await buildAiContactSheet(svgs, picks, total);
    const summary = {
      pages: total,
      pagesShown: picks.map((p) => p + 1),
      targetPages: clamp(Number($('fitPages').value) || total, 1, 999),
      size: Number($('size').value),
      lineSpacing: Number($('lineSpacing').value),
      width: Number($('width').value),
      paperW: state.paper.w,
      paperH: state.paper.h,
      margins: state.margins,
      layoutMode: state.layoutMode,
      equipment: state.equipment.filter((e) => e.enabled !== false).length,
    };
    const r = await api('ai/diagnose', { image, summary });
    state.aiFitResult = r.params
      ? { params: r.params, pages: r.expectedPages || total, target: summary.targetPages }
      : null;
    renderAiResult(r);
    $('aiStatus').textContent = r.cached ? '已使用 10 分钟内的缓存结果' : '诊断完成';
  } catch (e) {
    $('aiStatus').textContent = '诊断失败：' + e.message;
  } finally {
    btn.disabled = false;
    $('btnAiSave').disabled = false;
  }
}

function closeFitModal() {
  $('fitModal').hidden = true;
  state.fitResult = null;
}

/* ---------------- 预览放大 ---------------- */

const zoom = { scale: 1, x: 0, y: 0, dragging: false, moved: false, px: 0, py: 0, ox: 0, oy: 0 };

function zoomApply() {
  const svg = $('lightboxStage').querySelector('svg');
  if (svg) svg.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`;
}

function zoomFit() {
  zoom.scale = 1;
  zoom.x = 0;
  zoom.y = 0;
  zoomApply();
}

function openLightbox() {
  const svg = $('paper').querySelector('svg');
  if (!svg) return;
  const stage = $('lightboxStage');
  const clone = svg.cloneNode(true);
  // 按纸张比例铺满窗口，让白纸本身占满可视区，而不是浮在一片空白里
  const vb = svg.viewBox && svg.viewBox.baseVal;
  if (vb && vb.width > 0 && vb.height > 0) {
    const k = Math.min((window.innerWidth * 0.9) / vb.width, (window.innerHeight * 0.8) / vb.height);
    clone.style.width = (vb.width * k).toFixed(1) + 'px';
    clone.style.height = (vb.height * k).toFixed(1) + 'px';
  }
  stage.innerHTML = '';
  stage.appendChild(clone);
  $('lightbox').hidden = false;
  zoomFit();
}

function closeLightbox() {
  $('lightbox').hidden = true;
  $('lightboxStage').innerHTML = '';
  zoomFit();
}

function zoomBy(factor, cx, cy) {
  const next = clamp(zoom.scale * factor, 0.6, 6);
  const k = next / zoom.scale;
  zoom.x = cx - (cx - zoom.x) * k;
  zoom.y = cy - (cy - zoom.y) * k;
  zoom.scale = next;
  zoomApply();
}

function setPickStart(on) {
  state.pickStart = !!on;
  if (state.pickStart && state.editText) setEditText(false);
  const btn = $('btnPickStart');
  if (btn) btn.classList.toggle('active', state.pickStart);
  $('paper').classList.toggle('picking', state.pickStart);
  if (state.pickStart) {
    toast('点击预览里的文字，机器会移动到该字，并从该字开始写', 'ok');
  }
}

function setEditText(on) {
  if (on && !$('paper').querySelector('svg')) {
    toast('先刷新预览再改字', 'err');
    return;
  }
  state.editText = !!on;
  if (state.editText && state.pickStart) setPickStart(false);
  const btn = $('btnEditText');
  if (btn) btn.classList.toggle('active', state.editText);
  $('paper').classList.toggle('editing', state.editText);
  if (state.editText) {
    toast('点击预览里的文字，直接修改这一行', 'ok');
  }
}

async function runFromHit(hit) {
  try {
    await generateGcode(true, { startChar: hit.c });
    await api('run', { dryRun: false });
    toast('机器移动到所选位置，并从该字开始写', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

// 把点击事件换算成纸面坐标，并找到最近的字框；坐标换算失败才返回 null
function previewHitAt(e, svg) {
  let loc;
  try {
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    loc = pt.matrixTransform(ctm.inverse());
  } catch (err) {
    return null;
  }

  const hits = state.previewHits || [];
  let best = null;
  let bestD = Infinity;
  for (const h of hits) {
    const pad = 0.8;
    const dx = Math.max(h.x - pad - loc.x, 0, loc.x - (h.x + h.w + pad));
    const dy = Math.max(h.y - pad - loc.y, 0, loc.y - (h.y + h.h + pad));
    const d = Math.hypot(dx, dy);
    if (d < bestD) {
      bestD = d;
      best = h;
    }
    if (d === 0) break;
  }
  return { loc, hit: best && bestD <= 4 ? best : null };
}

function handlePickStart(e, svg) {
  if (state.layoutMode === 'table' || state.layoutMode === 'doc') {
    toast('表格 / 文档混排暂不支持从中间起写，请整页书写', 'err');
    return;
  }
  const picked = previewHitAt(e, svg);
  if (!picked) return;
  const best = picked.hit;
  if (!best) {
    toast('请点准预览里的文字', 'err');
    return;
  }

  // 在预览上标出选中的字
  const old = svg.querySelector('#pickHighlight');
  if (old) old.remove();
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('id', 'pickHighlight');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', String(best.x - 0.6));
  rect.setAttribute('y', String(best.y - 0.6));
  rect.setAttribute('width', String(best.w + 1.2));
  rect.setAttribute('height', String(best.h + 1.2));
  rect.setAttribute('fill', 'rgba(240,138,0,.14)');
  rect.setAttribute('stroke', '#f08a00');
  rect.setAttribute('stroke-width', '0.35');
  rect.setAttribute('stroke-dasharray', '1.2 1');
  g.appendChild(rect);
  svg.appendChild(g);

  if (!state.connected) {
    toast('请先连接机器，并确认纸张已经放好', 'err');
    return;
  }
  if (state.running) {
    toast('正在书写，请先暂停或停止', 'err');
    return;
  }
  const ok = window.confirm('从选中的字开始写？\n\n请先把笔抬到纸张左上角（起笔点），再点「确定」：\n1. 当前位置设为纸面原点\n2. 机器自动移动到选中的字\n3. 从该字开始书写');
  if (!ok) return;
  runFromHit(best);
}

/* ---------------- 预览改字 ---------------- */

function handleEditTextClick(e, svg) {
  if (state.layoutMode === 'regions' || state.layoutMode === 'table') {
    toast('图片分区 / 表格暂不支持在预览里改字，请在右侧编辑', 'err');
    return;
  }
  const edit = state.previewEdit;
  if (!edit || !Array.isArray(edit.lines) || !edit.lines.length) {
    toast('当前预览不支持改字，请点「刷新预览」后再试', 'err');
    return;
  }
  const picked = previewHitAt(e, svg);
  if (!picked || !picked.hit) {
    toast('这里没有可编辑的文字（表格、图注和器材图请在右侧编辑）', 'err');
    return;
  }
  const hit = picked.hit;
  if (Array.isArray(edit.skip) && edit.skip.some((s) => hit.c >= s.from && hit.c < s.to)) {
    toast('表格暂不支持在预览里改字，请在「编辑文档」里编辑表格', 'err');
    return;
  }
  // 行映射按 charId 升序，取最后一个起点不大于点击字的行
  let entry = null;
  for (let i = edit.lines.length - 1; i >= 0; i--) {
    if (edit.lines[i].c <= hit.c) {
      entry = edit.lines[i];
      break;
    }
  }
  if (!entry) {
    toast('没有找到这一行文字，请刷新预览后再试', 'err');
    return;
  }
  if (edit.mode === 'doc') {
    const block = state.docBlocks[entry.b];
    if (!block || block.type !== 'text') {
      toast('表格 / 图形暂不支持在预览里修改，请在「编辑文档」里处理', 'err');
      return;
    }
    const lines = String(block.text || '').split(/\r?\n/);
    if (entry.l < 0 || entry.l >= lines.length) {
      toast('这一行已经变化，请重新点击要改的文字', 'err');
      return;
    }
    openTextEdit({ mode: 'doc', block: entry.b, line: entry.l, original: lines[entry.l] });
    return;
  }
  const lines = String($('text').value || '').split(/\r?\n/);
  if (entry.l < 0 || entry.l >= lines.length) {
    toast('这一行已经变化，请重新点击要改的文字', 'err');
    return;
  }
  openTextEdit({ mode: 'text', block: -1, line: entry.l, original: lines[entry.l] });
}

function openTextEdit(target) {
  state.editTarget = target;
  const n = target.line + 1;
  $('editTextTitle').textContent = target.mode === 'doc'
    ? `文档第 ${target.block + 1} 块 · 第 ${n} 行`
    : `第 ${n} 行`;
  $('editTextHint').textContent = target.mode === 'doc'
    ? '保存后会写回文档并自动刷新预览'
    : '保存后会写回左侧文字并自动刷新预览';
  const inp = $('editTextInput');
  inp.value = target.original;
  $('editTextModal').hidden = false;
  inp.focus();
  inp.setSelectionRange(inp.value.length, inp.value.length);
}

function closeTextEdit() {
  $('editTextModal').hidden = true;
  state.editTarget = null;
}

async function saveTextEdit() {
  const target = state.editTarget;
  if (!target) return;
  // 一行只对应一行：输入框里的换行折叠成空格
  const val = $('editTextInput').value.replace(/\r?\n/g, ' ');
  // 整行删空时连行带换行一起移除，后面的内容才会向前补位
  const removeLine = val.trim() === '';
  if (target.mode === 'text') {
    const lines = String($('text').value || '').split(/\r?\n/);
    if (target.line >= lines.length || lines[target.line] !== target.original) {
      toast('这一行已经变化，请重新点击要改的文字', 'err');
      return;
    }
    if (removeLine) lines.splice(target.line, 1);
    else lines[target.line] = val;
    $('text').value = lines.join('\n');
    clearConvertReport();
    updateCharCount();
    saveDraft(false);
  } else {
    const block = state.docBlocks[target.block];
    if (!block || block.type !== 'text') {
      toast('这一段已经变化，请在「编辑文档」里修改', 'err');
      return;
    }
    const lines = String(block.text || '').split(/\r?\n/);
    if (target.line >= lines.length || lines[target.line] !== target.original) {
      toast('这一行已经变化，请重新点击要改的文字', 'err');
      return;
    }
    if (removeLine) lines.splice(target.line, 1);
    else lines[target.line] = val;
    block.text = lines.join('\n');
    clearConvertReport();
    saveDocLocal();
    renderLayoutMode();
    if (!$('docModal').hidden) renderDocList();
  }
  closeTextEdit();
  const r = await refreshPreview();
  if (r) toast(removeLine ? '已删除这一行并刷新预览' : '已修改并刷新预览', 'ok');
}

function bindLightbox() {
  $('paper').addEventListener('click', (e) => {
    const svg = e.target.closest('svg');
    if (!svg) return;
    if (state.editText) {
      handleEditTextClick(e, svg);
      return;
    }
    if (state.pickStart) {
      handlePickStart(e, svg);
      return;
    }
    openLightbox();
  });

  const lb = $('lightbox');
  const stage = $('lightboxStage');
  lb.addEventListener('click', (e) => {
    if (!zoom.moved && (e.target === lb || e.target === stage)) closeLightbox();
  });
  $('btnCloseLightbox').onclick = closeLightbox;
  $('btnZoomFit').onclick = zoomFit;

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    const cx = e.clientX - rect.left - rect.width / 2;
    const cy = e.clientY - rect.top - rect.height / 2;
    zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, cx, cy);
  }, { passive: false });

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    zoom.dragging = true;
    zoom.moved = false;
    zoom.px = e.clientX;
    zoom.py = e.clientY;
    zoom.ox = zoom.x;
    zoom.oy = zoom.y;
    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    lb.classList.add('dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!zoom.dragging) return;
    const dx = e.clientX - zoom.px;
    const dy = e.clientY - zoom.py;
    if (Math.abs(dx) + Math.abs(dy) > 4) zoom.moved = true;
    zoom.x = zoom.ox + dx;
    zoom.y = zoom.oy + dy;
    zoomApply();
  });
  const endDrag = (e) => {
    if (!zoom.dragging) return;
    zoom.dragging = false;
    lb.classList.remove('dragging');
    try { stage.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    // click 在 pointerup 之后触发，等它过去再清掉 moved，避免拖完手一松就关掉
    if (zoom.moved) setTimeout(() => { zoom.moved = false; }, 0);
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('dblclick', (e) => {
    if (e.target.closest('svg')) {
      e.preventDefault();
      zoomFit();
    }
  });
}

function renderStats(s) {
  const chips = [
    ['字数', s.chars],
    ['行', s.lines],
    ['笔画', s.strokes],
    ['路径', s.pathLen + ' mm'],
    ['尺寸', `${s.width}×${s.height} mm`],
    ['预计', s.minutes + ' 分'],
    ['G-code', s.gcodeLines + ' 行'],
  ];
  if (s.totalPages > 1) chips.push(['页', `${(s.page || 0) + 1}/${s.totalPages}`]);
  if (s.startChar) chips.push(['起', `第 ${s.startChar} 字`]);
  if (s.regions) chips.push(['分区', s.regions]);
  if (s.equipment) chips.push(['器材图', `${s.equipment} 件`]);
  let html = chips.map(([k, v]) => `<span class="chip">${k}<b>${v}</b></span>`).join('');
  if (s.missing && s.missing.length) {
    html += `<span class="chip warn">缺字<b>${s.missing.slice(0, 6).join(' ')}</b></span>`;
  } else if (s.substituted && s.substituted.length) {
    html += `<span class="chip">补字<b>已用 ${s.substituted.slice(0, 2).join(', ')}</b></span>`;
  }
  if (s.overflow) {
    html += '<span class="chip warn">超出纸张<b>请缩小字号 / 加宽纸张</b></span>';
  }
  if (s.tableOverflow) {
    html += '<span class="chip warn">表格超长<b>请减少文字或字号</b></span>';
  }
  if (s.warnings && s.warnings.length) {
    html += `<span class="chip warn">提示<b>${escapeHtml(s.warnings[0])}</b></span>`;
  }
  $('stats').innerHTML = html;
  $('estSize').textContent = `${s.width} × ${s.height} mm`;
  $('textHint').textContent = s.missing && s.missing.length
    ? '有缺字，已跳过'
    : (s.substituted && s.substituted.length ? '缺字已用其它字体补上' : '');
}

function updatePager() {
  const label = $('pageLabel');
  if (!label) return;
  const total = state.totalPages || 1;
  label.textContent = `第 ${Math.min(state.page + 1, total)} / ${total} 页`;
  $('btnPrevPage').disabled = state.page <= 0 || state.running;
  $('btnNextPage').disabled = state.page >= total - 1 || state.running;
}

function gotoPage(p) {
  const total = state.totalPages || 1;
  const next = Math.max(0, Math.min(total - 1, p));
  if (next === state.page) return;
  state.page = next;
  updatePager();
  refreshPreview();
}

/* ---------------- 纸张与四边留白 ---------------- */

function paperProfileOf(scope) {
  const i = extraPageIndex(scope);
  return i >= 0 ? state.extraPages[i] : state.paper;
}

function marginsOf(scope) {
  const i = extraPageIndex(scope);
  return i >= 0 ? state.extraPages[i].margins : state.margins;
}

// scope: p2 / p3 … 对应 state.extraPages 的第 0 / 1 项
function extraPageIndex(scope) {
  const m = /^p(\d+)$/.exec(String(scope || ''));
  if (!m) return -1;
  const i = Number(m[1]) - 2;
  return i >= 0 && i < state.extraPages.length ? i : -1;
}

function normExtraPages(src) {
  if (!Array.isArray(src)) return [];
  return src.slice(0, 19).map((p) => {
    const it = p && typeof p === 'object' ? p : {};
    return {
      preset: it.preset || 'custom',
      w: clamp(Math.round(Number(it.w || it.paperW) || 210), 40, 600),
      h: clamp(Math.round(Number(it.h || it.paperH) || 297), 40, 600),
      margins: normMargins(it.margins),
    };
  });
}

function samePageProfile(a, b) {
  return a.w === b.w && a.h === b.h
    && ['top', 'bottom', 'left', 'right'].every((k) => a.margins[k] === b.margins[k]);
}

// 旧版「首页 / 续页」方案按页拆开：首页变第 1 页，续页变列表最后一项
function pagesFromSaved(d) {
  const src = d && typeof d === 'object' ? d : {};
  const paperW = clamp(Math.round(Number(src.paper && src.paper.w) || 210), 40, 600);
  const paperH = clamp(Math.round(Number(src.paper && src.paper.h) || 297), 40, 600);
  const restPreset = (src.paper && src.paper.preset) || 'custom';
  const restMargins = src.margins ? normMargins(src.margins) : normMargins({ margin: src.margin });
  let page1 = { preset: restPreset, w: paperW, h: paperH, margins: { ...restMargins } };

  const fp = src.pageMode === 'pages'
    ? null
    : (src.firstPage && typeof src.firstPage === 'object' ? src.firstPage : null);
  const firstOn = !!(fp && fp.enabled);
  if (firstOn) {
    const fw = clamp(Math.round(Number(fp.w || fp.paperW) || paperW), 40, 600);
    const fh = clamp(Math.round(Number(fp.h || fp.paperH) || paperH), 40, 600);
    const own = fp.ownPaper !== undefined
      ? !!fp.ownPaper
      : (fp.samePaper !== undefined ? !fp.samePaper : (fw !== paperW || fh !== paperH));
    page1 = {
      preset: fp.preset || (own ? 'custom' : restPreset),
      w: own ? fw : paperW,
      h: own ? fh : paperH,
      margins: normMargins(fp.margins),
    };
  }

  const extras = normExtraPages(src.extraPages);
  // 仅旧方案需要把「续页」兜底迁移成列表最后一项；新方案本身就是完整页列表
  if (src.pageMode !== 'pages') {
    const rest = { preset: restPreset, w: paperW, h: paperH, margins: restMargins };
    if (extras.length) {
      if (!samePageProfile(extras[extras.length - 1], rest)) extras.push(rest);
    } else if (firstOn && !samePageProfile(page1, rest)) {
      extras.push(rest);
    }
  }
  return { page1, extras: extras.slice(0, 19) };
}

function availableWidth(profile, mg) {
  return Math.max(20, Math.round(profile.w - mg.left - mg.right - 2));
}

// 折行宽度是全局上限，取各页版心的最大值：
// 引擎会再按每一页自己的版心收紧，窄页不会把宽页的行也拉短
function globalAvailableWidth() {
  const widths = [availableWidth(state.paper, state.margins)];
  for (const p of state.extraPages) widths.push(availableWidth(p, p.margins));
  return Math.max(...widths);
}

function renderPaperTabs() {
  const tabs = [{ scope: 'p1', label: '第1页' }];
  state.extraPages.forEach((p, i) => {
    tabs.push({ scope: 'p' + (i + 2), label: '第' + (i + 2) + '页' });
  });
  $('paperScope').innerHTML = tabs.map((t) =>
    `<button type="button" data-scope="${t.scope}"${t.scope === state.paperScope ? ' class="active"' : ''}>${t.label}</button>`
  ).join('') + '<button type="button" data-add="1" class="add-page">+ 分页</button>';
}

function addExtraPage() {
  if (state.extraPages.length >= 19) {
    toast('最多设置 20 页纸张', 'err');
    return;
  }
  const last = state.extraPages.length
    ? state.extraPages[state.extraPages.length - 1]
    : { preset: state.paper.preset, w: state.paper.w, h: state.paper.h, margins: state.margins };
  state.extraPages.push({
    preset: last.preset,
    w: last.w,
    h: last.h,
    margins: { ...last.margins },
  });
  state.paperScope = 'p' + (state.extraPages.length + 1);
  syncPaperPanel();
  schedulePreview(150);
}

function deleteExtraPage() {
  const i = extraPageIndex(state.paperScope);
  if (i < 0) return;
  state.extraPages.splice(i, 1);
  state.paperScope = i < state.extraPages.length ? 'p' + (i + 2) : 'p1';
  syncPaperPanel();
  schedulePreview(150);
}

function normMargins(src) {
  const m = src && typeof src === 'object' ? src : {};
  const pick = (v) => clamp(Math.round(Number(v) || 0), 0, 150);
  return {
    top: pick(m.top === undefined ? m.margin : m.top),
    bottom: pick(m.bottom === undefined ? m.margin : m.bottom),
    left: pick(m.left === undefined ? m.margin : m.left),
    right: pick(m.right === undefined ? m.margin : m.right),
  };
}

function availableWidth(profile, mg) {
  return Math.max(20, Math.round(profile.w - mg.left - mg.right - 2));
}

function syncPaperPanel() {
  renderPaperTabs();
  const extraIdx = extraPageIndex(state.paperScope);
  const isExtra = extraIdx >= 0;
  const prof = isExtra ? state.extraPages[extraIdx] : state.paper;
  const mg = isExtra ? prof.margins : state.margins;

  $('extraPageActions').hidden = !isExtra;

  $('paperPreset').value = prof.preset;
  $('paperCustom').hidden = prof.preset !== 'custom';
  $('paperW').value = prof.w;
  $('paperH').value = prof.h;
  $('marginTop').value = mg.top;
  $('marginBottom').value = mg.bottom;
  $('marginLeft').value = mg.left;
  $('marginRight').value = mg.right;

  const label = prof.preset === 'custom' ? '自定义' : prof.preset;
  const pageNo = isExtra ? extraIdx + 2 : 1;
  $('paperHint').textContent = `第 ${pageNo} 页 · ${label} · ${prof.w} × ${prof.h} mm`;
  if (isExtra) {
    $('scopeHint').textContent = `第 ${pageNo} 页单独使用 ${prof.w}×${prof.h}；未继续添加分页时，后面的页沿用本页设置。`;
  } else if (state.extraPages.length) {
    $('scopeHint').textContent = `第 1 页使用 ${prof.w}×${prof.h}；第 2 页起按分页设置。`;
  } else {
    $('scopeHint').textContent = '所有页都用第 1 页设置；点「+ 分页」可为后面几页单独设纸。';
  }

  // 折行宽度不能超出最宽一页的版心；之前处于上限时，跟随版心一起放宽
  const maxW = globalAvailableWidth();
  const widthEl = $('width');
  const prevMax = Number(widthEl.max) || 0;
  const curW = Number(widthEl.value) || 0;
  widthEl.max = String(Math.max(20, maxW));
  if ((prevMax > 0 && curW >= prevMax - 1) || curW > maxW) {
    widthEl.value = String(maxW);
    $('vWidth').textContent = String(maxW);
  }
}

function applyPaper(w, h, syncWidth, scope) {
  const useScope = scope || state.paperScope;
  const target = paperProfileOf(useScope);
  target.w = clamp(Math.round(Number(w) || 210), 40, 600);
  target.h = clamp(Math.round(Number(h) || 297), 40, 600);
  syncPaperPanel();
  if (syncWidth) {
    const maxW = globalAvailableWidth();
    $('width').value = String(maxW);
    $('vWidth').textContent = String(maxW);
  }
  checkRegionPaper(useScope);
  schedulePreview(150);
}

function readMarginInputs() {
  const mg = marginsOf(state.paperScope);
  const read = (id) => clamp(Math.round(Number($(id).value) || 0), 0, 150);
  mg.top = read('marginTop');
  mg.bottom = read('marginBottom');
  mg.left = read('marginLeft');
  mg.right = read('marginRight');
  syncPaperPanel();
  schedulePreview(150);
}

/* ---------------- 文稿模式 ---------------- */

function applyMode(key, silent) {
  const m = MODES[key] || MODES.free;
  state.mode = MODES[key] ? key : 'free';
  document.querySelectorAll('#modes button').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.mode);
  });

  // 风格与手感（字体完全不动）
  setProfile(m.profile, true);
  state.overrides = { ...m.overrides };
  applyOverridesToSliders(state.overrides);

  $('size').value = m.size;
  $('vSize').textContent = Number(m.size).toFixed(1);
  $('lineSpacing').value = m.lineSpacing;
  $('vLine').textContent = Number(m.lineSpacing).toFixed(2);

  // 文稿模式只改第 1 页的默认纸张与留白，其它分页保留
  state.margins = { top: m.margin, bottom: m.margin, left: m.margin, right: m.margin };
  state.paperScope = 'p1';

  const hit = Object.keys(PAPER_PRESETS).find(
    (k) => PAPER_PRESETS[k][0] === m.paper[0] && PAPER_PRESETS[k][1] === m.paper[1]
  );
  state.paper.preset = hit || 'custom';
  $('paperPreset').value = hit || 'custom';
  $('paperCustom').hidden = !!hit;
  applyPaper(m.paper[0], m.paper[1], true, 'p1');

  try { localStorage.setItem('wm.mode', state.mode); } catch (e) { /* 忽略 */ }
  if (!silent) {
    toast(m.label + '模式已应用（字体保持不变）', 'ok');
    schedulePreview(120);
  }
}

/* ---------------- 版式方案 ---------------- */

const PRESET_KEY = 'wm.layoutPresets';

function loadPresetList() {
  try {
    const arr = JSON.parse(localStorage.getItem(PRESET_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter((p) => p && p.name && p.data) : [];
  } catch (e) { return []; }
}

function writePresetList(list) {
  try { localStorage.setItem(PRESET_KEY, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
}

function layoutSnapshot() {
  return {
    profile: state.profile,
    mode: state.mode,
    size: numVal('size'),
    lineSpacing: numVal('lineSpacing'),
    width: numVal('width'),
    margins: { ...state.margins },
    pageMode: 'pages',
    extraPages: state.extraPages.map((p) => ({ ...p, margins: { ...p.margins } })),
    seed: $('seed').value.trim(),
    handIndent: $('paraIndentOn').checked,
    strictImport: $('strictImportOn').checked,
    paper: { preset: state.paper.preset, w: state.paper.w, h: state.paper.h },
    fonts: Array.from(state.selected),
    latinFont: state.latinFont || '',
    chem: $('chem').checked,
    mirrorY: $('flipY').checked,
    penPressure: numVal('penPressure'),
    softLanding: $('softLanding').checked,
    overrides: { ...state.overrides },
    layoutMode: state.layoutMode,
    regions: state.regions.map((r) => ({ ...r })),
    regionRemainder: state.regionRemainder,
    regionPaper: state.regionPaper ? { ...state.regionPaper } : null,
    table: JSON.parse(JSON.stringify(state.table)),
  };
}

function refreshPresetSelect(keep) {
  const sel = $('presetSel');
  const list = loadPresetList();
  const want = keep !== undefined ? keep : sel.value;
  sel.innerHTML = '<option value="">— 选择方案 —</option>' + list.map((p, i) =>
    `<option value="${i}">${escapeHtml(p.name)}</option>`).join('');
  sel.value = (want !== '' && list[Number(want)]) ? want : '';
  $('btnPresetDel').disabled = sel.value === '';
}

function saveLayoutPreset() {
  const list = loadPresetList();
  const name = $('presetName').value.trim() || ('方案 ' + (list.length + 1));
  const entry = { name, at: Date.now(), data: layoutSnapshot() };
  const idx = list.findIndex((p) => p.name === name);
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  writePresetList(list);
  refreshPresetSelect(String(idx >= 0 ? idx : list.length - 1));
  $('presetName').value = '';
  toast(idx >= 0 ? `方案「${name}」已更新` : `方案「${name}」已保存`, 'ok');
}

function applyLayoutPreset() {
  const p = loadPresetList()[Number($('presetSel').value)];
  if (!p) return;
  const d = p.data || {};

  if (d.profile) setProfile(d.profile, true);
  if (d.mode) {
    state.mode = MODES[d.mode] ? d.mode : 'free';
    document.querySelectorAll('#modes button').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === state.mode);
    });
  }

  // 纸张与四边留白按页恢复；旧方案里的「首页 / 续页」会自动迁移
  const pages = pagesFromSaved(d);
  state.paper.preset = pages.page1.preset;
  state.paper.w = pages.page1.w;
  state.paper.h = pages.page1.h;
  state.margins = { ...pages.page1.margins };
  state.extraPages = pages.extras;
  state.paperScope = 'p1';
  syncPaperPanel();
  if (typeof d.size === 'number') {
    $('size').value = d.size;
    $('vSize').textContent = d.size.toFixed(1);
  }
  if (typeof d.lineSpacing === 'number') {
    $('lineSpacing').value = d.lineSpacing;
    $('vLine').textContent = d.lineSpacing.toFixed(2);
  }
  if (typeof d.width === 'number') {
    $('width').value = d.width;
    $('vWidth').textContent = String(d.width);
  }
  if (typeof d.seed === 'string') $('seed').value = d.seed;
  if (typeof d.handIndent === 'boolean') {
    $('paraIndentOn').checked = d.handIndent;
    try { localStorage.setItem('wm.handIndent', d.handIndent ? '1' : '0'); } catch (e) { /* 忽略 */ }
  }
  if (typeof d.strictImport === 'boolean') {
    $('strictImportOn').checked = d.strictImport;
    try { localStorage.setItem('wm.strictImport', d.strictImport ? '1' : '0'); } catch (e) { /* 忽略 */ }
    syncStrictImport();
  }

  if (Array.isArray(d.fonts)) {
    const valid = d.fonts.filter((f) => state.fonts.some((x) => x.file === f));
    if (valid.length) {
      state.selected.clear();
      valid.forEach((f) => state.selected.add(f));
      renderFonts();
    }
  }
  if (typeof d.latinFont === 'string') {
    state.latinFont = state.fonts.some((f) => f.file === d.latinFont) ? d.latinFont : '';
  }

  if (typeof d.chem === 'boolean') $('chem').checked = d.chem;
  if (typeof d.mirrorY === 'boolean') $('flipY').checked = d.mirrorY;
  if (typeof d.penPressure === 'number') {
    $('penPressure').value = d.penPressure;
    $('vPress').textContent = d.penPressure.toFixed(1);
  }
  if (typeof d.softLanding === 'boolean') $('softLanding').checked = d.softLanding;

  state.overrides = (d.overrides && typeof d.overrides === 'object') ? { ...d.overrides } : {};
  applyOverridesToSliders(state.overrides);

  const nextLayoutMode = ['text', 'regions', 'table'].includes(d.layoutMode) ? d.layoutMode : 'text';
  if (nextLayoutMode !== state.layoutMode) state.page = 0;
  state.layoutMode = nextLayoutMode;
  if (Array.isArray(d.regions)) {
    state.regions = d.regions
      .filter((r) => r && Number(r.w) >= 2 && Number(r.h) >= 2)
      .map((r) => ({
        x: Number(r.x) || 0,
        y: Number(r.y) || 0,
        w: Number(r.w) || 0,
        h: Number(r.h) || 0,
        text: String(r.text || ''),
        enabled: r.enabled !== false,
      }));
  }
  if (typeof d.regionRemainder === 'string') state.regionRemainder = d.regionRemainder;
  state.regionPaper = d.regionPaper && Number(d.regionPaper.w) > 0
    ? { w: Number(d.regionPaper.w), h: Number(d.regionPaper.h) || state.paper.h }
    : null;
  if (d.table) state.table = normTableState(d.table);
  renderLayoutMode();
  saveRegionsLocal();
  saveTableLocal();
  saveLayoutMode();

  try {
    localStorage.setItem('wm.mode', state.mode);
    localStorage.setItem('wm.mirrorY', $('flipY').checked ? '1' : '0');
    localStorage.setItem('wm.chem', $('chem').checked ? '1' : '0');
    localStorage.setItem('wm.penPressure', $('penPressure').value);
    localStorage.setItem('wm.softLanding', $('softLanding').checked ? '1' : '0');
  } catch (e) { /* 忽略 */ }

  toast(`已应用方案「${p.name}」`, 'ok');
  schedulePreview(0);
}

function deleteLayoutPreset() {
  const idx = Number($('presetSel').value);
  const list = loadPresetList();
  if (!list[idx]) return;
  if (!window.confirm(`删除版式方案「${list[idx].name}」？`)) return;
  list.splice(idx, 1);
  writePresetList(list);
  refreshPresetSelect('');
  toast('方案已删除');
}

/* 方案导出 / 导入：只在本地生成和读取 JSON，不经过服务器 */
function presetFileName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `写字机版式方案-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
}

function exportLayoutPresets() {
  const list = loadPresetList();
  if (!list.length) { toast('还没有版式方案可导出', 'err'); return; }
  const payload = {
    app: '写字机工作台',
    kind: 'layout-presets',
    version: 1,
    exportedAt: new Date().toISOString(),
    presets: list,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = presetFileName();
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`已导出 ${list.length} 个方案`, 'ok');
}

async function importLayoutPresets(file) {
  if (!file) return;
  let raw;
  try {
    raw = JSON.parse(await file.text());
  } catch (e) {
    toast('文件不是有效的 JSON', 'err');
    return;
  }
  const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.presets) ? raw.presets : null);
  if (!items) { toast('文件里没有可识别的版式方案', 'err'); return; }

  const list = loadPresetList();
  let added = 0;
  let skipped = 0;
  for (const it of items.slice(0, 500)) {
    const data = it && typeof it === 'object' && it.data && typeof it.data === 'object' ? it.data : null;
    if (!data) { skipped++; continue; }
    let name = String(it.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || `导入方案 ${list.length + 1}`;
    if (list.some((p) => p.name === name)) {
      const base = name;
      let n = 2;
      while (list.some((p) => p.name === name)) name = `${base} (${n++})`;
    }
    list.push({ name, at: Date.now(), data });
    added++;
  }
  if (!added) { toast('没有可导入的方案', 'err'); return; }
  writePresetList(list);
  refreshPresetSelect('');
  toast(`已导入 ${added} 个方案${skipped ? `，跳过 ${skipped} 个` : ''}`, 'ok');
}

/* ---------------- 文本暂存 ---------------- */

const DRAFT_KEY = 'wm.draft';

function saveDraft(manual) {
  const text = $('text').value;
  try {
    if (text.trim()) localStorage.setItem(DRAFT_KEY, JSON.stringify({ text, at: Date.now() }));
    else localStorage.removeItem(DRAFT_KEY);
  } catch (e) { /* 忽略 */ }
  if (manual) toast(text.trim() ? '已暂存，下次打开自动恢复' : '当前没有内容可暂存', text.trim() ? 'ok' : '');
}

function restoreDraft() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) { return false; }
  if (!d || typeof d.text !== 'string' || !d.text.trim()) return false;
  $('text').value = d.text;
  updateCharCount();
  return true;
}



/* ---------------- 字体 ---------------- */

/* 一键混排方案：按字体文件名包含的关键字匹配，点一下自动勾选这一组。
   每套方案同时带四件事：
   1) 中文设定：profile / size / lineSpacing / overrides，点击后直接落到版面上；
   2) 英文字体：latin 指定用哪个拉丁字体排 ASCII；
   3) 符号间距：symbolGap 运算符两侧、unitGap 数值与单位之间（em）；
   4) 符号要求：化学式自动识别常开，电荷、上下标、单位、箭头按统一规则书写 */
const MIX_SETS = [
  { name: '教案风', match: ['抄教案专用', '教案_kvenjoy_灵', '抄笔记', '霞鹜文楷', '猫啃硬笔楷书', '智勇大同体', '演示悠然小楷', '演示春风楷', '演示秋鸿楷', 'Caveat'], latin: 'Caveat', profile: 'neat', size: 6.0, lineSpacing: 1.85, symbolGap: 0.18, unitGap: 0.22 },
  { name: '楷书风', match: ['楷体_kvenjoy_大孔龙', '宋_kvenjoy_宋培仁', '华文圆体', 'Caveat'], latin: 'Caveat', profile: 'neat', size: 6.0, lineSpacing: 1.85, symbolGap: 0.18, unitGap: 0.22 },
  { name: '陈继世', match: ['陈继世1', '陈继世2', '陈继世6', '陈继世7', 'Caveat'], latin: 'Caveat', profile: 'natural', size: 6.2, lineSpacing: 1.75, symbolGap: 0.18, unitGap: 0.22 },
  { name: '熊仔', match: ['熊仔字体1', '熊仔字体2', '熊仔字体3', '熊仔字体4', '熊仔字体5', 'Caveat'], latin: 'Caveat', profile: 'natural', size: 6.4, lineSpacing: 1.72, symbolGap: 0.18, unitGap: 0.22 },
  { name: '行书风', match: ['乐行书_kvenjoy_乐乐', '乐行书2_kvenjoy_乐乐', '慧慧', '严寒', 'Caveat'], latin: 'Caveat', profile: 'casual', size: 6.4, lineSpacing: 1.62, symbolGap: 0.20, unitGap: 0.24 },
  { name: '工整混排', match: ['抄教案专用', '教案_kvenjoy_灵', '楷体_kvenjoy_大孔龙', 'Caveat'], latin: 'Caveat', profile: 'neat', size: 5.8, lineSpacing: 1.9, symbolGap: 0.16, unitGap: 0.20 },
  {
    name: '实验报告风', match: ['硬笔行书', '龙藏行书', 'Caveat'], latin: 'Caveat',
    profile: 'neat', size: 5.2, lineSpacing: 1.9, symbolGap: 0.16, unitGap: 0.20,
    overrides: { wobble: 0.014, charScale: 0.018, charRotate: 0.8, charShear: 0.4, lineJitter: 0.04, speed: 2000, zJitter: 0.05 },
  },
];

function mixSetFiles(set) {
  return state.fonts
    .filter((f) => set.match.some((k) => f.name.includes(k)))
    .map((f) => f.file);
}

function mixSetLatin(set) {
  const key = String(set.latin || 'Caveat').toLowerCase();
  const hit = state.fonts.find((f) => f.name.toLowerCase().includes(key));
  return hit ? hit.file : '';
}

function renderMixSets() {
  const box = $('mixSets');
  if (!box) return;
  box.innerHTML = MIX_SETS.map((s, i) => {
    const n = mixSetFiles(s).length;
    const dis = n < 2 ? ' disabled' : '';
    return `<button class="mini ghost mixset" data-i="${i}"${dis} title="${escapeHtml(s.match.join(' / '))}">${escapeHtml(s.name)} · ${n}</button>`;
  }).join('');
  updateMixSetActive();
}

function updateMixSetActive() {
  const box = $('mixSets');
  if (!box) return;
  box.querySelectorAll('.mixset').forEach((b) => {
    const files = mixSetFiles(MIX_SETS[Number(b.dataset.i)]);
    const on = files.length >= 2 && files.length === state.selected.size && files.every((f) => state.selected.has(f));
    b.classList.toggle('active', on);
  });
}

/* 混排方案自带的汉字设定：风格、字号、行距、符号间距、手感，点击后直接落到版面上 */
function applyMixStyle(set) {
  setProfile(set.profile || 'natural', true);
  // 符号/单位间距随方案切换；方案没写时用引擎默认 0.18 / 0.22
  const ov = set.overrides ? { ...set.overrides } : { ...state.overrides };
  ov.symbolGap = set.symbolGap ?? 0.18;
  ov.unitGap = set.unitGap ?? 0.22;
  state.overrides = ov;
  if (set.overrides) applyOverridesToSliders(ov);
  if (set.size) {
    $('size').value = set.size;
    $('vSize').textContent = Number(set.size).toFixed(1);
  }
  if (set.lineSpacing) {
    $('lineSpacing').value = set.lineSpacing;
    $('vLine').textContent = Number(set.lineSpacing).toFixed(2);
  }
}

function applyMixSet(i) {
  const set = MIX_SETS[i];
  const files = mixSetFiles(set);
  if (files.length < 2) {
    toast(`「${set.name}」需要的字体不全，请先导入或刷新字体列表`, 'err');
    return;
  }
  state.selected = new Set(files);
  state.latinFont = mixSetLatin(set);
  applyMixStyle(set);
  renderFonts();
  schedulePreview(150);
  const ln = state.fonts.find((f) => f.file === state.latinFont);
  const latinName = ln ? ln.name.replace(/\.gfont$/i, '') : '默认';
  toast(`已切换到「${set.name}」混排 · 英文 ${latinName} · 中文 ${set.profile} ${set.size}mm · 符号/单位 ${(set.symbolGap ?? 0.18).toFixed(2)}/${(set.unitGap ?? 0.22).toFixed(2)}em`, 'ok');
}

async function loadFonts(refresh) {
  try {
    const r = await api('fonts' + (refresh ? '?refresh=1' : ''), undefined);
    state.fonts = r.fonts;
    if (!state.selected.size && r.fonts.length) state.selected.add(r.fonts[0].file);
    for (const f of Array.from(state.selected)) {
      if (!r.fonts.some((x) => x.file === f)) state.selected.delete(f);
    }
    renderFonts();
  } catch (e) {
    $('fonts').innerHTML = '<div class="hint pad">字体扫描失败：' + e.message + '</div>';
  }
}

function renderFonts() {
  const box = $('fonts');
  if (!state.fonts.length) {
    box.innerHTML = '<div class="hint pad">没有找到 .gfont 字体</div>';
    return;
  }
  box.innerHTML = state.fonts.map((f) => {
    const on = state.selected.has(f.file) ? ' checked' : '';
    const mb = (f.bytes / 1048576).toFixed(1) + 'M';
    return `<div class="font-item" title="${escapeHtml(f.file)}">
      <label class="font-pick">
        <input type="checkbox" value="${escapeHtml(f.file)}"${on}>
        <span>${escapeHtml(f.name.replace(/\.gfont$/i, ''))}</span>
      </label>
      <small>${mb}</small>
      <button class="font-del" data-file="${escapeHtml(f.file)}" title="删除这个字体">×</button>
    </div>`;
  }).join('');
  renderMixSets();
}

const FONT_FILE_RE = /\.(gfont|ttf|ttc)$/i;
const FONT_DROP_IDLE = '把字体文件拖到这里，可批量导入（.gfont / .ttf / .ttc）';

function setFontDropState(busy, text) {
  const el = $('fontDrop');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('busy', !!busy);
}

/* 批量导入：逐个上传（TTF 转换较慢），全部结束后只刷新一次字体列表和预览 */
async function importFontFiles(fileList) {
  if (state.importing) return;
  const all = Array.from(fileList || []);
  const files = all.filter((f) => FONT_FILE_RE.test(f.name));
  const skipped = all.length - files.length;
  if (!files.length) {
    toast('只支持 .gfont 或 .ttf/.ttc 字体文件', 'err');
    return;
  }

  state.importing = true;
  const done = [];
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const isTtf = /\.(ttf|ttc)$/i.test(file.name);
    setFontDropState(true,
      `正在导入 ${i + 1}/${files.length}：${file.name}` + (isTtf ? '（转换中，请稍候）' : ''));
    try {
      const buf = await file.arrayBuffer();
      const resp = await fetch('/api/fonts-import?name=' + encodeURIComponent(file.name), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.error) throw new Error(data.error || ('导入失败 ' + resp.status));
      done.push(data);
    } catch (err) {
      failed.push({ name: file.name, error: err.message || String(err) });
    }
  }

  try {
    await loadFonts(true);
    if (done.length) {
      state.selected.clear();
      for (const d of done) state.selected.add(d.file);
      renderFonts();
      await refreshPreview();
    }
  } finally {
    state.importing = false;
    setFontDropState(false, FONT_DROP_IDLE);
  }

  const parts = [];
  if (done.length === 1 && done[0].converted && done[0].stats) {
    parts.push(`已转换为 ${done[0].name}（${done[0].stats.glyphs} 字，${(done[0].stats.bytes / 1048576).toFixed(1)} MB）`);
  } else if (done.length) {
    parts.push(`已导入 ${done.length} 个字体`);
  }
  if (skipped) parts.push(`跳过 ${skipped} 个非字体文件`);
  if (failed.length) parts.push(`${failed.length} 个失败：${failed[0].name}（${failed[0].error}）`);
  toast(parts.join('，') || '没有可导入的字体', failed.length ? 'err' : 'ok');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

// 读 PNG 头里的像素尺寸（宽高各 4 字节，偏移 16 / 20）
function pngSizeOf(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  const dv = new DataView(buf);
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}

/* ---------------- 机器状态 ---------------- */

function updateState(s) {
  const wasConnected = state.connected;
  state.connected = !!s.connected;
  // 书写中断线：后台已自动暂停并保留任务，提示用户插回后点「继续」
  if (wasConnected && !s.connected && s.running) {
    toast('串口断开，已自动暂停；插好机器后点「继续」接着写', 'err');
  }
  const pill = $('statePill');
  const st = s.state || 'Disconnected';
  let text = st;
  let cls = 'off';
  if (!s.connected) { text = '未连接'; cls = 'off'; }
  else if (st === 'Alarm') { text = '报警'; cls = 'err'; }
  else if (st === 'Hold') { text = '暂停'; cls = 'hold'; }
  else if (/Run|Jog/.test(st)) { text = '书写中'; cls = 'run'; }
  else { text = '就绪'; cls = 'on'; }
  pill.textContent = text;
  pill.className = 'pill ' + cls;

  $('btnConnect').disabled = s.connected;
  $('btnDisconnect').disabled = !s.connected;

  const p = s.wpos || s.mpos || { x: 0, y: 0, z: 0 };
  $('pos').textContent = `X ${Number(p.x || 0).toFixed(1)}  Y ${Number(p.y || 0).toFixed(1)}  Z ${Number(p.z || 0).toFixed(1)}`;

  state.running = !!s.running;
  state.paused = !!s.paused;
  $('btnPause').disabled = !s.running;
  $('btnPause').textContent = s.paused ? '继续' : '暂停';
  $('btnStop').disabled = !s.running;
  $('btnRun').disabled = s.running;
  $('btnDry').disabled = s.running;
  $('btnZero').disabled = s.running;
  updatePager();
}

function updateProgress(p) {
  const pct = p.total ? clamp((p.sent / p.total) * 100, 0, 100) : 0;
  $('bar').style.width = pct.toFixed(1) + '%';
  if (!p.total) { $('progressText').textContent = '就绪'; $('progressTime').textContent = ''; return; }
  const stateText = p.paused ? '已暂停' : p.running ? '书写中' : '完成';
  $('progressText').textContent = `${stateText} ${p.sent}/${p.total} 行（${pct.toFixed(0)}%）`;
  $('progressTime').textContent = `已用 ${fmtTime(p.elapsed)}` + (p.running ? ` / 剩余约 ${fmtTime(p.remain)}` : '');
}

function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  return sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec}秒`;
}

/* ---------------- 端口 ---------------- */

async function loadPorts() {
  try {
    const r = await api('ports', undefined);
    const sel = $('portSel');
    if (!r.serial) {
      sel.innerHTML = '<option value="">serialport 未就绪</option>';
      toast('串口组件不可用：请在项目目录执行 npm install', 'err');
      return;
    }
    if (!r.ports.length) {
      sel.innerHTML = '<option value="">未发现串口</option>';
      return;
    }
    sel.innerHTML = r.ports.map((p) =>
      `<option value="${p.path}">${p.path}${p.manufacturer ? ' · ' + p.manufacturer : ''}</option>`
    ).join('');
    const want = state.config && state.config.machine && state.config.machine.port;
    if (want && r.ports.some((p) => p.path === want)) sel.value = want;
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ---------------- 生成与运行 ---------------- */

async function generateGcode(silent, extra) {
  const payload = collectStyle();
  if (extra && typeof extra === 'object') Object.assign(payload, extra);
  if (!layoutHasText(payload)) throw new Error('没有要写的文字');
  if (!payload.fonts.length) payload.fonts = state.fonts.slice(0, 1).map((f) => f.file);
  const r = await api('gcode', payload);
  state.lastFile = r.file;
  state.previewHits = Array.isArray(r.hits) ? r.hits : [];
  state.previewEdit = r.edit || null;
  $('downloadLink').href = '/api/download?file=' + encodeURIComponent(r.file);
  $('downloadLink').hidden = false;
  $('paper').innerHTML = r.svg;
  $('seedLabel').textContent = '种子 ' + r.seed;
  renderStats(r.stats);
  if (!silent) toast('已生成 ' + r.name, 'ok');
  return r;
}

async function startRun(dryRun) {
  if (!state.connected) return toast('请先连接机器', 'err');
  if (!dryRun) {
    const ok = confirm('开始书写？\n\n请确认：\n1. 笔已装好、纸已固定\n2. 保持抬笔，把笔移到纸张左上角（起笔点）\n3. 点「确定」后自动把当前位置设为纸面左上角和抬笔高度');
    if (!ok) return;
  }
  try {
    await generateGcode(true);
    await api('run', { dryRun });
    toast(dryRun ? '试运行开始（笔不会落下）' : '开始书写', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ---------------- 排版自适应 ---------------- */

/* 内容超出纸张时，逐步缩小字号/行距，直到排得下（最多 7 次） */
async function autofit() {
  for (let i = 0; i < 7; i++) {
    const r = await refreshPreview();
    if (!r || !r.stats) return;
    if (!r.stats.overflow) return;

    const size = Number($('size').value);
    const ls = Number($('lineSpacing').value);
    if (size > 4.2) {
      const ns = Math.max(4.2, Number((size - 0.4).toFixed(1)));
      $('size').value = ns;
      $('vSize').textContent = ns.toFixed(1);
    } else if (ls > 1.3) {
      const nl = Math.max(1.3, Number((ls - 0.05).toFixed(2)));
      $('lineSpacing').value = nl;
      $('vLine').textContent = nl.toFixed(2);
    } else {
      return;
    }
  }
}

function applyOverridesToSliders(ov) {
  const map = [
    ['wobble', 'vWobble', 3],
    ['charScale', 'vCharScale', 3],
    ['groupCohesion', 'vGroup', 2],
    ['cornerSlow', 'vCorner', 2],
    ['speedWave', 'vSpeedWave', 3],
    ['liftTaper', 'vLiftTaper', 2],
    ['zDrift', 'vZDrift', 3],
    ['trackJitter', 'vTrackJitter', 3],
    ['lineJitter', 'vLineJitter', 2],
    ['linePitchWave', 'vLinePitchWave', 2],
    ['charAspect', 'vCharAspect', 3],
    ['fatigue', 'vFatigue', 2],
    ['speed', 'vSpeed', 0],
    ['zJitter', 'vZJitter', 2],
    ['size', 'vSize', 1],
    ['lineSpacing', 'vLine', 2],
  ];
  for (const [key, id, d] of map) {
    const v = ov[key];
    if (typeof v === 'number') {
      $(key).value = v;
      $(id).textContent = v.toFixed(d);
    }
  }
}

/* ---------------- 配置 ---------------- */

async function loadConfig() {
  const c = await api('config', undefined);
  state.config = c;
  if (c.style) {
    state.profile = c.style.profile || 'natural';
    $('size').value = c.style.size;
    $('lineSpacing').value = c.style.lineSpacing;
    $('width').value = c.style.width;
    const pw = Number(c.style.paperW) || 210;
    const ph = Number(c.style.paperH) || 297;
    const hit = Object.keys(PAPER_PRESETS).find((k) => PAPER_PRESETS[k][0] === pw && PAPER_PRESETS[k][1] === ph);
    const saved = pagesFromSaved({
      paper: { preset: hit || 'custom', w: pw, h: ph },
      margins: c.style.margins || { margin: c.style.margin },
      pageMode: c.style.pageMode,
      firstPage: c.style.firstPage,
      extraPages: c.style.extraPages,
    });
    state.paper.preset = saved.page1.preset;
    state.paper.w = saved.page1.w;
    state.paper.h = saved.page1.h;
    state.margins = { ...saved.page1.margins };
    state.extraPages = saved.extras;
    state.paperScope = 'p1';
    if (c.style.seed) $('seed').value = c.style.seed;
    if (typeof c.style.handIndent === 'boolean') $('paraIndentOn').checked = c.style.handIndent;
    if (typeof c.style.strictImport === 'boolean') $('strictImportOn').checked = c.style.strictImport;
    syncStrictImport();
    $('size').dispatchEvent(new Event('input'));
    $('lineSpacing').dispatchEvent(new Event('input'));
    $('width').dispatchEvent(new Event('input'));
    syncPaperPanel();
  }
  setProfile(state.profile, true);
  if (c.style && c.style.overrides && Object.keys(c.style.overrides).length) {
    state.overrides = { ...c.style.overrides };
    applyOverridesToSliders(state.overrides);
  }
}

async function loadMeta() {
  try {
    const m = await api('meta', undefined);
    state.presets = m.styles || {};
    $('fontDirHint').textContent = '字体目录：' + m.fontDir;
  } catch (e) { /* 忽略 */ }
}

function setProfile(name, silent) {
  state.profile = name;
  document.querySelectorAll('#profiles button').forEach((b) => {
    b.classList.toggle('active', b.dataset.profile === name);
  });
  const preset = state.presets[name];
  if (preset) {
    state.overrides = {};
    const map = [
      ['wobble', 'vWobble', 3],
      ['charScale', 'vCharScale', 3],
      ['groupCohesion', 'vGroup', 2],
      ['cornerSlow', 'vCorner', 2],
    ['speedWave', 'vSpeedWave', 3],
    ['liftTaper', 'vLiftTaper', 2],
      ['zDrift', 'vZDrift', 3],
      ['trackJitter', 'vTrackJitter', 3],
      ['edgeJitter', 'vEdgeJitter', 1],
      ['pageMarginJitter', 'vPageMarginJitter', 1],
      ['lineJitter', 'vLineJitter', 2],
      ['linePitchWave', 'vLinePitchWave', 2],
      ['charAspect', 'vCharAspect', 3],
      ['fatigue', 'vFatigue', 2],
      ['speed', 'vSpeed', 0],
      ['zJitter', 'vZJitter', 2],
      ['lineSpacing', 'vLine', 2],
    ];
    for (const [key, id, d] of map) {
      $(key).value = preset[key];
      $(id).textContent = Number(preset[key]).toFixed(d);
    }
    if (preset.size) {
      $('size').value = preset.size;
      $('vSize').textContent = Number(preset.size).toFixed(1);
    }
  }
  if (!silent) schedulePreview(120);
}

function openSettings() {
  const c = state.config;
  if (!c) return;
  $('cfgPenUp').value = c.machine.penUp;
  $('cfgPenDown').value = c.machine.penDown;
  $('cfgZFeed').value = c.machine.zFeed;
  $('cfgJogFeed').value = c.machine.jogFeed;
  $('modal').hidden = false;
}

async function saveSettings() {
  const patch = {
    machine: {
      penUp: Number($('cfgPenUp').value),
      penDown: Number($('cfgPenDown').value),
      zFeed: Number($('cfgZFeed').value),
      jogFeed: Number($('cfgJogFeed').value),
    },
    style: {
      profile: state.profile,
      size: numVal('size'),
      lineSpacing: numVal('lineSpacing'),
      width: numVal('width'),
      margin: state.margins.top,
      margins: { ...state.margins },
      paperW: state.paper.w,
      paperH: state.paper.h,
      pageMode: 'pages',
      extraPages: state.extraPages.map((p) => ({ ...p, margins: { ...p.margins } })),
      seed: $('seed').value.trim() || null,
      overrides: { ...state.overrides },
      handIndent: $('paraIndentOn').checked,
      strictImport: $('strictImportOn').checked,
    },
  };

  try {
    const c = await api('config', patch);
    state.config = c;
    $('modal').hidden = true;
    toast('设置已保存', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ---------------- 表格编辑器 ---------------- */

function syncTableOptionInputs() {
  state.table.width = Math.max(0, Number($('tableWidth').value) || 0);
  state.table.fontSize = Math.max(0, Number($('tableFontSize').value) || 0);
  state.table.header = $('tableHeader').checked;
  state.table.repeatHeader = $('tableRepeat').checked;
}

function updateTableHint() {
  const t = state.table;
  const filled = t.cells.reduce((n, row) => n + row.filter((c) => String(c || '').trim()).length, 0);
  $('tableHint').textContent = `共 ${t.rows * t.cols} 格，已填 ${filled} 格`;
  $('tableLabel').textContent = `表格 ${t.rows} × ${t.cols}`;
}

function tableMergeLayout(t) {
  const anchor = Array.from({ length: t.rows }, () => new Array(t.cols).fill(null));
  const covered = Array.from({ length: t.rows }, () => new Array(t.cols).fill(false));
  for (const m of t.merges || []) {
    for (let r = m.r; r < m.r + m.rs; r++) {
      for (let c = m.c; c < m.c + m.cs; c++) {
        if (r === m.r && c === m.c) anchor[r][c] = m;
        else covered[r][c] = true;
      }
    }
  }
  return { anchor, covered };
}

function rebuildTableGrid() {
  const t = state.table;
  const grid = $('tableGrid');
  grid.style.gridTemplateColumns = `repeat(${t.cols}, minmax(88px, 1fr))`;
  const { anchor, covered } = tableMergeLayout(t);
  let html = '';
  for (let r = 0; r < t.rows; r++) {
    for (let c = 0; c < t.cols; c++) {
      if (covered[r][c]) continue;
      const m = anchor[r][c];
      const rs = m ? m.rs : 1;
      const cs = m ? m.cs : 1;
      const head = t.header !== false && r === 0 ? ' head' : '';
      const merged = rs > 1 || cs > 1 ? ' merged' : '';
      const ph = r === 0 && t.header !== false ? '表头' : `格 ${r + 1}-${c + 1}`;
      const style = `grid-row:${r + 1} / span ${rs};grid-column:${c + 1} / span ${cs}`;
      html += `<div class="cell${head}${merged}" style="${style}"><textarea data-r="${r}" data-c="${c}" placeholder="${ph}">${escapeHtml(t.cells[r][c] || '')}</textarea></div>`;
    }
  }
  grid.innerHTML = html;
  updateTableHint();
}

function openTableModal() {
  if (!state.table) state.table = emptyTable(4, 5);
  $('tableRows').value = state.table.rows;
  $('tableCols').value = state.table.cols;
  $('tableHeader').checked = state.table.header !== false;
  $('tableRepeat').checked = state.table.repeatHeader !== false;
  $('tableWidth').value = state.table.width || '';
  $('tableFontSize').value = state.table.fontSize || '';
  rebuildTableGrid();
  $('tableModal').hidden = false;
}

function resizeTable() {
  const rows = clamp(Math.round(Number($('tableRows').value) || 4), 1, 20);
  const cols = clamp(Math.round(Number($('tableCols').value) || 5), 1, 10);
  const old = state.table;
  const cells = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => (old.cells[r] && old.cells[r][c]) || ''));
  state.table = {
    ...old,
    rows,
    cols,
    cells,
    merges: normMergesState(old.merges, rows, cols),
  };
  // 列数变了，原来的 Word 列宽比例就对不上了，回到各列等宽
  if (cols !== old.cols) state.table.colWidths = null;
  $('tableRows').value = rows;
  $('tableCols').value = cols;
  rebuildTableGrid();
  saveTableLocal();
  renderLayoutMode();
}

function applyTableFromModal() {
  syncTableOptionInputs();
  state.table = normTableState(state.table);

  // 从文档里打开表格：改完写回对应的表格块，不动「表格」模式的手写表格
  if (state.tableTarget !== null) {
    const b = state.docBlocks[state.tableTarget];
    if (b && b.type === 'table') b.table = state.table;
    state.tableTarget = null;
    if (state.tableBackup) {
      state.table = state.tableBackup;
      state.tableBackup = null;
    }
    $('tableModal').hidden = true;
    saveDocLocal();
    renderLayoutMode();
    setLayoutMode('doc');
    openDocModal();
    schedulePreview(0);
    toast('表格已更新', 'ok');
    return;
  }

  saveTableLocal();
  setLayoutMode('table');
  $('tableModal').hidden = true;
  toast(`表格 ${state.table.rows} × ${state.table.cols} 已应用`, 'ok');
}

function closeTableModal() {
  $('tableModal').hidden = true;
  if (state.tableTarget !== null) {
    state.tableTarget = null;
    if (state.tableBackup) {
      state.table = state.tableBackup;
      state.tableBackup = null;
    }
    openDocModal();
  }
}

/* ---------------- 文档内容（正文 + 表格） ---------------- */

function docFilledCells() {
  let n = 0;
  for (const b of state.docBlocks) {
    if (b.type !== 'table') continue;
    n += b.table.cells.reduce((k, row) => k + row.filter((c) => String(c || '').trim()).length, 0);
  }
  return n;
}

function updateDocHint() {
  const dc = docCounts();
  const fig = dc.figures ? ` · 图形 ${dc.figures} 个` : '';
  $('docHint').textContent = `正文 ${dc.chars} 字 · 表格 ${dc.tables} 个（已填 ${docFilledCells()} 格）${fig}`;
}

function renderDocList() {
  const box = $('docList');
  const dh = $('docConvertHint');
  if (dh) {
    const r = state.convertReport;
    if (!state.docBlocks.length || !r) {
      dh.hidden = true;
      dh.textContent = '';
    } else {
      dh.hidden = false;
      dh.textContent = r.total
        ? `已自动转换为写字机格式：${reportText(r)}`
        : '格式已符合写字机书写';
    }
  }
  if (!state.docBlocks.length) {
    box.innerHTML = '<div class="hint pad">还没有导入内容。点左侧「内容 → 导入」选择 .docx 文件。</div>';
    updateDocHint();
    return;
  }
  box.innerHTML = state.docBlocks.map((b, i) => {
    if (b.type === 'text') {
      const n = Array.from(String(b.text || '').replace(/\s/g, '')).length;
      return `<div class="doc-block">
        <div class="doc-block-head"><span class="hint">正文 ${i + 1}</span><span class="hint grow">${n} 字</span></div>
        <textarea data-i="${i}" data-act="text" rows="4" spellcheck="false">${escapeHtml(b.text || '')}</textarea>
      </div>`;
    }
    if (b.type === 'figure') {
      const w = Math.round(Number(b.widthMm) || 0);
      const h = Math.round(Number(b.heightMm) || 0);
      return `<div class="doc-block">
        <div class="doc-block-head">
          <span class="hint">图形 ${i + 1}</span>
          <span class="hint grow">图形 · ${w}×${h} mm</span>
          <button class="mini ghost" data-i="${i}" data-act="figure-del">删除</button>
        </div>
      </div>`;
    }
    const t = b.table;
    const filled = t.cells.reduce((n, row) => n + row.filter((c) => String(c || '').trim()).length, 0);
    return `<div class="doc-block">
      <div class="doc-block-head">
        <span class="hint">表格 ${i + 1}</span>
        <span class="hint grow">${t.rows} × ${t.cols} · 已填 ${filled} 格</span>
        <button class="mini" data-i="${i}" data-act="table">编辑表格</button>
      </div>
    </div>`;
  }).join('');
  updateDocHint();
}

function openDocModal() {
  if (!state.docBlocks.length) {
    toast('先导入带表格的 Word 文档', 'err');
    return;
  }
  renderDocList();
  $('docModal').hidden = false;
}

function editDocTable(i) {
  const b = state.docBlocks[i];
  if (!b || b.type !== 'table') return;
  state.tableBackup = state.table;
  state.tableTarget = i;
  state.table = normTableState(b.table);
  $('docModal').hidden = true;
  openTableModal();
}

// 手动整理当前模式下的内容；导入时服务端已经自动执行过一遍
async function convertCurrent() {
  const btn = $('btnConvert');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    let report = null;
    if (state.layoutMode === 'doc' && state.docBlocks.length) {
      const r = await api('convert', { mode: 'doc', blocks: state.docBlocks, strictImport: $('strictImportOn').checked });
      state.docBlocks = (Array.isArray(r.blocks) ? r.blocks : [])
        .map(normalizeDocBlock)
        .filter((b) => b.type === 'table' || b.type === 'figure' || String(b.text || '').trim());
      saveDocLocal();
      renderLayoutMode();
      setConvertReport(r.report);
      schedulePreview(0);
      report = r.report;
    } else if (state.layoutMode === 'table') {
      const r = await api('convert', { mode: 'table', table: state.table, strictImport: $('strictImportOn').checked });
      state.table = normTableState(r.table);
      saveTableLocal();
      rebuildTableGrid();
      renderLayoutMode();
      setConvertReport(r.report);
      schedulePreview(0);
      report = r.report;
    } else if (state.layoutMode === 'regions') {
      const r = await api('convert', {
        mode: 'regions',
        regions: state.regions,
        remainder: state.regionRemainder,
        strictImport: $('strictImportOn').checked,
      });
      state.regions = (Array.isArray(r.regions) ? r.regions : []).map((rg) => ({
        x: Number(rg.x) || 0,
        y: Number(rg.y) || 0,
        w: Number(rg.w) || 0,
        h: Number(rg.h) || 0,
        text: String(rg.text || ''),
        enabled: rg.enabled !== false,
      }));
      state.regionRemainder = String(r.remainder || '');
      saveRegionsLocal();
      renderLayoutMode();
      setConvertReport(r.report);
      schedulePreview(0);
      report = r.report;
    } else {
      const r = await api('convert', { mode: 'text', text: $('text').value, strictImport: $('strictImportOn').checked });
      $('text').value = String(r.text || '');
      updateCharCount();
      saveDraft(false);
      setConvertReport(r.report);
      schedulePreview(0);
      report = r.report;
    }
    toast(report && report.total ? '转换完成：' + reportText(report) : '格式已符合写字机书写', 'ok');
  } catch (err) {
    toast('转换失败：' + err.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- 图片分区编辑器 ---------------- */

const regionEditor = {
  img: null,
  canvasW: 0,
  canvasH: 0,
  crop: null,
  regions: [],
  remaining: '',
  drag: null,
};

function regionPaperText() {
  const p = currentRegionPaper();
  return `第 1 页纸张 ${p.w} × ${p.h} mm`;
}

function updateRegionFillHint() {
  const n = regionEditor.regions.filter((r) => r.enabled !== false).length;
  const rest = String(regionEditor.remaining || '').replace(/\s/g, '').length;
  $('regionCount').textContent = n + ' 个';
  $('regionFillHint').textContent = rest ? `还剩 ${rest} 字，应用后写到续页` : '';
  $('btnFill').disabled = n === 0;
  $('btnRegionApply').disabled = n === 0;
}

function renderRegionList() {
  const box = $('regionList');
  if (!regionEditor.regions.length) {
    box.innerHTML = '<div class="hint pad">还没有识别结果。先选择图片，框住纸张，再点「识别空白区」。</div>';
    updateRegionFillHint();
    return;
  }
  box.innerHTML = regionEditor.regions.map((r, i) => `
    <div class="region-item${r.enabled === false ? ' off' : ''}" data-i="${i}">
      <div class="region-item-head">
        <label class="check inline"><input type="checkbox" data-act="toggle"${r.enabled !== false ? ' checked' : ''}> 区域 ${i + 1}</label>
        <span class="hint grow">${Number(r.w).toFixed(0)} × ${Number(r.h).toFixed(0)} mm · ${Number(r.x).toFixed(0)}, ${Number(r.y).toFixed(0)}</span>
        <button class="mini ghost" data-act="del">删除</button>
      </div>
      <textarea data-act="text" placeholder="这个区域要写的文字">${escapeHtml(r.text || '')}</textarea>
    </div>`).join('');
  updateRegionFillHint();
}

function syncCropBox() {
  const canvas = $('imageCanvas');
  const box = $('cropBox');
  if (!regionEditor.crop) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.style.left = (canvas.offsetLeft + regionEditor.crop.x) + 'px';
  box.style.top = (canvas.offsetTop + regionEditor.crop.y) + 'px';
  box.style.width = regionEditor.crop.w + 'px';
  box.style.height = regionEditor.crop.h + 'px';
}

function drawRegionOverlays() {
  if (!regionEditor.img) return;
  const canvas = $('imageCanvas');
  const ctx = canvas.getContext('2d');
  ctx.drawImage(regionEditor.img, 0, 0, canvas.width, canvas.height);
  const crop = regionEditor.crop;
  if (!crop) return;
  const paper = currentRegionPaper();
  const sx = crop.w / Math.max(1, paper.w);
  const sy = crop.h / Math.max(1, paper.h);
  ctx.lineWidth = 2;
  ctx.font = '12px "Microsoft YaHei UI", sans-serif';
  regionEditor.regions.forEach((r, i) => {
    if (r.enabled === false) return;
    const x = crop.x + r.x * sx;
    const y = crop.y + r.y * sy;
    const w = r.w * sx;
    const h = r.h * sy;
    ctx.fillStyle = 'rgba(31,157,107,.12)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#1f9d6b';
    ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = '#157a52';
    ctx.fillText(String(i + 1), x + 4, Math.min(canvas.height - 4, y + 14));
  });
}

function layoutImageCanvas() {
  const img = regionEditor.img;
  if (!img) return;
  const stage = $('imageStage');
  const maxW = Math.max(240, stage.clientWidth - 24);
  const maxH = Math.max(260, Math.min(window.innerHeight * 0.58, 520));
  const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
  const w = Math.max(40, Math.round(img.naturalWidth * scale));
  const h = Math.max(40, Math.round(img.naturalHeight * scale));
  const canvas = $('imageCanvas');
  const oldW = regionEditor.canvasW || 0;
  const oldH = regionEditor.canvasH || 0;
  const oldCrop = regionEditor.crop;
  canvas.width = w;
  canvas.height = h;
  canvas.hidden = false;
  $('imageEmpty').hidden = true;
  regionEditor.canvasW = w;
  regionEditor.canvasH = h;
  if (oldCrop && oldW > 0 && oldH > 0) {
    const kx = w / oldW;
    const ky = h / oldH;
    regionEditor.crop = {
      x: clamp(oldCrop.x * kx, 0, w - 24),
      y: clamp(oldCrop.y * ky, 0, h - 24),
      w: clamp(oldCrop.w * kx, 24, w),
      h: clamp(oldCrop.h * ky, 24, h),
    };
  } else if (!regionEditor.crop || regionEditor.crop.w <= 0) {
    regionEditor.crop = { x: 0, y: 0, w, h };
  }
  syncCropBox();
  drawRegionOverlays();
}

function bindCropDrag() {
  const box = $('cropBox');
  box.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const handle = e.target.closest('[data-handle]');
    regionEditor.drag = {
      mode: handle ? handle.dataset.handle : 'move',
      sx: e.clientX,
      sy: e.clientY,
      crop: { ...regionEditor.crop },
    };
    try { box.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    e.preventDefault();
    e.stopPropagation();
  });
  box.addEventListener('pointermove', (e) => {
    const d = regionEditor.drag;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    const c = { ...d.crop };
    const W = regionEditor.canvasW;
    const H = regionEditor.canvasH;
    const min = 24;
    if (d.mode === 'move') {
      c.x = clamp(c.x + dx, 0, W - c.w);
      c.y = clamp(c.y + dy, 0, H - c.h);
    } else {
      let x1 = c.x;
      let y1 = c.y;
      let x2 = c.x + c.w;
      let y2 = c.y + c.h;
      if (d.mode.includes('w')) x1 = clamp(c.x + dx, 0, x2 - min);
      if (d.mode.includes('e')) x2 = clamp(c.x + c.w + dx, x1 + min, W);
      if (d.mode.includes('n')) y1 = clamp(c.y + dy, 0, y2 - min);
      if (d.mode.includes('s')) y2 = clamp(c.y + c.h + dy, y1 + min, H);
      c.x = x1;
      c.y = y1;
      c.w = x2 - x1;
      c.h = y2 - y1;
    }
    regionEditor.crop = c;
    syncCropBox();
  });
  const end = (e) => {
    regionEditor.drag = null;
    try { box.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
}

function openImageModal() {
  $('imageModal').hidden = false;
  regionEditor.regions = state.regions.map((r) => ({ ...r }));
  regionEditor.remaining = state.regionRemainder || '';
  const paper = currentRegionPaper();
  $('regionPaperHint').textContent = regionPaperText();
  const mismatch = state.regionPaper
    && (Math.abs(state.regionPaper.w - paper.w) > 0.5 || Math.abs(state.regionPaper.h - paper.h) > 0.5);
  $('cropHint').textContent = mismatch
    ? '纸张尺寸已变化，建议重新识别'
    : '拖动裁剪框，框住纸张范围';
  if (regionEditor.img) layoutImageCanvas();
  else {
    $('imageCanvas').hidden = true;
    $('cropBox').hidden = true;
    $('imageEmpty').hidden = false;
  }
  $('btnDetect').disabled = !regionEditor.img;
  $('vRegionMin').textContent = $('regionMinH').value;
  $('vRegionSens').textContent = Number($('regionSens').value).toFixed(1);
  renderRegionList();
}

function detectBlankRegions() {
  if (!regionEditor.img) return;
  const canvas = $('imageCanvas');
  const ctx = canvas.getContext('2d');
  // 先铺回原图，避免把上一次的绿框当成墨迹
  ctx.drawImage(regionEditor.img, 0, 0, canvas.width, canvas.height);
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const paper = currentRegionPaper();
  const old = regionEditor.regions;
  let result;
  try {
    result = window.Imaging.detectRegions(data, {
      crop: regionEditor.crop,
      paperW: paper.w,
      paperH: paper.h,
      minHeightMm: Number($('regionMinH').value),
      sensitivity: Number($('regionSens').value),
    });
  } catch (e) {
    toast('识别失败：' + e.message, 'err');
    return;
  }
  regionEditor.regions = result.regions.map((r, i) => ({
    ...r,
    text: old[i] ? old[i].text : '',
    enabled: true,
  }));
  regionEditor.remaining = '';
  drawRegionOverlays();
  renderRegionList();
  const n = regionEditor.regions.length;
  toast(n ? `识别到 ${n} 个空白区` : '没有识别到空白区，请调整裁剪或灵敏度', n ? 'ok' : 'err');
}

function applyRegionsFromModal() {
  if (!regionEditor.regions.length) return;
  const paper = currentRegionPaper();
  state.regions = regionEditor.regions.map((r) => ({
    x: Number(r.x) || 0,
    y: Number(r.y) || 0,
    w: Number(r.w) || 0,
    h: Number(r.h) || 0,
    text: String(r.text || ''),
    enabled: r.enabled !== false,
  }));
  state.regionRemainder = regionEditor.remaining || '';
  state.regionPaper = { w: paper.w, h: paper.h };
  saveRegionsLocal();
  setLayoutMode('regions');
  $('imageModal').hidden = true;
  toast(`已应用 ${enabledRegions().length} 个空白区`, 'ok');
}

async function fillRegionTexts() {
  if (!regionEditor.regions.length) return;
  const payload = collectStyle();
  payload.text = $('text').value;
  if (!payload.fonts.length) payload.fonts = state.fonts.slice(0, 1).map((f) => f.file);
  if (!payload.text.trim()) return toast('左侧没有正文可以分配', 'err');
  payload.layoutMode = 'regions';
  payload.regions = regionEditor.regions
    .filter((r) => r.enabled !== false)
    .map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h, text: '' }));
  delete payload.continueAfterRegions;
  delete payload.regionRemainder;
  delete payload.showRegions;

  const btn = $('btnFill');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '分配中…';
  try {
    const r = await api('regions/fill', payload);
    regionEditor.regions = r.regions;
    regionEditor.remaining = r.remaining || '';
    renderRegionList();
    drawRegionOverlays();
    const assigned = regionEditor.regions.reduce(
      (n, x) => n + String(x.text || '').replace(/\s/g, '').length, 0);
    const rest = String(regionEditor.remaining || '').replace(/\s/g, '').length;
    toast(`已分配 ${assigned} 字` + (rest ? `，剩余 ${rest} 字写到续页` : '，全部放进空白区'), 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

/* ---------------- 事件绑定 ---------------- */

function updateCharCount() {
  const t = $('text').value;
  $('charCount').textContent = Array.from(t.replace(/\s/g, '')).length + ' 字 / ' + t.split('\n').length + ' 行';
}

function bind() {
  bindLightbox();
  $('btnPickStart').onclick = () => setPickStart(!state.pickStart);
  $('btnEditText').onclick = () => setEditText(!state.editText);

  /* 排版方式 */
  $('layoutMode').onclick = (e) => {
    const b = e.target.closest('button[data-layout]');
    if (!b) return;
    const mode = b.dataset.layout;
    if (mode === 'regions') {
      if (state.layoutMode !== 'regions') setLayoutMode('regions');
      if (!state.regions.length) openImageModal();
      renderLayoutMode();
      return;
    }
    if (mode === 'table') {
      if (state.layoutMode !== 'table') setLayoutMode('table');
      if (!tableHasText()) openTableModal();
      renderLayoutMode();
      return;
    }
    if (mode === 'doc') {
      if (!state.docBlocks.length) {
        toast('先在左侧「内容 → 导入」里选择带表格的 Word 文档', 'err');
        return;
      }
      setLayoutMode('doc');
      return;
    }
    setLayoutMode('text');
  };
  $('btnEditRegions').onclick = openImageModal;
  $('btnEditTable').onclick = openTableModal;
  $('btnExitRegions').onclick = () => setLayoutMode('text');
  $('btnExitTable').onclick = () => setLayoutMode('text');
  $('btnEditDoc').onclick = openDocModal;
  $('btnExitDoc').onclick = () => setLayoutMode('text');

  /* 文档内容弹窗 */
  $('btnCloseDoc').onclick = () => { $('docModal').hidden = true; };
  $('docModal').addEventListener('click', (e) => {
    if (e.target === $('docModal')) $('docModal').hidden = true;
  });
  $('btnDocApply').onclick = () => {
    $('docModal').hidden = true;
    setLayoutMode('doc');
    toast('文档已应用，正文与表格按顺序书写', 'ok');
  };

  /* 实验器材图弹窗 */
  $('btnEquipment').onclick = openEquipmentModal;
  $('btnCloseEquipment').onclick = () => { $('equipmentModal').hidden = true; };
  $('equipmentModal').addEventListener('click', (e) => {
    if (e.target === $('equipmentModal')) $('equipmentModal').hidden = true;
  });
  $('equipmentList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-i]');
    if (!cb) return;
    const i = Number(cb.dataset.i);
    if (!state.equipment[i]) return;
    state.equipment[i].enabled = !!cb.checked;
    saveEquipmentLocal();
    renderLayoutMode();
    renderEquipmentList();
    schedulePreview(0);
  });
  $('btnEquipmentAll').onclick = () => setAllEquipment(true);
  $('btnEquipmentNone').onclick = () => setAllEquipment(false);
  $('btnEquipmentRedetect').onclick = () => { refreshEquipmentDetect(false); };
  $('equipmentSideSel').onchange = () => {
    state.equipmentSide = $('equipmentSideSel').value === 'side';
    saveEquipmentSide();
    renderLayoutMode();
    renderEquipmentList();
    schedulePreview(0);
  };
  $('btnEquipmentApply').onclick = () => {
    $('equipmentModal').hidden = true;
    schedulePreview(0);
  };
  $('docList').addEventListener('input', (e) => {
    const ta = e.target.closest('textarea[data-act=text]');
    if (!ta) return;
    const i = Number(ta.dataset.i);
    if (state.docBlocks[i] && state.docBlocks[i].type === 'text') {
      state.docBlocks[i].text = ta.value;
      clearConvertReport();
      saveDocLocal();
      renderLayoutMode();
      schedulePreview(900);
    }
  });
  $('docList').addEventListener('click', (e) => {
    const del = e.target.closest('button[data-act=figure-del]');
    if (del) {
      const i = Number(del.dataset.i);
      if (!state.docBlocks[i] || state.docBlocks[i].type !== 'figure') return;
      state.docBlocks.splice(i, 1);
      saveDocLocal();
      renderDocList();
      renderLayoutMode();
      schedulePreview(0);
      return;
    }
    const b = e.target.closest('button[data-act=table]');
    if (!b) return;
    editDocTable(Number(b.dataset.i));
  });

  /* 表格弹窗 */
  $('btnCloseTable').onclick = closeTableModal;
  $('tableModal').addEventListener('click', (e) => {
    if (e.target === $('tableModal')) closeTableModal();
  });
  $('btnTableSize').onclick = resizeTable;
  $('btnTableApply').onclick = applyTableFromModal;
  $('btnTableClear').onclick = () => {
    if (!window.confirm('清空表格里的所有文字？')) return;
    state.table.cells = state.table.cells.map((row) => row.map(() => ''));
    rebuildTableGrid();
    saveTableLocal();
  };
  $('tableGrid').addEventListener('input', (e) => {
    const ta = e.target.closest('textarea');
    if (!ta) return;
    const r = Number(ta.dataset.r);
    const c = Number(ta.dataset.c);
    if (!state.table.cells[r]) return;
    state.table.cells[r][c] = ta.value;
    clearConvertReport();
    updateTableHint();
    saveTableLocal();
  });
  $('tableHeader').onchange = () => {
    state.table.header = $('tableHeader').checked;
    rebuildTableGrid();
    saveTableLocal();
  };
  $('tableRepeat').onchange = () => {
    state.table.repeatHeader = $('tableRepeat').checked;
    saveTableLocal();
  };
  $('tableWidth').onchange = () => {
    state.table.width = Math.max(0, Number($('tableWidth').value) || 0);
    saveTableLocal();
  };
  $('tableFontSize').onchange = () => {
    state.table.fontSize = Math.max(0, Number($('tableFontSize').value) || 0);
    saveTableLocal();
  };
  $('tableWordInput').onchange = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (/\.doc$/i.test(file.name)) {
      return toast('旧版 .doc 不支持，请在 Word 里另存为 .docx 再导入', 'err');
    }
    if (!/\.docx$/i.test(file.name)) {
      return toast('请选择 .docx Word 文档', 'err');
    }
    try {
      const buf = await file.arrayBuffer();
      const r = await api('table/import', { name: file.name, data: toBase64(buf) });
      const tables = Array.isArray(r.tables) ? r.tables : [];
      if (!tables.length) return toast('文档里没有找到表格', 'err');
      // 一个文档可能有多个表格：导入内容最多的那个
      const score = (t) => t.cells.reduce(
        (n, row) => n + row.filter((c) => String(c || '').trim()).length, 0);
      const pick = tables.slice().sort((a, b) => score(b) - score(a))[0];
      state.table = normTableState({
        rows: pick.rows,
        cols: pick.cols,
        cells: pick.cells,
        merges: pick.merges,
        colWidths: pick.colWidths,
        header: pick.header !== false,
        repeatHeader: !!pick.repeatHeader,
        width: 0,
        fontSize: 0,
      });
      $('tableRows').value = state.table.rows;
      $('tableCols').value = state.table.cols;
      $('tableHeader').checked = state.table.header;
      $('tableRepeat').checked = state.table.repeatHeader;
      $('tableWidth').value = '';
      $('tableFontSize').value = '';
      rebuildTableGrid();
      saveTableLocal();
      renderLayoutMode();
      const more = tables.length > 1
        ? `；文档里共 ${tables.length} 个表格，已选内容最多的一个`
        : '';
      const conv = r.report && r.report.total
        ? `，已转换为写字机格式（${reportText(r.report)}）`
        : '';
      toast(`已导入 ${state.table.rows} × ${state.table.cols} 表格，可修改后点「应用并预览」${more}${conv}`, 'ok');
      if (pick.truncated) {
        toast(`原表 ${pick.truncated.rows} × ${pick.truncated.cols}，已按上限裁成 20 × 10`, 'err');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  /* 图片分区弹窗 */
  bindCropDrag();
  $('btnCloseImage').onclick = () => { $('imageModal').hidden = true; };
  $('imageModal').addEventListener('click', (e) => {
    if (e.target === $('imageModal')) $('imageModal').hidden = true;
  });
  $('regionImageInput').onchange = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      regionEditor.img = img;
      regionEditor.crop = null;
      regionEditor.regions = [];
      regionEditor.remaining = '';
      $('imageModal').hidden = false;
      layoutImageCanvas();
      renderRegionList();
      $('btnDetect').disabled = false;
      $('regionPaperHint').textContent = regionPaperText();
      $('cropHint').textContent = '拖动裁剪框，框住纸张范围';
      toast('图片已载入，点「识别空白区」', 'ok');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      toast('图片读取失败', 'err');
    };
    img.src = url;
  };
  $('btnDetect').onclick = detectBlankRegions;
  $('btnFill').onclick = fillRegionTexts;
  $('btnRegionApply').onclick = applyRegionsFromModal;
  $('regionMinH').addEventListener('input', () => {
    $('vRegionMin').textContent = $('regionMinH').value;
  });
  $('regionSens').addEventListener('input', () => {
    $('vRegionSens').textContent = Number($('regionSens').value).toFixed(1);
  });
  $('regionList').addEventListener('input', (e) => {
    const ta = e.target.closest('textarea[data-act="text"]');
    if (!ta) return;
    const i = Number(ta.closest('.region-item').dataset.i);
    if (!regionEditor.regions[i]) return;
    regionEditor.regions[i].text = ta.value;
    updateRegionFillHint();
  });
  $('regionList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-act="toggle"]');
    if (!cb) return;
    const item = cb.closest('.region-item');
    const i = Number(item.dataset.i);
    if (!regionEditor.regions[i]) return;
    regionEditor.regions[i].enabled = cb.checked;
    item.classList.toggle('off', !cb.checked);
    drawRegionOverlays();
    updateRegionFillHint();
  });
  $('regionList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act="del"]');
    if (!btn) return;
    const i = Number(btn.closest('.region-item').dataset.i);
    regionEditor.regions.splice(i, 1);
    renderRegionList();
    drawRegionOverlays();
  });
  window.addEventListener('resize', () => {
    if (!$('imageModal').hidden && regionEditor.img) layoutImageCanvas();
  });

  /* 端口 */
  $('btnRefreshPorts').onclick = loadPorts;
  $('btnConnect').onclick = async () => {
    const port = $('portSel').value;
    if (!port) return toast('没有可用串口', 'err');
    $('btnConnect').disabled = true;
    $('btnConnect').textContent = '连接中…';
    try {
      const s = await api('connect', { port });
      updateState(s);
      toast('已连接 ' + port, 'ok');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      $('btnConnect').textContent = '连接';
      $('btnConnect').disabled = state.connected;
    }
  };
  $('btnDisconnect').onclick = async () => {
    try { updateState(await api('disconnect', {})); toast('已断开'); } catch (e) { toast(e.message, 'err'); }
  };

  /* 点动 */
  document.querySelectorAll('[data-jog]').forEach((b) => {
    b.onclick = async () => {
      const [axis, dir] = b.dataset.jog.split(':');
      const d = Number(dir) * state.step;
      try {
        const r = await api('jog', { [axis]: d });
        updateState(r.status);
      } catch (e) { toast(e.message, 'err'); }
    };
  });
  $('stepSeg').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.step = Number(b.dataset.step);
    $('stepSeg').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
  };
  $('btnPenUp').onclick = () => api('pen', { down: false }).then((r) => updateState(r.status)).catch((e) => toast(e.message, 'err'));
  $('btnPenDown').onclick = () => api('pen', { down: true }).then((r) => updateState(r.status)).catch((e) => toast(e.message, 'err'));
  $('btnZero').onclick = async () => {
    if (state.running) return toast('正在书写，请先停止再设零点', 'err');
    const ok = confirm('把笔当前位置设为工作零点？\n\n请确认：\n1. 笔已抬起，笔尖离开纸面\n2. 机器没有在书写\n\n点「确定」后当前 X/Y/Z 会同时归零');
    if (!ok) return;
    try {
      const r = await api('zero', { confirmPenUp: true });
      updateState(r.status);
      toast('已把当前位置设为工作零点', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  $('btnUnlock').onclick = () => api('unlock', {}).then(() => toast('已解锁')).catch((e) => toast(e.message, 'err'));

  /* 文本 */
  $('text').addEventListener('input', () => {
    clearConvertReport();
    updateCharCount();
    schedulePreview(900);
    clearTimeout(saveDraft._t);
    saveDraft._t = setTimeout(() => saveDraft(false), 1500);
  });
  $('btnConvert').onclick = convertCurrent;
  $('btnDraft').onclick = () => saveDraft(true);
  $('btnClear').onclick = () => {
    clearConvertReport();
    $('text').value = '';
    updateCharCount();
    clearTimeout(saveDraft._t);
    try { localStorage.removeItem(DRAFT_KEY); } catch (e) { /* 忽略 */ }
    schedulePreview(0);
  };

  $('fileInput').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      // 原始字节直传，大文件不再走 base64
      const strict = $('strictImportOn').checked ? '1' : '0';
      const resp = await fetch('/api/extract?name=' + encodeURIComponent(file.name) + '&strictImport=' + strict, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || ('导入失败 ' + resp.status));
      }
      const r = await resp.json();
      // 服务端已转换为写字机格式；段落、空行与缩进仍按原文档结构保留
      $('text').value = String(r.text || '').replace(/\r\n?/g, '\n');
      updateCharCount();

      const blocks = (Array.isArray(r.blocks) ? r.blocks : []).map(normalizeDocBlock);
      const tables = blocks.filter((b) => b.type === 'table');
      const figures = blocks.filter((b) => b.type === 'figure');
      const detected = Array.isArray(r.equipment) ? r.equipment : [];
      // 新文件重新识别器材，默认全部勾选
      applyDetectedEquipment(detected, false);
      if (tables.length || figures.length || detected.length) {
        // Word 里带表格 / 线稿图形：按文档顺序进「文档」混排，图片不会丢
        // 没有表格但识别到器材：同样走文档模式，器材图画在正文之后
        state.docBlocks = blocks.length
          ? blocks.filter((b) => b.type === 'table' || b.type === 'figure' || String(b.text || '').trim())
          : [{ type: 'text', text: String(r.text || '') }];
        if (!state.docBlocks.length) {
          state.docBlocks = [{ type: 'text', text: String(r.text || '') }];
        }
        state.docName = file.name;
        saveDocLocal();
        renderLayoutMode();
        setConvertReport(r.report);
        setLayoutMode('doc');
        const dc = docCounts();
        const extra = [];
        if (tables.length) extra.push(`表格 ${tables.length} 个`);
        if (figures.length) extra.push(`图形 ${figures.length} 个`);
        if (detected.length) extra.push(`器材 ${detected.length} 件`);
        const conv = r.report
          ? (r.report.total ? `已转换为写字机格式（${reportText(r.report)}）` : '格式已符合写字机书写')
          : '按顺序书写';
        toast(`已导入 ${file.name}：正文 ${dc.chars} 字` + (extra.length ? ` + ${extra.join(' + ')}` : '') + `，${conv}`, 'ok');
        const cut = tables.find((b) => b.table.truncated);
        if (cut) {
          toast(`有表格原为 ${cut.table.truncated.rows} × ${cut.table.truncated.cols}，已按上限裁成 20 × 10`, 'err');
        }
        if (detected.length) {
          toast('已识别器材：' + detected.map((e) => e.name).join('、') + '，可在「器材图」里调整', 'ok');
        }
        schedulePreview(0);
        return;
      }

      state.docBlocks = [];
      state.docName = '';
      saveDocLocal();
      renderLayoutMode();
      setConvertReport(r.report);
      if (state.layoutMode === 'doc') setLayoutMode('text');
      const conv = r.report
        ? (r.report.total ? `已转换为写字机格式（${reportText(r.report)}）` : '格式已符合写字机书写')
        : '按原格式排版';
      toast('已导入 ' + file.name + '，' + conv, 'ok');
      await autofit();
    } catch (err) {
      toast('导入失败：' + err.message, 'err');
    } finally {
      e.target.value = '';
    }
  };

  $('lineartInput').onchange = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      if (!/\.png$/i.test(file.name) && file.type !== 'image/png') {
        throw new Error('只支持 PNG 线稿图片');
      }
      const buf = await file.arrayBuffer();
      const sz = pngSizeOf(buf);
      if (!sz || !sz.w || !sz.h) throw new Error('PNG 尺寸读取失败');
      const widthMm = 80;
      const heightMm = Math.round((widthMm * sz.h) / sz.w * 10) / 10;
      // 内容区还有文字时先收进文档块，避免切到文档模式后正文丢失
      if (!state.docBlocks.length && String($('text').value || '').trim()) {
        state.docBlocks.push({ type: 'text', text: $('text').value });
      }
      state.docBlocks.push({ type: 'figure', image: toBase64(buf), mime: 'image/png', widthMm, heightMm });
      if (!state.docName) state.docName = '线稿图形';
      saveDocLocal();
      if (state.layoutMode !== 'doc') setLayoutMode('doc');
      renderLayoutMode();
      if (!$('docModal').hidden) renderDocList();
      schedulePreview(0);
      toast(`已插入线稿图形 ${widthMm}×${heightMm} mm`, 'ok');
    } catch (err) {
      toast('插入线稿失败：' + err.message, 'err');
    } finally {
      e.target.value = '';
    }
  };

  /* 文稿模式 */
  $('modes').onclick = (e) => {
    const b = e.target.closest('button');
    if (b) applyMode(b.dataset.mode);
  };

  /* 版式方案 */
  $('presetSel').onchange = () => {
    const on = $('presetSel').value !== '';
    $('btnPresetDel').disabled = !on;
    if (on) applyLayoutPreset();
  };
  $('btnPresetSave').onclick = saveLayoutPreset;
  $('btnPresetDel').onclick = deleteLayoutPreset;
  $('btnPresetExport').onclick = exportLayoutPresets;
  $('presetImport').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    importLayoutPresets(file).finally(() => { e.target.value = ''; });
  });
  $('presetName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveLayoutPreset(); }
  });

  /* 参数 */
  $('profiles').onclick = (e) => {
    const b = e.target.closest('button');
    if (b) setProfile(b.dataset.profile);
  };
  $('mixSets').onclick = (e) => {
    const b = e.target.closest('.mixset');
    if (!b || b.disabled) return;
    applyMixSet(Number(b.dataset.i));
  };
  $('fonts').onchange = (e) => {
    const cb = e.target;
    if (!cb.matches('input[type=checkbox]')) return;
    if (cb.checked) state.selected.add(cb.value);
    else state.selected.delete(cb.value);
    updateMixSetActive();
    schedulePreview(150);
  };
  $('fonts').onclick = async (e) => {
    const btn = e.target.closest('.font-del');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled) return;
    const file = btn.dataset.file;
    const f = state.fonts.find((x) => x.file === file);
    if (!f) return;
    if (!confirm(`确定删除字体「${f.name}」吗？\n\n文件将被永久删除，无法恢复：\n${f.file}`)) return;
    btn.disabled = true;
    try {
      const r = await api('fonts-delete', { file });
      state.fonts = r.fonts;
      state.selected.delete(file);
      if (!state.selected.size && state.fonts.length) state.selected.add(state.fonts[0].file);
      renderFonts();
      if (state.fonts.length) {
        await refreshPreview();
      } else {
        // 字体删空了：清掉预览，避免看起来还能用旧字体
        $('paper').innerHTML = '<div class="empty">字体已全部删除，请先导入字体</div>';
        $('stats').innerHTML = '';
        setPreviewMeta('没有可用字体');
      }
      const bad = r.failed && r.failed[0];
      if (bad) toast('删除失败：' + bad.error, 'err');
      else toast('已删除 ' + f.name, 'ok');
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
      btn.disabled = false;
    }
  };
  $('btnFonts').onclick = async () => { await loadFonts(true); toast('字体已刷新'); };

  $('fontInput').onchange = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await importFontFiles(files);
  };

  // 拖放导入：拖到字体区松手即可，支持一次拖入多个文件
  const fontBox = $('fontBox');
  let dragDepth = 0;
  fontBox.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth += 1;
    fontBox.classList.add('dragover');
  });
  fontBox.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  fontBox.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) fontBox.classList.remove('dragover');
  });
  fontBox.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    fontBox.classList.remove('dragover');
    importFontFiles(e.dataTransfer ? e.dataTransfer.files : null);
  });
  // 拖到字体区外松手时，别让浏览器直接打开字体文件
  const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

  /* 纸张与四边留白 */
  $('paperScope').addEventListener('click', (e) => {
    if (e.target.closest('[data-add]')) {
      addExtraPage();
      return;
    }
    const btn = e.target.closest('button[data-scope]');
    if (!btn) return;
    state.paperScope = btn.dataset.scope;
    syncPaperPanel();
  });
  $('btnDelPage').addEventListener('click', deleteExtraPage);
  ['marginTop', 'marginBottom', 'marginLeft', 'marginRight'].forEach((id) => {
    $(id).addEventListener('change', readMarginInputs);
  });

  const syncPaperFromInputs = () => {
    const target = paperProfileOf(state.paperScope);
    target.preset = 'custom';
    $('paperPreset').value = 'custom';
    $('paperCustom').hidden = false;
    applyPaper(Number($('paperW').value), Number($('paperH').value), true, state.paperScope);
  };
  $('paperPreset').onchange = () => {
    const target = paperProfileOf(state.paperScope);
    const v = $('paperPreset').value;
    target.preset = v;
    if (v === 'custom') {
      $('paperCustom').hidden = false;
      applyPaper(target.w, target.h, true, state.paperScope);
      return;
    }
    $('paperCustom').hidden = true;
    const p = PAPER_PRESETS[v];
    applyPaper(p[0], p[1], true, state.paperScope);
  };
  $('paperW').onchange = syncPaperFromInputs;
  $('paperH').onchange = syncPaperFromInputs;

  const bindSlider = (id, label, fmt, fn) => {
    const el = $(id);
    const update = () => {
      const v = Number(el.value);
      if (label) $(label).textContent = fmt(v);
      if (fn) fn(v);
      schedulePreview();
    };
    el.addEventListener('input', update);
    update();
  };
  bindSlider('size', 'vSize', (v) => v.toFixed(1));
  bindSlider('lineSpacing', 'vLine', (v) => v.toFixed(2));
  bindSlider('width', 'vWidth', (v) => String(v));
  bindSlider('wobble', 'vWobble', (v) => v.toFixed(3), (v) => { state.overrides.wobble = v; });
  bindSlider('charScale', 'vCharScale', (v) => v.toFixed(3), (v) => { state.overrides.charScale = v; });
  bindSlider('groupCohesion', 'vGroup', (v) => v.toFixed(2), (v) => { state.overrides.groupCohesion = v; });
  bindSlider('cornerSlow', 'vCorner', (v) => v.toFixed(2), (v) => { state.overrides.cornerSlow = v; });
  bindSlider('speedWave', 'vSpeedWave', (v) => v.toFixed(3), (v) => { state.overrides.speedWave = v; });
  bindSlider('liftTaper', 'vLiftTaper', (v) => v.toFixed(2), (v) => { state.overrides.liftTaper = v; });
  bindSlider('zDrift', 'vZDrift', (v) => v.toFixed(3), (v) => { state.overrides.zDrift = v; });
  bindSlider('trackJitter', 'vTrackJitter', (v) => v.toFixed(3), (v) => { state.overrides.trackJitter = v; });
  bindSlider('edgeJitter', 'vEdgeJitter', (v) => v.toFixed(1), (v) => { state.overrides.edgeJitter = v; });
  bindSlider('pageMarginJitter', 'vPageMarginJitter', (v) => v.toFixed(1), (v) => { state.overrides.pageMarginJitter = v; });
  bindSlider('lineJitter', 'vLineJitter', (v) => v.toFixed(2), (v) => { state.overrides.lineJitter = v; });
  bindSlider('linePitchWave', 'vLinePitchWave', (v) => v.toFixed(2), (v) => { state.overrides.linePitchWave = v; });
  bindSlider('charAspect', 'vCharAspect', (v) => v.toFixed(3), (v) => { state.overrides.charAspect = v; });
  bindSlider('fatigue', 'vFatigue', (v) => v.toFixed(2), (v) => { state.overrides.fatigue = v; });
  bindSlider('speed', 'vSpeed', (v) => String(v), (v) => { state.overrides.speed = v; });
  bindSlider('penPressure', 'vPress', (v) => v.toFixed(1));
  bindSlider('zJitter', 'vZJitter', (v) => v.toFixed(2), (v) => { state.overrides.zJitter = v; });

  $('penPressure').addEventListener('input', () => {
    try { localStorage.setItem('wm.penPressure', $('penPressure').value); } catch (e) { /* 忽略 */ }
  });
  $('softLanding').addEventListener('change', () => {
    try { localStorage.setItem('wm.softLanding', $('softLanding').checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
    schedulePreview(0);
  });

  $('btnDice').onclick = () => {
    $('seed').value = Math.random().toString(36).slice(2, 10);
    schedulePreview(0);
  };
  // 字迹加深：每点一次加重下笔、放慢速度，把笔画压深压实（不重复描摹，不增加书写时间）
  $('btnDarker').onclick = () => {
    const press = Math.min(0.5, Math.round((Number($('penPressure').value) + 0.15) * 100) / 100);
    const spd = Math.max(1500, Number($('speed').value) - 250);
    const zj = Math.min(Number($('zJitter').value), 0.05);
    $('penPressure').value = press;
    $('speed').value = spd;
    $('zJitter').value = zj;
    $('penPressure').dispatchEvent(new Event('input'));
    $('speed').dispatchEvent(new Event('input'));
    $('zJitter').dispatchEvent(new Event('input'));
    updateDarkerHint();
    const deepest = press >= 0.5 && spd <= 1500;
    toast(deepest ? '已到最深一档' : `已加深：下笔加重 ${press.toFixed(2)} mm · 速度 ${spd}`, 'ok');
    schedulePreview(0);
  };
  $('seed').addEventListener('change', () => schedulePreview(0));
  $('strictImportOn').addEventListener('change', () => {
    try { localStorage.setItem('wm.strictImport', $('strictImportOn').checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
    syncStrictImport();
    schedulePreview(0);
  });

  $('paraIndentOn').addEventListener('change', () => {
    try { localStorage.setItem('wm.handIndent', $('paraIndentOn').checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
    schedulePreview(0);
  });
  $('flipY').addEventListener('change', () => {
    try { localStorage.setItem('wm.mirrorY', $('flipY').checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
    schedulePreview(0);
  });
  $('chem').addEventListener('change', () => {
    try { localStorage.setItem('wm.chem', $('chem').checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
    schedulePreview(0);
  });

  /* 底部动作 */
  $('btnPreview').onclick = refreshPreview;
  $('btnOptimize').onclick = openFitModal;
  $('btnFitRun').onclick = runFit;
  $('btnFitApply').onclick = applyFitResult;
  $('btnFitCancel').onclick = closeFitModal;
  $('btnCloseFit').onclick = closeFitModal;
  $('btnAiSave').onclick = saveAiConfig;
  $('btnAiDiagnose').onclick = runAiDiagnose;
  $('btnAiApply').onclick = applyAiResult;
  $('btnAiClear').onclick = clearAiResult;
  $('aiPreset').onchange = applyAiPreset;
  $('fitModal').addEventListener('click', (e) => {
    if (e.target === $('fitModal')) closeFitModal();
  });
  $('btnPrevPage').onclick = () => gotoPage(state.page - 1);
  $('btnNextPage').onclick = () => gotoPage(state.page + 1);
  $('btnGen').onclick = () => generateGcode(false).catch((e) => toast(e.message, 'err'));
  $('btnRun').onclick = () => startRun(false);
  $('btnDry').onclick = () => startRun(true);
  $('btnPause').onclick = async () => {
    const btn = $('btnPause');
    if (btn.disabled) return;
    // 断线后点「继续」会先重连串口（约 1.5 秒），期间禁用按钮避免重复点击
    btn.disabled = true;
    try {
      const action = state.paused ? 'resume' : 'pause';
      const r = await api(action, {});
      updateState(r.status);
    } catch (e) { toast(e.message, 'err'); }
    finally { btn.disabled = !state.running; }
  };
  $('btnStop').onclick = async () => {
    try { await api('stop', {}); toast('已停止'); } catch (e) { toast(e.message, 'err'); }
  };

  /* 设置 */
  $('btnSettings').onclick = openSettings;
  $('btnCloseModal').onclick = () => { $('modal').hidden = true; };
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) $('modal').hidden = true; });
  $('btnCloseEditText').onclick = closeTextEdit;
  $('btnEditTextCancel').onclick = closeTextEdit;
  $('btnEditTextSave').onclick = saveTextEdit;
  $('editTextModal').addEventListener('click', (e) => {
    if (e.target === $('editTextModal')) closeTextEdit();
  });
  $('btnSaveCfg').onclick = saveSettings;

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('editTextModal').hidden) { closeTextEdit(); return; }
      if (!$('lightbox').hidden) { closeLightbox(); return; }
      if (!$('fitModal').hidden) { closeFitModal(); return; }
      if (!$('tableModal').hidden) { closeTableModal(); return; }
      if (!$('docModal').hidden) { $('docModal').hidden = true; return; }
      if (!$('imageModal').hidden) { $('imageModal').hidden = true; return; }
      $('modal').hidden = true;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!$('editTextModal').hidden) { saveTextEdit(); return; }
      refreshPreview();
    }
  });
}

/* ---------------- SSE ---------------- */

function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    try { updateState(JSON.parse(e.data)); } catch (err) { /* ignore */ }
  });
  es.addEventListener('progress', (e) => {
    try { updateProgress(JSON.parse(e.data)); } catch (err) { /* ignore */ }
  });
  es.addEventListener('done', (e) => {
    try {
      const d = JSON.parse(e.data);
      if (d.stopped) {
        toast(d.error || '已停止', d.error ? 'err' : 'info');
      } else if (d.ok) {
        const total = state.totalPages || 1;
        if (total > 1 && state.page < total - 1) {
          const finished = state.page + 1;
          state.page++;
          updatePager();
          generateGcode(true).catch(() => {});
          toast(`第 ${finished} 页写完。请换纸，把笔移到新纸左上角，再点「开始书写」写第 ${state.page + 1} 页（会自动设零点）`, 'ok');
        } else {
          toast('书写完成', 'ok');
        }
      }
      setTimeout(() => refreshStatus(), 400);
    } catch (err) { /* ignore */ }
  });
  es.addEventListener('log', (e) => {
    try {
      const d = JSON.parse(e.data);
      console.log('[grbl]', d.msg);
    } catch (err) { /* ignore */ }
  });
  es.onerror = () => { /* 浏览器会自动重连 */ };
}

async function refreshStatus() {
  try { updateState(await api('status', undefined)); } catch (e) { /* ignore */ }
}

/* ---------------- 云端更新 ---------------- */

let updateDismissed = '';
let updateChecking = false;

async function checkAppUpdate(force) {
  if (updateChecking) return;
  updateChecking = true;
  try {
    const r = await api('update/check');
    if (!r.update || (!force && updateDismissed === r.latest)) return;
    state.updateInfo = r;
    $('updateTitle').textContent = `发现新版本 ${r.latest}`;
    $('updateNotes').textContent = r.notes || `当前 ${r.current}，可更新到 ${r.latest}`;
    $('updateNotes').title = $('updateNotes').textContent;
    // 上一次更新可能中断在“更新中”，这里复位，保证按钮始终可点
    $('btnUpdateNow').disabled = false;
    $('btnUpdateNow').textContent = '立即更新';
    $('updateBar').hidden = false;
  } catch (e) {
    // 云端不可达时不打扰本地书写
  } finally {
    updateChecking = false;
  }
}

async function installUpdate() {
  const btn = $('btnUpdateNow');
  if (btn.disabled) return;
  let info = state.updateInfo;
  // 页面状态可能被刷新清掉，点按钮时补查一次，避免“点了毫无反应”
  if (!info) {
    try {
      const r = await api('update/check');
      if (r && r.update) {
        state.updateInfo = r;
        info = r;
      }
    } catch (e) { /* 下面统一提示 */ }
  }
  if (!info || !info.update) {
    toast('暂时获取不到更新信息，请稍后再试', 'err');
    return;
  }
  btn.disabled = true;
  btn.textContent = '更新中…';
  try {
    if (info.hot) {
      await api('update/apply', { kind: 'hot' });
      toast('热更新已下载，正在重启…');
      if (window.workbench && window.workbench.restart) {
        setTimeout(() => window.workbench.restart(), 600);
      } else {
        toast('更新已下载，请关闭并重新打开软件', 'ok');
      }
      return;
    }
    if (info.installer) {
      const r = await api('update/apply', { kind: 'installer' });
      if (window.workbench && window.workbench.install) {
        toast('安装包已下载，正在启动安装程序…');
        window.workbench.install(r.file);
      } else {
        toast('安装包已下载：' + r.file, 'ok');
      }
      return;
    }
    toast('云端没有可用的更新包', 'err');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '立即更新';
  }
}

function startUpdateWatch() {
  checkAppUpdate(true);
  setInterval(() => checkAppUpdate(false), 120000);
  window.addEventListener('focus', () => checkAppUpdate(false));
}

/* ---------------- 启动 ---------------- */

(async function boot() {
  bind();
  updateCharCount();
  await loadMeta();
  await loadConfig();
  let savedMode = 'free';
  try { savedMode = localStorage.getItem('wm.mode') || 'free'; } catch (e) { /* 忽略 */ }
  try {
    const m = localStorage.getItem('wm.mirrorY');
    if (m !== null) $('flipY').checked = m === '1';
    const c = localStorage.getItem('wm.chem');
    if (c !== null) $('chem').checked = c === '1';
    const pp = localStorage.getItem('wm.penPressure');
    if (pp !== null) {
      $('penPressure').value = pp;
      $('vPress').textContent = Number(pp).toFixed(1);
    }
    const sl = localStorage.getItem('wm.softLanding');
    if (sl !== null) $('softLanding').checked = sl === '1';
    const hi = localStorage.getItem('wm.handIndent');
    if (hi !== null) $('paraIndentOn').checked = hi === '1';
    const si = localStorage.getItem('wm.strictImport');
    if (si !== null) $('strictImportOn').checked = si === '1';
    syncStrictImport();
  } catch (e) { /* 忽略 */ }
  applyMode(savedMode, true);
  updateDarkerHint();

  // 恢复排版方式、图片分区、表格与导入的文档
  try {
    const lm = localStorage.getItem('wm.layoutMode');
    if (['text', 'regions', 'table', 'doc'].includes(lm)) state.layoutMode = lm;
    const rg = JSON.parse(localStorage.getItem('wm.regions') || 'null');
    if (rg && Array.isArray(rg.regions)) {
      state.regions = rg.regions
        .filter((r) => r && Number(r.w) >= 2 && Number(r.h) >= 2)
        .map((r) => ({
          x: Number(r.x) || 0,
          y: Number(r.y) || 0,
          w: Number(r.w) || 0,
          h: Number(r.h) || 0,
          text: String(r.text || ''),
          enabled: r.enabled !== false,
        }));
      state.regionRemainder = typeof rg.remainder === 'string' ? rg.remainder : '';
      state.regionPaper = rg.paper && Number(rg.paper.w) > 0
        ? { w: Number(rg.paper.w), h: Number(rg.paper.h) || state.paper.h }
        : null;
    }
    const tb = JSON.parse(localStorage.getItem('wm.table') || 'null');
    if (tb) state.table = normTableState(tb);
    const doc = JSON.parse(localStorage.getItem('wm.doc') || 'null');
    if (doc && Array.isArray(doc.blocks)) {
      state.docBlocks = doc.blocks.map(normalizeDocBlock)
        .filter((b) => b.type === 'table' || b.type === 'figure' || String(b.text || '').trim());
      state.docName = String(doc.name || '');
    }
    const eq = JSON.parse(localStorage.getItem('wm.equipment') || 'null');
    if (Array.isArray(eq)) {
      state.equipment = eq
        .filter((e) => e && e.key)
        .map((e) => ({
          key: String(e.key),
          name: String(e.name || e.key),
          count: Math.max(0, Number(e.count) || 0),
          enabled: e.enabled !== false,
        }));
    }
    state.equipmentSide = localStorage.getItem('wm.equipmentSide') !== '0';
  } catch (e) { /* 忽略 */ }
  if (state.layoutMode === 'doc' && !state.docBlocks.length) state.layoutMode = 'text';
  $('text').disabled = state.layoutMode === 'doc';
  renderLayoutMode();

  const draftRestored = restoreDraft();
  // 老文档没有保存过器材列表时，等正文/草稿恢复后再识别一次
  if (!state.equipment.length) await refreshEquipmentDetect(true);
  refreshPresetSelect('');
  await loadFonts();
  await loadPorts();
  connectEvents();
  await refreshStatus();
  refreshPreview();
  if (draftRestored) toast('已恢复上次暂存的文字，可继续完成', 'ok');
  setInterval(refreshStatus, 2500);
  $('btnUpdateNow').addEventListener('click', installUpdate);
  $('btnUpdateLater').addEventListener('click', () => {
    updateDismissed = state.updateInfo ? state.updateInfo.latest : '';
    $('updateBar').hidden = true;
  });
  startUpdateWatch();
})();
