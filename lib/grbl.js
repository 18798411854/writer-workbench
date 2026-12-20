'use strict';
/*
  grbl.js —— GRBL 1.1 串口控制

  能力：
    连接/断开、状态轮询（?）、点动、抬落笔、设零点、解锁、
    流控式 G-code 发送（ok 计数 + 在途窗口），暂停 / 继续 / 紧急停止。

  事件：
    log      文本日志
    state    {state, mpos, wpos}
    progress {sent, total, elapsed}
    done     {ok, stopped}
    close
*/

const { EventEmitter } = require('events');

let SerialPort = null;
let serialLoadError = '';
try {
  ({ SerialPort } = require('serialport'));
} catch (e) {
  serialLoadError = e.message;
}

const COORD_RE = /(?:MPos|WPos):([-\d.]+),([-\d.]+),([-\d.]+)/;

class Grbl extends EventEmitter {
  constructor(cfg = {}, hooks = {}) {
    super();
    // 测试接缝：可注入假的 SerialPort 构造函数，不改变默认（null 时走真实串口）
    this.serialFactory = typeof hooks.serialFactory === 'function' ? hooks.serialFactory : null;
    this.cfg = {
      baudRate: 115200,
      penUp: 0,
      penDown: 4,
      zFeed: 10000,
      jogFeed: 4000,
      // 行数窗口：固件接收缓冲足够容纳 3 行（约 90 字节），
      // 前提是流控里的 ok 计数正确（见 _write 的实时指令处理）。
      window: 3,
      // 抬/落笔后的停留（秒）：默认关闭，避免每笔停顿造成书写顿挫；需要时可配置开启。
      dwellDown: 0,
      dwellUp: 0,
      lineDelay: 0,
      pollInterval: 30,
      ...cfg,
    };

    this.port = null;
    this.connected = false;
    this.portPath = '';
    this.state = 'Disconnected';
    this.mpos = { x: 0, y: 0, z: 0 };
    this.wpos = { x: 0, y: 0, z: 0 };
    this.reportMode = 'MPos';
    this.offset = { x: 0, y: 0, z: 0 };

    this.rx = '';
    this.inflight = 0;
    this.queue = [];
    this.sent = 0;
    this.total = 0;
    this.doneCount = 0;
    this.running = false;
    this.paused = false;
    // unknown / up / down：手动落笔、抬笔和书写结束后更新，设零点前据此拦截
    this.penState = 'unknown';
    this.startedAt = 0;
    this.lastSentAt = 0;

    this.waiters = [];
    this.pollTimer = null;
    this.lastLine = '';
    this.retries = 0;
    this.inflightLines = [];
    this.pausePos = null;
  }

  static available() { return !!SerialPort; }
  static loadError() { return serialLoadError; }

  static async list() {
    if (!SerialPort) return [];
    const ports = await SerialPort.list();
    return ports.map((p) => ({
      path: p.path,
      manufacturer: p.manufacturer || '',
      serialNumber: p.serialNumber || '',
    }));
  }

  /* ---------------- 连接 ---------------- */

  async connect(portPath, baudRate) {
    if (!SerialPort && !this.serialFactory) {
      throw new Error('serialport 未安装或加载失败：' + serialLoadError);
    }
    // 断线后重新连接时不能丢掉正在写的任务，否则没法从断开处继续
    await this.disconnect({ keepJob: this.running });

    const baud = Number(baudRate) || this.cfg.baudRate;
    const opts = { path: portPath, baudRate: baud, autoOpen: false };
    const sp = this.serialFactory ? this.serialFactory(opts) : new SerialPort(opts);

    await new Promise((resolve, reject) => {
      sp.open((err) => (err ? reject(err) : resolve()));
    });

    this.port = sp;
    this.portPath = portPath;
    this.connected = true;
    this.state = 'Idle';
    this.reportMode = 'MPos';
    this.offset = { x: 0, y: 0, z: 0 };
    this.wpos = { x: 0, y: 0, z: 0 };
    this.penState = 'unknown';

    sp.on('data', (buf) => this._onData(buf));
    sp.on('error', (e) => {
      this.emit('log', '串口错误: ' + (e && e.message ? e.message : e));
    });
    sp.on('close', () => this._onPortClose());

    this.emit('log', `已打开 ${portPath} @ ${baud}`);
    // Arduino 开串口会复位，等它打印欢迎信息
    await new Promise((r) => setTimeout(r, 1500));
    this.rx = '';
    this._write('?');
    this._startPoll();
    return this.snapshot();
  }

  async disconnect(opts = {}) {
    // 断线重连时保留任务；用户主动断开时才清空
    const keepJob = !!(opts.keepJob && this.running);
    this._clearPoll();
    if (!keepJob) {
      this.queue = [];
      this.running = false;
      this.paused = false;
    }
    this.inflight = 0;
    this.inflightLines = [];
    this.retries = 0;
    this.waiters.splice(0).forEach((w) => {
      clearTimeout(w.timer);
      w.reject(new Error('已断开连接'));
    });
    const sp = this.port;
    this.port = null;
    if (sp) {
      await new Promise((resolve) => {
        if (!sp.isOpen) return resolve();
        sp.close(() => resolve());
      });
    }
    this.connected = false;
    this.state = 'Disconnected';
    this.penState = 'unknown';
    this.emit('state', this.snapshot());
  }

  /* 串口意外断开：正在书写时自动暂停并保留任务，插回后点「继续」接着写 */
  _onPortClose() {
    const wasRunning = this.running;
    this.connected = false;
    this.state = 'Disconnected';
    // 断开后无法确认笔的实际高度，重新连接前一律按未知处理
    this.penState = 'unknown';
    this._clearPoll();
    if (wasRunning) {
      // 已发出但没等到 ok 的行放回队首，继续时重发。
      // G-code 全是绝对坐标，重发已执行过的行是安全的（原地不动）。
      const unacked = this.inflightLines.slice();
      this.queue = unacked.concat(this.queue);
      this.sent = Math.max(0, this.sent - unacked.length);
      this.inflight = 0;
      this.inflightLines = [];
      this.retries = 0;
      this.paused = true;
      this.pausePos = { ...this.mpos };
      this.emit('log', '串口连接断开，已自动暂停；插回机器后点「继续」接着写');
      this.emit('progress', this.progress());
    }
    this.emit('state', this.snapshot());
    this.emit('close');
  }

  _write(line) {
    if (!this.port || !this.port.isOpen) return false;
    this.lastLine = line;
    // 实时指令（? ! ~ 软复位）不能带换行：这台固件会把实时指令后面的空行
    // 当成一条指令再回一个 ok，多余的 ok 会让流控提前放行，
    // 结果就是缓冲区溢出、两行粘连，报 Invalid gcode ID:24 / Bad number format。
    if (/^[!~?]$/.test(line) || line === '\x18') {
      this.port.write(line);
    } else {
      this.port.write(line + '\n');
    }
    return true;
  }

  /* ---------------- 接收解析 ---------------- */

  _onData(buf) {
    this.rx += buf.toString('utf8');
    let idx;
    while ((idx = this.rx.indexOf('\n')) >= 0) {
      const line = this.rx.slice(0, idx).replace(/\r/g, '').trim();
      this.rx = this.rx.slice(idx + 1);
      if (line) this._onLine(line);
    }
    if (this.rx.length > 8192) this.rx = '';
  }

  _onLine(line) {
    if (line === 'ok') {
      if (this.inflight > 0) {
        this.inflight--;
        this.inflightLines.shift();
        this.retries = 0;
      } else if (this.waiters.length) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve('ok');
      }
      if (this.running) {
        // 可选的行间延时，给固件留出解析/规划时间
        if (this.cfg.lineDelay > 0) {
          setTimeout(() => { if (this.running) this._kick(); }, this.cfg.lineDelay);
        } else {
          this._kick();
        }
      }
      return;
    }

    if (line.startsWith('error:')) {
      if (this.inflight > 0) this.inflight--;
      const bad = this.inflightLines.length ? this.inflightLines.shift() : '';
      if (this.sent > 0) this.sent--; // 重发不重复计入进度
      this.emit('log', '设备返回 ' + line + (bad ? '｜当前行: ' + bad : ''));
      const locked = /^error:9\b/.test(line); // 9 = G-code locked（设备已告警）
      // 固件偶发拒收，自动重发同一行（最多 3 次）；锁定状态重发没有意义
      // 同一行前两次 error 自动重发；连续第 3 次 error 立即中止并软复位
      if (this.running && bad && !locked && this.retries < 2) {
        this.retries++;
        this.queue.unshift(bad);
        this._kick();
        return;
      }
      this.retries = 0;
      if (this.running) {
        this._abort(
          locked ? '设备已进入告警/锁定状态，书写中止' : '固件拒绝执行，已中止书写（最后一行见上）',
          !locked
        );
        return;
      }
      if (this.waiters.length) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.reject(new Error(line));
      }
      return;
    }

    if (line.startsWith('ALARM')) {
      this.emit('log', '设备告警 ' + line);
      return;
    }

    if (line.startsWith('<')) {
      const end = line.lastIndexOf('>');
      const body = line.slice(1, end < 0 ? line.length : end);
      const parts = body.split('|');
      const st = parts[0] || 'Unknown';
      this.state = st;
      const m = COORD_RE.exec(body);
      if (m) {
        const p = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
        if (body.includes('WPos')) {
          this.reportMode = 'WPos';
          this.wpos = p;
          this.mpos = { x: p.x + this.offset.x, y: p.y + this.offset.y, z: p.z + this.offset.z };
        } else {
          this.reportMode = 'MPos';
          this.mpos = p;
          this.wpos = { x: p.x - this.offset.x, y: p.y - this.offset.y, z: p.z - this.offset.z };
        }
      }
      if (st === 'Alarm' && this.running) {
        this._abort('设备进入 ALARM 状态，书写中止（排除故障后点「解锁」）', false);
      }
      this.emit('state', this.snapshot());
      return;
    }

    if (line.startsWith('[MSG:') || line.startsWith('Grbl ') || /^\[.*\]$/.test(line)) {
      this.emit('log', line);
    }
  }

  _startPoll() {
    this._clearPoll();
    this.pollTick = 0;
    this.pollTimer = setInterval(() => {
      if (!this.connected) return;
      this.pollTick++;
      // 这颗 CH340 空闲时收数据要等下一次写入才上报，所以运行中/等回执时
      // 必须高频发实时查询来“唤醒”接收；空闲时降到约 300ms 一次即可。
      if (!this.running && !this.waiters.length && this.pollTick % 10 !== 0) return;
      this._write('?');
    }, this.cfg.pollInterval || 30);
  }

  _clearPoll() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  snapshot() {
    return {
      connected: this.connected,
      port: this.portPath,
      state: this.state,
      mpos: this.mpos,
      wpos: this.wpos,
      running: this.running,
      paused: this.paused,
      penState: this.penState,
      sent: this.sent,
      total: this.total,
      lastLine: this.lastLine,
      serial: Grbl.available(),
    };
  }

  /* ---------------- 单条命令 ---------------- */

  command(line, timeout = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error('设备未连接'));
      if (this.running && !this.paused) {
        // 运行中只允许实时指令（!、~、?）
        if (!/^[!~?]$/.test(line)) return reject(new Error('正在书写，请先暂停或停止'));
      }
      const w = { resolve, reject, timer: null };
      w.timer = setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error('命令超时: ' + line));
      }, timeout);
      this.waiters.push(w);
      this._write(line);
    });
  }

  async jog({ x = 0, y = 0, z = 0, feed } = {}) {
    const f = Number(feed) || this.cfg.jogFeed;
    const parts = [];
    if (x) parts.push('X' + Number(x).toFixed(3));
    if (y) parts.push('Y' + Number(y).toFixed(3));
    if (z) parts.push('Z' + Number(z).toFixed(3));
    if (!parts.length) return 'noop';
    const zOnly = !x && !y && z;
    await this.command(`G91 G1 ${parts.join(' ')} F${zOnly ? this.cfg.zFeed : f}`);
    await this.command('G90');
    return 'ok';
  }

  async pen(down) {
    const z = down ? this.cfg.penDown : this.cfg.penUp;
    await this.command(`G90 G1 Z${z} F${this.cfg.zFeed}`);
    this.penState = down ? 'down' : 'up';
    // 落笔后等墨触纸、抬笔后等笔尖离纸，再允许后续动作
    const dwell = Number(down ? this.cfg.dwellDown : this.cfg.dwellUp);
    if (Number.isFinite(dwell) && dwell > 0) await this.command(`G4 P${dwell}`);
    return 'ok';
  }

  /*
    设零点前必须确认笔已抬起：运行中拒绝；
    已知笔在纸面上（刚手动落笔）拒绝；状态未知时必须由调用方显式确认。
  */
  async zero(opts = {}) {
    if (this.running) throw new Error('正在书写，请先停止再设零点');
    if (this.penState === 'down') throw new Error('笔还在纸面上，请先抬笔再设零点');
    if (opts.confirmPenUp !== true) throw new Error('请先确认笔已抬起再设零点');
    await this.command('G90');
    // 当前抬笔位置同时作为 X/Y/Z 零点：
    // 上一次书写中止/告警后，固件的 Z 坐标和实物位置可能不一致，
    // 重新认零点后 penUp=0、penDown=4 才是相对当前笔高的真实位移。
    await this.command('G10 L20 P1 X0 Y0 Z0');
    if (this.reportMode === 'MPos') {
      this.offset = { x: this.mpos.x, y: this.mpos.y, z: this.mpos.z };
    }
    this.wpos = { x: 0, y: 0, z: 0 };
    this.penState = 'up';
    return 'ok';
  }

  async unlock() {
    await this.command('$X');
    return 'ok';
  }

  async settings() {
    return this.command('$$', 8000);
  }

  /* ---------------- 流式书写 ---------------- */

  run(lines, opt = {}) {
    if (!this.connected) throw new Error('设备未连接');
    if (this.running) throw new Error('已有任务在书写');

    const dryRun = !!opt.dryRun;
    const base = [
      'G21',
      'G90',
      'G94',
      `G0 Z${Number(this.cfg.penUp)}`,
    ];

    let body = lines
      .map((s) => String(s).trim())
      .filter((s) => s && !s.startsWith(';'));

    if (dryRun) {
      // 试运行不落笔：剔除 G4 停留与纯 Z 指令，只保留 XY 空走/轨迹，
      // 否则笔悬空时仍会按笔画逐条干等，看起来一顿一顿。
      body = body.flatMap((l) => {
        if (/^G4\b/i.test(l)) return [];
        if (/^G\d+(?:\.\d+)?\s+Z[-\d.]+\s*(?:F[\d.]+)?$/i.test(l)) return [];
        const s = l.replace(/\s*Z[-\d.]+/gi, '').replace(/\s{2,}/g, ' ').trim();
        return s ? [s] : [];
      });
    }

    this.queue = base.concat(body);
    this.total = this.queue.length;
    this.sent = 0;
    this.paused = false;
    this.running = true;
    // 书写过程中笔会多次落纸；运行期间禁止设零点，结束后再改为 up
    this.penState = 'down';
    this.inflightLines = [];
    this.retries = 0;
    this.pausePos = null;
    this.startedAt = Date.now();
    this.emit('log', `开始${dryRun ? '试运行（不落笔）' : '书写'}：${this.total} 行`);
    this.emit('progress', this.progress());
    this._kick();
    return { total: this.total, dryRun };
  }

  _abort(reason, sendReset) {
    if (sendReset) this._write('\x18'); // Ctrl-X 软复位，立刻停止运动
    this.running = false;
    this.paused = false;
    // 软复位后笔可能停在纸面上，具体高度未知
    this.penState = 'unknown';
    this.queue = [];
    this.inflight = 0;
    this.inflightLines = [];
    this.retries = 0;
    this.emit('log', reason);
    this.emit('progress', this.progress());
    this.emit('done', { ok: false, stopped: true, error: reason });
  }

  _kick() {
    // 串口没打开时不能发，也不能消耗队列：断线暂停后等「继续」重新连接再发
    if (!this.port || !this.port.isOpen) return;
    while (this.running && !this.paused && this.inflight < this.cfg.window && this.queue.length) {
      const line = this.queue.shift();
      this._write(line);
      this.inflightLines.push(line);
      this.inflight++;
      this.sent++;
    }

    this.emit('progress', this.progress());

    if (this.running && !this.queue.length && this.inflight === 0) {
      this.running = false;
      this.state = 'Idle';
      // G-code 末尾会把笔抬到安全高度
      this.penState = 'up';
      const elapsed = (Date.now() - this.startedAt) / 1000;
      this.emit('log', `完成，用时 ${elapsed.toFixed(0)} 秒`);
      this.emit('done', { ok: true, stopped: false, elapsed });
    }
  }

  progress() {
    const elapsed = this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0;
    const remain = this.sent > 0 && this.total > this.sent
      ? (elapsed / this.sent) * (this.total - this.sent)
      : 0;
    return {
      sent: this.sent,
      total: this.total,
      running: this.running,
      paused: this.paused,
      elapsed: Math.round(elapsed),
      remain: Math.round(remain),
    };
  }

  pause() {
    if (!this.running || this.paused) return 'noop';
    this.paused = true;
    this._write('!');
    this.emit('log', '已暂停（进给保持）');
    this.emit('progress', this.progress());
    return 'paused';
  }

  resume() {
    if (!this.running || !this.paused) return 'noop';
    if (!this.connected) throw new Error('设备未连接，请先连接机器');
    this.paused = false;
    this._write('~');
    this.emit('log', '继续');
    this._kick();
    return 'running';
  }

  async stop() {
    if (!this.connected) {
      // 断线暂停中也能取消任务（机器收不到指令，只清本地队列）
      const had = this.running;
      this.running = false;
      this.paused = false;
      this.penState = 'unknown';
      this.queue = [];
      this.inflight = 0;
      this.inflightLines = [];
      this.retries = 0;
      this.pausePos = null;
      if (had) {
        this.emit('progress', this.progress());
        this.emit('done', { ok: false, stopped: true });
      }
      return 'stopped';
    }
    this._write('!');
    await new Promise((r) => setTimeout(r, 180));
    this.queue = [];
    this.running = false;
    this.paused = false;
    this.inflight = 0;
    this.inflightLines = [];
    this.retries = 0;
    this.port.write(Buffer.from([0x18])); // Ctrl-X 软复位，立刻切断运动
    this.emit('log', '已紧急停止');
    this.emit('progress', this.progress());

    await new Promise((r) => setTimeout(r, 1600));
    this.inflight = 0;
    this.waiters.splice(0).forEach((w) => {
      clearTimeout(w.timer);
      w.reject(new Error('已停止'));
    });
    // 复位后先把笔抬起来，避免停在纸面上
    try {
      if (this.state === 'Alarm') await this.command('$X', 5000);
      await this.command(`G90 G1 Z${Number(this.cfg.penUp)} F${this.cfg.zFeed}`, 8000);
      const dwell = Number(this.cfg.dwellUp);
      if (Number.isFinite(dwell) && dwell > 0) await this.command(`G4 P${dwell}`, 8000);
      this.penState = 'up';
    } catch (e) {
      this.penState = 'unknown';
      this.emit('log', '停止后抬笔失败: ' + e.message);
    }
    this.emit('done', { ok: false, stopped: true });
    return 'stopped';
  }
}

module.exports = { Grbl };
