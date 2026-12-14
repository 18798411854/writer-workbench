'use strict';
/*
  实验器材线稿。

  两件事：
  1. detect(text)  从导入的文档里找出提到的器材（长名称优先，避免「分液漏斗」被当成「漏斗」）。
  2. build(...)    把选中的器材画成简笔线稿，排在文档最后，每件下面写名称。

  图纸坐标统一用 0~100 的方形画布，落笔时按实际格子等比缩放，
  线条会带一点点手绘抖动，和表格线、手写字的质感一致。
*/

const layoutBlocks = require('./layout-blocks');

/* ---------------- 基础几何 ---------------- */

function line(x1, y1, x2, y2) {
  return [[x1, y1], [x2, y2]];
}

function poly(...pts) {
  return pts;
}

function rect(x, y, w, h) {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]];
}

function circle(cx, cy, r, seg) {
  const n = seg || 36;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = (Math.PI * 2 * i) / n;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

function arc(cx, cy, r, a0, a1, seg) {
  const n = seg || 24;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

function ellipse(cx, cy, rx, ry, seg) {
  const n = seg || 36;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = (Math.PI * 2 * i) / n;
    out.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return out;
}

function arcEllipse(cx, cy, rx, ry, a0, a1, seg) {
  const n = seg || 24;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    out.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return out;
}

/* ---------------- 器材图库 ---------------- */

const CATALOG = [
  {
    key: 'beaker',
    name: '烧杯',
    aliases: ['烧杯', 'beaker'],
    paths: [
      poly([22, 18], [20, 72], [22, 82], [78, 82], [80, 72], [80, 18]),
      line(20, 18, 82, 18),
      poly([22, 18], [14, 15], [16, 8], [24, 12]),
      line(22, 56, 78, 56),
      line(62, 34, 78, 34),
      line(64, 44, 78, 44),
      line(66, 54, 78, 54),
      line(66, 64, 78, 64),
    ],
  },
  {
    key: 'test-tube',
    name: '试管',
    aliases: ['试管', 'test tube'],
    paths: [
      poly([42, 12], [42, 72]),
      arc(50, 72, 8, Math.PI, 0, 20),
      poly([58, 72], [58, 12]),
      line(40, 12, 60, 12),
      line(42, 40, 58, 40),
      line(42, 52, 58, 52),
    ],
  },
  {
    key: 'graduated-cylinder',
    name: '量筒',
    aliases: ['量筒', 'graduated cylinder'],
    paths: [
      poly([43, 14], [43, 78]),
      poly([57, 14], [57, 78]),
      line(41, 14, 59, 14),
      poly([43, 78], [30, 86], [70, 86], [57, 78]),
      line(50, 24, 57, 24),
      line(50, 32, 57, 32),
      line(50, 40, 57, 40),
      line(50, 48, 57, 48),
      line(50, 56, 57, 56),
      line(43, 62, 57, 62),
      poly([41, 14], [37, 11], [42, 8]),
    ],
  },
  {
    key: 'erlenmeyer',
    name: '锥形瓶',
    aliases: ['锥形瓶', '三角瓶', 'erlenmeyer flask', 'erlenmeyer'],
    paths: [
      poly([44, 12], [44, 30], [24, 78], [26, 84], [74, 84], [76, 78], [56, 30], [56, 12]),
      line(42, 12, 58, 12),
      line(32, 64, 68, 64),
      line(38, 74, 62, 74),
    ],
  },
  {
    key: 'round-flask',
    name: '圆底烧瓶',
    aliases: ['圆底烧瓶', '烧瓶', 'round-bottom flask', 'round bottom flask'],
    paths: [
      circle(50, 58, 28, 40),
      poly([44, 12], [44, 34]),
      poly([56, 12], [56, 34]),
      line(42, 12, 58, 12),
      line(23, 60, 77, 60),
    ],
  },
  {
    key: 'alcohol-lamp',
    name: '酒精灯',
    aliases: ['酒精灯', 'alcohol lamp'],
    paths: [
      poly([30, 58], [30, 78], [34, 84], [66, 84], [70, 78], [70, 58]),
      line(30, 58, 70, 58),
      poly([36, 58], [36, 50], [64, 50], [64, 58]),
      line(46, 50, 46, 44),
      line(54, 50, 54, 44),
      poly([50, 10], [42, 22], [41, 31], [46, 40], [50, 44], [54, 40], [59, 31], [58, 22], [50, 10]),
      poly([50, 20], [46, 28], [48, 36], [50, 40], [52, 36], [54, 28], [50, 20]),
    ],
  },
  {
    key: 'funnel',
    name: '漏斗',
    aliases: ['漏斗', 'funnel'],
    paths: [
      line(16, 18, 84, 18),
      poly([16, 18], [48, 54]),
      poly([84, 18], [52, 54]),
      poly([48, 54], [48, 84]),
      poly([52, 54], [52, 84]),
      poly([46, 84], [44, 90]),
      poly([54, 84], [56, 90]),
    ],
  },
  {
    key: 'separatory-funnel',
    name: '分液漏斗',
    aliases: ['分液漏斗', 'separatory funnel'],
    paths: [
      poly([45, 12], [45, 26], [30, 40], [26, 50], [34, 68], [50, 76], [66, 68], [74, 50], [70, 40], [55, 26], [55, 12]),
      line(43, 12, 57, 12),
      poly([48, 76], [48, 86]),
      poly([52, 76], [52, 86]),
      line(42, 82, 58, 82),
      circle(50, 82, 3, 12),
      poly([50, 84], [50, 92]),
    ],
  },
  {
    key: 'glass-rod',
    name: '玻璃棒',
    aliases: ['玻璃棒', '搅拌棒', 'glass rod'],
    paths: [
      poly([20, 82], [80, 18]),
      poly([23, 84], [83, 20]),
      line(20, 82, 23, 84),
      line(80, 18, 83, 20),
    ],
  },
  {
    key: 'dropper',
    name: '胶头滴管',
    aliases: ['胶头滴管', '滴管', 'dropper', 'dropping pipette'],
    paths: [
      ellipse(50, 20, 12, 12, 24),
      poly([47, 32], [47, 74]),
      poly([53, 32], [53, 74]),
      poly([47, 74], [50, 82]),
      poly([53, 74], [50, 82]),
      poly([50, 88], [46, 94], [50, 99], [54, 94], [50, 88]),
    ],
  },
  {
    key: 'evaporating-dish',
    name: '蒸发皿',
    aliases: ['蒸发皿', 'evaporating dish'],
    paths: [
      line(16, 46, 84, 46),
      arcEllipse(50, 46, 34, 14, 0, Math.PI, 28),
      poly([16, 46], [10, 42], [13, 39]),
      line(22, 52, 78, 52),
    ],
  },
  {
    key: 'crucible',
    name: '坩埚',
    aliases: ['坩埚', 'crucible'],
    paths: [
      poly([30, 42], [28, 70], [32, 78], [68, 78], [72, 70], [70, 42]),
      line(28, 42, 72, 42),
      line(24, 38, 76, 38),
      poly([50, 38], [50, 30]),
      circle(50, 27, 3, 12),
    ],
  },
  {
    key: 'gas-jar',
    name: '集气瓶',
    aliases: ['集气瓶', 'gas jar'],
    paths: [
      poly([32, 26], [30, 76], [34, 84], [66, 84], [70, 76], [68, 26]),
      line(30, 26, 70, 26),
      line(28, 21, 72, 21),
      line(28, 18, 72, 18),
    ],
  },
  {
    key: 'wide-mouth-bottle',
    name: '广口瓶',
    aliases: ['广口瓶', 'wide-mouth bottle', 'wide mouth bottle'],
    paths: [
      poly([32, 24], [30, 76], [34, 84], [66, 84], [70, 76], [68, 24]),
      line(30, 24, 70, 24),
      poly([40, 24], [40, 17]),
      poly([60, 24], [60, 17]),
      line(38, 17, 62, 17),
      line(38, 14, 62, 14),
    ],
  },
  {
    key: 'water-trough',
    name: '水槽',
    aliases: ['水槽', 'water trough'],
    paths: [
      rect(14, 44, 72, 40),
      line(18, 58, 82, 58),
      line(18, 64, 82, 64),
    ],
  },
  {
    key: 'iron-stand',
    name: '铁架台',
    aliases: ['铁架台', '铁架', 'iron stand', 'retort stand'],
    paths: [
      rect(14, 84, 42, 6),
      line(35, 84, 35, 14),
      line(35, 44, 62, 44),
      poly([62, 40], [68, 40], [68, 48], [62, 48], [62, 40]),
      line(35, 64, 48, 64),
      ellipse(60, 64, 12, 4, 24),
    ],
  },
  {
    key: 'thermometer',
    name: '温度计',
    aliases: ['温度计', 'thermometer'],
    paths: [
      circle(50, 84, 6, 20),
      poly([46, 78], [46, 12]),
      poly([54, 78], [54, 12]),
      line(44, 12, 56, 12),
      line(50, 84, 50, 52),
      line(50, 28, 55, 28),
      line(50, 34, 55, 34),
      line(50, 40, 55, 40),
      line(50, 46, 55, 46),
      line(50, 58, 55, 58),
      line(50, 64, 55, 64),
      line(50, 70, 55, 70),
    ],
  },
  {
    key: 'balance',
    name: '托盘天平',
    aliases: ['托盘天平', '天平', 'balance scale', 'balance'],
    paths: [
      poly([22, 86], [78, 86], [72, 92], [28, 92], [22, 86]),
      line(50, 86, 50, 48),
      line(18, 40, 82, 40),
      poly([46, 48], [54, 48], [50, 39], [46, 48]),
      line(24, 40, 18, 54),
      line(24, 40, 30, 54),
      arcEllipse(24, 57, 10, 4, 0, Math.PI, 20),
      line(76, 40, 70, 54),
      line(76, 40, 82, 54),
      arcEllipse(76, 57, 10, 4, 0, Math.PI, 20),
      line(50, 48, 50, 58),
    ],
  },
  {
    key: 'microscope',
    name: '显微镜',
    aliases: ['显微镜', 'microscope'],
    paths: [
      poly([20, 88], [80, 88], [74, 82], [26, 82], [20, 88]),
      poly([68, 82], [67, 56], [61, 40], [56, 30]),
      poly([62, 82], [61, 56], [55, 40], [50, 30]),
      poly([56, 30], [44, 12]),
      poly([50, 30], [38, 12]),
      line(36, 10, 42, 6),
      line(38, 12, 44, 8),
      line(32, 62, 68, 62),
      line(34, 62, 34, 56),
      line(66, 62, 66, 56),
      poly([48, 44], [48, 54], [44, 54], [44, 44]),
      circle(68, 72, 5, 16),
    ],
  },
  {
    key: 'gas-washing-bottle',
    name: '洗气瓶',
    aliases: ['洗气瓶', 'gas washing bottle', 'washing bottle'],
    paths: [
      poly([30, 30], [30, 78], [34, 86], [66, 86], [70, 78], [70, 30]),
      line(30, 30, 70, 30),
      poly([42, 8], [42, 70]),
      poly([58, 8], [58, 40]),
      poly([30, 30], [26, 26], [26, 20]),
      poly([70, 30], [74, 26], [74, 20]),
      line(32, 58, 68, 58),
      circle(45, 64, 2, 10),
      circle(48, 70, 1.5, 10),
    ],
  },
  {
    key: 'tripod',
    name: '三脚架',
    aliases: ['三脚架', 'tripod'],
    paths: [
      ellipse(50, 30, 22, 6, 24),
      poly([32, 33], [22, 86]),
      poly([68, 33], [78, 86]),
      poly([50, 36], [50, 86]),
    ],
  },
  {
    key: 'wire-gauze',
    name: '石棉网',
    aliases: ['石棉网', '石棉铁丝网', 'wire gauze', 'gauze'],
    paths: [
      rect(18, 44, 64, 32),
      line(30, 44, 30, 76),
      line(42, 44, 42, 76),
      line(54, 44, 54, 76),
      line(66, 44, 66, 76),
      line(18, 55, 82, 55),
      line(18, 65, 82, 65),
      circle(50, 60, 8, 20),
    ],
  },
  {
    key: 'spoon',
    name: '药匙',
    aliases: ['药匙', 'spoon'],
    paths: [
      line(20, 18, 58, 60),
      ellipse(64, 68, 12, 7, 24),
      line(58, 60, 59, 63),
    ],
  },
  {
    key: 'combustion-spoon',
    name: '燃烧匙',
    aliases: ['燃烧匙', 'combustion spoon'],
    paths: [
      line(20, 16, 54, 58),
      arcEllipse(60, 66, 11, 6, 0, Math.PI, 16),
      line(49, 66, 71, 66),
      line(54, 58, 56, 62),
    ],
  },
  {
    key: 'tweezers',
    name: '镊子',
    aliases: ['镊子', 'tweezers'],
    paths: [
      poly([50, 12], [34, 70], [38, 86]),
      poly([50, 12], [66, 70], [62, 86]),
      line(42, 50, 58, 50),
      circle(50, 12, 3, 12),
    ],
  },
  {
    key: 'mortar',
    name: '研钵',
    aliases: ['研钵', 'mortar and pestle', 'mortar'],
    paths: [
      poly([24, 52], [28, 70], [36, 80], [64, 80], [72, 70], [76, 52]),
      line(22, 52, 78, 52),
      poly([70, 18], [54, 48]),
      circle(52, 50, 4, 12),
    ],
  },
  {
    key: 'volumetric-flask',
    name: '容量瓶',
    aliases: ['容量瓶', 'volumetric flask'],
    paths: [
      poly([50, 34], [38, 42], [28, 54], [26, 68], [34, 82], [66, 82], [74, 68], [72, 54], [62, 42], [50, 34]),
      poly([45, 34], [45, 14]),
      poly([55, 34], [55, 14]),
      line(43, 14, 57, 14),
      line(44, 8, 56, 8),
      line(46, 8, 46, 14),
      line(54, 8, 54, 14),
      line(45, 24, 52, 24),
    ],
  },
  {
    key: 'condenser',
    name: '冷凝管',
    aliases: ['冷凝管', 'condenser', 'liebig condenser'],
    paths: [
      poly([30, 20], [30, 80], [34, 86], [42, 86], [46, 80], [46, 20], [42, 14], [34, 14], [30, 20]),
      poly([38, 10], [38, 90]),
      poly([46, 28], [62, 18]),
      poly([46, 72], [62, 82]),
    ],
  },
  {
    key: 'test-tube-clamp',
    name: '试管夹',
    aliases: ['试管夹', 'test tube clamp', 'test tube holder'],
    paths: [
      poly([46, 20], [46, 68]),
      arc(50, 68, 4, Math.PI, 0, 12),
      poly([54, 68], [54, 20]),
      line(44, 20, 56, 20),
      poly([18, 38], [40, 46]),
      poly([18, 46], [40, 54]),
      circle(41, 50, 3, 12),
      line(44, 50, 46, 50),
    ],
  },
  {
    key: 'long-neck-funnel',
    name: '长颈漏斗',
    aliases: ['长颈漏斗', 'long-neck funnel', 'long neck funnel'],
    paths: [
      line(18, 14, 82, 14),
      poly([18, 14], [48, 46]),
      poly([82, 14], [52, 46]),
      poly([48, 46], [48, 90]),
      poly([52, 46], [52, 90]),
    ],
  },
  {
    key: 'delivery-tube',
    name: '导管',
    aliases: ['导管', 'delivery tube', 'glass tube'],
    paths: [
      poly([18, 16], [18, 52], [21, 60], [27, 68], [35, 75], [45, 80], [55, 82], [82, 82]),
      poly([24, 16], [24, 50], [26, 56], [31, 63], [38, 70], [47, 75], [56, 77], [82, 77]),
      line(18, 16, 24, 16),
      line(82, 77, 82, 82),
    ],
  },
  {
    key: 'rubber-stopper',
    name: '橡皮塞',
    aliases: ['橡皮塞', '橡胶塞', 'rubber stopper', 'rubber bung', 'stopper'],
    paths: [
      poly([30, 34], [70, 34], [62, 78], [38, 78], [30, 34]),
      line(28, 40, 72, 40),
      line(33, 52, 67, 52),
      line(36, 64, 64, 64),
      ellipse(50, 38, 4, 2, 12),
      line(50, 40, 50, 56),
    ],
  },
  {
    key: 'spring-clamp',
    name: '弹簧夹',
    aliases: ['弹簧夹', '止水夹', 'pinch clamp', 'spring clamp', 'stopcock clamp'],
    paths: [
      line(6, 46, 94, 46),
      line(6, 52, 94, 52),
      poly([38, 34], [38, 68]),
      poly([42, 34], [42, 68]),
      poly([58, 34], [58, 68]),
      poly([62, 34], [62, 68]),
      circle(50, 72, 5, 16),
      poly([42, 68], [47, 70]),
      poly([58, 68], [53, 70]),
      poly([50, 77], [50, 88]),
    ],
  },
  {
    key: 'flat-flask',
    name: '平底烧瓶',
    aliases: ['平底烧瓶', 'flat-bottom flask', 'flat bottom flask'],
    paths: [
      poly([30, 40], [30, 78], [34, 84], [66, 84], [70, 78], [70, 40], [58, 30], [58, 12], [42, 12], [42, 30], [30, 40]),
      line(40, 12, 60, 12),
      line(32, 60, 68, 60),
    ],
  },
  {
    key: 'narrow-mouth-bottle',
    name: '细口瓶',
    aliases: ['细口瓶', 'narrow-mouth bottle', 'narrow mouth bottle', 'reagent bottle'],
    paths: [
      poly([30, 40], [30, 78], [34, 84], [66, 84], [70, 78], [70, 40], [56, 40], [56, 20], [44, 20], [44, 40], [30, 40]),
      line(42, 20, 58, 20),
      poly([44, 14], [44, 20]),
      poly([56, 14], [56, 20]),
      line(42, 14, 58, 14),
      line(32, 62, 68, 62),
    ],
  },
  {
    key: 'test-tube-rack',
    name: '试管架',
    aliases: ['试管架', 'test tube rack'],
    paths: [
      poly([18, 82], [18, 88], [82, 88], [82, 82]),
      line(22, 82, 22, 40),
      line(78, 82, 78, 40),
      line(22, 40, 78, 40),
      line(22, 60, 78, 60),
      ellipse(34, 40, 5, 2, 12),
      ellipse(50, 40, 5, 2, 12),
      ellipse(66, 40, 5, 2, 12),
      poly([30, 34], [30, 78]),
      poly([38, 34], [38, 78]),
      poly([46, 34], [46, 78]),
      poly([54, 34], [54, 78]),
      poly([62, 34], [62, 78]),
      poly([70, 34], [70, 78]),
    ],
  },
];

// 预计算每件器材的包围盒，绘制时按实际大小等比放大，细长的试管也能画大一些
for (const item of CATALOG) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const path of item.paths) {
    for (const [x, y] of path) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  item.bounds = { minX, minY, maxX, maxY };
  item.aliases = item.aliases.map((a) => a.toLowerCase());
}

const BY_KEY = new Map(CATALOG.map((item) => [item.key, item]));

function has(key) {
  return BY_KEY.has(String(key || ''));
}

function nameOf(key) {
  const item = BY_KEY.get(String(key || ''));
  return item ? item.name : '';
}

/* ---------------- 从文字里识别器材 ---------------- */

/*
  长名称优先占位：
  「分液漏斗」先把四个字占住，「漏斗」就不会重复识别；
  「试管夹」同理不会被当成「试管」。
*/
function detect(text) {
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  if (!src.trim()) return [];
  const lower = src.toLowerCase();
  const claimed = new Uint8Array(lower.length);
  const pairs = [];
  for (const item of CATALOG) {
    for (const alias of item.aliases) {
      if (alias) pairs.push({ item, alias });
    }
  }
  pairs.sort((a, b) => b.alias.length - a.alias.length);

  const hits = new Map();
  for (const { item, alias } of pairs) {
    let from = 0;
    for (;;) {
      const idx = lower.indexOf(alias, from);
      if (idx < 0) break;
      let free = true;
      for (let i = idx; i < idx + alias.length; i++) {
        if (claimed[i]) { free = false; break; }
      }
      if (free) {
        for (let i = idx; i < idx + alias.length; i++) claimed[i] = 1;
        let hit = hits.get(item.key);
        if (!hit) {
          hit = { key: item.key, name: item.name, count: 0, first: idx };
          hits.set(item.key, hit);
        }
        hit.count++;
        if (idx < hit.first) hit.first = idx;
      }
      from = idx + alias.length;
    }
  }

  return Array.from(hits.values())
    .sort((a, b) => a.first - b.first)
    .map(({ key, name, count }) => ({ key, name, count }));
}

/* ---------------- 把器材画到纸上 ---------------- */

function mergeMissing(dst, src) {
  if (!src) return;
  for (const [ch, n] of src) dst.set(ch, (dst.get(ch) || 0) + n);
}

// 沿折线弧长等距取点，长直线也会被切成足够密的采样点
function resamplePath(pts, step) {
  const n = pts.length;
  if (n < 2) return pts.map((p) => [p[0], p[1]]);
  const cum = new Array(n);
  cum[0] = 0;
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  const total = cum[n - 1];
  if (!(total > 1e-9)) return pts.map((p) => [p[0], p[1]]);
  const count = Math.max(2, Math.min(240, Math.ceil(total / step) + 1));
  const out = [];
  let seg = 0;
  for (let i = 0; i < count; i++) {
    const d = (total * i) / (count - 1);
    while (seg < n - 2 && cum[seg + 1] < d) seg++;
    const span = cum[seg + 1] - cum[seg] || 1;
    const t = Math.min(1, Math.max(0, (d - cum[seg]) / span));
    out.push([
      pts[seg][0] + (pts[seg + 1][0] - pts[seg][0]) * t,
      pts[seg][1] + (pts[seg + 1][1] - pts[seg][1]) * t,
    ]);
  }
  return out;
}

/*
  手绘线条：重采样后沿法线方向叠加两个频率的正弦摆动——
  低频让整条线略弯，高频像手腕轻抖；起收笔处摆幅收小，
  两端再顺着切线多走一点（出锋），转角就不会像尺子画的那样严丝合缝。
*/
function handStroke(pts, rng, amp, over) {
  let totalLen = 0;
  for (let i = 1; i < pts.length; i++) {
    totalLen += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  // 短线条采样更密，长线条适当放宽，避免高频波动被采样成锯齿
  const step = Math.max(0.6, Math.min(1.4, totalLen / 18));
  const line = resamplePath(pts, step);
  const n = line.length;
  if (n < 2) return line;
  // 波动波长与线条长度挂钩：短线只有一两个缓弯，长线才有多次手抖
  const phase = [rng.range(0, Math.PI * 2), rng.range(0, Math.PI * 2)];
  const lowCycles = Math.max(0.8, Math.min(6, totalLen / rng.range(18, 28)));
  const highCycles = Math.max(1, Math.min(12, totalLen / rng.range(6.5, 9.5)));
  const ampEff = Math.min(amp, Math.max(0.1, totalLen * 0.016));
  const wave = (t) => ampEff * (
    0.72 * Math.sin(lowCycles * Math.PI * 2 * t + phase[0])
    + 0.28 * Math.sin(highCycles * Math.PI * 2 * t + phase[1])
  );

  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const p0 = line[Math.max(0, i - 1)];
    const p1 = line[Math.min(n - 1, i + 1)];
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy) || 1;
    const taper = Math.min(1, Math.min(i, n - 1 - i) / 3.5);
    const off = wave(t) * (0.3 + 0.7 * taper);
    out.push([line[i][0] - (dy / len) * off, line[i][1] + (dx / len) * off]);
  }

  if (over > 0) {
    const ext = Math.min(over, totalLen * 0.03);
    const sx = line[0][0] - line[1][0];
    const sy = line[0][1] - line[1][1];
    const sl = Math.hypot(sx, sy) || 1;
    const ex = line[n - 1][0] - line[n - 2][0];
    const ey = line[n - 1][1] - line[n - 2][1];
    const el = Math.hypot(ex, ey) || 1;
    out.unshift([line[0][0] + (sx / sl) * ext, line[0][1] + (sy / sl) * ext]);
    out.push([line[n - 1][0] + (ex / el) * ext, line[n - 1][1] + (ey / el) * ext]);
  }
  return out;
}

/*
  左文右图：估算右侧器材栏的尺寸。
  栏宽约为版心的 42%，栏内通常 2 列；器材多时把图标压小一些，避免多占页。
*/
function sideMetrics(st, bodyW, bodyH, count) {
  const n = Math.max(1, Number(count) || 0);
  if (bodyW < 140 || bodyH < 90) return null;
  const colW = Math.max(52, Math.min(92, Math.round(bodyW * 0.42)));
  const cols = colW >= 118 ? 3 : 2;
  const gapX = 5;
  const gapY = 4.5;
  const cellW = (colW - gapX * (cols - 1)) / cols;
  const iconMax = Math.min(n <= 8 ? 34 : 26, Math.max(14, cellW * 0.9));
  const capSize = Math.max(2.2, Math.min(2.9, (st.size || 6) * 0.5));
  const capH = capSize * 1.5 + 1;
  const rowH = iconMax + capH + gapY;
  const titleSize = Math.max(3.6, Math.min(7, (st.size || 6) * 1.1));
  const titleH = titleSize * 2.6 + 5;
  const firstRows = Math.max(1, Math.floor((bodyH - titleH) / rowH));
  const otherRows = Math.max(1, Math.floor(bodyH / rowH));
  const rows = Math.ceil(n / cols);
  let pages = 1;
  const rest = rows - firstRows;
  if (rest > 0) pages += Math.ceil(rest / otherRows);
  return {
    colW, cols, gapX, gapY, cellW, iconMax, capSize, capH, rowH, titleSize, titleH, pages,
  };
}

/*
  cursor: {page, y} 表示接着文档最后一行往下排。
  frame: 左文右图时传 {mode:'side', page, w, gap, cols, iconMax, ...}，
         器材从指定页的右侧栏顶部开始，后续页继续排在右栏。
  返回 {strokes, missing, warnings, end, count}。
*/
function build(hw, keys, fonts, st, opt, cursor, frame) {
  const list = [];
  const seen = new Set();
  for (const raw of Array.isArray(keys) ? keys : []) {
    const key = String(raw || '');
    if (!BY_KEY.has(key) || seen.has(key)) continue;
    seen.add(key);
    list.push(BY_KEY.get(key));
    if (list.length >= 60) break;
  }
  if (!list.length) {
    return { strokes: [], missing: new Map(), warnings: [], end: cursor || { page: 0, y: 0 }, count: 0 };
  }

  const strokes = [];
  const missing = new Map();
  const warnings = [];
  const seedBase = opt.seed === undefined || opt.seed === null || opt.seed === ''
    ? 'equipment'
    : String(opt.seed);
  const side = !!(frame && frame.mode === 'side');
  const sideGap = side ? Math.max(3, Number(frame.gap) || 6) : 0;
  // 正文写完后，器材续页恢复整幅宽度，避免左半边一直空着
  const fullFrom = side && Number.isFinite(Number(frame.fullFromPage))
    ? Math.max(0, Number(frame.fullFromPage))
    : Infinity;
  // 版心几何：普通模式取整页版心；左文右图取右侧器材栏
  const geomAt = (pg) => {
    const g0 = layoutBlocks.pageGeom(opt, pg);
    if (!side) return g0;
    if (pg >= fullFrom) {
      return { left: g0.left, top: g0.top, w: g0.w + (Number(frame.w) || 60) + sideGap, h: g0.h };
    }
    const textW = opt.width > 0 ? Math.min(opt.width, g0.w) : g0.w;
    return {
      left: g0.left + textW + sideGap,
      top: g0.top,
      w: Math.max(30, Number(frame.w) || 60),
      h: g0.h,
    };
  };

  const feed = Math.max(300, Math.min(7000, (st.speed || 2000) * 0.8));
  const titleSize = side && frame.titleSize
    ? Number(frame.titleSize)
    : Math.max(3.6, Math.min(8, st.size * 1.25));
  const fullCapSize = Math.max(2.4, Math.min(3.4, st.size * 0.62));
  const capSize = side && frame.capSize ? Number(frame.capSize) : fullCapSize;
  const titleStyle = layoutBlocks.boxStyle({ ...st, size: titleSize, lineSpacing: 1.2 });
  const capStyle = layoutBlocks.boxStyle({ ...st, size: capSize, lineSpacing: 1.15, lineRightLoose: 0.05 });
  const fullCapStyle = layoutBlocks.boxStyle({ ...st, size: fullCapSize, lineSpacing: 1.15, lineRightLoose: 0.05 });

  let page;
  let g;
  let y;
  if (side) {
    page = Math.max(0, Math.floor(Number(frame.page) || 0));
    g = geomAt(page);
    y = g.top;
  } else {
    page = cursor && Number.isFinite(cursor.page) ? Math.max(0, cursor.page | 0) : 0;
    g = geomAt(page);
    y = cursor && Number.isFinite(cursor.y) ? Math.max(g.top, cursor.y) : g.top;
    // 与正文之间留一点空，读起来像单独的一节
    y += Math.max(1.5, st.size * 0.6);
    // 文档正好写到页底时，从新的一页开始画，避免标题压边
    if (y > g.top + g.h - Math.max(8, st.size * 1.6)) {
      page++;
      g = geomAt(page);
      y = g.top;
    }
  }

  const gridOf = (geom, full) => {
    if (side && !full) {
      const cols = Math.max(1, Math.min(3, Math.round(Number(frame.cols) || 2)));
      const gapX = Number(frame.gapX) || 5;
      const gapY = Number(frame.gapY) || 4.5;
      const cellW = (geom.w - gapX * (cols - 1)) / cols;
      const capH = Number(frame.capH) || (capSize * 1.5 + 1);
      const iconCap = Number(frame.iconMax) || 28;
      const iconH = Math.max(12, Math.min(iconCap, geom.h - capH - gapY - 4));
      return { cols, gapX, gapY, cellW, capH, iconH, rowH: iconH + capH + gapY };
    }
    const cols = geom.w >= 150 ? 3 : geom.w >= 100 ? 2 : 1;
    const gapX = 6;
    const gapY = 6;
    const cellW = (geom.w - gapX * (cols - 1)) / cols;
    const capH = fullCapSize * 1.5 + 1;
    const iconH = Math.max(16, Math.min(42, geom.h - capH - gapY - 6));
    return { cols, gapX, gapY, cellW, capH, iconH, rowH: iconH + capH + gapY };
  };

  // 标题
  const title = `实验器材（${list.length} 件）`;
  let titleBox = layoutBlocks.composeBox(
    hw, title, fonts, { ...st, size: titleSize }, opt, g.w, titleSize * 2.6,
    seedBase + '|eqtitle', titleStyle
  );
  mergeMissing(missing, titleBox.missing);
  const isFull = (pg) => side && pg >= fullFrom;
  let grid = gridOf(g, isFull(page));
  if (y + titleBox.box.maxY + 4 + grid.rowH > g.top + g.h) {
    page++;
    g = geomAt(page);
    y = g.top;
    grid = gridOf(g, isFull(page));
    titleBox = layoutBlocks.composeBox(
      hw, title, fonts, { ...st, size: titleSize }, opt, g.w, titleSize * 2.6,
      seedBase + '|eqtitle|' + page, titleStyle
    );
    mergeMissing(missing, titleBox.missing);
  }

  const titleW = titleBox.box ? titleBox.box.maxX : 0;
  const titleX = g.left + Math.max(0, (g.w - titleW) / 2);
  for (const s of titleBox.strokes) {
    s.pts = s.pts.map(([x, yy]) => [x + titleX, yy + y]);
    s.page = page;
    s.charId = -1;
    s.lineId = -1;
    strokes.push(s);
  }
  y += (titleBox.box ? titleBox.box.maxY : titleSize) + 1.2;

  // 标题下的手绘横线
  const ruleRng = new hw.Rng(seedBase + '|eqrule|' + page);
  strokes.push({
    pts: handStroke([[g.left, y], [g.left + g.w, y]], ruleRng, 0.16, 0.5),
    feed,
    z: opt.penDown,
    page,
    charId: -1,
    lineId: -1,
  });
  y += 2;

  // 逐个摆放：一行放不下就换行，一页放不下就换页
  let idx = 0;
  let guard = 0;
  while (idx < list.length && guard++ < 200) {
    g = geomAt(page);
    grid = gridOf(g, isFull(page));
    if (y + grid.rowH > g.top + g.h + 0.001) {
      page++;
      g = geomAt(page);
      y = g.top;
      grid = gridOf(g, isFull(page));
    }
    // 纸张本身太矮：再压一次图标高度，仍放不下就停止，避免死循环
    if (y <= g.top + 0.001 && grid.rowH > g.h) {
      grid.iconH = Math.max(6, g.h - grid.capH - grid.gapY - 1);
      grid.rowH = grid.iconH + grid.capH + grid.gapY;
      if (grid.rowH > g.h) {
        warnings.push('纸张太小，器材图放不下');
        break;
      }
    }
    const row = list.slice(idx, idx + grid.cols);
    const fullPage = isFull(page);
    const rowCapSize = fullPage ? fullCapSize : capSize;
    const rowCapStyle = fullPage ? fullCapStyle : capStyle;
    for (let c = 0; c < row.length; c++) {
      const item = row[c];
      const cellX = g.left + c * (grid.cellW + grid.gapX);
      const rowY = y;
      const cx = cellX + grid.cellW / 2;
      const cy = rowY + grid.iconH / 2;
      const b = item.bounds;
      const bw = Math.max(1, b.maxX - b.minX);
      const bh = Math.max(1, b.maxY - b.minY);
      const scale = Math.min((grid.cellW - 8) / bw, (grid.iconH - 4) / bh);
      const midX = (b.minX + b.maxX) / 2;
      const midY = (b.minY + b.maxY) / 2;
      const rng = new hw.Rng(seedBase + '|eq|' + item.key + '|' + page);
      // 每件器材整体轻微歪一点，横平竖直不再像尺子
      const ang = rng.range(-1, 1) * Math.PI / 180;
      const cs = Math.cos(ang);
      const sn = Math.sin(ang);
      const kx = 1 + rng.gauss() * 0.012;
      const ky = 1 + rng.gauss() * 0.012;
      const shear = rng.gauss() * 0.006;
      const wobble = Math.max(0.16, Math.min(0.32, 0.09 + grid.iconH * 0.007));
      const overshoot = Math.max(0.22, Math.min(0.45, grid.iconH * 0.01));

      for (const path of item.paths) {
        const closed = Math.hypot(
          path[0][0] - path[path.length - 1][0],
          path[0][1] - path[path.length - 1][1]
        ) < 0.01;
        const mapped = path.map(([x, yy]) => {
          let ux = (x - midX) * kx;
          let uy = (yy - midY) * ky;
          ux += shear * uy;
          return [cx + (ux * cs - uy * sn) * scale, cy + (ux * sn + uy * cs) * scale];
        });
        const pts = handStroke(mapped, rng, wobble, closed ? 0 : overshoot).map(([px, py]) => [
          Math.min(Math.max(px, g.left + 0.3), g.left + g.w - 0.3),
          Math.min(Math.max(py, g.top + 0.3), g.top + g.h - 0.3),
        ]);
        strokes.push({ pts, feed, z: opt.penDown, page, charId: -1, lineId: -1 });
      }

      const capText = `${idx + c + 1}. ${item.name}`;
      const capBox = layoutBlocks.composeBox(
        hw, capText, fonts, { ...st, size: rowCapSize }, opt,
        Math.max(10, grid.cellW - 4), grid.capH,
        seedBase + '|eqcap|' + item.key, rowCapStyle
      );
      mergeMissing(missing, capBox.missing);
      const capW = capBox.box ? capBox.box.maxX : 0;
      const capX = cellX + Math.max(0, (grid.cellW - capW) / 2);
      const capY = rowY + grid.iconH + 0.6;
      for (const s of capBox.strokes) {
        s.pts = s.pts.map(([x, yy]) => [x + capX, yy + capY]);
        s.page = page;
        s.charId = -1;
        s.lineId = -1;
        strokes.push(s);
      }
    }
    idx += row.length;
    y += grid.rowH;
  }

  if (idx < list.length) warnings.push('器材图太多，部分未排下');
  return {
    strokes,
    missing,
    warnings,
    end: { page, y },
    count: Math.min(idx, list.length),
  };
}

module.exports = {
  CATALOG,
  detect,
  build,
  sideMetrics,
  has,
  nameOf,
};
