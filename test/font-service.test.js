'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFontService } = require('../lib/font-service');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-fonts-'));
  const fontsDir = path.join(dir, 'fonts');
  fs.mkdirSync(fontsDir, { recursive: true });
  fs.writeFileSync(path.join(fontsDir, 'b-hand.gfont'), 'bbb');
  fs.writeFileSync(path.join(fontsDir, 'a-hand.gfont'), 'aa');
  fs.writeFileSync(path.join(fontsDir, 'readme.txt'), 'not a font');

  let loads = 0;
  const root = path.join(dir, 'app');
  fs.mkdirSync(path.join(root, 'fonts'), { recursive: true });
  const installDir = path.join(root, 'fonts');
  const svc = createFontService({
    dataDir: dir,
    root,
    hw: {
      FONT_DIR: path.join(dir, 'hw-fonts'),
      loadFont(f) { loads++; return { file: f, loads }; },
    },
  });
  return { dir, fontsDir, installDir, svc, loads: () => loads };
}

test('扫描只收集 .gfont 并按名称排序', () => {
  const { svc } = setup();
  const list = svc.scan(true);
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list.map((f) => f.name), ['a-hand.gfont', 'b-hand.gfont']);
  for (const f of list) {
    assert.ok(path.isAbsolute(f.file));
    assert.strictEqual(f.dir, path.dirname(f.file));
    assert.ok(f.bytes > 0);
  }
});

test('未指定字体时回退到列表第一个', () => {
  const { svc } = setup();
  const files = svc.resolve();
  assert.strictEqual(files.length, 1);
  assert.ok(files[0].endsWith('a-hand.gfont'));
});

test('指定字体路径转成绝对路径', () => {
  const { dir, svc } = setup();
  const rel = path.relative(process.cwd(), path.join(dir, 'fonts', 'b-hand.gfont'));
  const files = svc.resolve([rel]);
  assert.strictEqual(files[0], path.join(dir, 'fonts', 'b-hand.gfont'));
});

test('字体对象按路径缓存，重复加载不重复解析', () => {
  const { fontsDir, svc, loads } = setup();
  const file = path.join(fontsDir, 'a-hand.gfont');
  const a = svc.load(file);
  const b = svc.load(file);
  assert.strictEqual(a, b);
  assert.strictEqual(loads(), 1);
});

test('缓存失效后重新解析字体', () => {
  const { fontsDir, svc, loads } = setup();
  const file = path.join(fontsDir, 'a-hand.gfont');
  const a = svc.load(file);
  svc.invalidate(file);
  const b = svc.load(file);
  assert.notStrictEqual(a, b);
  assert.strictEqual(loads(), 2);
});

test('加载不存在的字体给出可读错误', () => {
  const { svc } = setup();
  assert.throws(() => svc.load(path.join(os.tmpdir(), 'nope-xyz.gfont')), /字体不存在/);
});

test('删除保护：只允许字体目录内的 .gfont', () => {
  const { svc, fontsDir, dir } = setup();
  assert.strictEqual(svc.deletable(path.join(fontsDir, 'a-hand.gfont')), true);
  assert.strictEqual(svc.deletable(path.join(fontsDir, 'readme.txt')), false);
  assert.strictEqual(svc.deletable(path.join(dir, 'outside.gfont')), false);
});

test('删除保护：拒绝 traversal 与同名前缀兄弟目录', () => {
  const { svc, fontsDir, dir } = setup();
  assert.strictEqual(svc.deletable(path.join(fontsDir, '..', 'outside.gfont')), false);
  assert.strictEqual(svc.deletable(path.join(dir, 'fonts-evil', 'x.gfont')), false);
});

test('删除保护：安装目录字体只读', () => {
  const { svc, installDir } = setup();
  assert.strictEqual(svc.deletable(path.join(installDir, '标准字体.gfont')), false);
});
