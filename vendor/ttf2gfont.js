/*
  ttf2gfont.js —— TrueType(.ttf/.ttc) → .gfont 转换核心

  .gfont 结构（与 写字机控制/hwgen.js 对应）：
    [任意前缀] + ZIP，ZIP 内每个条目以 Unicode 码点十进制命名，条目内容为大端：
      u16 码点 | u16 保留 | u16 浮点个数 | float32 点序列(x,y 交错) | u32 点数 | u8[点数] 笔画标记
    笔画标记 0 = 起笔（新笔画），1 = 继续绘制。
    坐标单位 EM=200，y 为负表示向上。

  用法（命令行）：
    node ttf2gfont.js 字体.ttf 输出.gfont [--text "常用文字"] [--step 1.2] [--eps 0.12]
    不给 --text 时导出字体里所有可映射字符。

  只支持 TrueType 轮廓（glyf）。OTF(CFF) 会明确报错。
*/

'use strict';

const fs = require('fs');
const zlib = require('zlib');

const EM = 200;

/* ------------------------------------------------------------------ */
/* 基础读取                                                            */
/* ------------------------------------------------------------------ */

function u8(b, o) { return b[o]; }
function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
function i16(b, o) { const v = u16(b, o); return v & 0x8000 ? v - 0x10000 : v; }
function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function tag(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

function readOffsetTable(b, base) {
  const tables = {};
  const n = u16(b, base + 4);
  for (let i = 0; i < n; i++) {
    const p = base + 12 + i * 16;
    if (p + 16 > b.length) break;
    tables[tag(b, p)] = { offset: u32(b, p + 8), length: u32(b, p + 12) };
  }
  return tables;
}

function fontOffset(buf) {
  if (tag(buf, 0) === 'ttcf') {
    const n = u32(buf, 8);
    if (n < 1) throw new Error('字体集合是空的');
    return u32(buf, 12);
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* cmap 解析                                                           */
/* ------------------------------------------------------------------ */

function pickCmapSubtable(buf, tables) {
  const cmap = tables['cmap'];
  if (!cmap) throw new Error('字体缺少 cmap 表');
  const base = cmap.offset;
  const n = u16(buf, base + 2);
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < n; i++) {
    const p = base + 4 + i * 8;
    const platform = u16(buf, p);
    const encoding = u16(buf, p + 2);
    const off = u32(buf, p + 4);
    const format = u16(buf, base + off);
    let score = -1;
    if (format === 12 && ((platform === 3 && encoding === 10) || platform === 0)) score = 100;
    else if (format === 4 && ((platform === 3 && encoding === 1) || platform === 0)) score = 80;
    else if (format === 6) score = 40;
    else if (format === 0) score = 10;
    if (score > bestScore) {
      bestScore = score;
      best = base + off;
    }
  }
  if (best < 0) throw new Error('没有可用的 cmap 子表（仅支持 Unicode BMP/全平面映射）');
  return best;
}

function cmapLookup4(buf, sub, cp) {
  const segX2 = u16(buf, sub + 6);
  const seg = segX2 / 2;
  const endBase = sub + 14;
  const startBase = endBase + segX2 + 2;
  const deltaBase = startBase + segX2;
  const rangeBase = deltaBase + segX2;
  let lo = 0;
  let hi = seg - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const end = u16(buf, endBase + mid * 2);
    if (cp > end) { lo = mid + 1; continue; }
    const start = u16(buf, startBase + mid * 2);
    if (cp < start) { hi = mid - 1; continue; }
    const delta = i16(buf, deltaBase + mid * 2);
    const ro = u16(buf, rangeBase + mid * 2);
    if (ro === 0) return (cp + delta) & 0xffff;
    const gi = rangeBase + mid * 2 + ro + (cp - start) * 2;
    if (gi + 2 > buf.length) return 0;
    const g = u16(buf, gi);
    return g === 0 ? 0 : (g + delta) & 0xffff;
  }
  return 0;
}

function cmapLookup12(buf, sub, cp) {
  const n = u32(buf, sub + 12);
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = sub + 16 + mid * 12;
    const start = u32(buf, p);
    const end = u32(buf, p + 4);
    if (cp < start) { hi = mid - 1; continue; }
    if (cp > end) { lo = mid + 1; continue; }
    return u32(buf, p + 8) + (cp - start);
  }
  return 0;
}

function cmapAll(buf, sub) {
  const format = u16(buf, sub);
  const out = [];
  if (format === 4) {
    const segX2 = u16(buf, sub + 6);
    const seg = segX2 / 2;
    const endBase = sub + 14;
    const startBase = endBase + segX2 + 2;
    for (let i = 0; i < seg; i++) {
      const end = u16(buf, endBase + i * 2);
      const start = u16(buf, startBase + i * 2);
      if (end === 0xffff) continue;
      for (let cp = start; cp <= end && cp !== 0xffff; cp++) out.push(cp);
    }
  } else if (format === 12) {
    const n = u32(buf, sub + 12);
    for (let i = 0; i < n; i++) {
      const p = sub + 16 + i * 12;
      const start = u32(buf, p);
      const end = u32(buf, p + 4);
      for (let cp = start; cp <= end; cp++) out.push(cp);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 字形轮廓                                                            */
/* ------------------------------------------------------------------ */

class TtfFont {
  constructor(buf) {
    this.buf = buf;
    const base = fontOffset(buf);
    const sfnt = u32(buf, base);
    if (sfnt === 0x4f54544f) {
      throw new Error('这是 CFF 轮廓的 OTF 字体，暂不支持；请使用 TrueType(.ttf/.ttc) 字体');
    }
    if (sfnt !== 0x00010000 && sfnt !== 0x74727565 && sfnt !== 0x74797031) {
      throw new Error('不是 TrueType 字体（sfnt 版本 ' + sfnt.toString(16) + '）');
    }
    this.tables = readOffsetTable(buf, base);
    const head = this.tables['head'];
    const maxp = this.tables['maxp'];
    if (!head || !maxp || !this.tables['glyf'] || !this.tables['loca']) {
      throw new Error('字体缺少 glyf/loca/head/maxp 表，不是 TrueType 轮廓字体');
    }
    this.unitsPerEm = u16(buf, head.offset + 18) || 1000;
    this.indexToLocFormat = i16(buf, head.offset + 50);
    this.numGlyphs = u16(buf, maxp.offset + 4);
    this.loca = this.tables['loca'].offset;
    this.glyf = this.tables['glyf'].offset;
    this._cache = new Map();
    this._cmapSub = pickCmapSubtable(buf, this.tables);
    this._cmapFormat = u16(buf, this._cmapSub);
  }

  glyphOffset(gid) {
    if (gid < 0 || gid >= this.numGlyphs) return -1;
    let start;
    let end;
    if (this.indexToLocFormat === 0) {
      start = u16(this.buf, this.loca + gid * 2) * 2;
      end = u16(this.buf, this.loca + gid * 2 + 2) * 2;
    } else {
      start = u32(this.buf, this.loca + gid * 4);
      end = u32(this.buf, this.loca + gid * 4 + 4);
    }
    if (end <= start) return -1;
    return this.glyf + start;
  }

  gidFor(cp) {
    if (this._cmapFormat === 12) return cmapLookup12(this.buf, this._cmapSub, cp);
    return cmapLookup4(this.buf, this._cmapSub, cp);
  }

  codepoints() {
    return cmapAll(this.buf, this._cmapSub);
  }

  /** 返回轮廓数组 [{x,y,on}]，字体单位，y 向上 */
  contours(gid, depth) {
    if (depth === undefined) depth = 0;
    if (depth > 6) return [];
    const hit = this._cache.get(gid);
    if (hit) return hit;

    const off = this.glyphOffset(gid);
    if (off < 0) {
      this._cache.set(gid, []);
      return [];
    }
    const b = this.buf;
    const nc = i16(b, off);
    const out = [];

    if (nc >= 0) {
      let p = off + 10;
      const ends = [];
      for (let i = 0; i < nc; i++) { ends.push(u16(b, p)); p += 2; }
      if (nc === 0 || ends.length === 0) {
        this._cache.set(gid, out);
        return out;
      }
      const insLen = u16(b, p); p += 2 + insLen;

      const total = ends[ends.length - 1] + 1;
      const flags = [];
      while (flags.length < total) {
        const f = u8(b, p); p++;
        flags.push(f);
        if (f & 8) {
          let rep = u8(b, p); p++;
          while (rep-- > 0) flags.push(f);
        }
      }
      if (flags.length < total) throw new Error('字形标志位损坏');

      const xs = [];
      let x = 0;
      for (let i = 0; i < total; i++) {
        const f = flags[i];
        if (f & 2) {
          const d = u8(b, p); p++;
          x += f & 16 ? d : -d;
        } else if (!(f & 16)) {
          x += i16(b, p); p += 2;
        }
        xs.push(x);
      }
      const ys = [];
      let y = 0;
      for (let i = 0; i < total; i++) {
        const f = flags[i];
        if (f & 4) {
          const d = u8(b, p); p++;
          y += f & 32 ? d : -d;
        } else if (!(f & 32)) {
          y += i16(b, p); p += 2;
        }
        ys.push(y);
      }

      let start = 0;
      for (let c = 0; c < ends.length; c++) {
        const end = ends[c];
        const arr = [];
        for (let i = start; i <= end; i++) {
          arr.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) === 1 });
        }
        if (arr.length >= 2) out.push(arr);
        start = end + 1;
      }
      this._cache.set(gid, out);
      return out;
    }

    /* 复合字形 */
    let p = off + 10;
    let guard = 0;
    while (guard++ < 64) {
      const flags = u16(b, p);
      const compGid = u16(b, p + 2);
      p += 4;

      let a = 1;
      let bb = 0;
      let cc = 0;
      let d = 1;
      let dx = 0;
      let dy = 0;

      if (flags & 1) {
        if (flags & 2) { dx = i16(b, p); dy = i16(b, p + 2); }
        p += 4;
      } else {
        if (flags & 2) { dx = (i16(b, p) >> 8); dy = (i16(b, p) >> 8); }
        p += 2;
      }

      if (flags & 8) {
        a = d = i16(b, p) / 16384;
        p += 2;
      } else if (flags & 64) {
        a = i16(b, p) / 16384;
        d = i16(b, p + 2) / 16384;
        p += 4;
      } else if (flags & 128) {
        a = i16(b, p) / 16384;
        bb = i16(b, p + 2) / 16384;
        cc = i16(b, p + 4) / 16384;
        d = i16(b, p + 6) / 16384;
        p += 8;
      }

      const sub = this.contours(compGid, depth + 1);
      for (const c of sub) {
        const arr = [];
        for (const pt of c) {
          arr.push({
            x: a * pt.x + cc * pt.y + dx,
            y: bb * pt.x + d * pt.y + dy,
            on: pt.on,
          });
        }
        out.push(arr);
      }

      if (!(flags & 32)) break;
    }

    this._cache.set(gid, out);
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* 扁平化 + 抽稀                                                       */
/* ------------------------------------------------------------------ */

function quad(p0, c, p1, t) {
  const mt = 1 - t;
  return [
    mt * mt * p0[0] + 2 * mt * t * c[0] + t * t * p1[0],
    mt * mt * p0[1] + 2 * mt * t * c[1] + t * t * p1[1],
  ];
}

function midpoint(a, b) {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

function emitQuad(out, p0, c, p1, step) {
  const len = Math.hypot(c[0] - p0[0], c[1] - p0[1]) + Math.hypot(p1[0] - c[0], p1[1] - c[1]);
  const steps = Math.max(1, Math.min(120, Math.ceil(len / step)));
  for (let s = 1; s <= steps; s++) out.push(quad(p0, c, p1, s / steps));
}

function contourToPolyline(pts, scale, step) {
  const n = pts.length;
  if (n < 2) return [];
  const P = pts.map((p) => [p.x * scale, -p.y * scale]);
  const on = pts.map((p) => p.on);

  let firstOn = -1;
  for (let i = 0; i < n; i++) if (on[i]) { firstOn = i; break; }

  let startIdx;
  let out = [];
  let cur;
  let idx;

  if (firstOn >= 0) {
    startIdx = firstOn;
    cur = P[firstOn].slice();
    out.push(cur);
    idx = (firstOn + 1) % n;
  } else {
    startIdx = 0;
    cur = midpoint(P[n - 1], P[0]);
    out.push(cur);
    idx = 0;
  }

  let guard = 0;
  const limit = n * 3 + 8;
  while (guard++ < limit) {
    if (idx === startIdx && out.length > 1) break;

    if (on[idx]) {
      out.push(P[idx]);
      cur = P[idx];
      idx = (idx + 1) % n;
    } else {
      const next = (idx + 1) % n;
      const end = on[next] ? P[next] : midpoint(P[idx], P[next]);
      emitQuad(out, cur, P[idx], end, step);
      cur = end;
      idx = next;
    }
  }

  const out2 = dedupe(out);
  // 闭合轮廓的首尾点相同，会让后面的抽稀退化，先去掉重复的收尾点
  if (out2.length > 2) {
    const a = out2[0];
    const z = out2[out2.length - 1];
    if (Math.abs(a[0] - z[0]) < 1e-6 && Math.abs(a[1] - z[1]) < 1e-6) out2.pop();
  }
  return out2;
}

function dedupe(pts) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (q && Math.abs(q[0] - p[0]) < 1e-6 && Math.abs(q[1] - p[1]) < 1e-6) continue;
    out.push(p);
  }
  return out;
}

/* Ramer–Douglas–Peucker 抽稀 */
function rdp(pts, eps) {
  if (pts.length < 3 || eps <= 0) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = -1;
    let idx = -1;
    const ax = pts[a][0];
    const ay = pts[a][1];
    const bx = pts[b][0];
    const by = pts[b][1];
    const dx = bx - ax;
    const dy = by - ay;
    const den = Math.hypot(dx, dy);
    if (den < 1e-6) {
      // 首尾重合的退化线段：按到端点的距离找最远点
      for (let i = a + 1; i < b; i++) {
        const d = Math.hypot(pts[i][0] - ax, pts[i][1] - ay);
        if (d > maxD) { maxD = d; idx = i; }
      }
    } else {
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / den;
        if (d > maxD) { maxD = d; idx = i; }
      }
    }
    if (maxD > eps && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx]);
      stack.push([idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

/* ------------------------------------------------------------------ */
/* 单线化：把填充轮廓抽成中心线（写字机笔画）                           */
/* ------------------------------------------------------------------ */

/* 扫描线填充（非零环绕规则），得到字形位图 */
function rasterize(contours, sPx, pad) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of contours) {
    for (const p of c) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!(maxX > minX) || !(maxY > minY)) return null;

  const w = Math.ceil((maxX - minX) * sPx) + pad * 2 + 1;
  const h = Math.ceil((maxY - minY) * sPx) + pad * 2 + 1;
  const bits = new Uint8Array(w * h);

  const polys = [];
  for (const c of contours) {
    const shifted = c.map((p) => ({ x: p.x - minX, y: p.y - maxY, on: p.on }));
    const poly = contourToPolyline(shifted, sPx, 0.8);
    if (poly.length < 2) continue;
    const arr = poly.map((q) => [q[0] + pad, q[1] + pad]);
    const a = arr[0];
    const z = arr[arr.length - 1];
    if (Math.abs(a[0] - z[0]) > 1e-9 || Math.abs(a[1] - z[1]) > 1e-9) arr.push([a[0], a[1]]);
    polys.push(arr);
  }
  if (!polys.length) return null;

  for (let y = 0; y < h; y++) {
    const sy = y + 0.5;
    const xs = [];
    for (const poly of polys) {
      for (let i = 0; i < poly.length - 1; i++) {
        const a = poly[i];
        const b = poly[i + 1];
        if ((a[1] <= sy && b[1] > sy) || (b[1] <= sy && a[1] > sy)) {
          const t = (sy - a[1]) / (b[1] - a[1]);
          xs.push([a[0] + t * (b[0] - a[0]), b[1] > a[1] ? 1 : -1]);
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((p, q) => p[0] - q[0]);
    let wind = 0;
    for (let i = 0; i < xs.length - 1; i++) {
      wind += xs[i][1];
      if (wind === 0) continue;
      const x0 = Math.max(0, Math.ceil(xs[i][0] - 0.5));
      const x1 = Math.min(w - 1, Math.floor(xs[i + 1][0] - 0.5));
      for (let x = x0; x <= x1; x++) bits[y * w + x] = 1;
    }
  }
  return { bits, w, h, minX, maxX, minY, maxY, pad };
}

/* Zhang-Suen 细化，把实心笔画削成 1 像素骨架 */
function thinning(bits, w, h) {
  const mark = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      mark.length = 0;
      for (let y = 1; y < h - 1; y++) {
        let i = y * w + 1;
        for (let x = 1; x < w - 1; x++, i++) {
          if (!bits[i]) continue;
          const p2 = bits[i - w];
          const p3 = bits[i - w + 1];
          const p4 = bits[i + 1];
          const p5 = bits[i + w + 1];
          const p6 = bits[i + w];
          const p7 = bits[i + w - 1];
          const p8 = bits[i - 1];
          const p9 = bits[i - w - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          let A = 0;
          if (!p2 && p3) A++;
          if (!p3 && p4) A++;
          if (!p4 && p5) A++;
          if (!p5 && p6) A++;
          if (!p6 && p7) A++;
          if (!p7 && p8) A++;
          if (!p8 && p9) A++;
          if (!p9 && p2) A++;
          if (A !== 1) continue;
          if (pass === 0) {
            if (p2 && p4 && p6) continue;
            if (p4 && p6 && p8) continue;
          } else {
            if (p2 && p4 && p8) continue;
            if (p2 && p6 && p8) continue;
          }
          mark.push(i);
        }
      }
      if (mark.length) {
        changed = true;
        for (let k = 0; k < mark.length; k++) bits[mark[k]] = 0;
      }
    }
  }
}

/* 沿骨架行走：交叉口按方向连续性直行，避免把一条线在像素级交叉点切成很多段 */
function traceSkeleton(bits, w, h) {
  const D = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];

  const neighbors = (i) => {
    const x = i % w;
    const y = (i / w) | 0;
    const out = [];
    for (let k = 0; k < 8; k++) {
      const nx = x + D[k][0];
      const ny = y + D[k][1];
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (bits[j]) out.push(j);
    }
    return out;
  };

  const visited = new Uint8Array(w * h);
  const px = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      if (bits[y * w + x]) px.push(y * w + x);
    }
  }

  function walk(start) {
    visited[start] = 1;
    const path = [start];
    let cur = start;
    let dx = 0;
    let dy = 0;
    for (;;) {
      const cx = cur % w;
      const cy = (cur / w) | 0;
      let best = -1;
      let bestDot = -Infinity;
      for (let k = 0; k < 8; k++) {
        const nx = cx + D[k][0];
        const ny = cy + D[k][1];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (!bits[j] || visited[j]) continue;
        const dot = dx || dy ? dx * D[k][0] + dy * D[k][1] : 0;
        if (dot > bestDot) { bestDot = dot; best = j; }
      }
      if (best < 0) break;
      const bx = best % w;
      const by = (best / w) | 0;
      let vx = bx - cx;
      let vy = by - cy;
      const len = Math.hypot(vx, vy) || 1;
      vx /= len;
      vy /= len;
      dx = dx * 0.4 + vx * 0.6;
      dy = dy * 0.4 + vy * 0.6;
      const dl = Math.hypot(dx, dy) || 1;
      dx /= dl;
      dy /= dl;
      visited[best] = 1;
      path.push(best);
      cur = best;
    }
    return path;
  }

  const paths = [];
  // 先从线头（只剩一个未访问邻居）开始，保证一笔走到底
  let progress = true;
  while (progress) {
    progress = false;
    for (let k = 0; k < px.length; k++) {
      const i = px[k];
      if (visited[i]) continue;
      let cnt = 0;
      const nb = neighbors(i);
      for (let n = 0; n < nb.length; n++) if (!visited[nb[n]]) cnt++;
      if (cnt === 1) {
        paths.push(walk(i));
        progress = true;
      }
    }
  }
  // 剩下的都是闭合环
  for (let k = 0; k < px.length; k++) {
    if (!visited[px[k]]) paths.push(walk(px[k]));
  }

  const out = [];
  for (const path of paths) {
    if (path.length < 2) continue;
    if (path.length <= 2) {
      // 贴着别人笔画的短毛刺直接丢掉；孤立的短点保留
      const own = new Set(path);
      let attached = false;
      for (const i of path) {
        for (const j of neighbors(i)) if (!own.has(j)) { attached = true; break; }
        if (attached) break;
      }
      if (attached) continue;
    }
    out.push(path.map((i) => [i % w, (i / w) | 0]));
  }
  return out;
}

function smoothPts(pts, times) {
  let cur = pts;
  for (let k = 0; k < times; k++) {
    if (cur.length < 3) return cur;
    const out = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      out.push([
        (cur[i - 1][0] + 2 * cur[i][0] + cur[i + 1][0]) / 4,
        (cur[i - 1][1] + 2 * cur[i][1] + cur[i + 1][1]) / 4,
      ]);
    }
    out.push(cur[cur.length - 1]);
    cur = out;
  }
  return cur;
}

/* 细化后清掉 2x2 的重复像素，避免一个交叉点长出好几个假分支 */
function cleanupSkeleton(bits, w, h) {
  const inBlock = (x, y) => {
    for (let oy = -1; oy <= 0; oy++) {
      for (let ox = -1; ox <= 0; ox++) {
        const X = x + ox;
        const Y = y + oy;
        if (X < 1 || Y < 1 || X + 1 >= w - 1 || Y + 1 >= h - 1) continue;
        if (bits[Y * w + X] && bits[Y * w + X + 1] && bits[(Y + 1) * w + X] && bits[(Y + 1) * w + X + 1]) {
          return true;
        }
      }
    }
    return false;
  };

  const nb8 = (x, y) => {
    const out = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (bits[ny * w + nx]) out.push([nx, ny]);
      }
    }
    return out;
  };

  const connected = (list) => {
    if (list.length <= 1) return true;
    const seen = new Set([list[0][0] + ',' + list[0][1]]);
    const queue = [list[0]];
    while (queue.length) {
      const [x, y] = queue.pop();
      for (const [nx, ny] of list) {
        const k = nx + ',' + ny;
        if (seen.has(k)) continue;
        if (Math.abs(nx - x) <= 1 && Math.abs(ny - y) <= 1) {
          seen.add(k);
          queue.push([nx, ny]);
        }
      }
    }
    return seen.size === list.length;
  };

  for (let iter = 0; iter < 12; iter++) {
    const kill = [];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        if (!bits[y * w + x]) continue;
        if (!inBlock(x, y)) continue;
        const nb = nb8(x, y);
        if (nb.length < 3) continue;       // 端点/普通线段不动
        if (!connected(nb)) continue;      // 删了会断开的地方不动
        kill.push(y * w + x);
      }
    }
    if (!kill.length) break;
    for (const i of kill) bits[i] = 0;
  }

  // 清掉孤立像素
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (bits[i] && !nb8(x, y).length) bits[i] = 0;
    }
  }
}

/* 轮廓 -> 中心线笔画（EM 坐标，y 为负向上） */
function skeletonStrokes(contours, scale, unitsPerEm, res, eps, maxPoints) {
  const sPx = res / unitsPerEm;
  const ras = rasterize(contours, sPx, 2);
  if (!ras) return [];
  thinning(ras.bits, ras.w, ras.h);
  cleanupSkeleton(ras.bits, ras.w, ras.h);
  const paths = traceSkeleton(ras.bits, ras.w, ras.h);
  const emPerPx = scale / sPx;
  const strokes = [];
  for (const path of paths) {
    if (path.length < 2) continue;
    let pts = path.map((p) => [
      ras.minX * scale + (p[0] + 0.5 - ras.pad) * emPerPx,
      -ras.maxY * scale + (p[1] + 0.5 - ras.pad) * emPerPx,
    ]);
    pts = smoothPts(pts, 2);
    let poly = rdp(pts, eps);
    if (poly.length > maxPoints) poly = rdp(poly, eps * (poly.length / maxPoints));
    if (poly.length < 2) continue;
    strokes.push(poly.map((p) => [round2(p[0]), round2(p[1])]));
  }
  return strokes;
}


/* 轮廓直接描边（原来的空心模式） */
function outlineStrokes(contours, scale, step, eps, maxPoints) {
  const strokes = [];
  for (const c of contours) {
    let poly = contourToPolyline(c, scale, step);
    if (poly.length > 2) poly = rdp(poly, eps);
    if (poly.length < 2) continue;
    if (poly.length > maxPoints) poly = rdp(poly, eps * (poly.length / maxPoints));
    strokes.push(poly.map((p) => [round2(p[0]), round2(p[1])]));
  }
  return strokes;
}

/* ------------------------------------------------------------------ */
/* 编码单个字形                                                        */
/* ------------------------------------------------------------------ */

function encodeGlyph(cp, strokes) {
  let total = 0;
  for (const s of strokes) total += s.length;
  if (total === 0) return null;

  const buf = Buffer.alloc(6 + total * 8 + 4 + total);
  buf.writeUInt16BE(cp & 0xffff, 0);
  buf.writeUInt16BE(0, 2);
  buf.writeUInt16BE(total * 2, 4);

  let off = 6;
  let flagOff = 6 + total * 8 + 4;
  buf.writeUInt32BE(total, 6 + total * 8);

  for (const s of strokes) {
    for (let i = 0; i < s.length; i++) {
      buf.writeFloatBE(s[i][0], off);
      buf.writeFloatBE(s[i][1], off + 4);
      off += 8;
      buf[flagOff++] = i === 0 ? 0 : 1;
    }
  }
  return buf;
}

/* ------------------------------------------------------------------ */
/* ZIP 写出                                                            */
/* ------------------------------------------------------------------ */

let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  CRC_TABLE = t;
  return t;
}

function crc32(buf) {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStore(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = f.data;
    const comp = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = comp.length < raw.length;
    const data = useDeflate ? comp : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    locals.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + data.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cd, eocd]);
}

/* ------------------------------------------------------------------ */
/* 主转换                                                              */
/* ------------------------------------------------------------------ */

function isSkippable(cp) {
  if (cp < 0x20) return true;
  if (cp >= 0xd800 && cp <= 0xdfff) return true;
  if (cp === 0xfffe || cp === 0xffff) return true;
  if (cp === 0xfeff) return true;
  return false;
}

let COMMON_CACHE = null;

/* GB2312 一级汉字（3755 个），用系统自带 gb18030 解码，无需内置字表 */
function gb2312Level1() {
  if (COMMON_CACHE) return COMMON_CACHE;
  let dec = null;
  try {
    dec = new TextDecoder('gb18030');
  } catch (e) {
    dec = null;
  }
  const chars = [];
  if (dec) {
    for (let hi = 0xb0; hi <= 0xd7; hi++) {
      for (let lo = 0xa1; lo <= 0xfe; lo++) {
        try {
          const s = dec.decode(Uint8Array.from([hi, lo]));
          if (s && s !== '\ufffd' && s !== ' ' && s.codePointAt(0) >= 0x3000) chars.push(s);
        } catch (e) {
          // 跳过非法区位
        }
      }
    }
  }
  COMMON_CACHE = chars;
  return chars;
}

function commonCodepoints() {
  const set = new Set();
  const addText = (t) => {
    for (const cp of charsToCodepoints(t)) set.add(cp);
  };
  let ascii = '';
  for (let i = 0x20; i <= 0x7e; i++) ascii += String.fromCharCode(i);
  addText(ascii);
  addText('，。、；：？！“”‘’（）《》〈〉【】—…·～');
  addText('℃°±×÷≠≤≥∞√∑∏∫≈‰');
  for (const ch of gb2312Level1()) addText(ch);
  const cps = [];
  set.forEach((cp) => cps.push(cp));
  cps.sort((a, b) => a - b);
  return cps;
}

function charsToCodepoints(text) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let cp;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1);
      cp = ((c - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
      i++;
    } else {
      cp = c;
    }
    if (isSkippable(cp) || seen.has(cp)) continue;
    seen.add(cp);
    out.push(cp);
  }
  return out;
}

/**
 * @param {Buffer|Uint8Array} ttfBuf
 * @param {{text?:string, charset?:'all'|'common', step?:number, eps?:number, maxPoints?:number, mode?:'stroke'|'outline', res?:number, onProgress?:Function}} opts
 */
function convert(ttfBuf, opts) {
  const o = opts || {};
  const step = o.step !== undefined ? o.step : 2.0;   // EM 单位
  const eps = o.eps !== undefined ? o.eps : 0.4;      // EM 单位
  const maxPoints = o.maxPoints || 400;
  const mode = o.mode === 'outline' ? 'outline' : 'stroke';
  const res = Math.max(120, Math.min(400, Number(o.res) || 220));  // 单线化分辨率（像素/字身）

  const font = new TtfFont(ttfBuf);
  const scale = EM / font.unitsPerEm;

  let cps;
  if (o.text && String(o.text).length) {
    cps = charsToCodepoints(String(o.text));
  } else if (o.charset === 'common') {
    cps = commonCodepoints();
  } else {
    cps = font.codepoints().filter((cp) => !isSkippable(cp));
  }

  const files = [];
  let totalPoints = 0;
  let totalStrokes = 0;
  let empty = 0;
  const missing = [];

  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    const gid = font.gidFor(cp);
    if (!gid) { missing.push(cp); continue; }

    const contours = font.contours(gid);
    if (!contours.length) { empty++; continue; }

    let strokes = [];
    if (mode === 'stroke') {
      strokes = skeletonStrokes(contours, scale, font.unitsPerEm, res, Math.max(0.7, eps * 1.8), maxPoints);
    }
    // 骨架提取失败（极细/退化的字形）时退回描边
    if (!strokes.length) strokes = outlineStrokes(contours, scale, step, eps, maxPoints);
    if (!strokes.length) { empty++; continue; }

    const enc = encodeGlyph(cp, strokes);
    if (!enc) { empty++; continue; }
    files.push({ name: String(cp), data: enc });
    totalPoints += strokes.reduce((n, s) => n + s.length, 0);
    totalStrokes += strokes.length;

    if (o.onProgress && (i % 300 === 0 || i === cps.length - 1)) {
      o.onProgress({ done: i + 1, total: cps.length });
    }
  }

  if (!files.length) throw new Error('没有转换出任何字形，请检查字体是否包含这些字符');

  const gfont = zipStore(files);

  return {
    buffer: gfont,
    stats: {
      unitsPerEm: font.unitsPerEm,
      glyphs: files.length,
      requested: cps.length,
      missing: missing.length,
      empty,
      avgPoints: Math.round((totalPoints / files.length) * 10) / 10,
      strokes: totalStrokes,
      bytes: gfont.length,
      step,
      eps,
      mode,
    },
    missingChars: missing.slice(0, 50).map((cp) => String.fromCodePoint(cp)),
  };
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* 命令行                                                              */
/* ------------------------------------------------------------------ */

function main(argv) {
  const args = argv.slice(2);
  if (args.length < 2) {
    console.log('用法: node ttf2gfont.js 输入.ttf [输出.gfont] [--text "文字"] [--charset common|all]');
    console.log('      [--step 2.0] [--eps 0.4] [--mode stroke|outline]   数值越小越精细、文件越大');
    process.exit(1);
  }
  const input = args[0];
  const output = /\.gfont$/i.test(args[1]) ? args[1] : input.replace(/\.[^.]+$/, '') + '.gfont';
  let text = '';
  let step = 2.0;
  let eps = 0.4;
  let charset = 'all';
  let mode = 'stroke';
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--text') text = args[++i] || '';
    else if (args[i] === '--step') step = Number(args[++i]);
    else if (args[i] === '--eps') eps = Number(args[++i]);
    else if (args[i] === '--charset') charset = args[++i] === 'common' ? 'common' : 'all';
    else if (args[i] === '--mode') mode = args[++i] === 'outline' ? 'outline' : 'stroke';
  }

  console.log('读取', input);
  const buf = fs.readFileSync(input);
  const t0 = Date.now();
  const r = convert(buf, {
    text,
    charset,
    step,
    eps,
    mode,
    onProgress: (p) => {
      if (p.done % 3000 === 0 || p.done === p.total) {
        process.stdout.write(`\r转换中 ${p.done}/${p.total}`);
      }
    },
  });
  console.log('\n写出', output);
  fs.writeFileSync(output, r.buffer);
  console.log('完成：', JSON.stringify(r.stats));
  if (r.missingChars.length) console.log('缺字示例：', r.missingChars.join(' '));
  console.log('耗时', ((Date.now() - t0) / 1000).toFixed(1), '秒');
}

if (require.main === module) main(process.argv);

module.exports = { convert, TtfFont, EM, _debug: { rasterize, thinning, cleanupSkeleton, traceSkeleton, skeletonStrokes } };
