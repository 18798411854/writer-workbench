'use strict';
/*
  layout-cache.js —— 排版结果缓存

  预览、AI 调版、生成 G-code 都会走一遍 compose，长文档一次要 1~2 秒。
  同样的文字 + 同样的版式参数重复请求时（切换预览页、重复生成、切回标签页），
  直接复用上一次的笔画结果。

  容量按「缓存条数」和「总点数」双限，防止长文档把内存吃满。
*/

const crypto = require('crypto');

function stableStringify(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

class LayoutCache {
  constructor(options) {
    const o = options || {};
    this.maxEntries = Math.max(1, Number(o.maxEntries) || 2);
    this.maxPoints = Math.max(0, Number(o.maxPoints) || 800000);
    this.map = new Map();
    this.totalPoints = 0;
    this.hits = 0;
    this.misses = 0;
  }

  static keyOf(parts) {
    return crypto.createHash('sha256').update(stableStringify(parts)).digest('hex');
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    // 命中后移到队尾，保持 LRU 顺序
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry.value;
  }

  set(key, value, points) {
    const n = Number(points) || 0;
    if (!n || n > this.maxPoints) return false;

    const old = this.map.get(key);
    if (old) {
      this.map.delete(key);
      this.totalPoints -= old.points;
    }
    this.map.set(key, { value, points: n });
    this.totalPoints += n;

    while (this.map.size > this.maxEntries || this.totalPoints > this.maxPoints) {
      const oldestKey = this.map.keys().next().value;
      const e = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      this.totalPoints -= e.points;
    }
    return true;
  }

  clear() {
    this.map.clear();
    this.totalPoints = 0;
  }

  stats() {
    return {
      entries: this.map.size,
      points: this.totalPoints,
      hits: this.hits,
      misses: this.misses,
    };
  }
}

module.exports = { LayoutCache, stableStringify };
