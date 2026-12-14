'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { docxBlocks, docxToText } = require('../lib/docx');
const machineFormat = require('../lib/machine-format');
const hw = require('../vendor/hwgen');
const layoutBlocks = require('../lib/layout-blocks');

const FIXTURE = path.join(__dirname, 'fixtures', 'report-figure.docx');
const buf = fs.readFileSync(FIXTURE);

test('Word 里的线稿图片解析成 figure 块', () => {
  const blocks = docxBlocks(buf);
  const figures = blocks.filter((b) => b.type === 'figure');
  assert.strictEqual(figures.length, 1, `应恰有 1 张线稿图，实际 ${figures.length}`);
});

test('figure 尺寸与图片内容正确', () => {
  const blocks = docxBlocks(buf);
  const fig = blocks.find((b) => b.type === 'figure');
  assert.ok(fig);
  assert.strictEqual(fig.mime, 'image/png');
  assert.ok(typeof fig.image === 'string' && fig.image.length > 1000, '图片 base64 不应为空');
  // wp:extent 1440000 × 2109046 EMU → 40 × 58.58 mm（按图片原始比例）
  assert.ok(fig.widthMm > 35 && fig.widthMm < 45, `宽度应约 40mm，实际 ${fig.widthMm}`);
  assert.ok(fig.heightMm > 50 && fig.heightMm < 65, `高度应约 58.6mm，实际 ${fig.heightMm}`);
  assert.ok(Math.abs(fig.heightMm / fig.widthMm - 1904 / 1300) < 0.02, '高宽比应与图片一致');
  // Word 用 framePr + wrap="around" 把图放在右侧、正文绕排，导入后要保留这个意图
  assert.strictEqual(fig.float, 'right', '应识别为右侧浮动图');
  assert.ok(fig.frameWmm > 50 && fig.frameWmm < 54, `浮动框宽应约 52mm，实际 ${fig.frameWmm}`);
  // 图题和编号说明与图片同属一个浮动框，应作为图注而不是正文
  assert.match(fig.caption, /图\s*3-1/, '应识别图题');
  assert.match(fig.caption, /量气管/, '应识别图例');
  assert.ok(!blocks.some((b) => b.type === 'text' && /^图\s*3-1/.test(String(b.text || '').trim())), '图题不应再作为正文块');
});

test('章节标题与表题独立成块，便于和表格同页', () => {
  const blocks = docxBlocks(buf);
  const heads = blocks.filter((b) => b.type === 'text').map((b) => b.text.trim());
  assert.ok(heads.includes('五、数据记录及处理'), '章节标题应独立成块');
  assert.ok(heads.some((t) => /^表\s*3-1/.test(t)), '表题应独立成块');
});

test('纯文字导出不包含图片，figure 块也不留空文字块', () => {
  const blocks = docxBlocks(buf);
  const text = docxToText(buf);
  assert.ok(text.length > 0, '文档正文不应为空');
  assert.ok(!blocks.some((b) => b.type === 'text' && !String(b.text || '').trim()), '不应留下空文字块');
});

test('写字机格式转换原样保留 figure 块', () => {
  const converted = machineFormat.convertBlocks(docxBlocks(buf), { flattenMath: true });
  const fig = converted.blocks.find((b) => b.type === 'figure');
  assert.ok(fig, '转换后 figure 块不应丢失');
  assert.ok(fig.image && fig.image.length > 1000, '转换后图片内容应保留');
  assert.strictEqual(fig.float, 'right', '转换后应保留浮动方向');
  assert.match(fig.caption, /图\s*3-1/, '转换后应保留图注');
});

test('浮动图排版：正文在左侧绕排，图底后恢复满宽', () => {
  const font = hw.loadFont(path.join(__dirname, '..', 'fonts', '标准字体.gfont'));
  const st = hw.resolveStyle('neat');
  st.size = 6;
  st.lineSpacing = 1.7;
  const opt = {
    width: 186,
    penUp: 0,
    penDown: 4,
    seed: 7,
    paperW: 210,
    paperH: 297,
    margin: 12,
    margins: { top: 12, bottom: 12, left: 12, right: 12 },
    pageProfiles: [{ paperW: 210, paperH: 297, top: 12, bottom: 12, left: 12, right: 12 }],
  };
  const blocks = machineFormat.convertBlocks(docxBlocks(buf), { flattenMath: true }).blocks;
  const r = layoutBlocks.buildDocFlow(hw, blocks, [font], st, opt);

  const fig = r.strokes.filter((s) => s.figure);
  assert.ok(fig.length > 10, `应绘制出线稿，实际 ${fig.length} 条`);
  let fx0 = 1e9;
  let fy0 = 1e9;
  let fx1 = -1e9;
  let fy1 = -1e9;
  for (const s of fig) {
    for (const p of s.pts) {
      fx0 = Math.min(fx0, p[0]);
      fy0 = Math.min(fy0, p[1]);
      fx1 = Math.max(fx1, p[0]);
      fy1 = Math.max(fy1, p[1]);
    }
  }
  // 贴靠右侧版心（纸宽 210 - 右留白 12）
  assert.ok(fx1 > 190, `图应贴靠右侧版心，右边界 ${fx1.toFixed(1)}mm`);
  const figPage = fig[0].page;

  // 图的竖向区间内（同页），正文最右不越过图左边界
  let inBand = 0;
  let worst = -1e9;
  let belowMax = -1e9;
  for (const s of r.strokes) {
    if (s.figure || s.page !== figPage) continue;
    for (const p of s.pts) {
      if (p[1] >= fy0 - 0.5 && p[1] <= fy1 + 0.5) {
        inBand++;
        worst = Math.max(worst, p[0]);
      }
      if (p[1] > fy1 + 1) belowMax = Math.max(belowMax, p[0]);
    }
  }
  assert.ok(inBand > 0, '图中区间应有正文绕排');
  assert.ok(worst < fx0 - 2, `绕排正文不应压到图上：最大 X ${worst.toFixed(1)}，图左 ${fx0.toFixed(1)}`);
  assert.ok(belowMax > fx0 + 10, `图底之后正文应恢复满宽：最大 X ${belowMax.toFixed(1)}`);

  // 图题/图例应在图片下方的右侧图框内，而不是跑到正文最上面
  const cap = r.strokes.filter((s) => s.figureCaption && s.page === figPage);
  assert.ok(cap.length > 0, '应有图注笔画');
  let capTop = 1e9;
  let capRight = -1e9;
  let capBottom = -1e9;
  for (const s of cap) {
    for (const p of s.pts) {
      capTop = Math.min(capTop, p[1]);
      capRight = Math.max(capRight, p[0]);
      capBottom = Math.max(capBottom, p[1]);
    }
  }
  assert.ok(capTop > fy1 - 1, `图注应位于图片下方：图底 ${fy1.toFixed(1)}，图注顶 ${capTop.toFixed(1)}`);
  assert.ok(capRight > fx0, `图注应位于右侧图框内：图左 ${fx0.toFixed(1)}，图注最右 ${capRight.toFixed(1)}`);

  // 图注结束后正文要及时恢复满宽，不能把图注下方整片区域继续留空
  let recovered = -1e9;
  for (const s of r.strokes) {
    if (s.figure || s.figureCaption || s.page !== figPage) continue;
    for (const p of s.pts) {
      if (p[1] > capBottom + 1 && p[1] < capBottom + 30) {
        recovered = Math.max(recovered, p[0]);
      }
    }
  }
  assert.ok(
    recovered > fx0 + 10,
    `图注结束后正文应及时恢复满宽：图注底 ${capBottom.toFixed(1)}，后续正文最右 ${recovered.toFixed(1)}`
  );
});
