'use strict';
/*
  Electron 外壳：把本地服务裹进一个独立窗口，双击即用。

  - 先检测 8899 是否已被占用（比如命令行已经起了一个），占用就直接连上
  - 否则由本进程启动 server.js 的 HTTP 服务，再打开窗口
  - 关闭窗口即退出，串口随之释放
*/

const { app, BrowserWindow, Menu, dialog, shell, ipcMain, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 8899);
const URL_BASE = `http://127.0.0.1:${PORT}`;

function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ port, host: '127.0.0.1' });
    const done = (v) => { try { sock.destroy(); } catch (e) { /* ignore */ } resolve(v); };
    sock.setTimeout(500);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

let win = null;

// 热更新目录：userData/hot/<版本>/，由本地服务下载并解压
function hotServerRoot() {
  const hotDir = path.join(app.getPath('userData'), 'hot');
  const current = path.join(hotDir, 'current.json');
  try {
    const cur = JSON.parse(fs.readFileSync(current, 'utf8'));
    const dir = String(cur.dir || cur.version || '').replace(/[^\w.-]/g, '');
    if (!dir) return null;
    const root = path.resolve(hotDir, dir);
    if (!root.startsWith(path.resolve(hotDir) + path.sep)) return null;
    if (!fs.existsSync(path.join(root, 'server.js'))) return null;
    if (!fs.existsSync(path.join(root, 'public', 'index.html'))) return null;
    return root;
  } catch (e) {
    return null;
  }
}

function markHotFailed() {
  try {
    const current = path.join(app.getPath('userData'), 'hot', 'current.json');
    fs.renameSync(current, current + '.failed-' + Date.now());
  } catch (e) { /* ignore */ }
}

async function ensureServer() {
  if (await portInUse(PORT)) {
    console.log(`[app] ${PORT} 已被占用，直接连接现有服务`);
    return;
  }
  // 配置和输出写到用户目录，字体可以从「安装目录/fonts」或用户目录加载
  process.env.WB_DATA_DIR = app.getPath('userData');
  process.env.WB_FONT_DIRS = [
    path.join(app.getPath('userData'), 'fonts'),
    path.join(path.dirname(process.execPath), 'fonts'),
  ].join(path.delimiter);

  // 热更新目录里的 server.js 仍要能用到安装包内的 node_modules
  process.env.NODE_PATH = [
    path.join(app.getAppPath(), 'node_modules'),
    process.env.NODE_PATH || '',
  ].filter(Boolean).join(path.delimiter);
  require('module').Module._initPaths();

  const hot = hotServerRoot();
  if (hot) {
    try {
      const { start } = require(path.join(hot, 'server.js'));
      await start(PORT, '127.0.0.1');
      console.log('[app] 使用热更新版本', hot);
      return;
    } catch (e) {
      console.error('[app] 热更新启动失败，回退安装版本', e);
      markHotFailed();
    }
  }

  const { start } = require(path.join(__dirname, '..', 'server.js'));
  await start(PORT, '127.0.0.1');
}

// 更新完成后由页面调用，重启应用让新的 server.js / 页面生效
ipcMain.on('wb:restart', () => {
  // 直接 relaunch + exit 时，新进程可能比旧进程更早申请单实例锁，
  // 导致新进程刚启动就退出，表现为“更新后软件关闭、不再自动打开”。
  // 这里改由独立进程延迟拉起，等旧实例完全退出、锁释放后再启动。
  const exe = process.execPath.replace(/'/g, "''");
  const appPath = app.getAppPath().replace(/'/g, "''");
  const launch = app.isPackaged
    ? `Start-Process -FilePath '${exe}'`
    : `Start-Process -FilePath '${exe}' -ArgumentList '"${appPath}"'`;
  try {
    spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-Command', `Start-Sleep -Milliseconds 1500; ${launch}`,
    ], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.exit(0), 300);
  } catch (e) {
    app.relaunch();
    app.exit(0);
  }
});

// 下载好的安装包交给系统安装器，然后退出本程序
ipcMain.on('wb:install', (e, file) => {
  try {
    const updates = path.resolve(app.getPath('userData'), 'updates');
    const abs = path.resolve(String(file || ''));
    if (!abs.startsWith(updates + path.sep) || !/\.exe$/i.test(abs)) {
      throw new Error('安装包路径无效');
    }
    const child = spawn(abs, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    setTimeout(() => app.quit(), 1200);
  } catch (err) {
    dialog.showErrorBox('安装更新失败', err.message);
  }
});

function createWindow() {
  // 小屏笔记本（如 1024×768 / 1280×720）上窗口不能超出可用工作区，
  // 否则底栏会被任务栏挡住、右侧面板会跑到屏幕外
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(1440, Math.max(960, wa.width - 24));
  const height = Math.min(900, Math.max(600, wa.height - 24));
  win = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(960, wa.width),
    minHeight: Math.min(600, wa.height),
    backgroundColor: '#0c0e12',
    title: '写字机工作台',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);

  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(URL_BASE)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      win.webContents.toggleDevTools();
      e.preventDefault();
    }
  });

  win.on('closed', () => { win = null; });

  win.loadURL(URL_BASE);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      await ensureServer();
    } catch (e) {
      dialog.showErrorBox('启动失败', `本地服务未能启动：${e.message}\n\n端口 ${PORT} 可能被占用。`);
      app.quit();
      return;
    }
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
}
