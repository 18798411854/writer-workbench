'use strict';
/*
  logger.js —— 文件日志

  控制台照常输出，同时按天写入 data/logs/app-YYYY-MM-DD.log，只保留最近 N 天。
  排查用户问题时让用户把日志文件发过来即可，不必远程连电脑。
*/

const fs = require('fs');
const path = require('path');

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function safeString(v) {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack || v.message;
  try {
    return JSON.stringify(v);
  } catch (e) {
    return String(v);
  }
}

function createLogger(dir, options) {
  const keepDays = Math.max(1, Number((options && options.keepDays) || 7));
  const filePrefix = (options && options.prefix) || 'app';

  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 目录不可写时只输出控制台 */ }

  function fileFor(day) {
    return path.join(dir, `${filePrefix}-${day}.log`);
  }

  function prune() {
    try {
      const files = fs.readdirSync(dir)
        .filter((f) => f.startsWith(filePrefix + '-') && f.endsWith('.log'))
        .sort();
      while (files.length > keepDays) {
        try { fs.unlinkSync(path.join(dir, files.shift())); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  }

  let lastPruneDay = '';

  function write(level, args) {
    const now = new Date();
    const day = stamp(now);
    const line = `${now.toISOString()} [${level}] ${args.map(safeString).join(' ')}`;
    try {
      fs.appendFileSync(fileFor(day), line + '\n', 'utf8');
    } catch (e) { /* 写盘失败不影响主流程 */ }
    if (day !== lastPruneDay) {
      lastPruneDay = day;
      prune();
    }
  }

  return {
    dir,
    info(...args) { write('INFO', args); },
    warn(...args) { write('WARN', args); },
    error(...args) { write('ERROR', args); },
    // 未捕获异常也要落盘，否则进程直接退出时一无所有
    attachProcess() {
      process.on('uncaughtException', (err) => {
        write('FATAL', ['uncaughtException', err]);
        console.error(err);
      });
      process.on('unhandledRejection', (reason) => {
        write('FATAL', ['unhandledRejection', reason]);
        console.error(reason);
      });
    },
  };
}

module.exports = { createLogger };
