'use strict';
/**
 * main.js — 幻响影音主进程
 *
 * 架构：Electron 主进程 spawn mpv.exe（--wid 嵌入渲染），
 *       通过 JSON IPC 管道双向通信，渲染进程只做 UI。
 *
 * 路径解析：开发态用 __dirname/..；打包后用 process.resourcesPath。
 *
 * 注意：某些第三方软件会设置 ELECTRON_RUN_AS_NODE=1，
 *      那会让 Electron 退化成纯 Node 并立即退出。
 *      Electron 在读取该变量后才会加载本文件，所以这里已无法补救——
 *      防御措施见 README「如果双击没反应」一节。
 */
const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, screen, session, sharedTexture } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { spawn, execFileSync, execFile } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const FMT = require('./formats');
const SETTINGS = require('./settings');
const SUB = require('./subtitle');
const { initUpdater } = require('./updater');

// 自动更新控制器（打包态且配置了更新源时由 app.whenReady 初始化）
let updaterCtl = null;

// ── 路径解析（开发态 vs 打包态）──────────────────────────────────────────
const DEV_ROOT = path.resolve(__dirname, '..');
const isPacked = app.isPackaged;

// 测试隔离：发布冒烟/自动化用独立 userData，不碰用户真实设置，也隔离单实例锁
// （必须在 requestSingleInstanceLock 之前设置）
if (process.env.HX_USERDATA) {
  try { app.setPath('userData', path.resolve(process.env.HX_USERDATA)); } catch {}
}

// 打包后 asar 内的文件用 app.getAppPath()
const APP_ROOT = isPacked ? app.getAppPath() : DEV_ROOT;
// 外部资源（mpv.exe）在打包后位于 resources/ 下
const RES_ROOT = isPacked ? process.resourcesPath : DEV_ROOT;

// ── mpv 输入配置（鼠标绑定）──────────────────────────────────────────
// 背景：mpv 子窗口盖在画面上，鼠标事件由 mpv 接收。
// 方案：让 mpv 自己处理播放控制（零延迟），需要弹菜单的事件回传给 Electron。
// 文件在运行时生成到 userData，避免 asar 打包后 mpv 读不到。
let MPV_INPUT_CONF = null;
let MPV_INPUT_LUA = null;

function ensureMpvInputFiles() {
  try {
    const dir = app.getPath('userData');
    MPV_INPUT_CONF = path.join(dir, 'mpv-input.conf');
    MPV_INPUT_LUA = path.join(dir, 'mpv-input.lua');

    // 鼠标绑定：
    //   滚轮      → 音量 ±5（Shift 精调 ±1 由 mpv 无法区分，用 Ctrl 快进替代）
    //   左键      → 播放/暂停
    //   左键双击  → 全屏
    //   中键      → 静音
    //   右键      → 回传事件，由 Electron 弹菜单
    //   Ctrl+滚轮 → 快进/快退
    const conf = [
      'WHEEL_UP      add volume 5',
      'WHEEL_DOWN    add volume -5',
      'MBTN_LEFT     cycle pause',
      'MBTN_LEFT_DBL cycle fullscreen',
      'MBTN_MID      cycle mute',
      'MBTN_RIGHT    script-message hx-right-click',
      'MBTN_FORWARD  script-message hx-next',
      'MBTN_BACK     script-message hx-prev',
      '',
    ].join('\n');

    // Lua：把需要 Electron 处理的事件写到 stderr（Electron 已接管 mpv 的 stderr）
    const lua = [
      '-- HuanXiang Player: mpv -> Electron event bridge',
      'local function emit(name, val)',
      '  io.stderr:write("HXEVT:" .. name .. ":" .. tostring(val or "") .. "\\n")',
      '  io.stderr:flush()',
      'end',
      '',
      '-- mouse events back to Electron',
      'mp.register_script_message("hx-right-click", function() emit("rightclick") end)',
      'mp.register_script_message("hx-dblclick", function() emit("dblclick") end)',
      'mp.register_script_message("hx-next", function() emit("next") end)',
      'mp.register_script_message("hx-prev", function() emit("prev") end)',
      '',
      '-- left button: notify Electron, which runs a native drag loop',
      'mp.add_key_binding("MBTN_LEFT", "hx-press", function()',
      '  emit("press")',
      'end)',
      '',
      'mp.observe_property("pause", "bool", function(_, v) emit("pause", v) end)',
      '',
    ].join('\n');

    fs.writeFileSync(MPV_INPUT_CONF, conf, 'utf8');
    fs.writeFileSync(MPV_INPUT_LUA, lua, 'utf8');
    bootLog('mpv input files ready:', MPV_INPUT_CONF);
    return true;
  } catch (e) {
    bootLog('ensureMpvInputFiles ERROR:', e.message);
    return false;
  }
}

function findMpvExe() {
  const candidates = [
    path.join(RES_ROOT, 'mpv-full', 'mpv.exe'),
    path.join(RES_ROOT, 'app', 'vendor', 'mpv-full', 'mpv.exe'),
    path.join(APP_ROOT, 'vendor', 'mpv-full', 'mpv.exe'),
    path.join(DEV_ROOT, 'vendor', 'mpv-full', 'mpv.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

const MPV_EXE = findMpvExe();
const PIPE = '\\\\.\\pipe\\huanxiang-mpv';
const PIPE_PREFIX = '\\\\.\\pipe\\';

// ── 启动日志（打包后无 console 时用于诊断）──────────────────────────────
const BOOT_LOG = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'huanxiang-boot.log');
const HX_DEBUG = process.env.HX_DEBUG === '1';
function bootLog(...a) {
  const msg = a.join(' ');
  // 非调试模式只保留关键行（错误/退出/崩溃/阻塞），其余（含每条 renderCmd、每帧诊断）直接返回，
  // 避免 bootLog 的同步 appendFileSync 落在播放热路径上阻塞主进程事件循环。排查时设 HX_DEBUG=1。
  if (!HX_DEBUG && !/ERROR|ERR:|exit|crash|EXIT|UNCAUGHT|did-fail-load|gone|BLOCKED|no single-instance|bad magic|rejected|failed|spawn ERROR|backpressure|render.*gone/.test(msg)) return;
  try {
    fs.appendFileSync(BOOT_LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}
function bootLogDebug(...a) {
  if (!HX_DEBUG) return;
  bootLog(...a);
}

// 清理上次崩溃/强杀遗留的语音识别临时目录
function cleanStaleAsrDirs() {
  try {
    const tmpRoot = os.tmpdir();
    const now = Date.now();
    for (const name of fs.readdirSync(tmpRoot)) {
      if (!name.startsWith('hx-asr-')) continue;
      const full = path.join(tmpRoot, name);
      try {
        const st = fs.statSync(full);
        if (!st.isDirectory()) continue;
        // 只清理超过 10 分钟的（避免误删正在进行的任务）
        if (now - st.mtimeMs < 10 * 60 * 1000) continue;
        fs.rmSync(full, { recursive: true, force: true });
        bootLog('cleaned stale asr dir:', name);
      } catch {}
    }
  } catch (e) {
    bootLog('cleanStaleAsrDirs ERR:', e.message);
  }
}

// 播放时自动加载同名字幕/歌词（无需用户手动点）
async function autoLoadSubtitle(file) {
  try {
    if (!file) return null;
    // 等引擎就绪（最多 6 秒）。libmpv 模式等渲染服务，旧模式等 IPC 管道
    if (USE_LIBMPV) {
      for (let w = 0; w < 24 && !renderSvc; w++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!renderSvc) { bootLog('autoLoadSubtitle: renderSvc not ready'); return null; }
    } else {
      for (let w = 0; w < 24 && !pipeClient; w++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!pipeClient) { bootLog('autoLoadSubtitle: pipe not ready'); return null; }
    }
    const dir = path.dirname(file);
    const base = path.join(dir, path.basename(file, path.extname(file)));
    let found = null;
    for (const p of [base + '.识别字幕.ass', base + '.识别字幕.srt', base + '.lrc']) {
      if (fs.existsSync(p)) { found = p; break; }
    }
    if (!found) {
      for (const ext of ['.srt', '.ass', '.ssa', '.vtt', '.lrc']) {
        for (const suffix of ['', '.zh', '.chs', '.chi', '.cn', '.sc']) {
          const p = base + suffix + ext;
          if (fs.existsSync(p)) { found = p; break; }
        }
        if (found) break;
      }
    }
    if (!found) { bootLog('autoLoadSubtitle: no subtitle found for', path.basename(file)); return null; }
    bootLog('autoLoadSubtitle: found', found);
    await send(['sub-add', found, 'select']);
    bootLog('auto-loaded subtitle:', found);
    if (win && !win.isDestroyed()) {
      win.webContents.send('subtitle:auto-loaded', { file: found });
    }
    return found;
  } catch (e) {
    bootLog('autoLoadSubtitle ERR:', e.message);
    return null;
  }
}


// 日志轮转：上次会话保留为 .prev（崩溃现场不能在用户按提示重启后销毁），
// 超过 2MB 直接丢弃最旧内容（非调试模式本来只记关键行，正常不会到这么大）
try {
  if (fs.existsSync(BOOT_LOG)) {
    const sz = fs.statSync(BOOT_LOG).size;
    if (sz > 2 * 1024 * 1024) fs.rmSync(BOOT_LOG, { force: true });
    else fs.copyFileSync(BOOT_LOG, BOOT_LOG + '.prev');
  }
} catch {}
try { fs.writeFileSync(BOOT_LOG, ''); } catch {}
bootLog('=== BOOT ===');
bootLog('isPackaged:', app.isPackaged);
bootLog('execPath:', process.execPath);
bootLog('resourcesPath:', process.resourcesPath);
bootLog('appPath:', app.getAppPath());
bootLog('MPV_EXE:', MPV_EXE);

let win = null;
let mpv = null;
let pipeClient = null;
let reqId = 0;
const pending = new Map();
const state = {
  file: null, title: null, duration: 0, position: 0,
  paused: true, volume: 100, muted: false, speed: 1,
  width: 0, height: 0, hwdec: '', vo: '', dropped: 0, eof: false,
  engineDown: false,   // 内核是否已崩溃/未就绪
};
// 跨文件保留的播放偏好：新渲染服务启动时重新应用
let userVolume = 100;
let userMuted = false;
let userSpeed = 1;
let audioPrefsTimer = null;

function saveAudioPrefsSoon() {
  if (audioPrefsTimer) return;
  audioPrefsTimer = setTimeout(() => {
    audioPrefsTimer = null;
    try {
      SETTINGS.set({ player: { volume: userVolume, muted: userMuted } });
    } catch {}
  }, 600);
}

// ── mpv JSON IPC ────────────────────────────────────────────────────────
function connectPipe(retries = 40) {
  return new Promise((resolve, reject) => {
    const tryOnce = (n) => {
      const c = net.connect(PIPE);
      c.once('connect', () => { pipeClient = c; attach(c); resolve(c); });
      c.once('error', () => {
        c.destroy();
        if (n <= 0) return reject(new Error('IPC 连接失败'));
        setTimeout(() => tryOnce(n - 1), 150);
      });
    };
    tryOnce(retries);
  });
}

function attach(c) {
  let buf = '';
  c.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try { handleMessage(JSON.parse(line)); } catch { /* 非 JSON 忽略 */ }
    }
  });
  c.on('error', () => {});
  c.on('close', () => { pipeClient = null; });
}

function handleMessage(msg) {
  if (msg.request_id !== undefined && pending.has(msg.request_id)) {
    const { resolve, reject } = pending.get(msg.request_id);
    pending.delete(msg.request_id);
    msg.error === 'success' ? resolve(msg.data) : reject(new Error(msg.error));
    return;
  }
  if (msg.event === 'property-change' && msg.name) {
    applyProp(msg.name, msg.data);
    return;
  }
  // 文件加载完成：刷新一次 duration，避免沿用上一个文件的值
  if (msg.event === 'file-loaded') {
    refreshMeta();
    return;
  }
  if (msg.event === 'end-file') {
    // 注意：循环播放（loop-file / loop-playlist）时 end-file 也会触发，
    // 紧接着会有 start-file 重新开始。这里延迟确认，避免把每次循环误判为播放结束。
    const reason = msg.reason || 'eof';
    if (reason === 'stop' || reason === 'quit') {
      // 手动停止/退出：直接标记
      markFinished();
      return;
    }
    setTimeout(async () => {
      try {
        const stillEof = await getProp('eof-reached');
        const paused = await getProp('pause');
        // 只有同时满足「到尾」+「已暂停」才是真的播放结束；
        // 循环重播时 start-file 会把两者重置。
        if (stillEof === true && paused === true) markFinished();
      } catch { /* mpv 可能已重启 */ }
    }, 320);
    return;
  }
  if (msg.event === 'start-file') {
    state.eof = false;
    state.position = 0;
    state.duration = 0;
    state.paused = false;
    scheduleStatePush();
  }
}

// 文件加载后主动拉一次精确元数据（不依赖属性通知的时序）
async function refreshMeta() {
  const q = async (p) => {
    try { return await send(['get_property', p]); } catch { return null; }
  };
  const [dur, w, h, title] = await Promise.all([
    q('duration'), q('width'), q('height'), q('media-title'),
  ]);
  if (typeof dur === 'number' && dur > 0) state.duration = dur;
  if (typeof w === 'number') state.width = w;
  if (typeof h === 'number') state.height = h;
  if (typeof title === 'string' && title) state.title = title;
  state.eof = false;
  scheduleStatePush();
}

function applyProp(name, val) {
  switch (name) {
    case 'time-pos': state.position = val ?? 0; break;
    case 'duration': state.duration = val ?? 0; break;
    case 'pause': state.paused = !!val; break;
    case 'volume': state.volume = Math.max(0, Math.min(100, Number(val) || 0)); userVolume = state.volume; break;
    case 'mute': state.muted = !!val; userMuted = state.muted; break;
    case 'speed':
      state.speed = val ?? 1;
      userSpeed = Number(state.speed) || 1;
      // 记忆该文件的播放速度（1.0 不记录，节省空间）
      if (state.file && typeof val === 'number') {
        scheduleSpeedSave(val);
      }
      break;
    case 'media-title': state.title = val; break;
    case 'width': state.width = val ?? 0; break;
    case 'height': state.height = val ?? 0; break;
    case 'hwdec-current': state.hwdec = val ?? ''; break;
    case 'mouse-pos':
      // {x, y} 相对 mpv 窗口；转发给 UI 用于全屏控制栏弹出
      if (val && typeof val === 'object' && win && !win.isDestroyed()) {
        win.webContents.send('mpv:event', {
          name: 'mousepos',
          value: `${Math.round(val.x || 0)},${Math.round(val.y || 0)}`,
        });
      }
      break;
    case 'vo-configured': state.vo = val ? 'gpu-next' : ''; break;
    case 'frame-drop-count': state.dropped = val ?? 0; break;
    case 'decoder-frame-drop-count': state.dropped = val ?? 0; break;
    // 双保险：某些容器（AAC/MOV）的 end-file 事件可能晚到或不到，
    // 而 eof-reached 属性变化更可靠。任一触发都算播放结束。
    case 'eof-reached':
      if (val === true) {
        // 同样需要延迟确认（循环播放时会短暂为 true）
        setTimeout(async () => {
          try {
            const stillEof = await getProp('eof-reached');
            const paused = await getProp('pause');
            if (stillEof === true && paused === true) markFinished();
          } catch {}
        }, 320);
      } else if (val === false) {
        state.eof = false;
      }
      break;
    case 'core-idle':
      if (val === true && state.duration > 0 && !state.paused) {
        setTimeout(async () => {
          try {
            const stillIdle = await getProp('core-idle');
            const paused = await getProp('pause');
            if (stillIdle === true && paused === true) markFinished();
          } catch {}
        }, 320);
      }
      break;
    default: return;
  }
  scheduleStatePush();
}

// 统一处理"播放结束"：进度钉满、标记 eof、暂停
function markFinished() {
  if (state.duration > 0) state.position = state.duration;
  state.paused = true;
  state.eof = true;
  scheduleStatePush();
}

// 状态推送做 100ms 节流，避免 time-pos 高频刷爆 IPC
let pushTimer = null;
let pushPending = false;
function scheduleStatePush() {
  if (pushTimer) { pushPending = true; return; }
  pushTimer = setTimeout(() => {
    pushTimer = null;
    if (win && !win.isDestroyed()) win.webContents.send('mpv:state', { ...state });
    if (pushPending) { pushPending = false; scheduleStatePush(); }
  }, 100);
}

// ═══ v14: libmpv 模式 —— 把 mpv IPC 命令翻译成渲染服务命令 ═══════════
// 这样所有既有的 ipcMain handler（走 send()）都能自动适配，不用逐个改。
const renderState = {};   // 由渲染服务的 state 事件更新

function translateToRenderCmd(cmd) {
  if (!Array.isArray(cmd) || !cmd.length) return null;
  const op = cmd[0];
  const rest = cmd.slice(1);

  if (op === 'loadfile') return { cmd: 'load', value: rest[0] };
  if (op === 'seek') {
    const isRel = rest[1] === 'relative';
    return { cmd: isRel ? 'seekRel' : 'seek', value: Number(rest[0]) || 0 };
  }
  if (op === 'sub-add') return { cmd: 'sub', value: rest[0] };
  if (op === 'sub-remove') return { cmd: 'subRemove' };
  if (op === 'cycle') {
    if (rest[0] === 'pause') return { cmd: 'toggle' };
    if (rest[0] === 'audio') return { cmd: 'cycleAudio' };
    if (rest[0] === 'sub') return { cmd: 'cycleSub' };
    return null;
  }
  // libmpv 模式不需要的：keybind / screenshot / window 操作
  if (op === 'keybind' || op === 'screenshot-to-file' || op === 'screenshot' ||
      op === 'set_property' && rest[0] === 'wid') {
    return null;
  }
  if (op === 'set_property') {
    const [name, value] = rest;
    if (name === 'pause') return { cmd: value ? 'pause' : 'play' };
    if (name === 'volume') return { cmd: 'volume', value: Number(value) || 0 };
    if (name === 'speed') return { cmd: 'speed', value: Number(value) || 1 };
    if (name === 'mute') return { cmd: 'mute', value: !!value };
    return { cmd: 'prop', name, value };
  }
  if (op === 'get_property') return { __get: rest[0] };
  return null;
}

function send(cmd) {
  // v14: libmpv 分支
  if (USE_LIBMPV) {
    return new Promise((resolve, reject) => {
      const t = translateToRenderCmd(cmd);
      if (!t) return resolve(true);          // 该模式无关的命令当成功
      if (t.__get) {
        // 先实时查询，查不到再退回缓存
        queryRenderProp(t.__get).then((val) => {
          if (val !== undefined) return resolve(val);
          const v = renderState[t.__get];
          resolve(v === undefined ? null : v);
        }).catch(() => {
          const v = renderState[t.__get];
          resolve(v === undefined ? null : v);
        });
        return;
      }
      if (!renderSvc) return reject(new Error('渲染服务未启动'));
      bootLogDebug('renderCmd ->', JSON.stringify(t));
      const ok = renderCmd(t);
      if (!ok) return reject(new Error('渲染服务未就绪'));
      resolve(true);
    });
    return;   // ← 必须返回，否则会掉进下面的旧 mpv 管道分支（pipeClient 恒为 null）
  }

  return new Promise((resolve, reject) => {
    if (!pipeClient) return reject(new Error('mpv 未连接'));
    const id = ++reqId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error('mpv 超时')); }, 4000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(t); resolve(v); },
      reject: (e) => { clearTimeout(t); reject(e); },
    });
    pipeClient.write(JSON.stringify({ command: cmd, request_id: id }) + '\n');
  });
}

// mpv 自身的日志文件（--no-terminal 时 stderr 是空的，只能靠它排查）
const MPV_LOG = path.join(process.env.TEMP || os.tmpdir(), 'huanxiang-mpv.log');

function readMpvLogTail(lines = 40) {
  try {
    if (!fs.existsSync(MPV_LOG)) return '(无 mpv 日志)';
    const all = fs.readFileSync(MPV_LOG, 'utf8').split('\n').filter(Boolean);
    return all.slice(-lines).join('\n');
  } catch (e) {
    return '(读取 mpv 日志失败: ' + e.message + ')';
  }
}

function setProp(name, value) { return send(['set_property', name, value]); }


async function getProp(name, fallback = null) {
  try { return await send(['get_property', name]); } catch { return fallback; }
}

// ── 输出目录 ────────────────────────────────────────────────────────────
function ensureDir(d) {
  try { fs.mkdirSync(d, { recursive: true }); return true; } catch { return false; }
}

function outputDir(kind) {
  const s = SETTINGS.get();
  const configured = kind === 'recording' ? s.recording.dir : s.screenshot.dir;
  if (configured) {
    if (!fs.existsSync(configured)) ensureDir(configured);
    if (fs.existsSync(configured)) return configured;
  }
  // 优先放在视频同目录
  if (state.file && fs.existsSync(path.dirname(state.file))) {
    const d = path.dirname(state.file);
    if (ensureDir(d)) return d;
  }
  // 兜底：用户「视频/幻响影音」，再不行用 ASCII 目录
  let base = '';
  try { base = app.getPath('videos'); } catch { base = ''; }
  if (!base) base = path.join(os.homedir(), 'Videos');
  let d = path.join(base, '幻响影音');
  ensureDir(d);
  if (fs.existsSync(d)) return d;

  d = path.join(os.homedir(), 'HuanXiang Captures');
  ensureDir(d);
  if (fs.existsSync(d)) return d;

  d = path.join(process.env.TEMP || os.tmpdir(), 'HuanXiang Captures');
  ensureDir(d);
  return d;
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_` +
         `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function baseName() {
  if (!state.file) return 'capture';
  return path.basename(state.file, path.extname(state.file)) || 'capture';
}

// ── 截图 ────────────────────────────────────────────────────────────────
async function takeSnapshot({ askPath = false, mode = 'subtitles' } = {}) {
  const s = SETTINGS.get();
  const ext = (s.screenshot.format === 'jpg') ? 'jpg' : 'png';
  let target;

  if (askPath) {
    const r = await dialog.showSaveDialog(win, {
      title: '保存截图',
      defaultPath: `${baseName()}_${stamp()}.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    target = r.filePath;
  } else {
    const dir = outputDir('screenshot');
    target = path.join(dir, `${baseName()}_${stamp()}.${ext}`);
  }

  // v14: libmpv 模式下截 canvas（天然包含字幕层，不再受 gpu-next 限制）
  if (USE_LIBMPV) {
    try {
      // 未打开媒体/从未收到帧时 canvas 是全黑的，编码出来也会误报「截图已保存」
      // texture 通道的帧不经过 stdout，svc.sent 恒为 0，用纹理 ack 计数判断。
      if (!state.file || !renderSvc || !renderSvc.headOk || !(renderSvc.sent > 0 || renderSvc.texAcked > 0)) {
        return { ok: false, error: '没有正在播放的画面，无法截图' };
      }
      const mime = ext === 'jpg' ? 'image/jpeg' : 'image/png';
      const dataUri = await win.webContents.executeJavaScript(
        `(() => new Promise((resolve) => {
          const c = document.getElementById('videoCanvas');
          if (!c || !c.width || !c.height) return resolve(null);
          c.toBlob(async (blob) => {
            if (!blob) return resolve(null);
            // base64 回传：Array.from 数字数组跨 IPC 会生成数百万元素数组、峰值内存数倍于原图
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = '';
            const CHUNK = 0x8000;
            for (let i = 0; i < buf.length; i += CHUNK) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
            resolve(btoa(bin));
          }, '${mime}', 0.92);
        }))()`
      );
      if (!dataUri || !String(dataUri).length) return { ok: false, error: 'canvas 无内容' };
      await fs.promises.writeFile(target, Buffer.from(String(dataUri), 'base64'));
      if (s.screenshot.copyPath) {
        try { clipboard.writeText(target); } catch {}
      }
      bootLog('screenshot (libmpv canvas):', target);
      return { ok: true, path: target };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // mpv 的 screenshot-to-file 支持 png/jpg/webp，按扩展名自动选择编码
  await send(['screenshot-to-file', target, mode]);

  // 给文件系统一点时间
  for (let i = 0; i < 20 && !fs.existsSync(target); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const ok = fs.existsSync(target);

  if (ok && s.screenshot.copyPath) {
    try { clipboard.writeText(target); } catch {}
  }
  return { ok, path: ok ? target : null };
}

// ── 录制（独立 mpv 进程 + stream-record）────────────────────────────────
// 背景：实测在本机的 mpv 构建上
//   1) 播放实例（--vo=gpu-next --wid）设置 stream-record 不写数据；
//   2) encode 模式（-o / --ovc=copy）报 "codec 'copy' not found"，构建不支持。
// 但 --vo=null 的独立实例设置 stream-record 可以正常写出（已验证 256KB/4s）。
// 因此录制起一个静音的旁路 mpv，从当前位置开始 stream-record，不影响播放画面。
const rec = { active: false, path: null, startedAt: 0, proc: null, pipe: null, client: null, stopping: null };

async function startRecording() {
  if (rec.active) return { ok: false, reason: '已在录制中' };
  if (!state.file) return { ok: false, reason: '没有正在播放的媒体' };

  const s = SETTINGS.get();
  const container = (s.recording.container === 'ts') ? 'ts' : 'mkv';
  const dir = outputDir('recording');
  const target = path.join(dir, `${baseName()}_录制_${stamp()}.${container}`);
  const pipeName = `hx-rec-${Date.now()}`;

  // 磁盘空间检查：低于 500MB 时拒绝开始录制，避免录到一半失败
  try {
    const dir = path.dirname(target);
    const st = fs.statfsSync ? fs.statfsSync(dir) : null;
    if (st) {
      const freeMB = (st.bsize * st.bavail) / 1024 / 1024;
      if (freeMB < 500) {
        bootLog('record rejected: low disk space', Math.round(freeMB), 'MB');
        return { ok: false, reason: `磁盘空间不足（剩余 ${Math.round(freeMB)} MB），至少需要 500 MB` };
      }
      bootLog('record start: free disk', Math.round(freeMB), 'MB');
    }
  } catch {}

  bootLog('record start ->', target, 'pipe=', pipeName);

  // 独立的静音 mpv 实例：--stream-record 复制原始流到文件
  // 关键：停止时必须用 IPC quit 优雅退出，直接 kill 会导致缓冲区数据丢失（实测 0 字节）
  const args = [
    `--input-ipc-server=\\\\.\\pipe\\${pipeName}`,
    '--no-terminal',
    '--vo=null',
    '--ao=null',
    '--no-osc',
    '--no-osd-bar',
    `--stream-record=${target}`,
    `--start=${Math.max(0, Number(state.position) || 0)}`,
    '--msg-level=all=warn',
    `--log-file=${path.join(process.env.TEMP || os.tmpdir(), 'huanxiang-record.log')}`,
    state.file,
  ];

  try {
    rec.proc = spawn(MPV_EXE, args, {
      cwd: path.dirname(MPV_EXE),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    bootLog('record spawn ERR:', e.message);
    return { ok: false, error: e.message };
  }

  rec.active = true;
  rec.target = target;
  rec.pipe = pipeName;
  rec.startedAt = Date.now();

  rec.proc.stderr.on('data', (d) => {
    const t = String(d).trim();
    if (t) bootLog('[rec]', t.slice(0, 160));
  });
  rec.proc.on('error', (e) => {
    // spawn 异步失败（exe 缺失/不可执行）只走 error 事件，同步 try/catch 接不住；
    // 不监听会冒泡成 uncaughtException，且 rec.active 已置 true 假活、永远收不了尾
    bootLog('record spawn ERROR:', e.message);
    const wasActive = rec.active;
    const failedTarget = target;
    rec.active = false;
    rec.proc = null;
    rec.pipe = null;
    if (rec.maxTimer) { clearTimeout(rec.maxTimer); rec.maxTimer = null; }
    if (wasActive && win && !win.isDestroyed()) {
      win.webContents.send('recording:state', { active: false, file: failedTarget, size: 0, auto: true, reason: 'spawn_error', error: e.message });
    }
  });
  rec.proc.on('exit', (code) => {
    bootLog('record proc exited code=', code, 'active=', rec.active);
    // 源文件播完时 mpv 会自然退出，此时要把状态和 UI 一起收尾
    const wasActive = rec.active;
    const exitTarget = rec.target;
    rec.active = false;
    rec.proc = null;
    if (rec.maxTimer) { clearTimeout(rec.maxTimer); rec.maxTimer = null; }
    if (wasActive) {
      // 意外/自然退出：等文件落盘后统计大小
      setTimeout(() => {
        let size = 0;
        try { if (exitTarget && fs.existsSync(exitTarget)) size = fs.statSync(exitTarget).size; } catch {}
        rec.pipe = null;
        // 与正常停止路径一致：写入最近录制列表，否则面板里找不到（UI 却提示去那里看）
        if (size > 0 && exitTarget) {
          try {
            const st = SETTINGS.get();
            const prev = Array.isArray(st.recordRecent) ? st.recordRecent : [];
            const alive = prev.filter((x) => x && x.file && fs.existsSync(x.file));
            alive.unshift({ file: exitTarget, size, at: Date.now() });
            SETTINGS.set({ recordRecent: alive.slice(0, 20) });
          } catch {}
        }
        if (win && !win.isDestroyed()) {
          win.webContents.send('recording:state', { active: false, file: exitTarget, size, auto: true, code, reason: code === 0 ? 'finished' : 'exited' });
        }
        bootLog('record auto-stopped:', exitTarget, 'size=', size);
      }, 800);
    }
  });

  // 录制时长上限，防止忘记停止占满磁盘（默认 2 小时，可在设置里改）
  const maxHours = Number((SETTINGS.get().recording || {}).maxHours) || 2;
  rec.maxTimer = setTimeout(() => {
    bootLog('recording auto-stop: hit max duration', maxHours, 'h');
    stopRecording().then((r) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('recording:state', { active: false, auto: true, reason: 'max_duration', size: r && r.size });
      }
    }).catch(() => {});
  }, maxHours * 3600 * 1000);

  if (win && !win.isDestroyed()) {
    win.webContents.send('recording:state', { active: true, file: target });
  }
  return { ok: true, file: target };
}

async function stopRecording() {
  if (!rec.active && !rec.proc) return { ok: false, reason: '未在录制' };
  // 全程可等待：关窗/退出路径靠这个 Promise 知道收尾是否完成，
  // 不能再在首行就把活跃标志清掉绕过 before-quit 的等待（那会丢正在写盘的录制）
  if (rec.stopping) return rec.stopping;
  const task = (async () => {

  const target = rec.target;
  const pipeName = rec.pipe;
  const proc = rec.proc;
  rec.active = false;
  if (rec.maxTimer) { clearTimeout(rec.maxTimer); rec.maxTimer = null; }

  // 关键：用 IPC quit 优雅退出，让 mpv flush 写缓冲。
  // 绝不能 kill —— 实测 kill 会得到 0 字节文件。
  if (pipeName) {
    try {
      await new Promise((resolve) => {
        const client = net.connect(`\\\\.\\pipe\\${pipeName}`);
        let done = false;
        const finish = () => { if (!done) { done = true; try { client.destroy(); } catch {} resolve(); } };
        client.on('connect', () => {
          try { client.write(JSON.stringify({ command: ['quit'] }) + '\n'); } catch {}
          setTimeout(finish, 400);
        });
        client.on('error', finish);
        setTimeout(finish, 1500);
      });
    } catch (e) {
      bootLog('record quit ERR:', e.message);
    }
  }

  // 等进程真正退出（最多 5 秒）。超时还没退说明 IPC quit 没生效（管道连不上/进程卡住）：
  // 若这时清引用，录制 mpv 会变孤儿无限写盘且 UI 永远停不掉它——必须强杀并明确告诉用户
  // 进程可能在挂监听之前就已经退出（quit 不慢时常见）：先查退出状态，
  // 否则 once('exit') 永远不触发，白等 5 秒并误报「录制进程无响应」。
  let procExited = !proc || proc.exitCode !== null || proc.signalCode !== null;
  if (proc && !procExited) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        procExited = true;
        resolve();
      };
      proc.once('exit', done);
      setTimeout(() => {
        if (!settled) {
          settled = true;
          bootLog('record proc did not exit within 5s, killing:', target);
          try { proc.kill('SIGKILL'); } catch {}
          try {
            if (win && !win.isDestroyed()) {
              win.webContents.send('recording:state', { active: false, file: target, size: 0, auto: true, reason: 'kill_timeout', error: '录制进程无响应，已强制停止（文件可能不完整）' });
            }
          } catch {}
          resolve();
        }
      }, 5000);
    });
  }
  rec.proc = null;
  rec.pipe = null;

  // 等文件系统落盘
  await new Promise((r) => setTimeout(r, 600));

  let size = 0;
  try {
    if (target && fs.existsSync(target)) size = fs.statSync(target).size;
  } catch {}

  // 记住最近的录制文件，方便用户查找
  if (size > 0 && target) {
    try {
      const st = SETTINGS.get();
      // 清理已删除的文件 + 只保留最近 20 条
      const prev = Array.isArray(st.recordRecent) ? st.recordRecent : [];
      const alive = prev.filter((x) => x && x.file && fs.existsSync(x.file));
      alive.unshift({ file: target, size, at: Date.now() });
      SETTINGS.set({ recordRecent: alive.slice(0, 20) });
    } catch {}
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send('recording:state', { active: false, file: target, size });
  }
  bootLog('record stopped:', target, 'size=', size);
  return { ok: true, file: target, size };
  })();
  rec.stopping = task;
  try { return await task; } finally { if (rec.stopping === task) rec.stopping = null; }
}

// ── 命令行 / 文件关联：解析启动参数里的媒体文件 ─────────────────────────
const MEDIA_EXT = FMT.EXT_RE;

function pickMediaFromArgv(argv) {
  for (const a of argv) {
    if (typeof a !== 'string') continue;
    if (a.startsWith('-')) continue;
    // 跳过 Electron 自己注入的路径（app 目录 / .asar / main.js）
    if (a.includes('resources') || a.endsWith('.asar') || a.endsWith('main.js')) continue;
    if (!MEDIA_EXT.test(a)) continue;
    try { if (fs.existsSync(a)) return a; } catch {}
  }
  return null;
}
// Electron 打包后 argv 里可能混入 exe 自身路径与 app 路径，只取媒体文件后缀的判断已足够
let pendingFile = pickMediaFromArgv(process.argv.slice(1));
bootLog('pendingFile:', pendingFile);

// ── 窗口 ────────────────────────────────────────────────────────────────

// 读取 remembered 窗口状态（校验是否在屏幕范围内）
function getRememberedBounds() {
  const s = SETTINGS.get();
  const w = s.window || {};
  // 多显示器：遍历所有屏幕，找出保存位置所在的那块
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);

  let x = w.x, y = w.y, width, height;

  // 先找包含保存位置的显示器
  let target = null;
  if (typeof x === 'number' && typeof y === 'number') {
    target = displays.find((d) => {
      const a = d.workArea;
      return x >= a.x - 80 && y >= a.y - 80 &&
             x < a.x + a.width && y < a.y + a.height;
    }) || null;
  }

  const bounds = (target || primary).workArea;
  width = Math.max(720, Math.min(num(w.width, 1280), bounds.width));
  height = Math.max(440, Math.min(num(w.height, 760), bounds.height));

  let validPos = false;
  if (target) {
    // 在已识别的显示器内：夹紧到该屏工作区
    x = Math.max(bounds.x - width + 120, Math.min(num(x, bounds.x), bounds.x + bounds.width - 120));
    y = Math.max(bounds.y - 40, Math.min(num(y, bounds.y), bounds.y + bounds.height - 80));
    validPos = true;
  } else if (typeof x === 'number' && typeof y === 'number') {
    // 不在任何屏幕：检查是否至少部分可见
    validPos = displays.some((d) => {
      const a = d.workArea;
      return x + width > a.x + 100 && x < a.x + a.width - 100 &&
             y + 60 > a.y && y < a.y + a.height - 60;
    });
  }

  return {
    width, height,
    ...(validPos ? { x: Math.round(x), y: Math.round(y) } : {}),
    maximized: !!w.maximized,
  };
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    const maximized = win.isMaximized();
    // 最大化时记录还原后的尺寸，否则记录当前
    const b = maximized ? win.getNormalBounds() : win.getBounds();
    const s = SETTINGS.get();
    SETTINGS.set({
      window: {
        width: b.width,
        height: b.height,
        x: b.x,
        y: b.y,
        maximized,
      },
    });
  } catch (e) {
    bootLog('saveWindowState ERROR:', e.message);
  }
}

function createWindow() {
  const b = getRememberedBounds();
  bootLog('window bounds:', JSON.stringify(b));

  win = new BrowserWindow({
    width: b.width,
    height: b.height,
    ...(b.x !== undefined ? { x: b.x, y: b.y } : {}),
    minWidth: 720,
    minHeight: 440,
    backgroundColor: '#0b0e14',
    title: '幻响影音',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,
    },
  });

  if (b.maximized) win.maximize();

  // 防止页面内被诱导跳转到远程地址（preload 的 hx API 只应留在本地页面）
  win.webContents.on('will-navigate', (e, url) => {
    if (!/^file:/i.test(String(url))) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (e, wp) => {
    delete wp.preload;
    wp.nodeIntegration = false;
    wp.contextIsolation = true;
  });

  win.loadFile(path.join(__dirname, 'ui', 'index.html')).catch((e) => {
    bootLog('loadFile ERROR:', e.message);
    try {
      const { dialog } = require('electron');
      dialog.showErrorBox('幻响影音启动失败', '界面文件加载失败：' + e.message + '\n\n请尝试重新安装，或把日志文件发给开发者。');
    } catch {}
  });
  win.once('ready-to-show', () => win.show());
  // 加载失败/超时兜底：show:false 窗口若永远等不到 ready-to-show，用户只会看到进程在跑却没有界面
  setTimeout(() => {
    try {
      if (win && !win.isDestroyed() && !win.isVisible()) {
        bootLog('window not shown within 10s, forcing show');
        win.show();
        const { dialog } = require('electron');
        dialog.showErrorBox('幻响影音界面未正常加载', '窗口在 10 秒内没有显示出来，可能缺少运行库。\n\n请重新安装应用，或把日志文件发给开发者。');
      }
    } catch {}
  }, 10000);
  win.webContents.on('did-finish-load', () => {
    // 补发窗口就绪前排队的错误
    while (pendingErrorQueue.length) {
      const item = pendingErrorQueue.shift();
      try { win.webContents.send('app:error', item); } catch {}
    }
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    bootLog('did-fail-load:', code, desc);
    try {
      const { dialog } = require('electron');
      dialog.showErrorBox('幻响影音界面加载失败', '页面加载失败（' + code + ' ' + desc + '）。\n\n请尝试重启应用，或重新安装。');
    } catch {}
  });
  // 渲染进程崩溃/卡死/preload 失败：必须有感知和恢复，否则用户只看到黑屏假死、背压 ack 永不返回
  let renderGoneRecoveries = 0;
  win.webContents.on('render-process-gone', (_e, details) => {
    bootLog('render PROCESS GONE:', details && details.reason, 'exitCode=', details && details.exitCode);
    renderGoneRecoveries++;
    if (renderGoneRecoveries < 2 && win && !win.isDestroyed()) {
      try { win.webContents.reload(); return; } catch {}
    }
    try {
      const { dialog } = require('electron');
      dialog.showErrorBox('幻响影音界面崩溃', '界面进程崩溃（' + (details && details.reason) + '），可尝试重启应用。\n\n问题反复出现请反馈日志文件。');
    } catch {}
  });
  win.webContents.on('unresponsive', () => {
    bootLog('render UNRESPONSIVE: 界面长时间无响应');
    sendError('ui_unresponsive', '界面长时间无响应，可能是某个页面或任务卡住了，可等待或重启应用');
  });
  win.webContents.on('preload-error', (_e, preloadPath, error) => {
    bootLog('preload error:', preloadPath, error && error.message);
    sendError('preload_error', '界面组件加载失败，应用可能不可用，请重启应用；反复出现请反馈日志');
  });

  // 状态持久化：防抖保存
  let winSaveTimer = null;
  const scheduleWinSave = () => {
    if (winSaveTimer) return;
    winSaveTimer = setTimeout(() => {
      winSaveTimer = null;
      saveWindowState();
    }, 300);
  };
  win.on('resize', scheduleWinSave);
  win.on('move', scheduleWinSave);
  win.on('maximize', scheduleWinSave);
  win.on('unmaximize', scheduleWinSave);
  // 内嵌浏览器（追剧资源里的 webview）进入 HTML 全屏时，必须把顶栏藏起来，
  // 否则全屏画面上会压着一行「幻响影音 播放 媒体库 追剧资源」
  win.on('enter-full-screen', () => {
    if (win && !win.isDestroyed()) win.webContents.send('ui:fullscreen', true);
  });
  win.on('leave-full-screen', () => {
    if (win && !win.isDestroyed()) win.webContents.send('ui:fullscreen', false);
  });
  win.webContents.on('enter-html-full-screen', () => {
    if (win && !win.isDestroyed()) win.webContents.send('ui:html-fullscreen', true);
  });
  win.webContents.on('leave-html-full-screen', () => {
    if (win && !win.isDestroyed()) win.webContents.send('ui:html-fullscreen', false);
  });

  win.on('close', () => {
    saveWindowState();
    scheduleResumeSaveNow();
  });
}

// 加载媒体文件（含记忆播放位置 + 错误兜底）
async function loadFile(file, opts = {}) {

  // 本地文件必须匹配媒体扩展名（网络流除外）
  if (!/^https?:|^rtmp:|^rtsp:|^magnet:|^ftp:/i.test(file)) {
    const extMatch = String(file).match(/\.([a-zA-Z0-9]{1,6})$/);
    const ext = extMatch ? extMatch[1] : '';
    if (!ext || !FMT.EXT_RE.test(file)) {
      const msg = ext ? ('不支持的文件类型：.' + ext) : '不支持的文件类型';
      bootLog('loadFile rejected:', file, msg);
      try { sendError('unsupported_type', msg, { file }); } catch {}
      return { ok: false, error: msg, code: 'unsupported_type' };
    }
  }
  if (!file) return { ok: false, error: '没有指定文件' };

  // 网络流（http/https/rtmp/rtsp/m3u8 直链）没有本地文件，跳过所有文件系统校验
  const isRemote = /^(https?|rtmp|rtsp|ftp|magnet):/i.test(String(file));

  // ① 文件存在性校验（仅本地文件）
  let st = null;
  if (!isRemote) {
    try { st = fs.statSync(file); } catch {
      const msg = '文件不存在或无法访问：' + file;
      bootLog('loadFile:', msg);
      sendError('file_missing', msg, { file });
      return { ok: false, error: msg, code: 'file_missing' };
    }
    if (st.isDirectory()) {
      const msg = '这是一个文件夹，不是媒体文件';
      sendError('is_directory', msg, { file });
      return { ok: false, error: msg, code: 'is_directory' };
    }
  }
  // 空文件校验只对本地文件有意义（URL 没有 size）
  if (!isRemote && st && st.size === 0) {
    const msg = '文件是空的（0 字节）';
    sendError('empty_file', msg, { file });
    return { ok: false, error: msg, code: 'empty_file' };
  }

  // ② 内核健康检查（崩溃后自动重启一次）
  // libmpv 模式下没有 pipeClient，健康判断看渲染服务进程
  const engineReady = USE_LIBMPV
    ? (renderSvc && renderSvc.proc && !renderSvc.proc.killed)
    : (mpv && pipeClient);
  if (!engineReady && !USE_LIBMPV) {
    bootLog('loadFile: engine not ready, restarting');
    try {
      const handle = win.getNativeWindowHandle();
      const wid = handle.readBigUInt64LE
        ? Number(handle.readBigUInt64LE(0))
        : handle.readUInt32LE(0);
      await launchMpv(wid);
      state.engineDown = false;
    } catch (e) {
      const msg = '播放内核未能启动：' + e.message;
      sendError('engine_down', msg, { file });
      return { ok: false, error: msg, code: 'engine_down' };
    }
  }

  // 先记住当前位置（如果正在播别的文件）
  scheduleResumeSaveNow();

  // 切换文件时必须先停止录制，否则录的仍是上一个文件的内容
  if (rec.active) {
    bootLog('file switch while recording -> stopping recording');
    try { await stopRecording(); } catch {}
    if (win && !win.isDestroyed()) {
      win.webContents.send('recording:state', { active: false, auto: true, reason: 'file_switched' });
    }
  }

  state.file = file;
  // 自动加载同名字幕/歌词（延迟，避免与加载抢 IPC 管道）
  setTimeout(() => { if (state.file === file) autoLoadSubtitle(file); }, 600);
  state.title = path.basename(file);
  state.position = 0;
  state.duration = 0;
  state.eof = false;
  state.loadError = null;
  pushRecent(file);

  // 恢复该文件上次的播放速度（1.0 不记录，避免噪音）
  const sp = (SETTINGS.get().speedMemo || {})[file];
  if (typeof sp === 'number' && sp >= 0.25 && sp <= 4 && Math.abs(sp - 1) > 0.001) {
    state.speed = sp;
    bootLog('restore speed for', path.basename(file), '=', sp);
  } else {
    state.speed = 1;
  }

  const doLoad = async (startAt) => {
    let started = false;
    let startFailReason = '';
    try {
      // v14: libmpv 模式 —— 视频由渲染服务送帧到 canvas，不用 mpv --wid 子窗口
      if (USE_LIBMPV) {
        const _sz = renderSizeFor(file);
        // 同类型/同尺寸文件复用现有渲染服务：避免每次换文件都重建 mpv，
        // 也保留音量/静音/EQ/输出设备等进程内状态
        const canReuse = !!(renderSvc && renderSvc.proc && !renderSvc.proc.killed &&
          renderSvc.headOk && renderSvc.w === _sz.w && renderSvc.h === _sz.h);
        if (canReuse) {
          started = true;
          userSpeed = Number(state.speed) || 1;
          renderSvc.file = file;
          // 不要清 svc.buf/chunks：旧文件不足一帧的残字节在管道里（内核字节流连续），
          // 清掉主进程半边、内核继续吐旧文件剩余字节 → 错位量变化后整条帧流永久撕裂。
          // 保留流的连续性才是对的；跨文件首帧的半帧残片只影响最多一帧。
          renderSvc.startAt = Number(startAt) || 0;
          renderSvc.startApplied = false;
          renderSvc.loadAt = Date.now();
          if (!renderCmd({ cmd: 'load', value: file })) {
            bootLog('libmpv reuse load failed, respawning');
            started = false;
          } else {
            renderCmd({ cmd: 'speed', value: userSpeed });
            state.paused = false;
            bootLog('libmpv reuse service:', path.basename(file), `${_sz.w}x${_sz.h}`);
          }
        }
        if (!started) {
          const rs = startRenderService(file, _sz.w, _sz.h);
          if (rs.ok) {
            started = true;
            userSpeed = Number(state.speed) || 1;
            if (renderSvc && renderSvc.file === file) {
              renderSvc.startAt = Number(startAt) || 0;
              if (renderSvc.headOk && renderSvc.startAt > 1) {
                renderCmd({ cmd: 'seek', value: renderSvc.startAt });
                renderSvc.startApplied = true;
              }
            }
            bootLog('libmpv mode:', path.basename(file), `${rs.w}x${rs.h}`);
            state.paused = false;
          } else {
            bootLog('libmpv start failed:', rs.reason || 'unknown');
            startFailReason = rs.reason || '';
          }
        }
      } else {
        await send(['loadfile', file, 'replace']);
        started = true;
        // 加载后立即把 mpv 窗口提到 Chromium 渲染层之上
        // （否则 Chromium 会盖住视频，表现为黑屏）
        setTimeout(raiseMpvWindow, 400);
        setTimeout(raiseMpvWindow, 1000);
        setTimeout(raiseMpvWindow, 2200);
      }
    } catch (e) {
      const msg = '加载失败：' + e.message;
      sendError('load_failed', msg, { file });
      return false;
    }
    if (!started) {
      const msg = '播放内核未能加载文件' + (startFailReason ? '：' + startFailReason : '');
      sendError('load_failed', msg, { file });
      return false;
    }

    // 旧 mpv 管道模式：立即 seek / 应用倍速；libmpv 模式由渲染服务 ready 后应用
    if (!USE_LIBMPV) {
      if (typeof startAt === 'number' && startAt > 1) {
        setTimeout(async () => {
          try {
            await send(['seek', String(startAt), 'absolute']);
            bootLog('resumed at', startAt);
          } catch {}
        }, 700);
      }
      if (Math.abs((state.speed || 1) - 1) > 0.001) {
        setTimeout(async () => {
          try { await send(['set_property', 'speed', state.speed]); } catch {}
        }, 900);
      }
    } else if (typeof startAt === 'number' && startAt > 1) {
      bootLog('resume queued for render service:', startAt);
    }

    // ③ 加载结果检测：libmpv 启动渲染服务需要更久
    setTimeout(async () => {
      if (state.file !== file) return;         // 已经切走了
      try {
        const dur = Number(await getProp('duration')) || 0;
        const idle = await getProp('core-idle');
        if (dur <= 0 && idle === true) {
          const detail = readMpvLogTail(10);
          bootLog('loadFile: decode failed for', path.basename(file));
          bootLog(detail);
          sendError('decode_failed',
            '无法解码这个文件（格式不支持或文件已损坏）',
            { file, title: path.basename(file), log: detail });
        }
      } catch {}
    }, USE_LIBMPV ? 2800 : 1200);

    return true;
  };

  // 需要恢复位置？
  if (opts.resume !== false) {
    const s = SETTINGS.get();
    const r = s.resume && s.resume[file];
    if (r && r.pos > 5 && r.dur > 0 && r.pos < r.dur - 10) {
      bootLog('resume position for', path.basename(file), '=', r.pos);
      const ok = await doLoad(r.pos);
      if (ok && win && !win.isDestroyed()) {
        win.webContents.send('player:resumed', {
          file, pos: r.pos, dur: r.dur,
        });
      }
      return { ok, file };
    }
  }

  const ok = await doLoad(0);
  return { ok, file };
}

// ── 让 mpv 子窗口保持在 Chromium 渲染层之上 ────────────────────────────
// 背景：mpv 用 --wid 嵌入 Electron 窗口时，创建的是独立 Win32 子窗口，
// 而 Chromium 的渲染层（Chrome_RenderWidgetHostHWND）与它处于同一 z-order 水平，
// Chromium 会把 mpv 盖住 → 用户看到黑屏（实际 mpv 渲染完全正常）。
// 解决：周期性把 mpv 子窗口提到最前（仅在有媒体时，且不抢焦点）。
// mpv 视频区摆放参数：四边需要让出的空间（CSS 像素）。
// 主进程用 client 尺寸自己算矩形，避免 UI 上报的时序问题。
// 需要让位的场景：底部控制栏、右侧播放列表侧栏。
let videoInset = { left: 0, top: 0, right: 0, bottom: 0 };
// mpv 是否被临时降到底（有 HTML 浮层时）
let mpvAtBottom = false;
let videoInsetReady = false;

let mpvRaiseTimer = null;

// 用 PowerShell 把 mpv 子窗口摆到指定物理像素位置
// mpv 是 Electron 窗口的「子窗口」，所以 SetWindowPos 的坐标
// 是相对父窗口【客户区】的，不需要任何屏幕坐标或 DIP 转换。
// UI 上报 CSS 像素矩形 + devicePixelRatio，这里直接乘 dpr 即可。
function applyMpvRectNow() {
  if (!mpv || !win || win.isDestroyed()) return;
  if (!videoInsetReady) return;

  let cb = null;
  try { cb = win.getContentBounds(); } catch { return; }
  if (!cb || cb.width < 80 || cb.height < 80) return;

  const inset = videoInset;
  // 坐标直接用 getContentBounds() 的 DIP 值：SetWindowPos 对「DIP 感知的
  // 父窗口 + 子窗口」这条路径上，Windows 会按父窗口的 DPI 自动换算。
  const x = Math.round(inset.left);
  const y = Math.round(inset.top);
  const w = Math.round(Math.max(80, cb.width - inset.left - inset.right));
  const h = Math.round(Math.max(60, cb.height - inset.top - inset.bottom));
  const key = `${x},${y},${w}x${h}`;

  // 首次必须立即应用：mpv 在窗口创建后马上就会按当前客户区尺寸建立
  // 内部坐标系，晚哪怕 100ms 它就已经按错误尺寸布局了（画面偏到窗口外）。
  if (!applyMpvRectNow._lastKey) {
    applyMpvRectNow._lastKey = key;
    if (applyMpvRectNow._timer) { clearTimeout(applyMpvRectNow._timer); applyMpvRectNow._timer = null; }
    doApplyMpvRect(x, y, w, h);
    return;
  }

  // 防抖：窗口拖拽/最大化动画期间尺寸会连续变化几十次，
  // 每次变化都启动一个 PowerShell + Add-Type 编译会严重卡顿。
  // 这里合并成 150ms 后的单次应用。
  if (applyMpvRectNow._pendingKey === key && applyMpvRectNow._timer) return;
  applyMpvRectNow._pendingKey = key;
  if (applyMpvRectNow._timer) clearTimeout(applyMpvRectNow._timer);
  applyMpvRectNow._timer = setTimeout(() => {
    applyMpvRectNow._timer = null;
    if (applyMpvRectNow._lastKey === key) return;
    applyMpvRectNow._lastKey = key;
    doApplyMpvRect(x, y, w, h);
  }, 150);
}

// 真正调用 Win32 API 的慢路径（启动 PowerShell + Add-Type 编译，约 0.5-1 秒）
function doApplyMpvRect(x, y, w, h) {
  let hwnd = 0;
  try {
    const hh = win.getNativeWindowHandle();
    hwnd = hh.readBigUInt64LE ? Number(hh.readBigUInt64LE(0)) : hh.readUInt32LE(0);
  } catch { return; }
  if (!hwnd) return;

  const { execFile } = require('child_process');
  const ps = `
$ErrorActionPreference='SilentlyContinue';
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class HxSub3 {
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
}
"@;
$script:found = [IntPtr]::Zero;
$cb = [HxSub3+EnumProc]{ param($hh,$ll)
  $sb = New-Object System.Text.StringBuilder 256;
  [HxSub3]::GetClassName($hh, $sb, 256) | Out-Null;
  if ($sb.ToString() -eq 'mpv') { $script:found = $hh };
  return $true };
[IntPtr]$parent = [IntPtr]${hwnd};
if ($parent -ne [IntPtr]::Zero) {
  [HxSub3]::EnumChildWindows($parent, $cb, [IntPtr]::Zero) | Out-Null;
  if ($script:found -ne [IntPtr]::Zero) {
    # 鼠标穿透：让所有鼠标事件落到下层 Chromium，由 HTML 处理
    $ex = [HxSub3]::GetWindowLong($script:found, -20);
    [HxSub3]::SetWindowLong($script:found, -20, $ex -bor 0x00000020) | Out-Null;
    # HWND_TOP + SWP_NOACTIVATE|SWP_SHOWWINDOW|SWP_NOOWNERZORDER
    $ok = [HxSub3]::SetWindowPos($script:found, [IntPtr]::Zero, ${x}, ${y}, ${w}, ${h}, 0x250);
    Write-Output ("setpos=" + $ok);
  } else { Write-Output 'child-not-found' }
} else { Write-Output 'no-parent' }`;

  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { windowsHide: true, timeout: 5000 },
    (err, stdout) => {
      if (err) { bootLog('applyMpvRect ERR:', err.message); return; }
      const out = String(stdout || '').trim();
      if (out !== 'setpos=True') bootLog('applyMpvRect out:', out);
      else if (!applyMpvRectNow._logged) {
        applyMpvRectNow._logged = true;
        bootLog('applyMpvRect OK:', `${x},${y} ${w}x${h}`);
      }
    });
}

// ═══ v14 架构：libmpv 渲染服务（替代 --wid 原生子窗口）═══════════════════
// 用环境变量 HX_LIBMPV=1 开启，默认仍走旧的 --wid 路径，确保随时可回退。
// v14 libmpv 架构默认启用；设 HX_LEGACY=1 可退回旧的 --wid 子窗口模式
const USE_LIBMPV = process.env.HX_LEGACY !== '1';

// 帧传输通道：默认 HXFR stdout 管道；HX_FRAME_TRANSPORT=texture 时尝试 D3D11
// 共享纹理（Electron sharedTexture API），任一环节失败自动回退管道。
const FRAME_TRANSPORT = process.env.HX_FRAME_TRANSPORT === 'texture' ? 'texture' : 'pipe';
const TEXTURE_SLOTS = 3;
// 渲染端（preload）是否已注册共享纹理接收端；主进程在它就绪前不投递纹理帧。
let textureReceiverReady = false;

// 渲染服务输出分辨率：环境变量优先，否则按用户设置（720p / 1080p）
function renderSize() {
  const envW = Number(process.env.HX_RW);
  const envH = Number(process.env.HX_RH);
  if (envW > 0 && envH > 0) return { w: envW, h: envH };
  const q = String(((SETTINGS.get() || {}).player || {}).renderQuality || '1080');
  return q === '720' ? { w: 1280, h: 720 } : { w: 1920, h: 1080 };
}

// 纯音频不需要大尺寸视频帧：用小画布，避免每帧 8MB 的黑帧传输
const AUDIO_EXT_RE = /\.(mp3|flac|wav|aac|m4a|ogg|opus|wma|ape|alac|wv|mid|midi|mka|ac3|dts|tak|tta|mpc|ofr)$/i;
function renderSizeFor(file) {
  if (AUDIO_EXT_RE.test(String(file || ''))) return { w: 64, h: 36 };
  return renderSize();
}

let renderSvc = null;   // { proc, w, h, file, headOk, buf, frames, stderrTail }

function findPython() {
  const cands = [];
  // 安装包自带（首选，不依赖用户环境）
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'python', 'python.exe'));
  // 开发环境
  cands.push(path.join(__dirname, '..', 'vendor', 'python-embed', 'python.exe'));
  // 本机已装（兜底，仅开发环境使用；标准安装包不含 Python）
  cands.push('C:\\Python312\\python.exe', 'python.exe', 'python');
  for (const c of cands) {
    try {
      if (c === 'python' || c === 'python.exe') return c;
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return 'python';
}

// 自带 Python 需要显式指定 HOME/PATH，否则找不到标准库
function pythonEnv(pyExe) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  try {
    const root = path.dirname(pyExe);
    if (root && root !== '.' && fs.existsSync(path.join(root, 'Lib'))) {
      env.PYTHONHOME = root;
      env.PYTHONPATH = path.join(root, 'Lib');
    }
  } catch {}
  return env;
}

// libmpv 动态库位置：打包后在 resources/mpv，开发态在 vendor/mpv
function findLibmpvDll() {
  const cands = [
    path.join(RES_ROOT, 'mpv', 'libmpv-2.dll'),
    path.join(APP_ROOT, 'vendor', 'mpv', 'libmpv-2.dll'),
    path.join(DEV_ROOT, 'vendor', 'mpv', 'libmpv-2.dll'),
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

// Rust 渲染侧车：打包后在 resources/rust-render，开发态在 vendor/rust-render
function findRustRenderer() {
  const exe = process.platform === 'win32' ? 'hx-render.exe' : 'hx-render';
  const cands = [
    path.join(RES_ROOT, 'rust-render', exe),
    path.join(APP_ROOT, 'vendor', 'rust-render', exe),
    path.join(DEV_ROOT, 'vendor', 'rust-render', exe),
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

function stopRenderService() {
  if (!renderSvc) return;
  // 标记为「主动停止」：退出时必须区分于崩溃。
  // 否则每次切换文件（先 stop 旧服务、再 start 新服务）都会触发 exit，
  // UI 收到 code!==0 就弹「播放内核崩溃」红条（用户实测：每次加载新文件都报一次）。
  renderSvc.intentionalStop = true;
  if (renderSvc.flowTimer) { clearTimeout(renderSvc.flowTimer); renderSvc.flowTimer = null; }
  disposeTextureTransport(renderSvc);
  try { renderCmd({ cmd: 'quit' }); } catch {}
  try { renderSvc.proc.kill(); } catch {}
  renderSvc = null;
  bootLog('renderService stopped');
}

// 实时查询渲染服务里的属性（带请求-响应配对）
const propWaiters = new Map();
let propRid = 0;

function queryRenderProp(name, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!renderSvc) return resolve(undefined);
    const rid = ++propRid;
    const timer = setTimeout(() => {
      propWaiters.delete(rid);
      resolve(undefined);
    }, timeoutMs);
    propWaiters.set(rid, { resolve, timer });
    const ok = renderCmd({ cmd: 'getProp', name, rid });
    if (!ok) {
      clearTimeout(timer);
      propWaiters.delete(rid);
      resolve(undefined);
    }
  });
}

// 向渲染服务发命令
function renderCmd(obj) {
  if (!renderSvc || !renderSvc.proc || !renderSvc.proc.stdin || renderSvc.proc.stdin.destroyed) {
    return false;
  }
  try {
    renderSvc.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  } catch {
    return false;
  }
}

// ── 共享纹理帧通道（HX_FRAME_TRANSPORT=texture，失败自动回退管道）────────
// Rust 侧每帧把 mpv 的 FBO 纹理拷进轮转槽位，经 NT 共享句柄交给本进程导入；
// 渲染端 preload 画完一帧回 video:textureAck，本进程再按发送顺序把 seq 转给
// Rust 释放槽位（消费完成反馈，防止覆盖正在被 Chromium 读取的纹理）。
function importSharedTextures(svc, ev) {
  if (renderSvc !== svc || !svc.textureRequested || svc.textureOn) return;
  try {
    if (process.env.HX_TEXTURE_FORCE_IMPORT_FAIL === '1') {
      throw new Error('forced failure (HX_TEXTURE_FORCE_IMPORT_FAIL=1)');
    }
    if (!sharedTexture) throw new Error('electron.sharedTexture unavailable');
    const handles = Array.isArray(ev.handles) ? ev.handles : [];
    const w = Number(ev.width) || 0;
    const h = Number(ev.height) || 0;
    if (!handles.length || !(w > 0 && h > 0)) throw new Error('bad texture info');
    const imports = [];
    try {
      for (const hs of handles) {
        const buf = Buffer.alloc(8);
        buf.writeBigUInt64LE(BigInt(String(hs)));
        imports.push(sharedTexture.importSharedTexture({
          textureInfo: {
            handle: { ntHandle: buf },
            codedSize: { width: w, height: h },
            pixelFormat: 'bgra',
            timestamp: 0,
          },
        }));
      }
    } catch (e) {
      for (const t of imports) { try { t.release(); } catch {} }
      throw e;
    }
    svc.texImports = imports;
    svc.texW = w;
    svc.texH = h;
    svc.textureOn = true;
    if (svc.texOfferTimer) { clearTimeout(svc.texOfferTimer); svc.texOfferTimer = null; }
    // 1 秒窗口帧率（HX_DEBUG 时写日志）：验收统计 95% 窗口 >=58fps 用。
    svc.texFpsTimer = setInterval(() => {
      if (renderSvc !== svc) { clearInterval(svc.texFpsTimer); return; }
      const n = svc.texAcked - (svc.texAckedLast || 0);
      svc.texAckedLast = svc.texAcked;
      bootLogDebug('texture fps/s:', n, 'sent:', svc.texSent, 'inflight:', svc.texSent - svc.texAcked);
    }, 1000);
    if (svc.texFpsTimer.unref) svc.texFpsTimer.unref();
    bootLog('frame transport: texture active', w + 'x' + h, 'slots', svc.texImports.length);
  } catch (e) {
    bootLog('frame transport: texture import failed:', e.message);
    fallbackFrameTransport(svc, 'import failed: ' + e.message);
  }
}

function onSharedFrame(svc, ev) {
  if (renderSvc !== svc || !svc.textureOn) return;
  const seq = Number(ev.seq) || 0;
  svc.texLastSeq = seq;
  // 接收端未就绪/窗口没了：这帧不可能被消费，直接回 ack 让 Rust 释放槽位，
  // 否则 3 个槽位全被占住、后续帧永远不再产出（死锁）。
  if (!svc.textureReceiverReady || !win || win.isDestroyed()) {
    try { renderCmd({ cmd: 'frameAck', seq }); } catch {}
    return;
  }
  // 背压：渲染端未 ack 完 2 帧前不再投递。被跳过的帧冷落即可——
  // 后续帧的 ack 序号更大，会一并覆盖这些槽位。
  if (svc.texSent - svc.texAcked >= 2) return;
  const tex = svc.texImports && svc.texImports[Number(ev.slot) % svc.texImports.length];
  if (!tex) {
    try { renderCmd({ cmd: 'frameAck', seq }); } catch {}
    return;
  }
  svc.texSent++;
  svc.texAckQueue.push(seq);
  let p;
  try {
    p = sharedTexture.sendSharedTexture({
      frame: win.webContents.mainFrame,
      importedSharedTexture: tex,
    });
  } catch (e) {
    fallbackFrameTransport(svc, 'sendSharedTexture threw: ' + e.message);
    return;
  }
  Promise.resolve(p).catch((e) => {
    fallbackFrameTransport(svc, 'sendSharedTexture failed: ' + (e && e.message));
  });
}

function disposeTextureTransport(svc) {
  if (!svc) return;
  if (svc.texOfferTimer) { clearTimeout(svc.texOfferTimer); svc.texOfferTimer = null; }
  if (svc.texFpsTimer) { clearInterval(svc.texFpsTimer); svc.texFpsTimer = null; }
  svc.textureOn = false;
  svc.textureRequested = false;
  if (svc.texAckQueue) svc.texAckQueue.length = 0;
  if (svc.texImports) {
    for (const t of svc.texImports) { try { t.release(); } catch {} }
    svc.texImports = null;
  }
}

// 纹理通道任一环节失败：释放导入、通知 Rust 改回 stdout 管道。
// 渲染端无需切换——管道帧本来就由 app.js 的 onVideoFrame 路径绘制。
function fallbackFrameTransport(svc, reason) {
  if (!svc || renderSvc !== svc) return;
  if (!svc.textureOn && !svc.textureRequested) return;
  bootLog('frame transport: fallback to pipe:', reason);
  disposeTextureTransport(svc);
  try { renderCmd({ cmd: 'textureFallback' }); } catch {}
}

function startRenderService(file, w = 1280, h = 720) {
  stopRenderService();
  if (!USE_LIBMPV) return { ok: false, reason: 'HX_LIBMPV not enabled' };

  const rustExe = findRustRenderer();
  const forcePython = process.env.HX_RENDER === 'python';
  const embeddedPy = process.resourcesPath
    ? path.join(process.resourcesPath, 'python', 'python.exe')
    : null;
  // 标准安装包只带 Rust 侧车，不再内置 Python。打包环境缺侧车时不要
  // 悄悄去找用户机器上的 Python——用户机器通常没有，报错会非常费解。
  if (app.isPackaged && !forcePython && !rustExe) {
    return { ok: false, reason: '渲染内核缺失（resources/rust-render/hx-render.exe），请重新安装完整版' };
  }
  if (app.isPackaged && forcePython && !(embeddedPy && fs.existsSync(embeddedPy))) {
    return { ok: false, reason: '此安装包未内置 Python 运行时（诊断包需用 --with-python 构建）' };
  }
  const preferRust = !forcePython && !!rustExe;
  let cmd, args, cwd, env;
  if (preferRust) {
    cmd = rustExe;
    args = [String(w), String(h), file];
    cwd = path.dirname(rustExe);
    env = { ...process.env };
    // 共享纹理只对 Rust 内核 + GPU 尺寸有意义（音频帧 64x36 走 SW 管道）。
    // 父进程环境里可能已有 HX_FRAME_TRANSPORT=texture，不满足条件时必须清掉，
    // 否则子进程会误开纹理通道。
    if (FRAME_TRANSPORT === 'texture' && w >= 320 && h >= 180) {
      if (sharedTexture) {
        env.HX_FRAME_TRANSPORT = 'texture';
        env.HX_PARENT_PID = String(process.pid);
      } else {
        delete env.HX_FRAME_TRANSPORT;
        delete env.HX_PARENT_PID;
        bootLog('frame transport: texture requested but sharedTexture module unavailable, using pipe');
      }
    } else {
      delete env.HX_FRAME_TRANSPORT;
      delete env.HX_PARENT_PID;
    }
    const dll = findLibmpvDll();
    if (dll) {
      const dir = path.dirname(dll);
      const oldPath = env.PATH || env.Path || '';
      env.PATH = dir + path.delimiter + oldPath;
      env.Path = env.PATH;
      env.HX_LIBMPV_DLL = dll;
    }
    bootLog('render backend: rust', rustExe);
  } else {
    const py = findPython();
    const script = path.join(__dirname, 'mpv-core.py');
    if (!fs.existsSync(script)) return { ok: false, reason: `missing ${script}` };
    cmd = py;
    args = [script, String(w), String(h), file];
    cwd = path.dirname(script);
    env = pythonEnv(py);
    // Python 内核不支持共享纹理；清掉继承来的开关，避免主进程误判
    delete env.HX_FRAME_TRANSPORT;
    delete env.HX_PARENT_PID;
    const dll = findLibmpvDll();
    if (dll) env.HX_LIBMPV_DLL = dll;
    if (FRAME_TRANSPORT === 'texture') {
      bootLog('frame transport: texture requires the rust backend, using pipe');
    }
    bootLog('render backend: python', py);
  }

  const proc = spawn(cmd, args, {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],   // stdin 用来下发控制命令
    env,
  });

  const svc = { proc, w, h, file, headOk: false, startAt: 0, startApplied: false, loadAt: 0, lastResumeSaveAt: 0, buf: Buffer.alloc(0), bufLen: 0, chunks: [], frames: 0, sent: 0, seq: 0, acked: 0, flowPaused: false, stderrTail: '', stderrBuf: '', stderrDec: new StringDecoder('utf8'), textureRequested: env.HX_FRAME_TRANSPORT === 'texture', textureOn: false, textureReceiverReady, texImports: null, texAckQueue: [], texSent: 0, texAcked: 0, texLastSeq: 0 };
  renderSvc = svc;

  if (svc.textureRequested) {
    // 内核旧版本/GPU 不可用时不会发 sharedTexture 事件：超时后安静地留在管道。
    svc.texOfferTimer = setTimeout(() => {
      if (renderSvc !== svc || !svc.textureRequested || svc.textureOn) return;
      bootLog('frame transport: rust did not offer shared textures within 10s, staying on pipe');
      svc.textureRequested = false;
    }, 10000);
    if (svc.texOfferTimer.unref) svc.texOfferTimer.unref();
  }

  const FRAME_BYTES = w * h * 4;

  proc.stderr.on('data', (d) => {
    // 切换文件后旧进程可能在退出前继续吐事件，丢弃
    if (renderSvc !== svc) return;
    const s = svc.stderrDec.write(d);
    svc.stderrTail = (svc.stderrTail + s).slice(-2000);
    // 事件可能被拆到多个 chunk（Rust 的 writeln 分多次写入），
    // 必须保留半行，否则整条 state 事件会被 JSON.parse 丢掉。
    svc.stderrBuf += s;
    const lines = svc.stderrBuf.split(/\r?\n/);
    svc.stderrBuf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('{')) {
        try {
          const ev = JSON.parse(t);
          // 状态事件同步到缓存，供 get_property 使用
          if (ev.event === 'state') {
            if (renderSvc) renderSvc.lastStateAt = Date.now();
            // 等文件真正加载（duration 已知）后再恢复进度，
            // 否则 seek 会被随后的 load 重置回 0
            if (svc.startAt > 1 && !svc.startApplied && Number(ev.dur) > 0 &&
                Date.now() - (svc.loadAt || 0) > 500) {
              svc.startApplied = true;
              try { renderCmd({ cmd: 'seek', value: svc.startAt }); } catch {}
              bootLog('resume applied:', svc.startAt);
            }
            renderState['time-pos'] = ev.pos;
            renderState['duration'] = ev.dur;
            renderState['pause'] = ev.paused;
            renderState['volume'] = ev.volume;
            renderState['speed'] = ev.speed;
            renderState['eof-reached'] = ev.eof;
            if (ev.subCount !== undefined) renderState['sub-count'] = ev.subCount;
            if (ev.subVis !== undefined) renderState['sub-visibility'] = ev.subVis;
            if (ev.subText !== undefined) renderState['sub-text'] = ev.subText;
            if (ev.aid !== undefined) renderState['aid'] = ev.aid;
            if (ev.mute !== undefined) renderState['mute'] = ev.mute === 'yes' || ev.mute === true;
            if (ev.audioCodec !== undefined) renderState['audio-codec-name'] = ev.audioCodec;
            if (ev.audioDevice !== undefined) renderState['audio-device'] = ev.audioDevice;
            if (ev.audioChannels !== undefined) renderState['audio-params/channel-count'] = ev.audioChannels;
            if (ev.aidCount !== undefined) renderState['track-list/count'] = ev.aidCount;

            // 同步到 state 对象：UI 的 S.eof / 进度条 / 播放按钮都读它。
            // 之前只写 renderState，导致播完后按空格/方向键"没反应"（S.eof 一直是 false）。
            const wasEof = state.eof;
            state.position = ev.pos;
            state.duration = ev.dur;
            state.paused = ev.paused;
            state.volume = Math.max(0, Math.min(100, Number(ev.volume) || 0));
            state.speed = ev.speed;
            state.muted = ev.mute === 'yes' || ev.mute === true;
            state.eof = !!ev.eof;
            if (state.eof && !wasEof) {
              bootLog('playback reached EOF');
              if (win && !win.isDestroyed()) win.webContents.send('player:eof', { file: state.file });
            }
            // 播放中周期性保存进度（30 秒一次；切文件/停止/退出另有立即保存）。全量写盘有防抖合并在 settings 层兜底
            const nowTs = Date.now();
            if (nowTs - (svc.lastResumeSaveAt || 0) > 30000) {
              svc.lastResumeSaveAt = nowTs;
              scheduleResumeSave();
            }
            scheduleStatePush();
          }
          if (ev.event === 'prop') {
            const w = propWaiters.get(ev.rid);
            if (w) {
              clearTimeout(w.timer);
              propWaiters.delete(ev.rid);
              w.resolve(ev.value);
            }
          }
          if (ev.event === 'sharedTexture') {
            importSharedTextures(svc, ev);
            continue;
          }
          if (ev.event === 'sharedTextureError') {
            bootLog('frame transport: shared texture unavailable:', ev.msg);
            if (svc.textureOn) fallbackFrameTransport(svc, 'rust: ' + ev.msg);
            svc.textureRequested = false;
            continue;
          }
          if (ev.event === 'sharedFrame') {
            onSharedFrame(svc, ev);
            continue;
          }
          if (ev.event === 'error') bootLog('[libmpv error]', ev.msg);
          if (ev.event === 'diag') bootLog('[libmpv]', ev.msg);
          continue;
        } catch {}
      }
      bootLogDebug('[libmpv]', t.slice(0, 200));
    }
  });

  proc.stdout.on('data', (chunk) => {
    if (renderSvc !== svc) return;
    // 用 chunk 队列 + 一次性合并，避免每来一个 chunk 就对整块做 Buffer.concat（O(n²)）
    svc.chunks.push(chunk);
    svc.bufLen += chunk.length;

    if (!svc.headOk) {
      if (svc.bufLen < 12) return;
      svc.buf = svc.chunks.length === 1 ? svc.chunks[0] : Buffer.concat(svc.chunks, svc.bufLen);
      svc.chunks = [];
      const magic = svc.buf.subarray(0, 4).toString('ascii');
      if (magic !== 'HXFR') {
        bootLog('renderService bad magic:', magic);
        if (win && !win.isDestroyed()) {
          sendError('engine_down', '播放内核版本不匹配（协议错误），已停止渲染服务，请重启应用；若反复出现请反馈日志');
          win.webContents.send('video:ended', { code: -1, unexpected: true, reason: 'bad-magic' });
        }
        stopRenderService();
        return;
      }
      svc.w = svc.buf.readUInt32LE(4);
      svc.h = svc.buf.readUInt32LE(8);
      // 帧头尺寸校验：为 0 时 bytes=0 会让下方 while 死循环冻死主进程，巨值会让缓冲无限积压
      if (!(svc.w > 0 && svc.h > 0 && svc.w <= 16384 && svc.h <= 16384 && svc.w * svc.h <= 34000000)) {
        bootLog('renderService bad size:', svc.w, 'x', svc.h);
        if (win && !win.isDestroyed()) {
          sendError('engine_down', '播放内核返回了无效的画面尺寸，已停止渲染服务（请重启应用，若反复出现请反馈日志）');
          win.webContents.send('video:ended', { code: -1, unexpected: true, reason: 'bad-size' });
        }
        stopRenderService();
        return;
      }
      svc.buf = svc.buf.subarray(12);
      svc.bufLen = svc.buf.length;
      svc.headOk = true;
      bootLog(`renderService ready ${svc.w}x${svc.h}`);
      // 新进程默认音量/静音/倍速会重置，按用户偏好恢复
      try {
        renderCmd({ cmd: 'volume', value: userVolume });
        renderCmd({ cmd: 'mute', value: !!userMuted });
        renderCmd({ cmd: 'speed', value: userSpeed || 1 });
      } catch {}
    }

    const bytes = svc.w * svc.h * 4;
    if (!(bytes > 0)) { bootLog('renderService bad frame bytes'); stopRenderService(); return; }
    // 攒够一帧才合并一次：只 concat 一次（旧逻辑当 buf 与 chunks 同时存在时先 concat chunks 再与残余 concat，同一数据拷两遍）
    while (svc.bufLen >= bytes) {
      if (svc.chunks.length) {
        svc.buf = svc.buf.length
          ? Buffer.concat([svc.buf, ...svc.chunks], svc.bufLen)
          : (svc.chunks.length === 1 ? svc.chunks[0] : Buffer.concat(svc.chunks, svc.bufLen));
        svc.chunks = [];
        svc.bufLen = svc.buf.length;
      }
      // 渲染端落后导致积压 >=2 帧时只送最新一帧，丢弃中间旧帧（正常播放 bufLen<2*bytes 时不触发，无损）。
      // 关键：skip 必须按帧对齐向下取整，否则保留的是「半帧残片+下一帧头部」的错位拼接，
      // 且协议无帧内同步标记，错位会持续到重启服务。
      if (svc.bufLen >= bytes * 2) {
        const drop = Math.floor((svc.bufLen - bytes) / bytes) * bytes;
        if (drop > 0) {
          svc.frames += drop / bytes;
          svc.buf = Buffer.from(svc.buf.subarray(drop));
          svc.bufLen = svc.buf.length;
        }
      }
      const frame = svc.buf.subarray(0, bytes);
      svc.buf = svc.buf.subarray(bytes);
      svc.bufLen = svc.buf.length;
      svc.frames++;
      svc.sent++;
      const seq = ++svc.seq;
      if (win && !win.isDestroyed()) {
        const _t0 = HX_DEBUG ? process.hrtime.bigint() : 0n;
        win.webContents.send('video:frame', { data: frame, w: svc.w, h: svc.h, seq });
        if (HX_DEBUG) {
          const _dt = Number(process.hrtime.bigint() - _t0) / 1e6;
          svc.sendMs = (svc.sendMs || 0) * 0.9 + _dt * 0.1;
          if (_dt > 100) bootLog('send BLOCKED:', _dt.toFixed(0), 'ms');
        }
        // 背压：渲染端 ack 落后 >=2 帧时暂停读取 stdout（管道内核缓冲吸收突发），
        // 收到 ack 补上后 resume。防止 Electron IPC 队列无界积压 8MB 级帧数据。
        // 看门狗：ack 只是渲染端 rAF 绘制末尾发的，rAF 停摆/页面重载/异常抛错时 ack 永远缺席，
        // 必须有超时自恢复，否则 stdout 永久 pause、Rust 写管道阻塞同线程，画面冻结音频独走。
        const inflight = svc.sent - svc.acked;
        if (inflight >= 2 && !svc.flowPaused) {
          svc.flowPaused = true;
          try { proc.stdout.pause(); } catch {}
          if (svc.flowTimer) clearTimeout(svc.flowTimer);
          svc.flowTimer = setTimeout(() => {
            svc.flowTimer = null;
            if (renderSvc !== svc || !svc.flowPaused) return;
            svc.flowPaused = false;
            svc.acked = svc.sent;
            bootLog('renderService backpressure watchdog: no ack within 1000ms, forcing resume (sent=', svc.sent, 'acked=', svc.acked, ')');
            try { proc.stdout.resume(); } catch {}
          }, 1000);
          if (svc.flowTimer.unref) svc.flowTimer.unref();
        }
      } else {
        // 窗口已销毁：只丢弃不积压
        svc.acked = svc.sent;
      }
    }
  });

  // 诊断：每秒打印转发帧率
  svc.fpsTimer = setInterval(() => {
    if (!renderSvc || renderSvc !== svc) { clearInterval(svc.fpsTimer); return; }
    const n = svc.sent - (svc.lastSent || 0);
    svc.lastSent = svc.sent;
    bootLogDebug('renderService fps:', n, 'total:', svc.sent, 'sendMs:', (svc.sendMs||0).toFixed(1));
    // 纹理背压看门狗：渲染端 ack 缺席（卡死/崩溃）时强制放行，避免所有槽位锁死。
    if (svc.textureOn) {
      const nowTs = Date.now();
      if (svc.texSent > svc.texAcked) {
        if (!svc.texAckAt) svc.texAckAt = nowTs;
        if (nowTs - svc.texAckAt > 1000) {
          bootLog('texture backpressure watchdog: no ack within 1000ms, forcing release (sent=', svc.texSent, 'acked=', svc.texAcked, ')');
          svc.texAckQueue.length = 0;
          svc.texAcked = svc.texSent;
          try { renderCmd({ cmd: 'frameAck', seq: svc.texLastSeq || 0 }); } catch {}
          svc.texAckAt = nowTs;
        }
      } else {
        svc.texAckAt = nowTs;
      }
    }
  }, 2000);

  proc.on('exit', (code) => {
    if (svc.fpsTimer) clearInterval(svc.fpsTimer);
    disposeTextureTransport(svc);
    bootLog('renderService exit', code, 'frames=', svc.frames, svc.intentionalStop ? '(intentional)' : '(unexpected)');
    if (renderSvc === svc) renderSvc = null;
    // 主动停止（切文件/退出应用/重启内核）不是崩溃，不要通知 UI 弹错误条
    if (svc.intentionalStop) return;
    if (win && !win.isDestroyed()) win.webContents.send('video:ended', { code, unexpected: true });
  });

  proc.on('error', (e) => {
    bootLog('renderService spawn ERROR:', e.message);
    if (renderSvc === svc) renderSvc = null;
    // 不通知 UI 的话界面会永远停在「播放中黑屏」
    if (!svc.intentionalStop && win && !win.isDestroyed()) {
      sendError('engine_down', '播放内核启动失败（' + e.message + '），请重新安装或反馈日志');
      win.webContents.send('video:ended', { code: -1, unexpected: true, reason: 'spawn-error' });
    }
  });

  // stdin 流错误（EPIPE 等）是异步事件，renderCmd 的同步 try/catch 接不住
  if (proc.stdin) {
    proc.stdin.on('error', (e) => {
      bootLog('renderService stdin ERROR:', e.message);
      if (renderSvc === svc && svc.headOk && !svc.intentionalStop) {
        if (win && !win.isDestroyed()) {
          sendError('engine_down', '播放内核连接中断，请重新打开文件');
          win.webContents.send('video:ended', { code: -1, unexpected: true, reason: 'stdin-error' });
        }
      }
    });
  }

  // 主进程意外退出（崩溃/被强杀）时，stdin 会关闭，Python 的 stdin_reader
  // 会收到 EOF 并自行 quit。这里再加一道保险：把 pid 记到文件，
  // 下次启动时清理上次残留的进程（只清理自己的）。
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'render.pid'), String(proc.pid || 0));
  } catch {}

  return { ok: true, w, h };
}

// ── 用 IPC keybind 设置鼠标绑定 ────────────────────────────────────────
// 为什么不用 --input-conf：mpv 内置脚本（select.lua/console.lua）会随后注册绑定，
// 把 input.conf 里的同键绑定覆盖掉（实测 MBTN_LEFT 变成 ignore、
// MBTN_RIGHT 变成 script-binding select/context-men）。
// 用 IPC keybind 在启动完成后设置，可确保我们的绑定最终生效。
// ── 启动 mpv（--wid 嵌入到主窗口）──────────────────────────────────────
async function launchMpv(nativeWinId) {
  // 清旧进程
  try { if (mpv) mpv.kill('SIGKILL'); } catch {}
  try { if (pipeClient) pipeClient.destroy(); } catch {}
  mpv = null;
  pipeClient = null;
  await new Promise((r) => setTimeout(r, 200));

  const args = [
    `--wid=${nativeWinId}`,
    `--input-ipc-server=${PIPE}`,
    '--no-terminal',
    // 键盘完全交给 Electron 处理。mpv 默认绑定里有 ↑↓ 调音量、空格暂停等，
    // 一旦 mpv 子窗口抢到焦点就会吃掉这些按键，界面却收不到 → 表现为"按键没反应"
    '--no-input-default-bindings',
    '--input-vo-keyboard=no',
    '--idle=yes',
    '--keep-open=yes',
    '--osc=no',
    '--osd-level=0',
    '--force-window=yes',
    '--hwdec=auto-safe',
    '--volume-max=100',
    '--vo=gpu-next',
    // 截图走软件渲染，否则 gpu-next 下截图不含字幕层
    '--screenshot-sw=yes',
    // --wid 嵌入模式下 flip-model 会导致画面全黑（已知问题），必须关闭
    '--video-sync=display-resample',
    '--interpolation=no',
    '--volume=100',
    '--msg-level=all=warn',
    `--log-file=${MPV_LOG}`,
  ];
  // Lua 事件桥（鼠标绑定走 IPC keybind）
  if (ensureMpvInputFiles()) {
    args.push(`--script=${MPV_INPUT_LUA}`);
  }

  bootLog('launchMpv wid=', nativeWinId);

  mpv = spawn(MPV_EXE, args, {
    cwd: path.dirname(MPV_EXE),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // stderr 解析 Lua 回传的 HXEVT 事件
  const onMpvOut = (tag) => (d) => {
    const text = d.toString();
    if (text.includes('HXEVT:')) {
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/HXEVT:([a-zA-Z]+)(?::(.*))?$/);
        if (!m) continue;
        const name = m[1];
        const val = m[2];
        if (name === 'press') {
          try { onMpvPress(); } catch (e) { bootLog('onMpvPress ERR:', e.message); }
          continue;
        }
        if (win && !win.isDestroyed()) {
          win.webContents.send('mpv:event', { name, value: val });
        }
      }
    }
    const t = text.trim();
    if (t) bootLog('[mpv:' + tag + ']', t.slice(0, 400));
  };
  mpv.stdout.on('data', onMpvOut('out'));
  mpv.stderr.on('data', onMpvOut('err'));

  mpv.on('exit', (code, sig) => {
    bootLog('mpv exited code=', code, 'signal=', sig);
    const wasActive = !!state.file;
    mpv = null;
    pipeClient = null;
    rec.active = false;
    if (wasActive && code !== 0) {
      const detail = readMpvLogTail(12);
      bootLog('--- mpv crash log ---');
      bootLog(detail);
      if (win && !win.isDestroyed()) {
        win.webContents.send('engine:crashed', {
          code, signal: sig, file: state.file, log: detail,
        });
      }
      state.paused = true;
      state.eof = true;
      state.engineDown = true;
      scheduleStatePush();
    }
  });

  await connectPipe();

  // 启动后确保在视频区、绑定生效
  mpvAtBottom = false;
  if (typeof applyMpvRectNow === 'function') applyMpvRectNow._lastKey = ''; applyMpvRectNow._pendingKey = ''; if (applyMpvRectNow._timer) { clearTimeout(applyMpvRectNow._timer); applyMpvRectNow._timer = null; }
  try { await bindMouseKeys(); } catch (e) { bootLog('bindMouseKeys ERR:', e.message); }
  startMpvRaiseLoop();

  // 订阅关键属性（obsId 用高位段避开 send() 的 request_id）
  let obsId = 1000000;
  const watched = [
    'time-pos', 'duration', 'pause', 'volume', 'mute', 'speed',
    'media-title', 'width', 'height', 'hwdec-current', 'vo-configured',
    'frame-drop-count', 'decoder-frame-drop-count',
    'eof-reached', 'core-idle', 'mouse-pos',
  ];
  for (const p of watched) {
    if (pipeClient) {
      pipeClient.write(JSON.stringify({
        command: ['observe_property', obsId++, p],
      }) + '\n');
    }
  }

  const info = await send(['get_property', 'mpv-version']).catch(() => 'unknown');
  state.mpvVersion = info;
  bootLog('launchMpv ok:', info);
  return info;
}

async function bindMouseKeys() {
  const binds = [
    ['WHEEL_UP',      'add volume 5'],
    ['WHEEL_DOWN',    'add volume -5'],
    ['MBTN_LEFT_DBL', 'script-message hx-dblclick'],
    ['MBTN_MID',      'cycle mute'],
    ['MBTN_RIGHT',    'script-message hx-right-click'],
    ['MBTN_FORWARD',  'script-message hx-next'],
    ['MBTN_BACK',     'script-message hx-prev'],
  ];
  let okCount = 0;
  for (const [key, cmd] of binds) {
    try {
      const r = await send(['keybind', key, cmd]);
      if (r === undefined || r === null || r === true) okCount++;
    } catch (e) {
      bootLog('keybind fail', key, e.message);
    }
  }
  bootLog('bindMouseKeys: applied', okCount, '/', binds.length);
  return okCount;
}

// ── 画面拖拽（原生实现）────────────────────────────────────────────────
// mpv 在鼠标按住时不更新 mouse-pos，Electron 的 screen API 也读不准模拟光标。
// 最可靠：按下瞬间起一个 PowerShell 常驻循环，用 GetAsyncKeyState 判断按住，
// GetCursorPos 读光标，SetWindowPos 直接移动窗口。完全不经过 JS 轮询。
let nativeDragProc = null;

function startNativeDrag() {
  if (!win || win.isDestroyed()) return;
  if (nativeDragProc) return;   // 已在拖拽中

  let hwnd = 0;
  try {
    const h = win.getNativeWindowHandle();
    hwnd = h.readBigUInt64LE ? Number(h.readBigUInt64LE(0)) : h.readUInt32LE(0);
  } catch { return; }
  if (!hwnd) return;

  const { execFile } = require('child_process');
  const ps = `
$ErrorActionPreference='SilentlyContinue';
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class HxDrag {
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
}
"@;
[IntPtr]$hwnd = [IntPtr]${hwnd};
$start = New-Object HxDrag+POINT;
[HxDrag]::GetCursorPos([ref]$start) | Out-Null;
$wr = New-Object HxDrag+RECT;
[HxDrag]::GetWindowRect($hwnd, [ref]$wr) | Out-Null;
$wx = $wr.L; $wy = $wr.T;
$maxed = [HxDrag]::IsZoomed($hwnd);
$moved = $false;
$iter = 0;
while ($iter -lt 1500) {
  $iter++;
  if (([HxDrag]::GetAsyncKeyState(0x01) -band 0x8000) -eq 0) { break }
  $p = New-Object HxDrag+POINT;
  [HxDrag]::GetCursorPos([ref]$p) | Out-Null;
  $dx = $p.X - $start.X;
  $dy = $p.Y - $start.Y;
  if (([Math]::Abs($dx) -gt 6) -or ([Math]::Abs($dy) -gt 6)) {
    $moved = $true;
    if (-not $maxed) {
      [HxDrag]::SetWindowPos($hwnd, [IntPtr]::Zero, $wx + $dx, $wy + $dy, 0, 0, 0x0001 -bor 0x0004 -bor 0x0010) | Out-Null;
    }
  }
  Start-Sleep -Milliseconds 14;
}
if ($moved) { Write-Output 'dragged' } else { Write-Output 'click' }`;

  nativeDragProc = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { windowsHide: true, timeout: 30000 },
    (err, stdout) => {
      nativeDragProc = null;
      const out = String(stdout || '').trim();
      bootLog('nativeDrag result:', out);
      if (out === 'click' && win && !win.isDestroyed()) {
        win.webContents.send('mpv:event', { name: 'click', value: '' });
      }
    });
}

// ── 画面拖拽：mpv 报告左键按下 → Electron 轮询系统光标实现拖拽 ──────────
// 为什么不用 mpv 的 mouse-pos：它在按住拖拽时不可靠。
// 单击判定：按下后 400ms 内移动 < 8px → 播放/暂停
// 拖拽判定：移动 > 8px → 移动窗口；鼠标停止 260ms 视为松手
let mpvDragOrig = null;   // 拖拽起始窗口位置
let mpvDrag = null;
let mpvDragTimer = null;

function onMpvPress() {
  bootLog('onMpvPress entered');
  if (!win || win.isDestroyed()) { bootLog('onMpvPress: no win'); return; }
  if (mpvDrag) { bootLog('onMpvPress: already dragging'); return; }

  let pos = null;
  try { pos = screen.getCursorScreenPoint(); } catch { return; }
  let wpos = [0, 0];
  try { wpos = win.getPosition(); } catch {}

  mpvDrag = {
    sx: pos.x, sy: pos.y,
    wx: wpos[0], wy: wpos[1],
    dragging: false,
    t0: Date.now(),
    lastX: pos.x, lastY: pos.y,
    lastMove: Date.now(),
  };

  if (mpvDragTimer) clearInterval(mpvDragTimer);
  mpvDragTimer = setInterval(dragTick, 16);
}

function endMpvDrag() {
  mpvDrag = null;
  if (mpvDragTimer) { clearInterval(mpvDragTimer); mpvDragTimer = null; }
}

function dragTick() {
  if (!mpvDrag || !win || win.isDestroyed()) { endMpvDrag(); return; }

  let pt = null;
  try { pt = screen.getCursorScreenPoint(); } catch { endMpvDrag(); return; }

  const dx = pt.x - mpvDrag.sx;
  const dy = pt.y - mpvDrag.sy;
  const dist = Math.hypot(dx, dy);
  const now = Date.now();

  // 进入拖拽
  if (!mpvDrag.dragging && dist > 8) {
    mpvDrag.dragging = true;
    bootLog('mpv drag start dist=' + Math.round(dist));
  }
  if (!mpvDrag.dragging && dist > 0.5) {
    bootLog('drag tick dist=' + Math.round(dist) + ' pos=' + pt.x + ',' + pt.y);
  }

  if (mpvDrag.dragging) {
    try {
      if (!win.isMaximized()) {
        try {
          win.setPosition(Math.round(mpvDrag.wx + dx), Math.round(mpvDrag.wy + dy));
        } catch (e) { bootLog('setPosition ERR:', e.message); }
      }
    } catch {}

    // 松手判定：光标 260ms 没动
    if (pt.x !== mpvDrag.lastX || pt.y !== mpvDrag.lastY) {
      mpvDrag.lastX = pt.x;
      mpvDrag.lastY = pt.y;
      mpvDrag.lastMove = now;
    } else if (now - mpvDrag.lastMove > 260) {
      bootLog('mpv drag end');
      endMpvDrag();
    }
    return;
  }

  // 未拖动：400ms 内没移动 → 单击
  if (now - mpvDrag.t0 > 400) {
    endMpvDrag();
    // 模拟一次暂停切换
    if (win && !win.isDestroyed()) {
      win.webContents.send('mpv:event', { name: 'click', value: '' });
    }
  }
}

function raiseMpvWindow() {
  // mpv 现在是独立顶层窗口（--ontop），只需保证位置尺寸与视频区一致
  if (!videoInsetReady) return;
  applyMpvRectNow();
}

function startMpvRaiseLoop() {
  stopMpvRaiseLoop();
  // 每 800ms 提一次；媒体切换/窗口变化时重新提
  mpvRaiseTimer = setInterval(() => {
    if (mpv && state.file && !state.engineDown) {
      raiseMpvWindow();
    }
  }, 800);
  // 立即提一次
  setTimeout(raiseMpvWindow, 300);
  setTimeout(raiseMpvWindow, 1200);
}

function stopMpvRaiseLoop() {
  if (mpvRaiseTimer) {
    clearInterval(mpvRaiseTimer);
    mpvRaiseTimer = null;
  }
}

// 播放速度记忆（节流写入）
let speedSaveTimer = null;

function scheduleSpeedSave() {
  if (speedSaveTimer) return;
  speedSaveTimer = setTimeout(() => {
    speedSaveTimer = null;
    try {
      // 触发时读取最新速度与当前文件成对快照校验：防抖窗口内切文件/改速2→1 不能记错把旧值写到新文件头上
      const file = state.file;
      const speed = userSpeed;
      if (!file) return;
      const s = SETTINGS.get();
      const memo = { ...(s.speedMemo || {}) };
      if (Math.abs(speed - 1) < 0.001) {
        delete memo[file];   // 回到 1.0 就不记
      } else {
        memo[file] = speed;
      }
      // 最多保留 200 条
      const keys = Object.keys(memo);
      if (keys.length > 200) {
        for (const k of keys.slice(0, keys.length - 200)) delete memo[k];
      }
      SETTINGS.replace({ speedMemo: memo });
    } catch (e) {
      bootLog('speedMemo save ERROR:', e.message);
    }
  }, 1200);
}

// 统一向界面发送错误。窗口未就绪（页面未加载完/已销毁）时入队，
// did-finish-load 后补发，避免双击打开坏文件时错误被静默吞掉
const pendingErrorQueue = [];
function sendError(code, message, extra = {}) {
  bootLog('ERROR[' + code + ']:', message);
  if (win && !win.isDestroyed()) {
    win.webContents.send('app:error', { code, message, ...extra, at: Date.now() });
  } else {
    pendingErrorQueue.push({ code, message, ...extra, at: Date.now() });
    if (pendingErrorQueue.length > 20) pendingErrorQueue.shift();
  }
}

function scheduleResumeSaveNow() {
  if (!state.file || !state.duration) return;
  try {
    const s = SETTINGS.get();
    const resume = { ...(s.resume || {}) };
    resume[state.file] = { pos: state.position, dur: state.duration, at: Date.now() };
    const keys = Object.keys(resume);
    if (keys.length > 100) {
      keys.sort((a, b) => (resume[a].at || 0) - (resume[b].at || 0));
      for (const k of keys.slice(0, keys.length - 100)) delete resume[k];
    }
    SETTINGS.set({ resume });
  } catch {}
}

// ── 播放位置记录 / 最近打开（模块级，供 loadFile 等调用）──────────────
let resumeSaveTimer = null;

function scheduleResumeSave() {
  if (resumeSaveTimer) return;
  resumeSaveTimer = setTimeout(() => {
    resumeSaveTimer = null;
    if (!state.file || !state.duration) return;
    try {
      const s = SETTINGS.get();
      const resume = { ...(s.resume || {}) };
      resume[state.file] = {
        pos: state.position,
        dur: state.duration,
        at: Date.now(),
      };
      const keys = Object.keys(resume);
      if (keys.length > 100) {
        keys.sort((a, b) => (resume[a].at || 0) - (resume[b].at || 0));
        for (const k of keys.slice(0, keys.length - 100)) delete resume[k];
      }
      SETTINGS.set({ resume });
    } catch (e) {
      bootLog('resume save ERROR:', e.message);
    }
  }, 3000);
}

// 最近打开列表
function pushRecent(file) {
  if (!file) return;
  try {
    const s = SETTINGS.get();
    const norm = (x) => String(x || '').replace(/\//g, '\\').toLowerCase();
    const key = norm(file);
    const recent = (s.recent || []).filter((x) => norm(x) !== key);
    recent.unshift(path.normalize(file));
    // 重新播放的文件从媒体库隐藏名单里恢复
    const hidden = (s.libraryHidden || []).filter((x) => norm(x) !== key);
    SETTINGS.set({
      recent: recent.slice(0, 30),
      lastDir: path.dirname(file),
      libraryHidden: hidden,
    });
  } catch (e) {
    bootLog('pushRecent ERROR:', e.message);
  }
}

// 把待播文件交给渲染进程（引擎就绪后调用）
async function playPendingFile() {
  if (!pendingFile) return;
  const f = pendingFile;
  pendingFile = null;
  try {
    // 统一走 loadFile：命令行/文件关联打开也要恢复进度、记录最近、校验文件
    const r = await loadFile(f);
    if (r && r.ok === false) {
      bootLog('auto-play failed:', r.error || 'unknown');
      return;
    }
    bootLog('auto-play:', f);
  } catch (e) {
    bootLog('auto-play ERROR:', e.message);
  }
}

// ── IPC 处理（渲染进程 -> 主进程）────────────────────────────────────────
// ═══ 文件关联（设置面板）════════════════════════════════════════════════
// 读写 HKCU\Software\Classes；安装包写入的 HKLM 关联保留，用户选择以 HKCU 覆盖。
function assocExePath() {
  return process.env.HX_ASSOC_EXE || process.execPath;
}
function assocCanApply() {
  return app.isPackaged || !!process.env.HX_ASSOC_EXE;
}
function regExec(args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const r = {
        ok: !err,
        out: String(stdout || ''),
        errMsg: String(stderr || (err && err.message) || '').trim(),
        code: err ? (err.code !== undefined ? err.code : -1) : 0,
        timedOut: !!(err && err.killed),
      };
      if (!r.ok) {
        bootLog('regExec failed:', args.slice(0, 3).join(' '), 'code=', r.code, r.timedOut ? 'timeout' : '', String(r.errMsg).slice(0, 160));
      }
      resolve(r);
    });
  });
}

// assoc 目录缓存：设置面板反复打开时避免每次对每个扩展名都启 reg.exe 子进程。
// 30 秒 TTL；assocApply 成功后自动失效。
const assocCatCache = new Map(); // hive -> { at:number, map:Map<ext,string> }
const ASSOC_CAT_TTL = 30000;

async function regDefault(hive, ext) {
  const ent = assocCatCache.get(hive);
  if (ent && Date.now() - ent.at < ASSOC_CAT_TTL && ent.map.has(ext)) return ent.map.get(ext);
  const r = await regExec(['query', `${hive}\\Software\\Classes\\.${ext}`, '/ve']);
  if (!r.ok) return '';
  const m = r.out.match(/REG_[A-Z0-9_]+\s+([^\r\n]*)/);
  const v = m ? m[1].trim() : '';
  if (ent && Date.now() - ent.at < ASSOC_CAT_TTL) ent.map.set(ext, v);
  return v;
}

function invalidateAssocCache() { assocCatCache.clear(); }

async function regUserChoice(ext) {
  const r = await regExec([
    'query',
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.${ext}\\UserChoice`,
    '/v', 'ProgId',
  ]);
  if (!r.ok) return '';
  const m = r.out.match(/ProgId\s+REG_SZ\s+([^\r\n]*)/);
  return m ? m[1].trim() : '';
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function assocCatalog() {
  const cats = [
    { id: 'video', label: '视频', exts: FMT.VIDEO },
    { id: 'audio', label: '音频', exts: FMT.AUDIO },
    { id: 'subtitle', label: '字幕', exts: FMT.SUBTITLE },
    { id: 'playlist', label: '播放列表', exts: FMT.PLAYLIST },
  ];
  const all = FMT.ALL;
  // 预热缓存后 regDefault 直接命中；首次打开把并发提到 12
  const rows = await mapLimit(all, 12, async (ext) => {
    const [hkcu, hklm, userChoice] = await Promise.all([
      regDefault('HKCU', ext),
      regDefault('HKLM', ext),
      regUserChoice(ext),
    ]);
    // 顺手写缓存（regDefault 只在已有条目时回填；这里补齐首次结果）
    for (const hive of ['HKCU', 'HKLM']) {
      let ent = assocCatCache.get(hive);
      if (!ent) { ent = { at: Date.now(), map: new Map() }; assocCatCache.set(hive, ent); }
      if (Date.now() - ent.at >= ASSOC_CAT_TTL) { ent.at = Date.now(); ent.map.clear(); }
      ent.map.set(ext, hive === 'HKCU' ? hkcu : hklm);
    }
    return { ext, hkcu, hklm, userChoice };
  });
  const byExt = new Map(rows.map((r) => [r.ext, r]));
  const prog = 'HuanXiangPlayer';
  const categories = cats.map((c) => ({
    id: c.id,
    label: c.label,
    items: c.exts.map((ext) => {
      const r = byExt.get(ext) || {};
      const classesActive = r.hkcu === prog || (!r.hkcu && r.hklm === prog);
      return {
        ext,
        active: r.userChoice ? r.userChoice === prog : classesActive,
        classesActive,
        userChoice: r.userChoice || '',
        locked: !!r.userChoice && r.userChoice !== prog,
        hkcu: r.hkcu || '',
        hklm: r.hklm || '',
      };
    }),
  }));
  const lockedCount = categories.reduce((n, c) => n + c.items.filter((i) => i.locked).length, 0);
  return {
    categories,
    common: FMT.COMMON,
    exe: assocExePath(),
    isPackaged: app.isPackaged,
    canApply: assocCanApply(),
    lockedCount,
    progId: prog,
  };
}

async function assocApply(exts) {
  if (!assocCanApply()) {
    return { ok: false, error: '开发模式不能修改系统文件关联，请在安装版中使用。' };
  }
  const allowed = new Set(FMT.ALL);
  const selected = [...new Set((Array.isArray(exts) ? exts : [])
    .map((e) => String(e).toLowerCase())
    .filter((e) => allowed.has(e)))];
  const selectedSet = new Set(selected);
  const exe = assocExePath();
  const prog = 'HuanXiangPlayer';
  const classes = 'HKCU\\Software\\Classes';
  // 汇总核心写入失败：过去全部裸 await 不查返回值，失败也报 ok:true（假「已应用」）
  const coreFailures = [];
  const regAdd = async (args, label) => {
    const r = await regExec(args);
    if (!r.ok) coreFailures.push(label + '：' + (r.errMsg || ('退出码 ' + r.code)));
    return r;
  };
  try {
    const icon = `"${exe}",0`;
    const command = `"${exe}" "%1"`;
    await Promise.all([
      regAdd(['add', `${classes}\\${prog}`, '/ve', '/d', 'HuanXiang Media File', '/f'], 'ProgID'),
      regAdd(['add', `${classes}\\${prog}\\DefaultIcon`, '/ve', '/d', icon, '/f'], 'ProgID 图标'),
      regAdd(['add', `${classes}\\${prog}\\shell\\open\\command`, '/ve', '/d', command, '/f'], 'ProgID 打开命令'),
    ]);
    const cap = 'HKCU\\Software\\HuanXiangPlayer\\Capabilities';
    await Promise.all([
      regAdd(['add', cap, '/v', 'ApplicationName', '/d', 'HuanXiang Player', '/f'], 'Capabilities 名称'),
      regAdd(['add', cap, '/v', 'ApplicationDescription', '/d', 'High performance local media player', '/f'], 'Capabilities 描述'),
      regAdd(['add', cap, '/v', 'ApplicationIcon', '/d', icon, '/f'], 'Capabilities 图标'),
      regAdd(['add', 'HKCU\\Software\\RegisteredApplications', '/v', prog, '/d', 'Software\\HuanXiangPlayer\\Capabilities', '/f'], 'RegisteredApplications'),
      // Applications 注册：让「默认应用」和右键打开方式能列出本程序
      regAdd(['add', `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}`, '/v', 'FriendlyAppName', '/d', 'HuanXiang Player', '/f'], 'Applications 名称'),
      regAdd(['add', `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}\\shell\\open\\command`, '/ve', '/d', command, '/f'], 'Applications 打开命令'),
      regAdd(['add', `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}\\DefaultIcon`, '/ve', '/d', icon, '/f'], 'Applications 图标'),
      regAdd(['add', `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}\\SupportedTypes`, '/ve', '/d', '*', '/f'], 'SupportedTypes'),
    ]);

    if (coreFailures.length >= 11) {
      // 核心注册基本全军覆没（安全软件拦截/无权限/reg.exe 不存在）：直接报失败，不要假装已应用
      bootLog('assocApply core writes failed:', coreFailures.join('; '));
      return { ok: false, error: '关联注册失败，可能被安全软件拦截或无权限：' + coreFailures.slice(0, 3).join('；') };
    }

    const writableExts = [];
    await mapLimit(selected, 10, async (ext) => {
      const r1 = await regAdd(['add', `${classes}\\.${ext}`, '/ve', '/d', prog, '/f'], `.${ext} 默认关联`);
      if (r1.ok) writableExts.push(ext);
      await regExec(['add', `${classes}\\.${ext}\\OpenWithProgids`, '/v', prog, '/t', 'REG_NONE', '/d', '', '/f']);
      // 让“默认应用”页面能列出该应用支持的扩展名
      await regExec([
        'add', 'HKCU\\Software\\HuanXiangPlayer\\Capabilities\\FileAssociations',
        '/v', `.${ext}`, '/d', prog, '/f',
      ]);
      // OpenWithList：右键「打开方式」历史里也能出现本程序（Windows 官方登记位置）
      await regExec(['add', `${classes}\\.${ext}\\OpenWithList`, '/v', prog, '/t', 'REG_NONE', '/d', '', '/f']);
      await regExec([
        'add', `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}\\SupportedTypes`,
        '/v', `.${ext}`, '/d', '', '/f',
      ]);
    });
    const failedExts = coreFailures.filter((x) => x.startsWith('.')).map((x) => x.split(' ')[0]);

    let cleared = 0;
    const unselected = FMT.ALL.filter((e) => !selectedSet.has(e));
    await mapLimit(unselected, 8, async (ext) => {
      const cur = await regDefault('HKCU', ext);
      if (cur === prog) {
        const rd = await regExec(['delete', `${classes}\\.${ext}`, '/ve', '/f']);
        if (rd.ok) cleared++;
      }
      await regExec(['delete', `${classes}\\.${ext}\\OpenWithProgids`, '/v', prog, '/f']);
      await regExec(['delete', `${classes}\\.${ext}\\OpenWithList`, '/v', prog, '/f']);
      await regExec([
        'delete', 'HKCU\\Software\\HuanXiangPlayer\\Capabilities\\FileAssociations',
        '/v', `.${ext}`, '/f',
      ]);
      await regExec([
        'delete', `HKCU\\Software\\Classes\\Applications\\${path.basename(exe)}\\SupportedTypes`,
        '/v', `.${ext}`, '/f',
      ]);
    });

    invalidateAssocCache();
    if (failedExts.length) {
      bootLog('assocApply partial failures:', failedExts.join(','));
      return { ok: true, partial: true, failedExts, selected: writableExts.length, cleared, exe, error: '以下格式写入失败：' + failedExts.slice(0, 8).join('、') + (failedExts.length > 8 ? ' 等' : '') };
    }
    return { ok: true, selected: writableExts.length, cleared, exe };
  } catch (e) {
    bootLog('assocApply failed:', e.message);
    return { ok: false, error: e.message };
  }
}

async function assocOpenSettings() {
  try {
    await shell.openExternal('ms-settings:defaultapps?registeredAppUser=HuanXiangPlayer');
    return { ok: true };
  } catch (e1) {
    try {
      await shell.openExternal('ms-settings:defaultapps');
      return { ok: true };
    } catch (e2) {
      bootLog('assocOpenSettings failed:', (e2 && e2.message) || String(e2));
      return { ok: false, error: String((e2 && e2.message) || e2 || '无法打开系统设置') };
    }
  }
}

function registerIpc() {
  // ── 自动更新 ──
  const updaterUnavailable = () => ({
    ok: false,
    error: '自动更新未启用',
    status: { state: 'disabled', currentVersion: app.getVersion(), version: '', progress: 0, message: '自动更新未启用' },
  });
  ipcMain.handle('updater:status', () => updaterCtl
    ? updaterCtl.status()
    : { state: 'disabled', currentVersion: app.getVersion(), version: '', progress: 0, message: '自动更新未启用' });
  ipcMain.handle('updater:check', async () => {
    if (!updaterCtl) return updaterUnavailable();
    return updaterCtl.check();
  });
  ipcMain.handle('updater:download', async () => {
    if (!updaterCtl) return updaterUnavailable();
    return updaterCtl.download();
  });
  ipcMain.handle('updater:install', async () => {
    if (!updaterCtl) return updaterUnavailable();
    if (rec.active || rec.stopping) return { ok: false, error: '正在录制，请先停止录制再安装更新' };
    try { SETTINGS.flushSync(); } catch {}
    return updaterCtl.install();
  });

  ipcMain.handle('engine:init', async () => {
    const handle = win.getNativeWindowHandle();
    const wid = handle.readBigUInt64LE
      ? Number(handle.readBigUInt64LE(0))
      : handle.readUInt32LE(0);
    // v14: libmpv 模式下不启动 mpv 子进程，视频由渲染服务送到 canvas
    let ver = 'libmpv';
    if (!USE_LIBMPV) {
      ver = await launchMpv(wid);
    } else {
      bootLog('engine:init -> libmpv mode (no mpv subprocess)');
    }
    state.mpvVersion = ver;
    state.engineDown = false;
    // 引擎就绪后，若有命令行传入的文件则自动播放
    await playPendingFile();
    // 应用保存的字幕样式
    await applySavedSubStyle().catch(() => {});
    return { mpvVersion: ver, state };
  });

  // 重启内核（mpv 崩溃后恢复）
  ipcMain.handle('engine:restart', async () => {
    bootLog('engine restart requested');
    // 记下当前文件与位置
    const file = state.file;
    const pos = state.position || 0;

    // v14: libmpv 模式只重启渲染服务，不碰 mpv 子进程
    if (USE_LIBMPV) {
      try {
        stopRenderService();
        await new Promise((r) => setTimeout(r, 400));
        if (file) {
          const _sz = renderSize();
          const rs = startRenderService(file, _sz.w, _sz.h);
          if (!rs.ok) return { ok: false, error: rs.reason || '渲染服务启动失败' };
          if (pos > 3) {
            setTimeout(() => { try { renderCmd({ cmd: 'seek', value: pos }); } catch {} }, 1200);
          }
          bootLog('render service restarted:', file);
          return { ok: true, mode: 'libmpv' };
        }
        return { ok: true, mode: 'libmpv', note: 'no file' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }

    // 清理旧的
    try { if (mpv) { mpv.kill('SIGKILL'); } } catch {}
    try { if (pipeClient) { pipeClient.destroy(); } } catch {}
    mpv = null;
    pipeClient = null;

    // 等进程真正退出
    await new Promise((r) => setTimeout(r, 700));

    try {
      const handle = win.getNativeWindowHandle();
      const wid = handle.readBigUInt64LE
        ? Number(handle.readBigUInt64LE(0))
        : handle.readUInt32LE(0);
      const ver = await launchMpv(wid);
      state.mpvVersion = ver;
      state.engineDown = false;

      // 恢复到原来的文件和位置
      if (file && fs.existsSync(file)) {
        await send(['loadfile', file, 'replace']).catch(() => {});
        if (pos > 3) {
          setTimeout(async () => {
            try { await send(['seek', String(pos), 'absolute']); } catch {}
          }, 900);
        }
      }
      scheduleStatePush();
      bootLog('engine restarted ok');
      return { ok: true, mpvVersion: ver, restored: !!file };
    } catch (e) {
      bootLog('engine restart ERROR:', e.message);
      state.engineDown = true;
      scheduleStatePush();
      return { ok: false, error: e.message };
    }
  });

  // 健康检查
  ipcMain.handle('engine:health', async () => {
    let alive = false;
    let pid = null;
    if (USE_LIBMPV) {
      // v14: 内核是 Python 渲染服务，不是 mpv 子进程。
      // 之前这里只检查 mpv 变量，libmpv 模式下恒为 null，
      // 导致 UI 每 15 秒误报一次「播放内核已停止响应」。
      alive = !!(renderSvc && renderSvc.proc && !renderSvc.proc.killed);
      pid = renderSvc && renderSvc.proc ? renderSvc.proc.pid : null;
      if (alive) {
        // 再用近期帧/状态确认它真的在响应，而不是进程活着但卡死
        const last = renderSvc.lastStateAt || 0;
        if (last && Date.now() - last > 10000) alive = false;
      }
    } else if (mpv) {
      try {
        const r = await Promise.race([
          send(['get_property', 'mpv-version']),
          new Promise((res) => setTimeout(() => res(null), 1500)),
        ]);
        alive = typeof r === 'string';
      } catch { alive = false; }
      pid = mpv.pid;
    }
    return {
      alive,
      engineDown: !!state.engineDown,
      hasFile: !!state.file,
      mpvVersion: state.mpvVersion || null,
      pid,
      mode: USE_LIBMPV ? 'libmpv' : 'mpv',
    };
  });

  // 扫描常用媒体目录（媒体库记录太少时补全用）
  // 全部改 fs.promises + 并发 8：同步 readdir/stat 在万文件目录或离线网络盘上
  // 会把主进程事件循环整个卡住（帧转发也走这个循环），扫描期间播放会掉帧。
  ipcMain.handle('media:scanDirs', async () => {
    try {
      const st = SETTINGS.get();
      const dirs = [];
      // 用户配置的目录优先
      for (const d of (st.libraryDirs || [])) if (d) dirs.push(d);
      // 常见用户目录
      const home = app.getPath('home');
      const vids = app.getPath('videos');
      const music = app.getPath('music');
      const dl = app.getPath('downloads');
      for (const d of [dl, vids, music, home]) if (d) dirs.push(d);
      // 最近播放过的文件所在目录（最有价值）
      for (const p of (st.recent || []).slice(0, 20)) {
        try { dirs.push(path.dirname(p)); } catch {}
      }

      const MEDIA_RE = FMT.EXT_RE;
      const seenDir = new Set();
      const list = [];
      const MAX = 200;
      // 并发池：每条目录一个任务，目录内 stat 并发 8
      const statPool = async (items, fn, limit = 8) => {
        let i = 0;
        const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
          while (i < items.length) {
            const idx = i++;
            await fn(items[idx]);
          }
        });
        await Promise.all(workers);
      };

      for (const dir of dirs) {
        if (list.length >= MAX) break;
        let key = '';
        try { key = String(dir).toLowerCase(); } catch { continue; }
        if (!key || seenDir.has(key)) continue;
        seenDir.add(key);
        let ents = [];
        try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
        const cands = [];
        for (const ent of ents) {
          if (list.length + cands.length >= MAX) break;
          if (!ent.isFile() || !MEDIA_RE.test(ent.name)) continue;
          cands.push(ent.name);
        }
        const found = [];
        await statPool(cands, async (name) => {
          const full = path.join(dir, name);
          try {
            const s = await fs.promises.stat(full);
            if (!s.isFile()) return;
            found.push({ path: full, name, size: s.size, mtime: s.mtimeMs });
          } catch {}
        });
        for (const f of found) { if (list.length >= MAX) break; list.push(f); }
      }
      list.sort((a, b) => b.mtime - a.mtime);
      bootLog('media scan:', list.length, 'files from', seenDir.size, 'dirs');
      return { ok: true, list };
    } catch (e) {
      bootLog('media scan ERR:', e.message);
      return { ok: false, list: [], error: e.message };
    }
  });

  ipcMain.handle('player:open', async (_e, file, opts = {}) => {
    if (!file) {
      const s = SETTINGS.get();
      const r = await dialog.showOpenDialog(win, {
        title: '打开媒体文件',
        properties: ['openFile', 'multiSelections'],
        defaultPath: s.lastDir || undefined,
        filters: FMT.DIALOG_FILTERS,
      });
      if (r.canceled || !r.filePaths.length) return null;
      // 多选：第一个立即播放，其余交给渲染进程加入列表
      const files = r.filePaths;
      const res = await loadFile(files[0], opts);
      if (res && res.ok === false) return res;   // 透传错误
      return { ok: true, file: files[0], title: path.basename(files[0]), extra: files.slice(1) };
    }
    const res = await loadFile(file, opts);
    if (res && res.ok === false) return res;     // 透传错误
    return { ok: true, file, title: path.basename(file) };
  });

  // 打开多个文件（拖拽 / 多选）
  ipcMain.handle('player:openMany', async (_e, files, opts = {}) => {
    const list = (files || []).filter(Boolean);
    if (!list.length) return null;
    const res = await loadFile(list[0], opts);
    if (res && res.ok === false) return res;
    return { ok: true, file: list[0], title: path.basename(list[0]), all: list };
  });

  // 只加入播放列表、不立即播放
  ipcMain.handle('player:enqueue', async (_e, files) => {
    const list = (files || []).filter(Boolean);
    return { added: list.length, files: list };
  });

  // 展开目录：把目录里（含一层子目录）的媒体文件收集出来
  // fs.promises 异步遍历：播放器主进程同时承担帧转发，同步递归会卡帧
  ipcMain.handle('fs:expandPaths', async (_e, paths) => {
    const out = [];
    const seen = new Set();
    const MAX = 500;

    const addFile = (p) => {
      if (seen.has(p)) return;
      seen.add(p);
      out.push(p);
    };

    const walk = async (dir, depth) => {
      if (out.length >= MAX || depth > 2) return;
      let entries = [];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      // 目录内按名称排序，保证播放顺序稳定
      entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      for (const ent of entries) {
        if (out.length >= MAX) break;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          await walk(full, depth + 1);
        } else if (ent.isFile() && FMT.EXT_RE.test(ent.name)) {
          addFile(full);
        }
      }
    };

    for (const p of paths || []) {
      if (!p) continue;
      let st = null;
      try { st = await fs.promises.stat(p); } catch { continue; }
      if (st.isDirectory()) await walk(p, 0);
      else if (st.isFile()) addFile(p);
    }
    bootLog('expandPaths:', (paths || []).length, '->', out.length, 'files');
    return { files: out, truncated: out.length >= MAX };
  });

  // 批量读取文件元数据（用于播放列表排序）
  // 并发 8 的 fs.promises：列表可能几百项，同步 stat 在慢盘上会让 UI 卡住
  ipcMain.handle('fs:statMany', async (_e, paths) => {
    const meta = {};
    const list = (paths || []).filter(Boolean);
    let i = 0;
    const workers = Array.from({ length: Math.min(8, list.length) }, async () => {
      while (i < list.length) {
        const p = list[i++];
        try {
          const st = await fs.promises.stat(p);
          meta[p] = { mtime: st.mtimeMs, size: st.size };
        } catch {
          meta[p] = { mtime: 0, size: 0, missing: true };
        }
      }
    });
    await Promise.all(workers);
    return meta;
  });

  ipcMain.handle('player:cmd', async (_e, { cmd, args }) => {
    try {
      switch (cmd) {
        case 'play':   await setProp('pause', false); break;
        case 'pause':  await setProp('pause', true); break;
        case 'toggle': await send(['cycle', 'pause']); break;
        case 'stop': {
          if (!state.file && !renderSvc && !rec.active) return { ok: true, noop: true };
          // 停止前记住进度，媒体库仍可续播
          try { scheduleResumeSaveNow(); } catch {}
          // 录制是独立 mpv 进程，停止播放时一并收尾
          if (rec.active) {
            try { await stopRecording(); } catch {}
            if (win && !win.isDestroyed()) {
              win.webContents.send('recording:state', { active: false, auto: true, reason: 'stopped' });
            }
          }
          if (USE_LIBMPV) {
            stopRenderService();
          } else {
            try { await send(['stop']); } catch {}
          }
          state.file = null;
          state.title = null;
          state.position = 0;
          state.duration = 0;
          state.paused = true;
          state.eof = false;
          state.width = 0;
          state.height = 0;
          state.hwdec = '';
          renderState['time-pos'] = 0;
          renderState['duration'] = 0;
          renderState['pause'] = true;
          renderState['eof-reached'] = false;
          scheduleStatePush();
          if (win && !win.isDestroyed()) win.webContents.send('player:stopped');
          bootLog('playback stopped');
          return { ok: true };
        }
        case 'seek':   await send(['seek', String(args), 'absolute']); break;
        case 'seekRel':await send(['seek', String(args), 'relative']); break;
        case 'volume': userVolume = Math.max(0, Math.min(100, Number(args) || 0)); state.volume = userVolume; saveAudioPrefsSoon(); scheduleStatePush(); try { await setProp('volume', userVolume); } catch { /* 渲染服务未启动时只记偏好，下次加载再应用 */ } break;
        case 'mute':   userMuted = !!args; state.muted = userMuted; saveAudioPrefsSoon(); scheduleStatePush(); try { await setProp('mute', !!args); } catch {} break;
        case 'speed':  {
          userSpeed = Number(args) || 1;
          state.speed = userSpeed;
          scheduleStatePush();
          if (state.file) {
            const memo = { ...(SETTINGS.get().speedMemo || {}) };
            if (Math.abs(userSpeed - 1) < 0.001) delete memo[state.file];
            else memo[state.file] = userSpeed;
            try { SETTINGS.set({ speedMemo: memo }); } catch {}
          }
          try { await setProp('speed', args); } catch {}
          break;
        }
        case 'subtitle': await send(['sub-add', args]); break;
        case 'audio':  await setProp('aid', args); break;
        // 截图：默认存到输出目录，不弹框
        case 'screenshot':      return await takeSnapshot({ mode: 'subtitles' });
        case 'screenshotAsk':   return await takeSnapshot({ askPath: true, mode: 'subtitles' });
        case 'screenshotWindow':return await takeSnapshot({ mode: 'window' });
        // 录制
        case 'recordToggle':
          return rec.active ? await stopRecording() : await startRecording();
        case 'recordStart': return await startRecording();
        case 'recordStop':  return await stopRecording();
        // 字幕/音轨切换
        // 注意：mpv 的布尔属性读出来是字符串 "yes"/"no"，!('yes') === false，
        // 直接用取反会导致「永远关掉」，实测第一次能关、第二次关不掉。
        case 'subToggle': {
          const cur = await getProp('sub-visibility');
          const on = cur === true || cur === 'yes' || cur === 'true';
          bootLog('subToggle: cur=', cur, 'on=', on, '-> set', !on);
          renderCmd({ cmd: 'setSubVis', value: !on });
          break;
        }
        case 'audioNext':  await send(['cycle', 'audio']); break;
        case 'subNext':    await send(['cycle', 'sub']); break;
        case 'frameNext':  await send(['frame-step']); break;
        case 'framePrev':  await send(['frame-back-step']); break;
        case 'chapterNext':await send(['add', 'chapter', 1]); break;
        case 'chapterPrev':await send(['add', 'chapter', -1]); break;
        case 'cycleAudio': await send(['cycle', 'audio']); break;
        case 'cycleSub':   await send(['cycle', 'sub']); break;
        case 'fullscreen': {
          const want = !win.isFullScreen();
          win.setFullScreen(want);
          try { win.setAlwaysOnTop(want, 'screen-saver'); } catch {}
          break;
        }
        case 'stats': return await stats();
      }
      return true;
    } catch (e) {
      // 播放控制失败必须留痕并推给 UI：过去只回 {error} 不打日志不推送，界面表现为按了没反应、无从排查
      bootLog('ERROR player:cmd ' + cmd + ':', e.message);
      if (['play', 'pause', 'toggle', 'seek', 'seekRel', 'subtitle', 'audio'].includes(cmd)) {
        sendError('player_cmd_failed', '播放命令执行失败（' + cmd + '）：' + e.message);
      }
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('player:stats', async () => stats());

  // ── 播放状态持久化（播放列表 / 记忆播放位置 / 最近文件）─────────────
  ipcMain.handle('state:load', async () => {
    const s = SETTINGS.get();
    return {
      playlist: s.playlist || null,
      resume: s.resume || {},
      recent: s.recent || [],
      lastDir: s.lastDir || '',
      // formats.js 单一来源正则下发给媒体库用，避免渲染层再维护第二份手写清单
      mediaExtReStr: FMT.EXT_RE.source,
    };
  });

  ipcMain.handle('state:save', async (_e, patch) => SETTINGS.set(patch || {}));

  // 读取某个文件的记忆播放位置
  ipcMain.handle('state:resumeFor', async (_e, file) => {
    if (!file) return null;
    const s = SETTINGS.get();
    return (s.resume && s.resume[file]) || null;
  });


  // ── mpv 窗口层级控制（解决浮层被视频遮挡）──────────────────────────

  ipcMain.handle('win:setMpvZ', async (_e, where) => {
    try {
      const want = String(where);
      mpvAtBottom = (want === 'bottom');
      applyMpvRectNow._lastKey = ''; applyMpvRectNow._pendingKey = ''; if (applyMpvRectNow._timer) { clearTimeout(applyMpvRectNow._timer); applyMpvRectNow._timer = null; }
      applyMpvRectNow._hiddenSync = true;
      applyMpvRectNow();
      return { ok: true, z: want };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('win:setMpvZ_disabled', async (_e, where) => {
    try {
      const want = String(where);
      // mpv 是独立顶层窗口，无法“降到 Chromium 之下”。
      // 浮层出现时把窗口移出屏幕（-32000），关闭时移回视频区。
      if (want === 'bottom') {
        // 启动 3 秒内忽略：UI 还没稳定，容易误判有浮层
        if (Date.now() - (global.__mpvBootAt || 0) < 3000) {
          return { ok: true, z: 'top', skipped: true };
        }
        if (mpvAtBottom) return { ok: true, z: 'bottom' };
        mpvAtBottom = true;
        applyMpvRectNow._lastKey = ''; applyMpvRectNow._pendingKey = ''; if (applyMpvRectNow._timer) { clearTimeout(applyMpvRectNow._timer); applyMpvRectNow._timer = null; }
        applyMpvRectNow();
      } else {
        if (!mpvAtBottom) return { ok: true, z: 'top' };
        mpvAtBottom = false;
        applyMpvRectNow._lastKey = ''; applyMpvRectNow._pendingKey = ''; if (applyMpvRectNow._timer) { clearTimeout(applyMpvRectNow._timer); applyMpvRectNow._timer = null; }
        applyMpvRectNow();
      }
      return { ok: true, z: want };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ── 画面调节（亮度/对比度/饱和度/伽马/色相）──────────────────────
  ipcMain.handle('mpv:setVideoProp', async (_e, { name, value } = {}) => {
    try {
      const ALLOW = ['brightness', 'contrast', 'saturation', 'gamma', 'hue',
                     'video-aspect-override', 'video-rotate', 'video-zoom'];
      if (!ALLOW.includes(name)) return { ok: false, error: 'name not allowed' };
      await send(['set_property', name, value]);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('mpv:getVideoProps', async () => {
    try {
      const out = {};
      for (const n of ['brightness', 'contrast', 'saturation', 'gamma', 'hue',
                       'video-aspect-override', 'video-rotate']) {
        try { out[n] = await getProp(n); } catch { out[n] = null; }
      }
      return { ok: true, values: out };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // 一键重置画面调节
  ipcMain.handle('mpv:resetVideoProps', async () => {
    try {
      for (const n of ['brightness', 'contrast', 'saturation', 'gamma', 'hue']) {
        try { await send(['set_property', n, 0]); } catch {}
      }
      try { await send(['set_property', 'video-aspect-override', 'no']); } catch {}
      try { await send(['set_property', 'video-rotate', 0]); } catch {}
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // 字幕延迟微调（正数 = 字幕往后延）
  // 打开录制文件所在文件夹
  ipcMain.handle('recording:openFolder', async (_e, file) => {
    try {
      const target = file || rec.target;
      if (!target || !fs.existsSync(target)) {
        // 没有指定文件时，退回到默认输出目录
        const dir = outputDir('recording');
        if (fs.existsSync(dir)) { shell.openPath(dir); return { ok: true, dir }; }
        return { ok: false, error: '\u8fd8\u6ca1\u6709\u5f55\u5236\u6587\u4ef6' };
      }
      shell.showItemInFolder(target);
      return { ok: true, file: target };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 删除录制文件。来源校验：必须存在于最近录制列表、且扩展名为录制容器；
  // 永久删除改回收站（与 fs:trashFile 一致），防止渲染层任意删文件
  ipcMain.handle('recording:delete', async (_e, file) => {
    try {
      if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
      const resolved = path.resolve(String(file));
      const ext = path.extname(resolved).toLowerCase();
      if (!['.mkv', '.ts', '.mp4', '.webm', '.mov'].includes(ext)) {
        return { ok: false, error: '不是录制文件' };
      }
      const st = SETTINGS.get();
      const inRecent = (st.recordRecent || []).some((x) => x && x.file && path.resolve(x.file) === resolved);
      const inRecDir = (() => {
        try {
          const dir = path.resolve(outputDir('recording'));
          return resolved.startsWith(dir + path.sep);
        } catch { return false; }
      })();
      if (!inRecent && !inRecDir) return { ok: false, error: '只能删除最近录制列表中的文件' };
      await shell.trashItem(resolved);
      // 从 recordRecent 里移除
      const recent = (st.recordRecent || []).filter((x) => x && x.file !== file);
      SETTINGS.set({ recordRecent: recent });
      bootLog('recording trashed:', resolved);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 最近录制列表
  ipcMain.handle('recording:recent', async () => {
    try {
      const list = SETTINGS.get().recordRecent || [];
      // 过滤掉已被删除的
      const alive = list.filter((x) => x && x.file && fs.existsSync(x.file));
      return { ok: true, list: alive };
    } catch (e) {
      return { ok: false, error: e.message, list: [] };
    }
  });

  // 选择目录（录制/截图输出位置）
  ipcMain.handle('dialog:pickDir', async () => {
    try {
      const r = await dialog.showOpenDialog(win, {
        title: '选择保存目录',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      return { ok: true, dir: r.filePaths[0] };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 查询录制状态
  ipcMain.handle('recording:status', async () => ({
    active: !!rec.active,
    file: rec.target || null,
    startedAt: rec.startedAt || 0,
  }));

  ipcMain.handle('mpv:subDelay', async (_e, sec) => {
    try {
      const v = Math.max(-60, Math.min(60, Number(sec) || 0));
      await send(['set_property', 'sub-delay', v]);
      return { ok: true, delay: v };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('mpv:getSubDelay', async () => {
    try { return { ok: true, delay: Number(await getProp('sub-delay')) || 0 }; }
    catch (e) { return { ok: false, error: e.message, delay: 0 }; }
  });

  // 加载外挂字幕
  ipcMain.handle('mpv:subAdd', async (_e, { path: subPath, select } = {}) => {
    try {
      if (!subPath || typeof subPath !== 'string') return { ok: false, error: 'path required' };
      const args = ['sub-add', subPath, select === false ? 'auto' : 'select'];
      await send(args);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ── 音轨 / 字幕轨列表 ────────────────────────────────────────────
  ipcMain.handle('mpv:getTracks', async () => {
    try {
      let list = await getProp('track-list');
      // libmpv 的节点列表以 JSON 字符串返回；旧 --wid 模式是数组
      if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch { list = []; }
      }
      const tracks = Array.isArray(list) ? list.map((t) => ({
        id: t.id,
        type: t.type,                       // video / audio / sub
        title: t.title || '',
        lang: t.lang || '',
        codec: t.codec || '',
        selected: !!t.selected,
        external: !!t.external,
        default: !!t.default,
      })) : [];
      return { ok: true, tracks };
    } catch (e) { return { ok: false, error: e.message, tracks: [] }; }
  });

  ipcMain.handle('mpv:setTrack', async (_e, { type, id } = {}) => {
    try {
      if (type !== 'audio' && type !== 'sub') return { ok: false, error: 'bad type' };
      const prop = type === 'audio' ? 'aid' : 'sid';
      // id === 'no' 或 0 → 关闭
      const v = (id === 'no' || id === 0) ? 'no' : id;
      await send(['set_property', prop, v]);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // 设置 mpv 属性：白名单（仅 UI 实际用到的 EQ/音频属性）。禁止 stream-record 等可写文件属性，
  // 避免渲染层脚本借此任意写文件——与 mpv:setVideoProp 的 ALLOW 策略保持一致
  ipcMain.handle('mpv:setProp', async (_e, { name, value } = {}) => {
    try {
      const ALLOW = ['af', 'audio-delay', 'replaygain', 'deband', 'audio-device'];
      if (!ALLOW.includes(name)) return { ok: false, error: 'name not allowed' };
      if (value !== null && typeof value === 'object') return { ok: false, error: 'bad value' };
      if (name === 'audio-delay') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < -10 || n > 10) return { ok: false, error: 'bad audio-delay' };
        value = String(n);
      } else if (name === 'replaygain') {
        if (!['no', 'track', 'album'].includes(String(value))) return { ok: false, error: 'bad replaygain' };
      } else if (name === 'deband') {
        if (!['yes', 'no'].includes(String(value))) return { ok: false, error: 'bad deband' };
      } else if (name === 'af') {
        if (typeof value !== 'string' || value.length > 2000) return { ok: false, error: 'bad af' };
      } else if (name === 'audio-device') {
        if (typeof value !== 'string' || value.length > 200) return { ok: false, error: 'bad audio-device' };
      }
      await send(['set_property', String(name), value]);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 启动时命令行带入的文件（UI 就绪后主动取）
  ipcMain.handle('file:openPending', async () => {
    try {
      if (!pendingFile) return { ok: true, opened: false };
      const f = pendingFile;
      pendingFile = null;
      // 引擎未就绪则先启动
      if (!mpv || !pipeClient) {
        const handle = win.getNativeWindowHandle();
        const wid = handle.readBigUInt64LE
          ? Number(handle.readBigUInt64LE(0))
          : handle.readUInt32LE(0);
        await launchMpv(wid);
      }
      const r = await loadFile(f);
      return { ok: true, opened: !!r, file: f, result: r };
    } catch (e) {
      bootLog('openPending ERR:', e.message);
      return { ok: false, error: e.message };
    }
  });

  // 诊断：读取任意 mpv 属性（用于验证绑定是否真正生效）
  ipcMain.handle('mpv:getProp', async (_e, name) => {
    try {
      const ALLOW_GET = ['audio-device-list', 'audio-device', 'deband'];
      if (!ALLOW_GET.includes(name)) return { ok: false, error: 'name not allowed' };
      const v = await getProp(String(name));
      return { ok: true, value: v };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 诊断：读取 mpv 日志尾部
  ipcMain.handle('debug:mpvLog', async (_e, lines) => readMpvLogTail(lines || 60));

  // ── 设置 ──────────────────────────────────────────────────────────────
  // UI 投影（减法）：克隆全量设置后剔除只在主进程用的大字段——
  // subCache（翻译缓存，可达 2MB）与 speedMemo（逐文件速度记忆）渲染层从不消费。
  // 保留 resume/recent/libraryHidden（媒体库要显示观看进度与移除标记）等其余全部小字段。
  // mediaExtReStr：媒体库 libIsMedia 的格式正则单一来源（library.js 一直在读它，
  // 但此前 settings:get 从未下发 → 一直走兜底 33 项正则，150 项格式里大部分永远不显示）。
  const projectSettingsForUi = () => {
    const snap = structuredClone(SETTINGS.get());
    delete snap.subCache;
    delete snap.speedMemo;
    // API Key 只保存在主进程一侧：渲染进程拿占位符，防止整表下发让任何渲染层脚本
    // （含内嵌 webview 误连）都能读走明文密钥。设置页打开时显示「已设置」占位。
    if (snap.ai && snap.ai.apiKey) snap.ai.apiKey = '***';
    snap.mediaExtReStr = FMT.EXT_RE.source;
    return snap;
  };
  ipcMain.handle('settings:get', async () => {
    return { settings: projectSettingsForUi(), path: SETTINGS.getPath() };
  });
  ipcMain.handle('settings:set', async (_e, patch) => {
    // 字典型字段（resume/recent/subCache/speedMemo）需要整体替换才能「删除」键，
    // 深合并会让空对象变成无操作。这里先剔除这些键，再单独 replace。
    const REPLACE_KEYS = ['resume', 'recent', 'subCache', 'speedMemo'];
    const p = patch || {};
    const mergePart = {};
    const replacePart = {};
    for (const [k, v] of Object.entries(p)) {
      if (REPLACE_KEYS.includes(k)) replacePart[k] = v;
      else mergePart[k] = v;
    }
    let r = { ok: true };
    // API Key 占位符语义：'***' = 保留主进程已存密钥不变（渲染层从不接触明文）；
    // 空字符串 = 用户主动清除；任何其他值 = 替换为新密钥
    if (mergePart.ai && mergePart.ai.apiKey === '***') {
      const keep = SETTINGS.get().ai && SETTINGS.get().ai.apiKey;
      if (keep) mergePart.ai.apiKey = keep;
      else delete mergePart.ai.apiKey;
    }
    if (Object.keys(mergePart).length) r = SETTINGS.set(mergePart);
    if (Object.keys(replacePart).length) r = SETTINGS.replace(replacePart);
    // 返回 UI 投影（不含 subCache 等大分区）；SETTINGS.set 返回的是进程内活缓存引用，
    // projectSettingsForUi 内部做 structuredClone，不会毁掉主进程真密钥
    return r && r.ok === false ? r : { ok: true, settings: projectSettingsForUi() };
  });

  // ── 智能字幕 ──────────────────────────────────────────────────────────

  // 选择字幕文件
  ipcMain.handle('subtitle:pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择字幕文件',
      properties: ['openFile'],
      filters: [
        { name: '字幕', extensions: ['srt', 'ass', 'ssa', 'vtt', 'sub', 'txt'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  });

  // 用当前媒体的同名字幕（自动探测）
  ipcMain.handle('subtitle:autoFind', async () => {
    if (!state.file) return null;
    const base = path.join(path.dirname(state.file), path.basename(state.file, path.extname(state.file)));

    // 优先：本应用生成的文件（识别字幕 / LRC 歌词）
    for (const p of [base + '.识别字幕.ass', base + '.识别字幕.srt', base + '.lrc']) {
      if (fs.existsSync(p)) return p;
    }

    // 其次：标准命名的外挂字幕（含中文语言后缀）
    for (const ext of ['.srt', '.ass', '.ssa', '.vtt', '.lrc']) {
      for (const suffix of ['', '.zh', '.chs', '.chi', '.cn', '.sc', '.zh-CN', '.zh-Hans', '.chs.zh']) {
        const p = base + suffix + ext;
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  });

  

// 长任务取消标志（字幕识别 / 翻译）+ 真中止信号（AbortController）
let transcribeCancel = false;
let translateCancel = false;
let transcribeAbort = null;
let translateAbort = null;

// 长任务进度回传（翻译/识别共用）
function taskProgress(kind, data) {
  try {
    if (win && !win.isDestroyed()) {
      win.webContents.send('task:progress', Object.assign({ kind }, data || {}));
    }
  } catch {}
}

// 翻译字幕（长任务，进度通过 task:progress 回传）
  ipcMain.handle('subtitle:translate', async (_e, { file, source } = {}) => {
    try {
      const ai = SETTINGS.get().ai;
      if (!ai.apiKey) return { ok: false, error: '未配置 API Key（设置 → 智能字幕）' };

      let subFile = file;
      if (!subFile) subFile = source === 'auto' ? await autoFindSub() : null;
      if (!subFile) return { ok: false, error: '没有找到字幕文件，请先选择或生成字幕' };
      // 固定任务开始时的媒体文件：中途切集不能把字幕写到新文件上
      const targetMedia = state.file;

      const { items } = SUB.readSubtitle(subFile);
      if (!items.length) return { ok: false, error: '字幕文件里没有解析到内容' };

      // ── 断点续传缓存 ──
      // key = 字幕文件路径 + 条目数 + 目标语言 + 模型，任一变化即失效
      const cacheKey = [
        path.basename(subFile),
        items.length,
        ai.targetLang || '简体中文',
        ai.model || '',
      ].join('|');
      const s0 = SETTINGS.get();
      const cacheAll = s0.subCache || {};
      const cachedBatches = (cacheAll[cacheKey] && cacheAll[cacheKey].batches) || {};
      const batchCount = Object.keys(cachedBatches).length;
      const batchSize = Math.max(1, Math.min(60, ai.maxBatch || 30));
      const totalBatches = Math.ceil(items.length / batchSize);

      bootLog('translate: batches', totalBatches, 'cached', batchCount, 'key', cacheKey.slice(0, 40));

      taskProgress('translate', {
        phase: 'start', total: items.length, done: 0,
        totalBatches, cachedBatches: batchCount,
      });

      // 新的缓存容器，翻译过程中逐批回写
      const cacheOut = { ...cachedBatches };
      let cacheSaveTimer = null;
      const flushCache = () => {
        try {
          const s = SETTINGS.get();
          const all = { ...(s.subCache || {}) };
          all[cacheKey] = { batches: cacheOut, updatedAt: Date.now() };
          // 只保留最近 20 个文件的缓存
          const keys = Object.keys(all);
          if (keys.length > 20) {
            keys.sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0));
            for (const k of keys.slice(0, keys.length - 20)) delete all[k];
          }

          // 单文件批次数上限（2 小时视频约 60 批，200 足够）
          const MAX_BATCHES = 200;
          const bk = Object.keys(cacheOut);
          if (bk.length > MAX_BATCHES) {
            for (const k of bk.slice(0, bk.length - MAX_BATCHES)) delete cacheOut[k];
          }

          // 总大小保护：超过 2MB 时按 updatedAt 从旧到新清理，降到 1.5MB 以下
          const MAX_CHARS = 2 * 1024 * 1024;
          const TARGET_CHARS = 1.5 * 1024 * 1024;
          let json = JSON.stringify(all);
          if (json.length > MAX_CHARS) {
            const ordered = Object.keys(all).sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0));
            for (const k of ordered) {
              if (json.length <= TARGET_CHARS) break;
              delete all[k];
              json = JSON.stringify(all);
            }
            bootLog('subCache trimmed to', Math.round(json.length / 1024), 'KB');
          }

          // 用 replace 而非 set：需要支持删除过期条目
          SETTINGS.replace({ subCache: all });
        } catch (e) {
          bootLog('subCache save ERROR:', e.message);
        }
      };

      // 取消标志必须在任务最开始复位（任何 await 之前），否则「准备阶段点取消」会被随后到达的赋值清掉
      translateCancel = false;
      translateAbort = new AbortController();
      const out = await SUB.translateItems(items, ai, (done, total, meta) => {
        taskProgress('translate', {
          phase: 'run', done, total,
          batch: meta && meta.batch,
          totalBatches: meta && meta.totalBatches,
          failed: meta && meta.failed,
        });
      }, {
        concurrency: 4,
        shouldCancel: () => translateCancel,
        maxRetries: 3,
        cache: cachedBatches,
        cacheOut,
        onBatchDone: () => {
          // 每批完成后节流保存（2 秒）
          if (cacheSaveTimer) return;
          cacheSaveTimer = setTimeout(() => {
            cacheSaveTimer = null;
            flushCache();
          }, 2000);
        },
      });
      flushCache();

      // 取消后不要写文件、不要加载：结果是带空洞的半成品数组，写盘会得到残缺双语字幕还误报完成。
      // 已完成批次的断点缓存在 flushCache 已落盘，重新翻译可续传。
      const wasCancelled = !!(out && out.cancelled);
      if (wasCancelled) {
        taskProgress('translate', { phase: 'cancelled', done: out.done || 0, total: items.length });
        return { ok: false, cancelled: true, error: '已取消（已完成的批次进度已保存，重新翻译可续传）' };
      }

      // 输出：优先放媒体同目录，否则放字幕同目录
      const dir = targetMedia ? path.dirname(targetMedia) : path.dirname(subFile);
      const base = targetMedia
        ? path.basename(targetMedia, path.extname(targetMedia))
        : path.basename(subFile, path.extname(subFile));
      const target = path.join(dir, `${base}.双语.srt`);
      fs.writeFileSync(target, SUB.buildSRT(out), 'utf8');
      const stillCurrent = !!targetMedia && state.file === targetMedia;

      // 只有仍停留在原文件时才加载到播放器；中途切集则不打扰当前播放
      if (stillCurrent) await send(['sub-add', target, 'select']);

      const partial = out.partialFailure || 0;
      taskProgress('translate', {
        phase: 'done', done: out.length, total: out.length,
        path: target, partial, attached: stillCurrent,
      });
      return {
        ok: true,
        path: target,
        count: out.length,
        partial,          // 部分失败的批次数
        totalBatches,
        cached: batchCount,
        attached: stillCurrent,
      };
    } catch (e) {
      taskProgress('translate', { phase: 'error', error: e.message });
      return { ok: false, error: e.message };
    }
  });

  // 清理字幕翻译缓存
  // 列出当前媒体同目录的字幕文件
  ipcMain.handle('subtitle:listLocal', async () => {
    try {
      if (!state.file) return { ok: true, list: [] };
      const dir = path.dirname(state.file);
      const base = path.basename(state.file, path.extname(state.file));
      const SUB_EXT = ['.srt', '.ass', '.ssa', '.vtt', '.lrc'];
      const list = [];
      let names = [];
      try { names = await fs.promises.readdir(dir); } catch { return { ok: true, list: [] }; }
      for (const name of names) {
        const ext = path.extname(name).toLowerCase();
        if (!SUB_EXT.includes(ext)) continue;
        const stem = name.slice(0, -ext.length);
        // 只列出与本文件同名或同名前缀的（避免把无关字幕都列进来）
        if (!(stem === base || stem.startsWith(base + '.') || stem.startsWith(base + ' '))) continue;
        const full = path.join(dir, name);
        let size = 0, mtime = 0;
        try { const st = await fs.promises.stat(full); size = st.size; mtime = st.mtimeMs; } catch {}
        list.push({ file: full, name, ext: ext.slice(1), size, mtime });
      }
      // 排序：本应用生成的优先（识别字幕 > 双语 > LRC），然后按名称
      const rank = (n) => {
        if (n.includes('.识别字幕.')) return 0;
        if (n.includes('.双语.')) return 1;
        if (n.toLowerCase().endsWith('.lrc')) return 2;
        return 3;
      };
      list.sort((a, b) => {
        const ra = rank(a.name), rb = rank(b.name);
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name, 'zh');
      });
      return { ok: true, list };
    } catch (e) {
      return { ok: false, error: e.message, list: [] };
    }
  });

  // 删除本地字幕文件
  ipcMain.handle('subtitle:deleteLocal', async (_e, file) => {
    try {
      if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
      // 安全检查：必须是字幕扩展名
      const ext = path.extname(file).toLowerCase();
      if (!['.srt', '.ass', '.ssa', '.vtt', '.lrc'].includes(ext)) {
        return { ok: false, error: '不是字幕文件' };
      }
      // 放在回收站而非永久删除（可恢复，与录制删除一致）
      await shell.trashItem(path.resolve(String(file)));
      bootLog('subtitle deleted:', file);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('subtitle:clearCache', async (_e, prefix) => {
    try {
      const s = SETTINGS.get();
      const all = { ...(s.subCache || {}) };
      if (prefix) {
        for (const k of Object.keys(all)) {
          if (k.startsWith(prefix)) delete all[k];
        }
      } else {
        for (const k of Object.keys(all)) delete all[k];
      }
      // 必须用 replace：deepMerge 无法删除已有键（空对象会被跳过）
      SETTINGS.replace({ subCache: all });
      bootLog('clearSubCache: remaining', Object.keys(all).length);
      return { ok: true, remaining: Object.keys(all).length };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ── 字幕样式 ──────────────────────────────────────────────────────────
  // mpv 的字幕样式通过 sub-font-size / sub-color / sub-border-size 等属性控制
  const SUB_STYLE_KEYS = [
    'sub-font-size', 'sub-color', 'sub-border-color', 'sub-border-size',
    'sub-shadow-offset', 'sub-margin-y', 'sub-bold', 'sub-font',
    'secondary-sub-font-size', 'sub-ass-override',
  ];

  ipcMain.handle('subtitle:applyStyle', async (_e, style) => {
    try {
      const st = style || {};
      const props = [];

      if (Number.isFinite(st.fontSize)) {
        // mpv 的 sub-font-size 是相对窗口高度的比例（默认 55，约等于 5.5%）
        props.push(['sub-font-size', String(Math.max(10, Math.min(200, st.fontSize)))]);
      }
      if (typeof st.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(st.color)) {
        props.push(['sub-color', st.color]);
      }
      if (typeof st.borderColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(st.borderColor)) {
        props.push(['sub-border-color', st.borderColor]);
      }
      if (Number.isFinite(st.borderSize)) {
        props.push(['sub-border-size', String(Math.max(0, Math.min(8, st.borderSize)))]);
      }
      if (Number.isFinite(st.marginY)) {
        props.push(['sub-margin-y', String(Math.max(0, Math.min(300, st.marginY)))]);
      }
      if (typeof st.bold === 'boolean') {
        props.push(['sub-bold', st.bold ? 'yes' : 'no']);
      }
      // ASS/SSA 样式覆盖：force 时用样式面板的设置覆盖字幕自带样式
      if (typeof st.assOverride === 'boolean') {
        props.push(['sub-ass-override', st.assOverride ? 'force' : 'no']);
      }

      for (const [k, v] of props) {
        try { await send(['set_property', k, v]); } catch (e) {
          bootLog('sub style skip', k, e.message);
        }
      }

      // 持久化
      const s = SETTINGS.get();
      SETTINGS.replace({ subStyle: { ...(s.subStyle || {}), ...st } });
      bootLog('subtitle style applied:', props.length, 'props');
      return { ok: true, applied: props.length };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('subtitle:getStyle', async () => {
    const s = SETTINGS.get();
    return { style: s.subStyle || {} };
  });

  // 启动时自动应用保存的样式
  async function applySavedSubStyle() {
    try {
      const s = SETTINGS.get();
      const st = s.subStyle || {};
      if (!Object.keys(st).length) return;
      const props = [];
      if (Number.isFinite(st.fontSize)) props.push(['sub-font-size', String(st.fontSize)]);
      if (typeof st.color === 'string') props.push(['sub-color', st.color]);
      if (typeof st.borderColor === 'string') props.push(['sub-border-color', st.borderColor]);
      if (Number.isFinite(st.borderSize)) props.push(['sub-border-size', String(st.borderSize)]);
      if (Number.isFinite(st.marginY)) props.push(['sub-margin-y', String(st.marginY)]);
      if (typeof st.bold === 'boolean') props.push(['sub-bold', st.bold ? 'yes' : 'no']);
      if (typeof st.assOverride === 'boolean') {
        props.push(['sub-ass-override', st.assOverride ? 'force' : 'no']);
      }
      for (const [k, v] of props) {
        try { await send(['set_property', k, v]); } catch {}
      }
      bootLog('applied saved sub style:', props.length, 'props');
    } catch (e) {
      bootLog('applySavedSubStyle ERROR:', e.message);
    }
  }

  async function autoFindSub() {
    if (!state.file) return null;
    const base = path.join(path.dirname(state.file), path.basename(state.file, path.extname(state.file)));
    for (const ext of ['.srt', '.ass', '.ssa', '.vtt']) {
      for (const suffix of ['', '.zh', '.chs', '.chi', '.cn', '.sc', '.en', '.eng']) {
        const p = base + suffix + ext;
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }

  // 语音识别生成字幕（Whisper 兼容接口）
  // 取消正在进行的字幕识别 / 翻译
  ipcMain.handle('subtitle:cancel', async () => {
    transcribeCancel = true;
    translateCancel = true;
    // 真中止在飞请求（fetch/转写上传立即断），不只是等下一段开头才生效
    try { if (transcribeAbort) transcribeAbort.abort(); } catch {}
    try { if (translateAbort) translateAbort.abort(); } catch {}
    bootLog('subtitle cancel requested');
    return { ok: true };
  });

  ipcMain.handle('subtitle:transcribe', async (_e, { language, segSeconds, assFormat } = {}) => {
    // 取消复位必须在任何 await 之前：探测阶段点取消不能被随后到达的复位清掉
    transcribeCancel = false;
    transcribeAbort = new AbortController();
    const tmpFiles = [];
    let tmpDir = null;
    try {
      const ai = SETTINGS.get().ai;
      if (!ai.apiKey) return { ok: false, error: '未配置 API Key（设置 → 智能字幕）' };
      if (!state.file) return { ok: false, error: '请先打开一个视频或音频文件' };
      // 固定任务开始时的文件：中途切集后不能继续抽取新文件的音频
      const targetFile = state.file;

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-asr-'));
      // 主 mpv 已加载同一文件时直接读属性（准确且快），否则独立探测
      let duration = state.file === targetFile ? Number(await getProp('duration')) || 0 : 0;
      if (!(duration > 0)) duration = await SUB.probeDuration(MPV_EXE, targetFile);

      // 每段 20 分钟（64kbps mp3 ≈ 9.6MB，远低于接口 25MB 上限）
      // default 20min; override by segSeconds for long audio
      const SEG = Math.max(1, Math.min(20 * 60, Number(segSeconds) || 20 * 60));
      const segs = duration > SEG ? Math.ceil(duration / SEG) : 1;
      bootLog('transcribe: duration=', duration, 'SEG=', SEG, 'segs=', segs);

      taskProgress('transcribe', { phase: 'start', seg: 1, segs, duration });

      const allEntries = [];
      for (let i = 0; i < segs; i++) {
        if (transcribeCancel) {
          bootLog('transcribe cancelled at segment', i, '/', segs);
          taskProgress('transcribe', { phase: 'cancelled', seg: i + 1, segs });
          return { ok: false, error: '已取消', cancelled: true };
        }
        const from = i * SEG;
        const outPath = path.join(tmpDir, `seg${i}.mp3`);
        tmpFiles.push(outPath);

        taskProgress('transcribe', { phase: 'extract', seg: i + 1, segs });
        await extractSegment(from, SEG, outPath, targetFile);

        taskProgress('transcribe', { phase: 'upload', seg: i + 1, segs });
        const srt = await SUB.transcribe(outPath, ai, { language, signal: transcribeAbort ? transcribeAbort.signal : undefined });
        const items = SUB.parseSRT(srt);
        // 时间轴偏移
        for (const it of items) {
          allEntries.push({ start: it.start + from, end: it.end + from, text: it.text });
        }
        taskProgress('transcribe', { phase: 'run', seg: i + 1, segs, lines: allEntries.length });
        try { fs.unlinkSync(outPath); } catch {}
      }

      if (!allEntries.length) return { ok: false, error: '识别结果为空' };

      // 音频文件（音乐/播客）生成 LRC 歌词，视频生成 SRT 字幕
      const AUDIO_EXT = /\.(mp3|m4a|aac|flac|wav|ogg|opus|wma|ape|alac)$/i;
      const isAudio = AUDIO_EXT.test(targetFile);

      const dir = path.dirname(targetFile);
      const base = path.basename(targetFile, path.extname(targetFile));
      // 同名文件不覆盖（用户可能编辑过），自动加序号
      const pickTarget = (p) => {
        if (!fs.existsSync(p)) return p;
        const ext = path.extname(p);
        const stem = p.slice(0, -ext.length);
        for (let n = 2; n <= 99; n++) {
          const q = `${stem} (${n})${ext}`;
          if (!fs.existsSync(q)) return q;
        }
        return p; // 极端情况才覆盖
      };
      const useAss = !isAudio && assFormat !== false && typeof SUB.buildASS === 'function';
      const target = pickTarget(isAudio
        ? path.join(dir, `${base}.lrc`)
        : useAss
          ? path.join(dir, `${base}.识别字幕.ass`)
          : path.join(dir, `${base}.识别字幕.srt`));

      if (isAudio && typeof SUB.buildLRC === 'function') {
        fs.writeFileSync(target, SUB.buildLRC(allEntries, base), 'utf8');
        bootLog('lyrics written (no bom):', target, allEntries.length, 'lines');
      } else if (useAss) {
        const aiCfg = SETTINGS.get().ai || {};
        const sameMedia = state.file === targetFile;
        const vw = sameMedia ? Number(await getProp('width')) || 0 : 0;
        const vh = sameMedia ? Number(await getProp('height')) || 0 : 0;
        const ss = SETTINGS.get().subStyle || {};
        // ASS 颜色格式是 &HAABBGGRR，需要把 #RRGGBB 转成 &H00BBGGRR
        const toAssColor = (hex, alpha = '00') => {
          const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
          if (!m) return null;
          const v = m[1];
          return `&H${alpha}${v.slice(4, 6)}${v.slice(2, 4)}${v.slice(0, 2)}`.toUpperCase();
        };
        fs.writeFileSync(target, '\ufeff' + SUB.buildASS(allEntries, {
          bilingual: !!aiCfg.bilingual,
          sizeMain: Number(ss.fontSize) || 54,
          width: vw || 1920,
          height: vh || 1080,
          color: toAssColor(ss.color) || '&H00FFFFFF',
          outlineColor: toAssColor(ss.borderColor) || '&H00000000',
          outline: Number(ss.borderSize) || 3,
          marginY: Number(ss.marginY) || 24,
          bold: !!ss.bold,
        }), 'utf8');
        bootLog('ass written:', target, allEntries.length, 'lines');
      } else {
        fs.writeFileSync(target, '\ufeff' + SUB.buildSRT(allEntries), 'utf8');
      }
      const stillCurrent = state.file === targetFile;
      if (stillCurrent) await send(['sub-add', target, 'select']);

      // 生成后跳到第一句，让用户立刻看到效果（若已播过一段则不打扰）
      try {
        if (stillCurrent) {
          const cur = Number(await getProp('time-pos')) || 0;
          if (cur < 1.0 && allEntries.length > 0) {
            const firstStart = Math.max(0, Number(allEntries[0].start) - 0.3);
            await send(['seek', firstStart, 'absolute']);
            bootLog('seek to first subtitle:', firstStart);
          }
        }
      } catch {}

      // 完成事件的格式字段改名为 fileKind，避免覆盖通道 kind（渲染层靠 kind 分发，覆盖后完成通知被丢弃、任务框卡住）
      taskProgress('transcribe', { phase: 'done', lines: allEntries.length, path: target, fileKind: isAudio ? 'lrc' : 'srt', attached: stillCurrent });
      return { ok: true, path: target, count: allEntries.length, kind: isAudio ? 'lrc' : 'srt', attached: stillCurrent };
    } catch (e) {
      taskProgress('transcribe', { phase: 'error', error: e.message });
      return { ok: false, error: e.message };
    } finally {
      for (const f of tmpFiles) { try { fs.unlinkSync(f); } catch {} }
      // 删掉整个临时目录（之前只删文件，导致 hx-asr-* 目录长期残留）
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    }
  });

  // 用 mpv 抽取指定时间段的音频
  // 注意：本机 mpv 构建既不支持 --oa-bitrate 也不支持 --ao-lavc-bitrate，
  // 带上任一个都会以 "option not found" 退出。码率交给默认值（约 128kbps）。
  function extractSegment(fromSec, durSec, outPath, mediaFile) {
    return new Promise((resolve, reject) => {
      const args = [
        mediaFile,
        `--o=${outPath}`,
        '--no-video',
        '--oac=libmp3lame',
        `--start=${fromSec}`,
        `--end=${fromSec + durSec}`,
        '--no-terminal',
        '--msg-level=all=error',
      ];
      const p = spawn(MPV_EXE, args, { windowsHide: true, stdio: 'ignore' });
      let settled = false;
      const finish = (fn, v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(cancelPoll);
        fn(v);
      };
      // 无超时时 mpv 卡住（损坏媒体/网络流）会让整个转写任务永久挂起，取消也无效
      const timeoutMs = Math.max(120000, (Number(durSec) || 0) * 3000 + 60000);
      const timer = setTimeout(() => {
        bootLog('extractSegment timeout, killing mpv');
        try { p.kill('SIGKILL'); } catch {}
        finish(reject, new Error('音频抽取超时'));
      }, timeoutMs);
      // 取消时杀掉在飞的抽取子进程，不必等到下一段开头才生效
      const cancelPoll = setInterval(() => {
        if (transcribeCancel) {
          try { p.kill('SIGKILL'); } catch {}
          finish(reject, new Error('已取消'));
        }
      }, 500);
      p.on('error', (err) => finish(reject, err));
      p.on('exit', (code) => {
        if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) finish(resolve, outPath);
        else finish(reject, new Error(`音频抽取失败（退出码 ${code}）`));
      });
    });
  }

  // 打开外部链接：只允许 https，且拒绝危险协议与本地地址
  ipcMain.handle('app:openExternal', async (_e, url) => {
    try {
      const u = new URL(String(url));
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        return { ok: false, reason: '只允许 http/https' };
      }
      const host = u.hostname.toLowerCase();
      // 拒绝本机与内网地址，避免被诱导打开本地服务
      if (/^(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|169\.254\.)/.test(host) ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
        return { ok: false, reason: '不打开本机或内网地址' };
      }
      await shell.openExternal(u.toString());
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });

  // 打开发布者页面（GitHub 仓库）
  ipcMain.handle('app:openRepo', async (_e, url) => {
    try {
      const u = new URL(String(url));
      if (u.protocol !== 'https:') return { ok: false, reason: '只允许 https' };
      if (!/^(www\.)?github\.com$/i.test(u.hostname)) {
        return { ok: false, reason: '只允许 github.com' };
      }
      await shell.openExternal(u.toString());
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });

  // 在资源管理器中显示文件
  ipcMain.handle('fs:showInFolder', async (_e, filePath) => {
    try {
      if (!filePath || !fs.existsSync(filePath)) {
        return { ok: false, reason: '文件不存在' };
      }
      shell.showItemInFolder(filePath);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });

  // 复制文本到剪贴板
  ipcMain.handle('fs:copyText', async (_e, text) => {
    try {
      clipboard.writeText(String(text == null ? '' : text));
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });

  // 删除文件到回收站。主进程侧复核：绝对路径 + 必须是文件 + 媒体扩展名，
  // 不能仅靠 UI 的确认框（渲染层任意脚本都能调用此通道）
  ipcMain.handle('fs:trashFile', async (_e, filePath) => {
    try {
      if (!filePath || !fs.existsSync(filePath)) {
        return { ok: false, reason: '文件不存在' };
      }
      const resolved = path.resolve(String(filePath));
      let isFile = false;
      try { isFile = fs.statSync(resolved).isFile(); } catch {}
      if (!isFile) return { ok: false, reason: '不是文件' };
      if (!FMT.EXT_RE.test(resolved)) {
        return { ok: false, reason: '只能删除媒体文件' };
      }
      // Electron 内置：走系统回收站，可恢复
      await shell.trashItem(resolved);
      bootLog('trashed:', filePath);
      return { ok: true };
    } catch (e) {
      bootLog('trash ERROR:', e.message);
      return { ok: false, reason: e.message };
    }
  });

  // ── mpv 视频区域精确对位 ─────────────────────────────────────────────
  // 问题：mpv 子窗口默认铺满整个客户区，会把 HTML 控制栏盖住。
  // 解法：UI 计算「视频区」矩形发给主进程，主进程用 SetWindowPos 精确摆放 mpv 窗口。

  // 渲染帧 ack（背压）：渲染端每绘一帧回 seq，主进程在途帧 <2 时恢复读取
  ipcMain.on('video:frameAck', (_e, seq) => {
    const svc = renderSvc;
    if (!svc || typeof seq !== 'number' || !Number.isFinite(seq)) return;
    if (seq > svc.acked && seq <= svc.sent) svc.acked = seq;
    if (svc.flowPaused && svc.sent - svc.acked < 2) {
      svc.flowPaused = false;
      if (svc.flowTimer) { clearTimeout(svc.flowTimer); svc.flowTimer = null; }
      try { svc.proc.stdout.resume(); } catch {}
    }
  });

  // 共享纹理接收端就绪（preload 注册完 setSharedTextureReceiver 后通知）
  ipcMain.on('video:textureReceiverReady', () => {
    if (!textureReceiverReady) bootLog('frame transport: renderer texture receiver ready');
    textureReceiverReady = true;
    if (renderSvc) renderSvc.textureReceiverReady = true;
  });

  // 共享纹理帧 ack：渲染端 draw + release 后回一条（不带 seq，按发送顺序配对）。
  // textureId 用来丢弃切换内核后旧帧的迟到 ack，避免错配到新服务的引用计数。
  ipcMain.on('video:textureAck', (_e, textureId) => {
    const svc = renderSvc;
    if (!svc || !svc.textureOn) return;
    if (textureId && svc.texImports && !svc.texImports.some((t) => t.textureId === textureId)) return;
    svc.texAcked++;
    svc.texAckAt = Date.now();
    const seq = svc.texAckQueue.shift();
    if (seq !== undefined) {
      try { renderCmd({ cmd: 'frameAck', seq }); } catch {}
    }
  });

  // 渲染端绘制共享纹理失败：立即回退管道，不让用户黑屏
  ipcMain.on('video:textureError', (_e, msg) => {
    const svc = renderSvc;
    bootLog('texture receiver error:', String(msg || '').slice(0, 200));
    if (svc && svc.textureOn) fallbackFrameTransport(svc, 'renderer error: ' + msg);
  });

  ipcMain.handle('win:setVideoRect', async (_e, r) => {
    try {
      if (!r || typeof r !== 'object') return { ok: false };
      const num = (v) => Math.max(0, Math.min(800, Number(v) || 0));
      videoInset = {
        left: num(r.left),
        top: num(r.top),
        right: num(r.right),
        bottom: num(r.bottom),
      };
      videoInsetReady = true;
      applyMpvRectNow();
      return { ok: true, inset: videoInset };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 查询窗口全屏状态（供 UI / 测试使用）
  // 切换全屏（并同步置顶，保证 mpv 子窗口真正位于最上层）
  ipcMain.handle('win:setFullscreen', async (_e, on) => {
    try {
      if (!win || win.isDestroyed()) return { ok: false };
      const want = !!on;
      if (win.isFullScreen() !== want) win.setFullScreen(want);
      // 全屏时置顶：否则其他窗口可能盖住播放器
      try { win.setAlwaysOnTop(want, 'screen-saver'); } catch {}
      bootLog('setFullscreen:', want);
      // 全屏状态变化后需要重新对位
      if (typeof applyMpvRectNow === 'function') applyMpvRectNow._lastKey = ''; applyMpvRectNow._pendingKey = ''; if (applyMpvRectNow._timer) { clearTimeout(applyMpvRectNow._timer); applyMpvRectNow._timer = null; }
      return { ok: true, fullscreen: win.isFullScreen() };
    } catch (e) {
      bootLog('setFullscreen ERR:', e.message);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('win:isFullscreen', async () => {
    try { return { ok: true, fullscreen: !!(win && !win.isDestroyed() && win.isFullScreen()) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('app:info', async () => ({
    name: '幻响影音',
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    mpv: state.mpvVersion || null,
  }));

  // ── 窗口控制（自定义拖拽 / 最小化 / 最大化）───────────────────────────
  // 视频画面被 mpv 子窗口覆盖，Chromium 收不到鼠标事件，
  // 所以拖拽通过「记录起点 → 主进程移动窗口」实现。
  let dragCtx = null;

  ipcMain.handle('win:dragStart', async (_e, { sx, sy } = {}) => {
    try {
      if (!win || win.isDestroyed()) return { ok: false };
      const [wx, wy] = win.getPosition();
      dragCtx = { sx: Number(sx) || 0, sy: Number(sy) || 0, wx, wy };
      return { ok: true, wx, wy };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('win:dragMove', async (_e, { sx, sy } = {}) => {
    try {
      if (!win || win.isDestroyed() || !dragCtx) return { ok: false };
      if (win.isMaximized()) return { ok: false, reason: 'maximized' };
      const dx = (Number(sx) || 0) - dragCtx.sx;
      const dy = (Number(sy) || 0) - dragCtx.sy;
      win.setPosition(Math.round(dragCtx.wx + dx), Math.round(dragCtx.wy + dy));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 画面拖拽：用 Electron 的鼠标屏幕坐标算位移（比从 Lua 传坐标可靠）
  let mpvDragCtx = null;

  ipcMain.handle('win:dragBegin', async () => {
    try {
      if (!win || win.isDestroyed()) return { ok: false };
      const [wx, wy] = win.getPosition();
      const pt = screen.getCursorScreenPoint();
      mpvDragCtx = { wx, wy, sx: pt.x, sy: pt.y };
      bootLog('mpv drag begin', wx, wy, 'cursor', pt.x, pt.y);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('win:dragMoveToCursor', async () => {
    try {
      if (!win || win.isDestroyed() || !mpvDragCtx) return { ok: false };

      // 最大化状态下拖拽：先还原再拖（Windows 标准行为）
      if (win.isMaximized()) {
        win.unmaximize();
        // 还原后重新记录起点，避免突然跳跃
        setTimeout(() => {
          try {
            if (!win || win.isDestroyed()) return;
            const [wx, wy] = win.getPosition();
            const pt = screen.getCursorScreenPoint();
            mpvDragCtx = { wx, wy, sx: pt.x, sy: pt.y };
          } catch {}
        }, 60);
        return { ok: true, unmaximized: true };
      }

      const pt = screen.getCursorScreenPoint();
      const dx = pt.x - mpvDragCtx.sx;
      const dy = pt.y - mpvDragCtx.sy;
      let nx = Math.round(mpvDragCtx.wx + dx);
      let ny = Math.round(mpvDragCtx.wy + dy);

      // 边界限制：窗口至少保留在屏幕可见区内
      try {
        const d = screen.getDisplayNearestPoint(pt);
        const wa = d.workArea;
        let [ww, wh] = win.getSize();
        // 宽高超过屏幕时按屏幕算
        ww = Math.min(ww, wa.width);
        wh = Math.min(wh, wa.height);
        const minVisible = 120;
        nx = Math.max(wa.x - ww + minVisible, Math.min(nx, wa.x + wa.width - minVisible));
        ny = Math.max(wa.y, Math.min(ny, wa.y + wa.height - 60));
      } catch {}

      win.setPosition(nx, ny);
      return { ok: true, x: nx, y: ny };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('win:dragFinish', async () => {
    mpvDragCtx = null;
    return { ok: true };
  });

  ipcMain.handle('win:dragEnd', async () => {
    dragCtx = null;
    return { ok: true };
  });

  // 鼠标穿透：让画面区域的点击透传到 mpv（用于暂停等），
  // 但需要保留我们的浮层可点，所以只在「无浮层」时启用。
  ipcMain.handle('win:setIgnoreMouse', async (_e, ignore) => {
    try {
      if (!win || win.isDestroyed()) return { ok: false };
      win.setIgnoreMouseEvents(!!ignore, { forward: true });
      return { ok: true, ignore: !!ignore };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('win:minimize', async () => {
    try { if (win && !win.isDestroyed()) win.minimize(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('win:toggleMaximize', async () => {
    try {
      if (!win || win.isDestroyed()) return { ok: false };
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
      return { ok: true, maximized: win.isMaximized() };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('win:close', async () => {
    try { if (win && !win.isDestroyed()) win.close(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('app:pickFile', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0];
  });

  // ── 文件关联管理 ───────────────────────────────────────────────────────
  ipcMain.handle('assoc:catalog', async () => assocCatalog());
  ipcMain.handle('assoc:apply', async (_e, exts) => assocApply(exts));
  ipcMain.handle('assoc:clear', async () => assocApply([]));
  ipcMain.handle('assoc:openSettings', async () => assocOpenSettings());
}

async function stats() {
  const q = async (p) => { try { return await send(['get_property', p]); } catch { return null; } };
  // 优先用 state 事件已维护的 renderState 缓存（audio-codec/audio-device 等），其余属性并行查询，
  // 避免旧的 14 次串行 await 往返（libmpv 模式下每次还要实时问渲染服务，面板刷新易跨秒堆积）
  const cached = {
    'audio-codec': renderState['audio-codec-name'],
    'audio-device': renderState['audio-device'],
  };
  const ALL = ['video-codec', 'audio-codec', 'hwdec-current', 'current-vo', 'estimated-vf-fps',
    'width', 'height', 'frame-drop-count', 'video-bitrate', 'file-format',
    'audio-device', 'demuxer', 'mpv-version', 'ffmpeg-version'];
  const need = ALL.filter((p) => cached[p] === undefined);
  const vals = await Promise.all(need.map(async (p) => [p, await q(p)]));
  const m = { ...cached, ...Object.fromEntries(vals) };
  return {
    codec: m['video-codec'] ?? null,
    audioCodec: m['audio-codec'] ?? null,
    hwdec: m['hwdec-current'] ?? null,
    vo: m['current-vo'] ?? null,
    fps: m['estimated-vf-fps'] ?? null,
    width: m['width'] ?? null,
    height: m['height'] ?? null,
    dropped: m['frame-drop-count'] ?? null,
    bitrate: m['video-bitrate'] ?? null,
    container: m['file-format'] ?? null,
    audioDevice: m['audio-device'] ?? null,
    demuxer: m['demuxer'] ?? null,
    mpvVersion: m['mpv-version'] ?? null,
    ffVersion: m['ffmpeg-version'] ?? null,
  };
}

// ── 生命周期 ────────────────────────────────────────────────────────────
// 限制 V8 老生代堆，避免长时运行后内存膨胀
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=320');
// 关闭播放器不需要的 Chromium 后台服务
app.commandLine.appendSwitch('disable-features',
  'HardwareMediaKeyHandling,MediaSessionService,AudioServiceOutOfProcess,CalculateNativeWinOcclusion');
// 减少渲染进程数量
app.commandLine.appendSwitch('renderer-process-limit', '2');

// ── 硬件加速策略 ───────────────────────────────────────────────────────
// v13（--wid 架构）必须关掉：Chromium 的 DirectComposition 会和 mpv 的 D3D
// 设备抢同一窗口的呈现权，导致画面全黑。
// v14（libmpv + canvas）里 mpv 不再直接占用窗口，GPU 只用来合成 canvas，
// 开硬件加速能大幅降低「软件合成」那个进程的 CPU。
// 设 HX_SOFTWARE=1 可强制回到软件渲染（排查 GPU 驱动的兼容问题时用）。
const USE_SOFTWARE_RENDER = process.env.HX_SOFTWARE === '1';
if (USE_SOFTWARE_RENDER) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-direct-composition');
  bootLog('render mode: software (HX_SOFTWARE=1)');
} else {
  // canvas 2D 走 GPU 合成；禁用部分耗 CPU 的特性
  app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization');
  bootLog('render mode: hardware-accelerated');
}

// 监听内置浏览器里的视频地址（m3u8/mp4/flv），捕获到就交给 mpv
function installMediaSniffer() {
  try {
    const ses = session.defaultSession;
    ses.webRequest.onBeforeRequest((details, cb) => {
      try {
        const u = String(details.url || '');
        // 忽略小分片，只抳主播放列表/文件
        if (/\.(m3u8|mp4|flv|mkv|ts)(\?|$)/i.test(u) && !/\/(seg|chunk|frag)/i.test(u)) {
          if (win && !win.isDestroyed()) {
            win.webContents.send('hx:media-found', u);
          }
        }
      } catch {}
      cb({});
    });
  } catch (e) {
    bootLog('installMediaSniffer ERR:', e.message);
  }
}

// ── 单实例锁（必须在 whenReady 之前）──────────────────────────────────
// 没有这个锁时，重复双击/快捷方式会启动多个实例，每个都跑一套 libmpv
// 渲染服务，CPU 和内存叠加（实测 5 个实例把系统拖死）。
const gotSingleLock = app.requestSingleInstanceLock();

if (!gotSingleLock) {
  bootLog('another instance is running, quitting');
  app.quit();
} else {
  // 第二个实例启动时：把已有窗口提到前台，并把命令行里的文件交给它播放
  app.on('second-instance', (_e, argv) => {
    bootLog('second-instance detected, focusing existing window');
    try {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    } catch {}

    // 从命令行参数里找出媒体文件，交给当前实例播放
    try {
      const args = (argv || []).slice(1);
      const file = pickMediaFromArgv(args);
      if (file && win && !win.isDestroyed()) {
        bootLog('second-instance: open', file);
        loadFile(file).catch(() => {});
      }
    } catch (e) {
      bootLog('second-instance ERR:', e.message);
    }
  });
}

app.whenReady().then(() => {
  // 没拿到单实例锁：直接退出，不要初始化窗口和渲染服务
  if (!gotSingleLock) {
    bootLog('no single-instance lock, skip init');
    app.quit();
    return;
  }
  global.__mpvBootAt = Date.now();
  installMediaSniffer();
  // libmpv 模式不使用 mpv-input 文件（仅 launchMpv 旧路径消费，见 1648 行按需生成），避免首窗前同步写盘
  if (!USE_LIBMPV) ensureMpvInputFiles();
  bootLog('app ready');
  // 延后到窗口创建后的事件循环再清理，避免同步扫 temp 阻塞首窗（只删 10 分钟前旧目录）
  setImmediate(() => cleanStaleAsrDirs());
  // 清理上次崩溃遗留的 pid 记录。不能直接 kill 这个 pid：系统可能已复用给
  // 无关进程；旧渲染服务的 stdin 在父进程退出时会关闭并自行退出。
  try {
    const pidFile = path.join(app.getPath('userData'), 'render.pid');
    if (fs.existsSync(pidFile)) {
      const oldPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      bootLog('stale render pid file removed (not killing blindly):', oldPid || 0);
      fs.rmSync(pidFile, { force: true });
    }
  } catch (e) {
    bootLog('stale render cleanup ERR:', e.message);
  }
  Menu.setApplicationMenu(null);
  try {
    SETTINGS.init(app.getPath('userData'));
    bootLog('settings at', SETTINGS.getPath());
    const p = SETTINGS.get().player || {};
    const v = Number(p.volume);
    userVolume = Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 100;
    userMuted = !!p.muted;
    state.volume = userVolume;
    state.muted = userMuted;
  } catch (e) {
    bootLog('settings init ERROR:', e.message);
  }
  try {
    createWindow();
    bootLog('window created');
  } catch (e) {
    // 建窗失败不能吞掉继续跑：无界面僵尸进程会占住单实例锁，再次启动也只会被弹掉
    bootLog('createWindow ERROR:', e.message, e.stack);
    try {
      dialog.showErrorBox('幻响影音启动失败', '窗口创建失败：' + e.message + '\n\n请尝试重新安装。');
    } catch {}
    app.quit();
    return;
  }
  registerIpc();

  try {
    updaterCtl = initUpdater({
      send: (st) => {
        try { if (win && !win.isDestroyed()) win.webContents.send('updater:status', st); } catch {}
      },
      log: bootLog,
    });
    bootLog('updater initialized:', updaterCtl.status().state);
  } catch (e) {
    bootLog('updater init ERROR:', e.message);
  }

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch(e => bootLog('whenReady ERROR:', e.message));

process.on('uncaughtException', (e) => {
  bootLog('UNCAUGHT:', e.message, e.stack);
  // 吞异常继续跑会让进程变僵尸（状态已坏但锁还占着）；先落盘设置再明确退出并告知用户
  try { SETTINGS.flushSync(); } catch {}
  try {
    dialog.showErrorBox('幻响影音发生错误', '应用遇到了未处理的问题，即将退出。\n\n详情：' + e.message + '\n\n问题反复出现请把日志文件发给开发者。');
  } catch {}
  app.exit(1);
});
process.on('unhandledRejection', (reason) => {
  bootLog('UNHANDLED REJECTION:', reason && reason.stack ? reason.stack : String(reason));
});
app.on('child-process-gone', (_e, details) => {
  bootLog('child-process-gone:', JSON.stringify(details || {}));
});
process.on('exit', (c) => {
  // 'exit' 回调无法执行任何异步工作（stopRecording 在这里跑不完），不要假装兜底；
  // 录制收尾统一走 before-quit 的等待路径
  bootLog('EXIT code=', c);
});

app.on('window-all-closed', () => {
  // 不要在这里 fire-and-forget 调 stopRecording：它在首个 await 前就已把
  // rec.active 置 false，会绕过 before-quit 的等待分支，导致录制未落盘进程先退
  if (process.platform !== 'darwin') app.quit();
});
let quittingAfterRec = false;
app.on('before-quit', (e) => {
  // 退出前必须先把防抖窗口里的最后改动（进度/音量/窗口状态/速度记忆）真正落盘：
  // writeTimer 是 unref 的，关窗即丢。flushSync 同步写完才往下走。
  try { SETTINGS.flushSync(); } catch (err) { bootLog('before-quit flushSync ERR:', err.message); }
  // 录制收尾中（用户刚点了停止、或正在落盘）：等它完成再退，
  // stopRecording 全程可等待（rec.stopping），不能靠 rec.active 判断——它首行就清标志了
  const recPromise = rec.stopping || (rec.active ? stopRecording() : null);
  if (recPromise && !quittingAfterRec) {
    e.preventDefault();
    quittingAfterRec = true;
    bootLog('before-quit: waiting recording to finish before exit');
    Promise.resolve(recPromise)
      .catch((err) => bootLog('before-quit stopRecording ERR:', err.message))
      .finally(() => {
        try { SETTINGS.flushSync(); } catch {}
        // v14: 必须杀掉渲染服务，否则子进程会成为孤儿常驻
        try { stopRenderService(); } catch {}
        if (mpv) { try { mpv.kill(); } catch {} }
        app.quit();
      });
    return;
  }
  // v14: 必须杀掉渲染服务，否则 Python 子进程会成为孤儿常驻
  try { stopRenderService(); } catch {}
  if (mpv) { try { mpv.kill(); } catch {} }
});
