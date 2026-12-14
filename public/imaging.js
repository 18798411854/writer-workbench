'use strict';
/*
  纸张图片里的空白书写区识别（纯函数，不依赖 DOM）。

  输入是一张「扫描 / 正拍」纸张图的像素，先做背景归一化 + Otsu 分出墨迹，
  再按行投影找空白带、按列投影找空白段，最后映射成纸张 mm 坐标。
  识别不出来时宁可少给区域，交给用户手动删除 / 调整灵敏度。
*/
(function (root) {
  function clamp(v, a, b) {
    return v < a ? a : v > b ? b : v;
  }

  function otsu(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0;
    let wB = 0;
    let best = 0;
    let thr = 0;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) {
        best = between;
        thr = t;
      }
    }
    return thr;
  }

  function detectRegions(imageData, opts) {
    const o = opts || {};
    const data = imageData && imageData.data;
    const iw = imageData ? imageData.width | 0 : 0;
    const ih = imageData ? imageData.height | 0 : 0;
    if (!data || !iw || !ih) return { regions: [], meta: {} };

    const paperW = Math.max(20, Number(o.paperW) || 210);
    const paperH = Math.max(20, Number(o.paperH) || 297);
    const minHeightMm = clamp(Number(o.minHeightMm) || 6, 3, 40);
    const sensitivity = clamp(Number(o.sensitivity) || 0.6, 0.1, 5);

    const crop = o.crop || { x: 0, y: 0, w: iw, h: ih };
    const cx = clamp(Math.round(crop.x), 0, iw - 2);
    const cy = clamp(Math.round(crop.y), 0, ih - 2);
    const cw = clamp(Math.round(crop.w), 2, iw - cx);
    const ch = clamp(Math.round(crop.h), 2, ih - cy);

    const step = Math.max(1, Math.ceil(Math.max(cw, ch) / 1400));
    const gw = Math.max(2, Math.floor(cw / step));
    const gh = Math.max(2, Math.floor(ch / step));

    // 1) 灰度 + 大核均值背景归一化
    const gray = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      const sy = cy + Math.min(ch - 1, Math.floor((y + 0.5) * step));
      for (let x = 0; x < gw; x++) {
        const sx = cx + Math.min(cw - 1, Math.floor((x + 0.5) * step));
        const i = (sy * iw + sx) * 4;
        gray[y * gw + x] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      }
    }

    const integral = new Float64Array((gw + 1) * (gh + 1));
    for (let y = 1; y <= gh; y++) {
      let rowSum = 0;
      for (let x = 1; x <= gw; x++) {
        rowSum += gray[(y - 1) * gw + (x - 1)];
        integral[y * (gw + 1) + x] = integral[(y - 1) * (gw + 1) + x] + rowSum;
      }
    }
    const radius = Math.max(6, Math.round(Math.min(gw, gh) / 14));
    const bg = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(gh - 1, y + radius);
      for (let x = 0; x < gw; x++) {
        const x0 = Math.max(0, x - radius);
        const x1 = Math.min(gw - 1, x + radius);
        const sum = integral[(y1 + 1) * (gw + 1) + (x1 + 1)]
          - integral[y0 * (gw + 1) + (x1 + 1)]
          - integral[(y1 + 1) * (gw + 1) + x0]
          + integral[y0 * (gw + 1) + x0];
        bg[y * gw + x] = sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
      }
    }

    const hist = new Uint32Array(256);
    const norm = new Uint8Array(gw * gh);
    for (let i = 0; i < gray.length; i++) {
      const b = Math.max(1, bg[i]);
      const v = clamp(Math.round((gray[i] / b) * 128), 0, 255);
      norm[i] = v;
      hist[v]++;
    }
    const thr = Math.max(16, otsu(hist, norm.length));

    const ink = new Uint8Array(gw * gh);
    let inkCount = 0;
    for (let i = 0; i < norm.length; i++) {
      // 背景归一化后仍要明显暗于局部背景，避免纸纹 / 阴影被当成墨迹；
      // 绝对暗度兜底，浅灰的表格线 / 印刷字也能识别出来
      if (gray[i] < bg[i] - 8 && (norm[i] < thr || gray[i] < bg[i] * 0.72)) {
        ink[i] = 1;
        inkCount++;
      }
    }
    const inkRatio = inkCount / ink.length;

    // 2) 行投影 + 墨迹行游程中位数，估计一行字的高度。
    // 只看中间 18%~88%：左侧的表单标签、右侧页码不会把整条空白带切断。
    const rowInk = new Float32Array(gh);
    const coreStart = Math.floor(gw * 0.18);
    const coreEnd = Math.max(coreStart + 1, Math.ceil(gw * 0.88));
    for (let y = 0; y < gh; y++) {
      let n = 0;
      for (let x = coreStart; x < coreEnd; x++) n += ink[y * gw + x];
      rowInk[y] = n / (coreEnd - coreStart);
    }
    const runs = [];
    let run = 0;
    for (let y = 0; y < gh; y++) {
      if (rowInk[y] > 0.002) run++;
      else {
        if (run) runs.push(run);
        run = 0;
      }
    }
    if (run) runs.push(run);
    runs.sort((a, b) => a - b);
    const hMed = runs.length ? runs[Math.floor(runs.length / 2)] : Math.max(2, Math.round(gh / 80));

    const mmPerGridY = paperH / gh;
    const mmPerGridX = paperW / gw;
    const rowThresh = sensitivity / 100;
    const minBand = Math.max(1.8 * hMed, minHeightMm / mmPerGridY);
    const maxBand = Math.min(gh, 260 / mmPerGridY);

    // 3) 空白带
    const bands = [];
    let bandStart = -1;
    const flushBand = (start, end) => {
      const h = end - start;
      if (h >= minBand && h <= maxBand) bands.push({ start, end });
    };
    for (let y = 0; y < gh; y++) {
      const blank = rowInk[y] < rowThresh;
      if (blank && bandStart < 0) bandStart = y;
      if (!blank && bandStart >= 0) {
        flushBand(bandStart, y);
        bandStart = -1;
      }
    }
    if (bandStart >= 0) flushBand(bandStart, gh);

    // 4) 空白带里的空白列段
    const regions = [];
    const colThresh = Math.max(0.01, rowThresh);
    const minSeg = 20 / mmPerGridX;
    for (const band of bands) {
      const h = band.end - band.start;
      const colInk = new Float32Array(gw);
      for (let x = 0; x < gw; x++) {
        let n = 0;
        for (let y = band.start; y < band.end; y++) n += ink[y * gw + x];
        colInk[x] = n / h;
      }
      let segStart = -1;
      const flushSeg = (start, end) => {
        const w = end - start;
        if (w < minSeg) return;
        // 段内整体必须足够干净
        let n = 0;
        for (let y = band.start; y < band.end; y++) {
          for (let x = start; x < end; x++) n += ink[y * gw + x];
        }
        if (n / (w * h) > Math.max(0.005, rowThresh * 0.8)) return;
        const xmm = (start / gw) * paperW + 0.8;
        const ymm = (band.start / gh) * paperH + 0.8;
        const wmm = (w / gw) * paperW - 1.6;
        const hmm = (h / gh) * paperH - 1.6;
        if (wmm < 20 || hmm < 3) return;
        regions.push({
          x: Math.round(xmm * 10) / 10,
          y: Math.round(ymm * 10) / 10,
          w: Math.round(wmm * 10) / 10,
          h: Math.round(hmm * 10) / 10,
        });
      };
      for (let x = 0; x < gw; x++) {
        const blank = colInk[x] < colThresh;
        if (blank && segStart < 0) segStart = x;
        if (!blank && segStart >= 0) {
          flushSeg(segStart, x);
          segStart = -1;
        }
      }
      if (segStart >= 0) flushSeg(segStart, gw);
    }

    // 整页空白：直接给出一个整页区域，用户再删改
    if (!regions.length && inkRatio < 0.001) {
      regions.push({
        x: 0.8,
        y: 0.8,
        w: Math.max(20, paperW - 1.6),
        h: Math.max(20, paperH - 1.6),
      });
    }

    regions.sort((a, b) => (Math.abs(a.y - b.y) > 2 ? a.y - b.y : a.x - b.x));
    const out = regions.slice(0, 30).map((r, i) => ({ ...r, index: i + 1 }));
    return {
      regions: out,
      meta: {
        inkRatio: Math.round(inkRatio * 10000) / 10000,
        threshold: thr,
        lineHeightPx: hMed,
        bands: bands.length,
      },
    };
  }

  root.Imaging = { detectRegions };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.Imaging;
})(typeof globalThis !== 'undefined' ? globalThis : this);
