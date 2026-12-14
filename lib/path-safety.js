'use strict';
const path = require('path');

// 严格判断 target 是否在 root 目录内部；同名前缀的兄弟目录、../ 越界都不算
function isInside(root, target) {
  const base = path.resolve(root);
  const abs = path.resolve(target);
  const rel = path.relative(base, abs);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

module.exports = { isInside };
