'use strict';
/*
  docx.js —— 零依赖读取 .docx 正文

  .docx 就是 ZIP，正文在 word/document.xml。
  这里按 Word 原样保留：段落、空行、换行、制表符、段首缩进，
  不做合并、改写或去空行，导入后由排版引擎按原文结构书写。
*/

const zlib = require('zlib');

const SIG_CENTRAL = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

function unzipEntries(buf) {
  const entries = new Map();
  let i = buf.indexOf(SIG_CENTRAL);
  while (i !== -1 && i + 46 <= buf.length && buf.readUInt32LE(i) === 0x02014b50) {
    const method = buf.readUInt16LE(i + 10);
    const csize = buf.readUInt32LE(i + 20);
    const nameLen = buf.readUInt16LE(i + 28);
    const extraLen = buf.readUInt16LE(i + 30);
    const cmtLen = buf.readUInt16LE(i + 32);
    const lho = buf.readUInt32LE(i + 42);
    const name = buf.subarray(i + 46, i + 46 + nameLen).toString('utf8');
    entries.set(name, { method, csize, lho });
    i = buf.indexOf(SIG_CENTRAL, i + 46 + nameLen + extraLen + cmtLen);
  }
  return entries;
}

function readEntry(buf, e) {
  const lh = e.lho;
  if (buf.readUInt32LE(lh) !== 0x04034b50) return null;
  const dataStart = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
  const raw = buf.subarray(dataStart, dataStart + e.csize);
  return e.method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
}

function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/*
  Word 里用上下标格式写的电荷、指数、角标（S2O8²⁻、K_a、[A]^m、mol⁻¹）
  导出成纯文本后会掉成普通字符。这里给对应 run 补一个 ^ / _ 标记，
  排版引擎会把标记后的内容排成上标 / 下标；连续的同类 run 只补一个。
*/
function markMathRuns(xml) {
  let prev = '';
  return String(xml == null ? '' : xml).replace(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g, (run) => {
    const isSup = /<w:vertAlign\b[^>]*w:val="superscript"/.test(run);
    const isSub = /<w:vertAlign\b[^>]*w:val="subscript"/.test(run);
    if (!isSup && !isSub) {
      prev = '';
      return run;
    }
    const mark = isSup ? '^' : '_';
    let lead = prev !== mark;
    prev = mark;
    return run.replace(/(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g, (m, open, body, close) => {
      if (!lead) return m;
      lead = false;
      return open + mark + body + close;
    });
  });
}

/* 段落缩进：firstLineChars=200 表示缩进 2 个字符 */
function paragraphIndent(p) {
  const pPr = (p.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/) || [''])[0];
  const ind = pPr.match(/<w:ind\b[^>]*\/?>/);
  if (!ind) return 0;
  const attr = (name) => {
    const m = ind[0].match(new RegExp('w:' + name + '="(-?\\d+)"'));
    return m ? Number(m[1]) : 0;
  };
  const chars = attr('firstLineChars');
  if (chars) return Math.round(chars / 100);
  const twips = attr('firstLine');
  if (twips) return Math.round(twips / 240); // 240 twip ≈ 一个 12pt 字符
  const leftChars = attr('leftChars');
  if (leftChars) return Math.round(leftChars / 100);
  const left = attr('left');
  if (left) return Math.round(left / 240);
  return 0;
}

/* 按标签取出最外层块（支持同名标签嵌套） */
function findBlocks(xml, tag) {
  const openRe = new RegExp('<' + tag + '(?=[\\s/>])', 'g');
  const close = '</' + tag + '>';
  const events = [];
  let m;
  while ((m = openRe.exec(xml))) events.push({ p: m.index, t: 1 });
  let i = 0;
  while ((i = xml.indexOf(close, i)) !== -1) {
    events.push({ p: i, t: -1 });
    i += close.length;
  }
  events.sort((a, b) => a.p - b.p);
  const out = [];
  let depth = 0;
  let start = 0;
  for (const ev of events) {
    if (ev.t === 1) {
      if (depth === 0) start = ev.p;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) out.push(xml.slice(start, ev.p + close.length));
    }
  }
  return out;
}

function runText(fragment) {
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
  let s = '';
  let m;
  while ((m = re.exec(fragment))) {
    if (m[1] !== undefined) s += decodeXml(m[1]);
    else if (m[0].startsWith('<w:br')) s += '\n';
    else s += ' ';
  }
  return s;
}

function cellText(xml) {
  const paras = findBlocks(xml, 'w:p');
  const text = paras.length
    ? paras.map((p) => runText(markMathRuns(p)).replace(/[ \t]+$/, '')).join('\n')
    : runText(markMathRuns(xml));
  return text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseTable(block) {
  let inner = block.replace(/^<w:tbl\b[^>]*>/, '').replace(/<\/w:tbl>$/, '');
  // 嵌套表格不参与外层行列，避免把子表行数算进来
  for (const nested of findBlocks(inner, 'w:tbl')) {
    inner = inner.split(nested).join('');
  }

  const rowsXml = findBlocks(inner, 'w:tr');
  const rows = [];
  const merges = [];
  let repeatHeader = false;
  // 上一行里还在纵向合并的格子：网格列 → 合并记录
  let active = new Map();

  for (let r = 0; r < rowsXml.length; r++) {
    const rXml = rowsXml[r];
    const trPr = (rXml.match(/<w:trPr\b[\s\S]*?<\/w:trPr>/) || [''])[0];
    if (/<w:tblHeader\b/.test(trPr)) repeatHeader = true;
    const before = Number((trPr.match(/<w:gridBefore w:val="(\d+)"/) || [])[1] || 0);
    const after = Number((trPr.match(/<w:gridAfter w:val="(\d+)"/) || [])[1] || 0);

    const row = [];
    const nextActive = new Map();
    let col = before;
    for (let i = 0; i < before; i++) row.push('');
    for (const cXml of findBlocks(rXml, 'w:tc')) {
      const tcPr = (cXml.match(/<w:tcPr\b[\s\S]*?<\/w:tcPr>/) || [''])[0];
      const span = Math.max(1, Number((tcPr.match(/<w:gridSpan w:val="(\d+)"/) || [])[1] || 1));
      const vMerge = /<w:vMerge\b[^>]*\/?>/.exec(tcPr);
      // 纵向合并的延续格是空白；内容只保留在 restart 那一格
      const continuation = !!vMerge && !/w:val="restart"/i.test(vMerge[0]);
      let text = '';
      if (continuation) {
        // 延续格：延长上面那条合并记录，内容仍留在 restart 格
        const m = active.get(col);
        if (m) {
          m.rs = Math.max(m.rs, r - m.r + 1);
          for (let k = 0; k < span; k++) nextActive.set(col + k, m);
        }
      } else {
        text = cellText(cXml);
        const m = { r, c: col, rs: 1, cs: span };
        if (span > 1) merges.push(m);
        if (vMerge) {
          // restart 的纵向合并要等后续行确认高度，先记下来
          if (span <= 1) merges.push(m);
          for (let k = 0; k < span; k++) nextActive.set(col + k, m);
        }
      }
      row.push(text);
      for (let k = 1; k < span; k++) row.push('');
      col += span;
    }
    for (let i = 0; i < after; i++) row.push('');
    rows.push(row);
    active = nextActive;
  }

  // 去掉尾部空行，避免空白行占满 20 行上限
  while (rows.length && rows[rows.length - 1].every((t) => !String(t || '').trim())) {
    rows.pop();
  }
  // 以 tblGrid 的列数为准，避免所有行都省略了尾部空单元格时列数变少
  const gridXml = (inner.match(/<w:tblGrid\b[\s\S]*?<\/w:tblGrid>/) || [''])[0];
  const gridColTags = gridXml.match(/<w:gridCol\b[^>]*>/g) || [];
  const gridCols = gridColTags.length;
  // Word 里各列的宽度（twips）：排到纸上时按比例还原，避免所有列被拉成一样宽
  const gridWidths = gridColTags.map((tag) => Number((tag.match(/w:w="(\d+)"/) || [])[1] || 0));
  const cols = rows.reduce((n, r) => Math.max(n, r.length), gridCols);
  if (!rows.length || !cols) return null;

  for (const r of rows) {
    while (r.length < cols) r.push('');
  }

  const header = rows.length > 1 && rows[0].some((t) => String(t || '').trim());
  const gridMerges = merges.filter((m) => (m.rs > 1 || m.cs > 1)
    && m.r >= 0 && m.c >= 0 && m.r < rows.length && m.c < cols);
  return {
    rows: rows.length,
    cols,
    cells: rows,
    merges: gridMerges,
    colWidths: gridWidths.length === cols && gridWidths.every((w) => w > 0) ? gridWidths : null,
    header,
    repeatHeader: repeatHeader && header,
    truncated: null,
  };
}

/* 表格上限与界面保持一致：超出部分裁掉并记下原尺寸 */
function clampTable(t) {
  const rawRows = t.rows;
  const rawCols = t.cols;
  if (t.rows > 20) {
    t.rows = 20;
    t.cells = t.cells.slice(0, 20);
  }
  if (t.cols > 10) {
    t.cols = 10;
    t.cells = t.cells.map((r) => r.slice(0, 10));
    if (Array.isArray(t.colWidths)) t.colWidths = t.colWidths.slice(0, 10);
  }
  if (Array.isArray(t.merges)) {
    t.merges = t.merges
      .filter((m) => m.r < t.rows && m.c < t.cols)
      .map((m) => ({
        r: m.r,
        c: m.c,
        rs: Math.min(m.rs, t.rows - m.r),
        cs: Math.min(m.cs, t.cols - m.c),
      }))
      .filter((m) => m.rs > 1 || m.cs > 1);
  }
  if (t.rows !== rawRows || t.cols !== rawCols) {
    t.truncated = { rows: rawRows, cols: rawCols };
  }
  return t;
}

/*
  读取 .docx 里的表格：返回二维文字数组。
  合并单元格会额外给出 merges: [{ r, c, rs, cs }]（左上角格与跨行跨列数），
  cells 里仍保留展开后的网格，合并区其余格子为空，方便直接编辑。
*/
function docxTables(buf) {
  const xml = documentXml(buf);
  const out = [];
  for (const block of findBlocks(xml, 'w:tbl')) {
    const t = parseTable(block);
    if (t) out.push(clampTable(t));
  }
  return out;
}

function documentXml(buf) {
  const entries = unzipEntries(buf);
  const target = entries.get('word/document.xml');
  if (!target) throw new Error('不是有效的 .docx（缺少 word/document.xml）');
  return readEntry(buf, target).toString('utf8');
}

/* rels 里的 Target 是相对 word/ 的路径，统一成包内绝对路径 */
function resolveTarget(target) {
  let t = String(target || '').replace(/\\/g, '/');
  if (t.startsWith('/')) t = t.slice(1);
  else t = 'word/' + t;
  const parts = [];
  for (const seg of t.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/* rId → word/media/xxx.png */
function parseRelationships(buf, entries) {
  const map = new Map();
  const e = entries.get('word/_rels/document.xml.rels');
  if (!e) return map;
  const xml = readEntry(buf, e).toString('utf8');
  const tags = xml.match(/<Relationship\b[^>]*>/g) || [];
  for (const tag of tags) {
    const id = (tag.match(/\bId="([^"]+)"/) || [])[1];
    const tgt = (tag.match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && tgt) map.set(id, resolveTarget(tgt));
  }
  return map;
}

/* 从 PNG 头里读像素尺寸，Word 未写 extent 时用来估算比例 */
function pngSize(data) {
  if (!data || data.length < 24 || data[0] !== 0x89 || data[1] !== 0x50) return null;
  return { w: data.readUInt32BE(16), h: data.readUInt32BE(20) };
}

/*
  段落里的图片：每张 <w:drawing> 取 <a:blip r:embed> 找到原始 PNG，
  尺寸取 <wp:extent cx cy>（EMU / 36000 = mm）。
  只收 PNG 线稿；其它图片跳过并提示，不留下空块。
*/
function paragraphFigures(p, rels, entries, buf) {
  if (!/<w:drawing\b/.test(p) || !/r:embed="/.test(p)) return null;
  const out = [];
  // 段落带 framePr 且 wrap="around" 时，Word 是「图在侧边、正文绕排」，
  // 不是嵌入型；把浮动方向和框宽一起带给排版引擎。
  const fr = p.match(/<w:framePr\b[^>]*>/);
  let float = '';
  let frameWmm = 0;
  if (fr) {
    const wrap = (fr[0].match(/w:wrap="([^"]+)"/) || [])[1] || '';
    const xAlign = (fr[0].match(/w:xAlign="([^"]+)"/) || [])[1] || '';
    const twips = Number((fr[0].match(/\bw:w="(-?\d+)"/) || [])[1] || 0);
    if (wrap === 'around' || wrap === 'tight' || wrap === 'square') {
      float = xAlign === 'left' ? 'left' : 'right';
      if (twips > 0) frameWmm = Math.round((twips / 56.7) * 10) / 10;
    }
  }
  const drawings = p.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/g) || [];
  for (const d of drawings) {
    const embed = (d.match(/<a:blip\b[^>]*\br:embed="([^"]+)"/) || d.match(/r:embed="([^"]+)"/) || [])[1];
    if (!embed) continue;
    const media = rels.get(embed);
    if (!media) {
      console.warn(`[docx] 图片关系 ${embed} 没有对应的媒体文件，已跳过`);
      continue;
    }
    if (!/\.png$/i.test(media)) {
      console.warn(`[docx] 只支持 PNG 线稿，已跳过 ${media}`);
      continue;
    }
    const entry = entries.get(media);
    if (!entry) {
      console.warn(`[docx] 文档里缺少 ${media}，已跳过`);
      continue;
    }
    const image = readEntry(buf, entry);
    if (!image || !image.length) {
      console.warn(`[docx] ${media} 内容为空，已跳过`);
      continue;
    }
    const ext = d.match(/<wp:extent\b[^>]*>/);
    const cx = ext ? Number((ext[0].match(/\bcx="(\d+)"/) || [])[1] || 0) : 0;
    const cy = ext ? Number((ext[0].match(/\bcy="(\d+)"/) || [])[1] || 0) : 0;
    let widthMm = cx > 0 ? cx / 36000 : 0;
    let heightMm = cy > 0 ? cy / 36000 : 0;
    if (!(widthMm > 0) || !(heightMm > 0)) {
      const sz = pngSize(image);
      if (!sz || !sz.w || !sz.h) continue;
      widthMm = 80;
      heightMm = (80 * sz.h) / sz.w;
    }
    out.push({
      type: 'figure',
      image: image.toString('base64'),
      mime: 'image/png',
      widthMm: Math.round(widthMm * 100) / 100,
      heightMm: Math.round(heightMm * 100) / 100,
      float,
      frameWmm,
    });
  }
  return out;
}

/*
  正文顶层块：只取 body 直接下属的段落与表格，表格里的段落不再重复算进正文。
  按文档原始顺序返回 { tag: 'w:p' | 'w:tbl', xml }。
*/
function topLevelBlocks(xml) {
  const body = (xml.match(/<w:body\b[^>]*>[\s\S]*<\/w:body>/) || [xml])[0];
  const re = /<(w:p|w:tbl)(?=[\s/>])|<\/(w:p|w:tbl)>/g;
  const out = [];
  const stack = [];
  let start = -1;
  let startTag = '';
  let m;
  while ((m = re.exec(body))) {
    const isOpen = m[2] === undefined;
    const tag = isOpen ? m[1] : m[2];
    if (isOpen) {
      const gt = body.indexOf('>', m.index);
      const head = gt === -1 ? '' : body.slice(m.index, gt + 1);
      if (/\/>$/.test(head)) {
        // 空段落 <w:p/>：前面没有正在收集的块时直接当成一个空行
        if (!stack.length) out.push({ tag, xml: head });
        continue;
      }
      if (!stack.length) {
        start = m.index;
        startTag = tag;
      }
      stack.push(tag);
    } else if (stack.length && stack[stack.length - 1] === tag) {
      stack.pop();
      if (!stack.length && start >= 0) {
        out.push({ tag: startTag, xml: body.slice(start, m.index + m[0].length) });
        start = -1;
      }
    }
  }
  return out;
}

/* 一个段落写成一行：保留段首缩进、软换行与制表符 */
function paragraphLine(p) {
  const indent = Math.max(0, Math.min(8, paragraphIndent(p)));
  let s = '\u3000'.repeat(indent);
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
  let m;
  const src = markMathRuns(p);
  while ((m = re.exec(src))) {
    if (m[1] !== undefined) s += decodeXml(m[1]);
    else if (m[0].startsWith('<w:br')) s += '\n';
    else s += '\t';
  }
  return s;
}

function trimLines(lines) {
  const arr = lines.slice();
  while (arr.length && !arr[0].trim()) arr.shift();
  while (arr.length && !arr[arr.length - 1].trim()) arr.pop();
  return arr.join('\n');
}

/*
  按文档顺序拆成块：连续的段落合成一个文字块，表格单独成块。
  排版时文字块与表格按这个顺序依次排在纸上。
*/
function docxBlocks(buf) {
  const entries = unzipEntries(buf);
  const target = entries.get('word/document.xml');
  if (!target) throw new Error('不是有效的 .docx（缺少 word/document.xml）');
  const xml = readEntry(buf, target).toString('utf8');
  const rels = parseRelationships(buf, entries);
  const blocks = [];
  let lines = [];
  let pendingFrame = null;
  const flush = () => {
    const text = trimLines(lines);
    if (text.trim()) {
      // 图框内的图题/图例：归到上一张浮动图，由排版引擎画在图片下方，
      // 不再作为正文参与绕排（Word 里它们属于同一个 framePr 段落组）
      if (pendingFrame && pendingFrame.type === 'figure') {
        const fig = pendingFrame;
        const cap = text;
        fig.caption = fig.caption ? fig.caption + '\n' + cap : cap;
      } else {
        blocks.push({ type: 'text', text });
      }
    }
    lines = [];
  };
  for (const b of topLevelBlocks(xml)) {
    if (b.tag === 'w:p') {
      const figures = paragraphFigures(b.xml, rels, entries, buf);
      if (figures) {
        flush();
        for (const f of figures) blocks.push(f);
        pendingFrame = figures[0] || null;
      } else {
        const fr = b.xml.match(/<w:framePr\b[^>]*>/);
        if (fr && pendingFrame && pendingFrame.float) {
          // 同一浮动框里的后续段落（图题、编号说明）继续归入图片
          lines.push(paragraphLine(b.xml));
        } else {
          if (pendingFrame) flush();
          pendingFrame = null;
          const line = paragraphLine(b.xml);
          const trimmed = line.trim();
          // 章节标题、表题单独成块：排版时才能让它们与后续表格同页，
          // 不会被当成普通正文和前后段落合并在一起
          const isSectionHead = /^[一二三四五六七八九十]+、/.test(trimmed) && trimmed.length <= 30;
          const isTableCaption = /^表\s*\d/.test(trimmed) && trimmed.length <= 60;
          if (isSectionHead || isTableCaption) {
            flush();
            lines.push(line);
            flush();
          } else {
            lines.push(line);
          }
        }
      }
    } else {
      const t = parseTable(b.xml);
      flush();
      pendingFrame = null;
      if (t) blocks.push({ type: 'table', table: clampTable(t) });
    }
  }
  flush();
  return blocks;
}

function docxToText(buf) {
  // 只取正文顶层段落，表格内容由 docxBlocks 单独给出，不重复混进正文；
  // 浮动图的图题/图例虽然挂在 figure 块上，纯文字导出时仍要保留
  return docxBlocks(buf)
    .map((b) => {
      if (b.type === 'text') return b.text;
      if (b.type === 'figure' && b.caption) return b.caption;
      return '';
    })
    .filter((t) => String(t || '').trim())
    .join('\n\n');
}

module.exports = { docxToText, docxTables, docxBlocks };

