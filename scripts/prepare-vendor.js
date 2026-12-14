'use strict';
/*
  打包前把排版引擎复制进 vendor/。
  开发时 server.js 优先用 ../写字机控制/hwgen.js，打包后 asar 里访问不到上级目录，
  就落到这份副本上。源文件只有一份，这里只是构建产物。
*/

const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'vendor');

const files = [
  [path.join(__dirname, '..', '..', '写字机控制', 'hwgen.js'), 'hwgen.js'],
  [path.join(__dirname, '..', '..', '写字机控制', 'hershey.js'), 'hershey.js'],
  [path.join(__dirname, '..', '..', '字体转换器', 'ttf2gfont.js'), 'ttf2gfont.js'],
];

fs.mkdirSync(dir, { recursive: true });
for (const [src, name] of files) {
  if (!fs.existsSync(src)) {
    console.warn('[prepare] 未找到 ' + src + '，跳过');
    continue;
  }
  fs.copyFileSync(src, path.join(dir, name));
  console.log('[prepare] ' + name + ' -> vendor/' + name);
}
