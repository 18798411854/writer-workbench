'use strict';
/*
  ai-service.js —— AI 视觉诊断

  从 server.js 抽出的独立服务：只依赖配置对象和两个数值工具，
  不碰文件、串口、排版，便于单独测试。
*/

const crypto = require('crypto');

const AI_TTL = 10 * 60 * 1000;
const AI_PROMPT = [
  '你是写字机（笔式绘图仪）的排版诊断员。用户会给你一张由最多 4 页字帖缩略图拼成的图片，以及当前排版参数。',
  '请只做版式诊断，不改文字、不建议换字体或换纸张。重点检查：',
  '1. 文字、表格、实验器材是否重叠、越界或压到页边；',
  '2. 字号是否过大或过小，行距是否拥挤或松散，整页是否明显偏空或偏满；',
  '3. 页边距是否均衡，标题、正文、表格层次是否清楚；',
  '4. 给定目标页数时，判断能否通过小幅调整达到。',
  '可调参数只有：size（字号 mm，3–12）、lineSpacing（行距倍数，1.1–2.6）、margins（上下左右 mm，0–40）、width（折行宽度 mm，40–190）。',
  '优先小幅调整（单次不超过 20%），保持用户原有风格；没有明显问题时 params 返回 null。',
  '严格返回一个 JSON 对象，不要 Markdown、不要解释文字，格式：',
  '{"diagnosis":"不超过120字的诊断","issues":[{"page":1,"type":"overlap|crowded|sparse|margin|table|equipment|other","detail":"不超过60字"}],"params":{"size":6,"lineSpacing":1.7,"margins":{"top":2,"bottom":2,"left":2,"right":2},"width":170},"expectedPages":3,"confidence":0.8}',
].join('\n');

function createAiService(deps) {
  const getConfig = deps.getConfig;
  const getDefaults = deps.getDefaults;
  const num = deps.num;
  const normMarginSet = deps.normMarginSet;
  const clampNum = deps.clampNum;
  const cache = new Map();

  function publicConfig() {
    const ai = getConfig().ai || getDefaults().ai;
    return {
      baseUrl: String(ai.baseUrl || ''),
      model: String(ai.model || ''),
      hasKey: !!String(ai.apiKey || '').trim(),
    };
  }

  function parseJson(text) {
    const raw = String(text == null ? '' : text).trim();
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('AI 没有返回可用的 JSON');
    return JSON.parse(raw.slice(start, end + 1));
  }

  function sanitizeResult(parsed, summary) {
    const src = parsed && typeof parsed === 'object' ? parsed : {};
    const curMargin = normMarginSet(summary.margins, num(summary.margin, 2));
    const diagnosis = String(src.diagnosis || '').slice(0, 300);
    const issues = (Array.isArray(src.issues) ? src.issues : []).slice(0, 6)
      .map((it) => ({
        page: Math.round(clampNum(it && it.page, 1, 999, 1)),
        type: String((it && it.type) || 'other').slice(0, 20),
        detail: String((it && it.detail) || '').slice(0, 120),
      }))
      .filter((it) => it.detail);

    let params = null;
    if (src.params && typeof src.params === 'object') {
      const p = src.params;
      const m = p.margins && typeof p.margins === 'object' ? p.margins : {};
      const margins = {
        top: Math.round(clampNum(m.top, 0, 40, curMargin.top)),
        bottom: Math.round(clampNum(m.bottom, 0, 40, curMargin.bottom)),
        left: Math.round(clampNum(m.left, 0, 40, curMargin.left)),
        right: Math.round(clampNum(m.right, 0, 40, curMargin.right)),
      };
      params = {
        size: Number(clampNum(p.size, 3, 12, num(summary.size, 6)).toFixed(1)),
        lineSpacing: Number(clampNum(p.lineSpacing, 1.1, 2.6, num(summary.lineSpacing, 1.7)).toFixed(2)),
        width: Math.round(clampNum(p.width, 40, 190, num(summary.width, 170))),
        margins,
      };
    }

    return {
      diagnosis,
      issues,
      params,
      expectedPages: Math.round(clampNum(src.expectedPages, 1, 99, num(summary.pages, 1))),
      confidence: Number(clampNum(src.confidence, 0, 1, 0.5).toFixed(2)),
    };
  }

  async function callVision(image, summary) {
    const ai = getConfig().ai || {};
    const apiKey = String(ai.apiKey || '').trim();
    const baseUrl = String(ai.baseUrl || '').trim().replace(/\/+$/, '');
    const model = String(ai.model || '').trim();
    if (!apiKey) throw new Error('还没有配置 API Key');
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error('AI 接口地址需要以 http:// 或 https:// 开头');
    if (!model) throw new Error('还没有填写模型名称');
    const url = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : baseUrl + '/chat/completions';

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    let resp;
    let rawText = '';
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 700,
          messages: [
            { role: 'system', content: AI_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'text', text: '当前排版参数：' + JSON.stringify(summary) + '\n缩略图按页序排列，请诊断并只返回 JSON。' },
                { type: 'image_url', image_url: { url: image, detail: 'low' } },
              ],
            },
          ],
        }),
        signal: ctrl.signal,
      });
      rawText = await resp.text();
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('AI 请求超时，请稍后再试');
      throw new Error('无法连接 AI 接口：' + (e && e.message ? e.message : e));
    } finally {
      clearTimeout(timer);
    }

    let data = null;
    try { data = JSON.parse(rawText); } catch (e) { /* 下面按错误处理 */ }
    if (!resp.ok) {
      const msg = (data && data.error && data.error.message) || rawText.slice(0, 200) || ('HTTP ' + resp.status);
      throw new Error('AI 接口返回 ' + resp.status + '：' + msg);
    }
    if (!data) throw new Error('AI 接口返回了无法解析的内容');
    const content = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
    const text = Array.isArray(content)
      ? content.map((x) => (x && x.text) || '').join('')
      : String(content || '');
    const result = sanitizeResult(parseJson(text), summary);
    return { ...result, usage: data.usage || null };
  }

  async function diagnose(body) {
    if (!String((getConfig().ai || {}).apiKey || '').trim()) throw new Error('还没有配置 API Key');
    const image = String(body.image || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/i.test(image)) {
      throw new Error('诊断图格式不支持');
    }
    if (image.length > 3.5 * 1024 * 1024) throw new Error('诊断图过大，请降低清晰度后重试');
    const summary = body.summary && typeof body.summary === 'object' ? body.summary : {};
    const key = crypto.createHash('sha256')
      .update(image)
      .update(JSON.stringify(summary))
      .update('v1')
      .digest('hex');
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < AI_TTL) return { ...hit.result, cached: true };
    const result = await callVision(image, summary);
    cache.set(key, { at: Date.now(), result });
    if (cache.size > 24) cache.delete(cache.keys().next().value);
    return { ...result, cached: false };
  }

  return { publicConfig, diagnose, sanitizeResult, parseJson };
}

module.exports = { createAiService, AI_PROMPT };
