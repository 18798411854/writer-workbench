'use strict';
/*
  lineart.js —— PNG 线稿转笔画路径（零依赖）

  流程：PNG 解码 → 灰度 → 二值化(190) → Zhang-Suen 细化 → 8 邻域追踪 → RDP(0.75) 简化。
  只面向线条图（仪器示意图、刻度、编号等）；照片这类连续色调的图片不承诺效果。
  输出的坐标归一化到 0..1（相对图片宽高），由排版层按纸张尺寸映射成毫米。
*/

const zlib = require('zlib');
const crypto = require('crypto');

const MAX_SIDE = 900;      // 长边超过这个值就按整数倍降采样
const THRESHOLD = 190;     // 灰度低于该值算墨线
const RDP_EPS = 0.75;      // 简化容差（处理后的像素）
const CACHE_LIMIT = 8;     // 最多缓存多少张线稿的追踪结果

const cache = new Map();

function bad(msg) {
  throw new Error(msg);
}

/*
  解码 PNG：支持颜色类型 0（灰度）/ 2（RGB）/ 6（RGBA），8 位、非隔行。
  返回 { w, h, gray }，gray 为每像素 0..255。
*/
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) bad('线稿图片不是有效的 PNG（文件为空或损坏）');
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) bad('线稿图片不是 PNG 格式；目前只支持 PNG 线稿');

  let p = 8;
  let w = 0;
  let h = 0;
  let bit = 0;
  let color = 0;
  let interlace = 0;
  const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      if (data.length < 13) bad('PNG 头信息不完整');
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bit = data[8];
      color = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  if (!w || !h) bad('PNG 缺少尺寸信息');
  if (bit !== 8 || interlace !== 0 || (color !== 0 && color !== 2 && color !== 6)) {
    bad(`不支持的 PNG 格式（颜色类型 ${color}、位深 ${bit}${interlace ? '、隔行扫描' : ''}）；`
      + '请另存为 8 位 RGB/RGBA 的非隔行 PNG 线稿');
  }
  if (!idat.length) bad('PNG 里没有图像数据');

  const bpp = color === 2 ? 3 : color === 6 ? 4 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  if (raw.length < (stride + 1) * h) bad('PNG 图像数据不完整');

  const gray = new Uint8Array(w * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const base = y * (stride + 1);
    const ft = raw[base];
    const line = Buffer.from(raw.subarray(base + 1, base + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      line[x] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const o = x * bpp;
      if (bpp === 1) {
        gray[y * w + x] = line[o];
      } else if (bpp === 3) {
        gray[y * w + x] = Math.round((line[o] + line[o + 1] + line[o + 2]) / 3);
      } else {
        // 透明背景按白纸合成，避免整块透明区域被当成墨线
        const al = line[o + 3];
        const r = (line[o] * al + 255 * (255 - al)) / 255;
        const g = (line[o + 1] * al + 255 * (255 - al)) / 255;
        const b = (line[o + 2] * al + 255 * (255 - al)) / 255;
        gray[y * w + x] = Math.round((r + g + b) / 3);
      }
    }
    prev = line;
  }
  return { w, h, gray };
}

function downsample(img, factor) {
  if (factor <= 1) return img;
  const w = Math.floor(img.w / factor);
  const h = Math.floor(img.h / factor);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let dy = 0; dy < factor; dy++) {
        for (let dx = 0; dx < factor; dx++) sum += img.gray[(y * factor + dy) * img.w + x * factor + dx];
      }
      out[y * w + x] = Math.round(sum / (factor * factor));
    }
  }
  return { w, h, gray: out };
}

function binarize(img, threshold) {
  const b = new Uint8Array(img.w * img.h);
  for (let i = 0; i < b.length; i++) b[i] = img.gray[i] < threshold ? 1 : 0;
  return b;
}

/* Zhang-Suen 细化：把粗线收成单像素中心线 */
function thin(bin, w, h) {
  const g = Uint8Array.from(bin);
  const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : g[y * w + x];
  let changed = true;
  let pass = 0;
  while (changed && pass < 200) {
    changed = false;
    pass++;
    for (let step = 0; step < 2; step++) {
      const marks = [];
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          if (!g[y * w + x]) continue;
          const p2 = at(x, y - 1);
          const p3 = at(x + 1, y - 1);
          const p4 = at(x + 1, y);
          const p5 = at(x + 1, y + 1);
          const p6 = at(x, y + 1);
          const p7 = at(x - 1, y + 1);
          const p8 = at(x - 1, y);
          const p9 = at(x - 1, y - 1);
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let A = 0;
          for (let i = 0; i < 8; i++) if (seq[i] === 0 && seq[i + 1] === 1) A++;
          if (A !== 1) continue;
          if (step === 0) {
            if (p2 * p4 * p6 || p4 * p6 * p8) continue;
          } else if (p2 * p4 * p8 || p2 * p6 * p8) continue;
          marks.push(y * w + x);
        }
      }
      if (marks.length) {
        changed = true;
        for (const i of marks) g[i] = 0;
      }
    }
  }
  return g;
}

/* 8 邻域追踪：从端点/分叉点出发沿骨架走，再补上闭合环 */
function trace(g, w, h) {
  const idx = (x, y) => y * w + x;
  const px = new Set();
  for (let i = 0; i < g.length; i++) if (g[i]) px.add(i);
  if (!px.size) return [];

  const nbrs = (x, y) => {
    const out = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = idx(nx, ny);
        if (px.has(j)) out.push([nx, ny]);
      }
    }
    return out;
  };

  const deg = new Map();
  for (const i of px) {
    const x = i % w;
    const y = (i - x) / w;
    deg.set(i, nbrs(x, y).length);
  }

  const used = new Set();
  const paths = [];
  const key = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);
  function walk(sx, sy, nx, ny) {
    const pts = [[sx, sy]];
    used.add(key(idx(sx, sy), idx(nx, ny)));
    while (true) {
      pts.push([nx, ny]);
      const d = deg.get(idx(nx, ny));
      if (d !== 2) break;
      const ns = nbrs(nx, ny).filter(([ax, ay]) => !used.has(key(idx(nx, ny), idx(ax, ay))));
      if (!ns.length) break;
      const [ax, ay] = ns[0];
      used.add(key(idx(nx, ny), idx(ax, ay)));
      nx = ax;
      ny = ay;
    }
    if (pts.length > 2) paths.push(pts);
  }

  for (const i of px) {
    if (deg.get(i) === 2) continue;
    const x = i % w;
    const y = (i - x) / w;
    for (const [nx, ny] of nbrs(x, y)) {
      if (!used.has(key(i, idx(nx, ny)))) walk(x, y, nx, ny);
    }
  }
  for (const i of px) {
    if (deg.get(i) !== 2) continue;
    const x = i % w;
    const y = (i - x) / w;
    for (const [nx, ny] of nbrs(x, y)) {
      if (!used.has(key(i, idx(nx, ny)))) walk(x, y, nx, ny);
    }
  }
  return paths;
}

/* Ramer-Douglas-Peucker 折线简化 */
function rdp(points, eps) {
  if (points.length < 3) return points;
  const [x1, y1] = points[0];
  const [x2, y2] = points[points.length - 1];
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1e-9;
  let maxD = -1;
  let at = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i];
    const d = Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / len;
    if (d > maxD) {
      maxD = d;
      at = i;
    }
  }
  if (maxD <= eps) return [points[0], points[points.length - 1]];
  const left = rdp(points.slice(0, at + 1), eps);
  const right = rdp(points.slice(at), eps);
  return left.slice(0, -1).concat(right);
}

function normOpts(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    threshold: Math.max(1, Math.min(255, num(o.threshold, THRESHOLD))),
    simplify: Math.max(0, num(o.simplify, RDP_EPS)),
    maxSide: Math.max(64, num(o.maxSide, MAX_SIDE)),
  };
}

function traceOnce(buffer, params) {
  const img = decodePng(buffer);
  // 以宽度定降采样倍数（1300 宽的线稿 → 2 倍）；纵向允许到上限的 2 倍，
  // 特别狭长的竖图再加大倍数，避免细化耗时失控
  const factor = Math.max(
    1,
    Math.ceil(img.w / params.maxSide),
    Math.ceil(img.h / (params.maxSide * 2))
  );
  const small = downsample(img, factor);
  const bin = binarize(small, params.threshold);
  const skel = thin(bin, small.w, small.h);
  const raw = trace(skel, small.w, small.h);
  const paths = [];
  for (const p of raw) {
    const s = rdp(p, params.simplify);
    if (s.length > 1) {
      paths.push(s.map(([x, y]) => [
        Math.round((x / small.w) * 1e5) / 1e5,
        Math.round((y / small.h) * 1e5) / 1e5,
      ]));
    }
  }
  return { w: img.w, h: img.h, paths };
}

/*
  tracePng(buffer, opts) → { w, h, paths: [[[x,y], ...], ...] }
  opts 可覆盖 threshold / simplify / maxSide；坐标已归一化到 0..1。
  结果按 sha1(buffer)+参数 缓存，避免预览反复追踪同一张图。
*/
function tracePng(buffer, opts) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  const params = normOpts(opts);
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  const key = `${hash}|${params.threshold}|${params.simplify}|${params.maxSide}`;
  const hit = cache.get(key);
  if (hit) {
    // 命中后移到队尾，保持 LRU 顺序
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const result = traceOnce(buffer, params);
  cache.set(key, result);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return result;
}

module.exports = { tracePng };
