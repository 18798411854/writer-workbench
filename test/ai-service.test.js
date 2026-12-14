'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createAiService, AI_PROMPT } = require('../lib/ai-service');

const num = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};
const clampNum = (v, min, max, dflt) => {
  const n = Number(v);
  return Math.max(min, Math.min(max, Number.isFinite(n) ? n : dflt));
};
const normMarginSet = (src, fallback) => {
  const pick = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  if (!src || typeof src !== 'object') return { top: fallback, bottom: fallback, left: fallback, right: fallback };
  return { top: pick(src.top), bottom: pick(src.bottom), left: pick(src.left), right: pick(src.right) };
};

function build(config) {
  return createAiService({
    getConfig: () => config,
    getDefaults: () => ({ ai: { baseUrl: 'https://example.com/v1', model: 'default-model', apiKey: '' } }),
    num,
    normMarginSet,
    clampNum,
  });
}

test('publicConfig 不回传密钥明文', () => {
  const svc = build({ ai: { baseUrl: 'https://api.test/v1', model: 'm1', apiKey: 'sk-secret' } });
  const p = svc.publicConfig();
  assert.strictEqual(p.baseUrl, 'https://api.test/v1');
  assert.strictEqual(p.model, 'm1');
  assert.strictEqual(p.hasKey, true);
  assert.strictEqual(p.apiKey, undefined);
});

test('没有 API Key 时诊断直接报错', async () => {
  const svc = build({ ai: { apiKey: '' } });
  await assert.rejects(() => svc.diagnose({ image: 'data:image/png;base64,AAA' }), /还没有配置 API Key/);
});

test('诊断图格式不支持时报错', async () => {
  const svc = build({ ai: { apiKey: 'k' } });
  await assert.rejects(() => svc.diagnose({ image: 'not-an-image' }), /诊断图格式不支持/);
});

test('诊断图过大时报错', async () => {
  const svc = build({ ai: { apiKey: 'k' } });
  const huge = 'data:image/png;base64,' + 'A'.repeat(4 * 1024 * 1024);
  await assert.rejects(() => svc.diagnose({ image: huge }), /诊断图过大/);
});

test('parseJson 能从带说明文字的回答里提取 JSON', () => {
  const svc = build({});
  const parsed = svc.parseJson('好的，结果如下：\n```json\n{"diagnosis":"ok","confidence":0.9}\n```\n以上。');
  assert.strictEqual(parsed.diagnosis, 'ok');
  assert.strictEqual(parsed.confidence, 0.9);
});

test('parseJson 无 JSON 时报错', () => {
  const svc = build({});
  assert.throws(() => svc.parseJson('没有结构化结果'), /没有返回可用的 JSON/);
});

test('sanitizeResult 收敛越界参数并裁剪条目', () => {
  const svc = build({});
  const out = svc.sanitizeResult({
    diagnosis: 'x'.repeat(500),
    issues: Array.from({ length: 10 }, (_, i) => ({ page: i + 1, type: 'crowded', detail: 'd' + i })),
    params: { size: 99, lineSpacing: 0.1, width: 999, margins: { top: -5, bottom: 100, left: 3, right: 4 } },
    expectedPages: 500,
    confidence: 9,
  }, { size: 6, lineSpacing: 1.7, width: 170, margins: { top: 2, bottom: 2, left: 2, right: 2 } });

  assert.strictEqual(out.diagnosis.length, 300);
  assert.strictEqual(out.issues.length, 6);
  assert.strictEqual(out.params.size, 12);
  assert.strictEqual(out.params.lineSpacing, 1.1);
  assert.strictEqual(out.params.width, 190);
  assert.deepStrictEqual(out.params.margins, { top: 0, bottom: 40, left: 3, right: 4 });
  assert.strictEqual(out.expectedPages, 99);
  assert.strictEqual(out.confidence, 1);
});

test('sanitizeResult 无参数时 params 为 null', () => {
  const svc = build({});
  const out = svc.sanitizeResult({ diagnosis: 'ok', issues: [] }, {});
  assert.strictEqual(out.params, null);
  assert.strictEqual(out.expectedPages, 1);
});

test('系统提示词包含 JSON 输出约定', () => {
  assert.ok(AI_PROMPT.includes('JSON'));
  assert.ok(AI_PROMPT.includes('diagnosis'));
  assert.ok(AI_PROMPT.includes('lineSpacing'));
});
