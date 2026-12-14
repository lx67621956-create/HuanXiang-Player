'use strict';
/**
 * app.js — 渲染进程交互逻辑
 * 通过 window.hx（preload 暴露）与主进程/mpv 通信。
 */

const $ = (id) => document.getElementById(id);
const els = {
  dropzone: $('dropzone'), topbar: $('topbar'), controls: $('controls'),
  meta: $('meta'), progress: $('progress'), played: $('played'), buffered: $('buffered'),
  tNow: $('tNow'), tDur: $('tDur'), btnOpen: $('btnOpen'), btnPlay: $('btnPlay'),
  btnStop: $('btnStop'),
  btnPrev: $('btnPrev'), btnNext: $('btnNext'), btnBack: $('btnBack'), btnFwd: $('btnFwd'),
  btnMute: $('btnMute'), vol: $('vol'), btnSpeed: $('btnSpeed'), btnStats: $('btnStats'),
  btnViz: $('btnViz'),
  btnShot: $('btnShot'), btnFull: $('btnFull'), panel: $('panel'), panelBody: $('panelBody'),
  panelClose: $('panelClose'), drape: $('drape'), toast: $('toast'),
  btnAbout: $('btnAbout'), aboutWrap: $('aboutWrap'), aboutClose: $('aboutClose'),
  btnRec: $('btnRec'), btnAI: $('btnAI'), btnHelp: $('btnHelp'),
  recBadge: $('recBadge'), recTime: $('recTime'),
  taskBar: $('taskBar'), taskTxt: $('taskTxt'), taskPct: $('taskPct'),
  aiWrap: $('aiWrap'), aiClose: $('aiClose'),
  helpWrap: $('helpWrap'), helpClose: $('helpClose'), keysList: $('keysList'),
  subFile: $('subFile'),
  btnPlaylist: $('btnPlaylist'), plSide: $('plSide'), plList: $('plList'),
  plCount: $('plCount'), plAdd: $('plAdd'), plClear: $('plClear'), plClose: $('plClose'),
  plRepeat: $('plRepeat'), plShuffle: $('plShuffle'), plSort: $('plSort'),
  btnSettings: $('btnSettings'), settingsWrap: $('settingsWrap'),
  settingsClose: $('settingsClose'), assocCats: $('assocCats'),
  assocSearch: $('assocSearch'), assocApply: $('assocApply'),
  assocClear: $('assocClear'), assocOpenDefault: $('assocOpenDefault'),
  assocCommon: $('assocCommon'), assocAll: $('assocAll'), assocNone: $('assocNone'),
  assocNote: $('assocNote'), assocExe: $('assocExe'),
  assocLock: $('assocLock'), assocLockText: $('assocLockText'), assocFixDefault: $('assocFixDefault'),
  btnMore: $('btnMore'), moreMenu: $('moreMenu'),
};

let S = { position: 0, duration: 0, paused: true, volume: 100, muted: false,
          speed: 1, title: null, file: null, width: 0, height: 0, hwdec: '',
          eof: false, recording: false, recordingSeconds: 0 };
let CFG = null;           // 用户设置
let currentSubFile = null;
let curModal = null;
let assocData = null;
let PL = null;            // 播放列表
let VIEW = 'player';      // player | zhuiju
let dragging = false;
let hideTimer = null;
let statsTimer = null;
let toastTimer = null;

// ── 工具 ────────────────────────────────────────────────────────────────
const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2,'0')}:${String(x).padStart(2,'0')}`
    : `${m}:${String(x).padStart(2,'0')}`;
};

function toast(msg, ms) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  // 长错误多停留一会儿（原先固定 1.6 秒，长文案看不完、读屏也来不及）
  const hold = typeof ms === 'number' ? ms : Math.min(6000, 1600 + String(msg || '').length * 45);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), hold);
}

// ── 线性图标（动态按钮用）────────────────────────────────────────────────
const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8.2 5.4v13.2c0 .6.6 1 1.1.7l10.2-6.6c.5-.3.5-1 0-1.3L9.3 4.7c-.5-.3-1.1.1-1.1.7z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="6.8" y="5" width="3.8" height="14" rx="1.4" fill="currentColor"/><rect x="13.4" y="5" width="3.8" height="14" rx="1.4" fill="currentColor"/></svg>',
  volHigh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6.5 9H3v6h3.5L11 19z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.4 6a9 9 0 0 1 0 12"/></svg>',
  volLow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6.5 9H3v6h3.5L11 19z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>',
  volMute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6.5 9H3v6h3.5L11 19z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/></svg>',
};

function setIcon(el, key) {
  if (!el || el.dataset.icon === key) return;
  el.dataset.icon = key;
  el.innerHTML = ICONS[key] || '';
}

// ── 停止 ────────────────────────────────────────────────────────────────
function applyStopped() {
  S = { ...S, file: null, title: null, position: 0, duration: 0,
        paused: true, eof: false, width: 0, height: 0, hwdec: '' };
  currentSubFile = null;
  const canvas = document.getElementById('videoCanvas');
  if (canvas) canvas.classList.remove('on');
  if (typeof canvasVideoState !== 'undefined') {
    canvasVideoState.active = false;
    canvasVideoState.frames = 0;
    canvasVideoState.fps = 0;
  }
  hideResumeCard();
  hideError();
  if (window.Viz) window.Viz.stop();
  render();
  refreshSubLabel();
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

async function stopPlayback() {
  if (!window.hx || !window.hx.stop) { toast('预览模式无法停止'); return; }
  try {
    const r = await window.hx.stop();
    if (r && r.ok === false) { toast('停止失败'); return; }
    applyStopped();
  } catch (e) {
    toast('停止失败：' + (e && e.message ? e.message : e));
  }
}

// ── 状态渲染 ─────────────────────────────────────────────────────────────
function render() {
  const dur = S.duration || 0;
  // 播放结束时强制钉到 100%，避免因末帧时间戳略小于 duration 而停在 99.x%
  const finished = S.eof === true;
  const pos = finished ? dur : Math.min(S.position || 0, dur || 0);
  const pct = dur > 0 ? (finished ? 100 : (pos / dur) * 100) : 0;

  if (!dragging) els.played.style.width = pct + '%';
  els.tNow.textContent = fmt(finished ? dur : pos);
  els.tDur.textContent = fmt(dur);
  // slider 语义同步（读屏播报进度）
  if (els.progress) {
    els.progress.setAttribute('aria-valuenow', String(Math.round(pct)));
    els.progress.setAttribute('aria-valuetext', `${fmt(finished ? dur : pos)} / ${fmt(dur)}`);
  }

  // 空闲（未载入文件）时始终显示"播放"图标；mpv 空载时 pause=false，不能直接采信
  setIcon(els.btnPlay, (!S.file || finished || S.paused) ? 'play' : 'pause');
  if (els.btnStop) els.btnStop.disabled = !S.file;
  setIcon(els.btnMute, S.muted || S.volume === 0 ? 'volMute' : (S.volume < 50 ? 'volLow' : 'volHigh'));
  if (!document.activeElement || document.activeElement !== els.vol) {
    els.vol.value = S.muted ? 0 : S.volume;
  }
  els.btnSpeed.textContent = (S.speed || 1).toFixed(1) + '×';

  els.dropzone.classList.toggle('hide', !!S.file);
  // 有媒体在播/已载入 → 隐藏台标（CSS 用 body.has-media 控制）
  document.body.classList.toggle('has-media', !!S.file);

  const bits = [];
  if (S.title) bits.push(S.title);
  if (S.width && S.height) bits.push(`${S.width}×${S.height}`);
  if (S.hwdec) bits.push(`HW:${S.hwdec}`);
  els.meta.textContent = bits.join('  ·  ');

  const winTitle = S.title ? `${S.title} · 幻响影音` : '幻响影音';
  if (document.title !== winTitle) document.title = winTitle;

  renderRecording();
  if (window.Viz) window.Viz.applyState(S);
  if (window.hx && S.file && S.file !== eqAppliedFile) {
    eqAppliedFile = S.file;
    applyEqNow();
    // 渲染服务可能刚启动，稍后再兜底应用一次音效
    setTimeout(() => { applyEqNow(); }, 1200);
  }
}

// ── 初始化 ───────────────────────────────────────────────────────────────
async function init() {
  // 预览模式（非 Electron 环境）：只渲染界面，不连接内核。
  // 默认保持"空闲态"，这样能看到台标。
  if (!window.hx) {
    S = { file: null, title: null, duration: 0, position: 0, paused: true,
          volume: 72, muted: false, speed: 1, width: 0, height: 0, hwdec: '',
          eof: false, recording: false, recordingSeconds: 0 };
    CFG = { ai: { baseURL: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini',
                  transcribeModel: 'whisper-1', targetLang: '简体中文', bilingual: true },
            player: { seekStep: 5, seekStepFine: 1, volumeStep: 5,
                      speedSteps: [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4],
                      vizMode: 'auto', vizStyle: 'aurora' } };
    render();
    // 供截图脚本切换演示状态
    window.__previewPlay = (opts = {}) => {
      S = { file: 'demo.mkv', title: 'demo.mkv',
            duration: opts.duration ?? 3540, position: opts.position ?? 1287,
            paused: false, volume: 72, muted: false, speed: 1,
            width: 3840, height: 2160, hwdec: 'd3d11va', eof: false,
            recording: !!opts.recording, recordingSeconds: opts.recordingSeconds ?? 0 };
      render();
    };
    return;
  }

  await loadSettings();
  loadEqFromCfg();
  if (window.Viz) {
    window.Viz.setStyle((CFG && CFG.player && CFG.player.vizStyle) || 'aurora');
    window.Viz.setMode((CFG && CFG.player && CFG.player.vizMode) || 'auto');
  }

  try {
    const r = await window.hx.init();
    if (r && r.mpvVersion) console.log('mpv:', r.mpvVersion);
    toast('内核已就绪 · mpv ' + (r?.mpvVersion || ''));
  } catch (e) {
    toast('内核启动失败: ' + e.message);
    console.error(e);
  }

  // 状态订阅只保留 bootAfterEngine() 里带 onPlayState() 的版本，避免 render() 每帧跑两遍
  if (window.hx.onStopped) window.hx.onStopped(applyStopped);
  if (window.hx.onTask) window.hx.onTask(onTaskMsg);

  render();
  refreshSubLabel();
}

// ── 打开文件 ─────────────────────────────────────────────────────────────
async function openFile(file) {
  if (!window.hx) { toast('预览模式无法播放'); return; }
  try {
    const r = await window.hx.open(file);
    if (!r) return;
    // 错误结果（文件不存在/空文件/目录/解码失败等）
    if (r.ok === false) {
      showError(r);
      return;
    }
    if (r.file) {
      S.file = r.file;
      S.title = r.title;
      els.dropzone.classList.add('hide');
      document.body.classList.add('has-media');
      hideError();
      // 打开的文件同步进播放列表：否则上一轮的列表索引会让下一集/播完自动跳到无关文件
      if (PL) {
        PL.add(r.file);
        if (r.extra && r.extra.length) PL.addMany(r.extra);
        const idx = PL.indexOf(r.file);
        if (idx >= 0) PL.index = idx;
        renderPlaylist();
      }
    }
    render();
    if (r.file) toast('已载入: ' + r.title);
  } catch (e) {
    showError({ code: 'load_failed', message: String(e && e.message || e) });
  }
}

// ── 信息面板 ─────────────────────────────────────────────────────────────
async function refreshStats() {
  const st = await window.hx.stats().catch(() => null);
  if (!st) return;
  const rows = [
    ['文件', S.title || '—'],
    ['视频编码', st.codec || '—'],
    ['音频编码', st.audioCodec || '—'],
    ['硬件解码', st.hwdec && st.hwdec !== 'no' ? st.hwdec : '软件 (软解)'],
    ['视频输出', st.vo ?? '—'],
    ['分辨率', st.width && st.height ? `${st.width}×${st.height}` : '—'],
    ['帧率', st.fps ? (+st.fps).toFixed(3) + ' fps' : '—'],
    ['丢帧', String(st.dropped ?? 0)],
    ['码率', st.bitrate ? Math.round(st.bitrate / 1000) + ' kbps' : '—'],
    ['容器', st.container || '—'],
    ['分离器', st.demuxer || '—'],
    ['音频设备', st.audioDevice || '—'],
    ['mpv', st.mpvVersion || '—'],
    ['FFmpeg', st.ffVersion || '—'],
  ];
  els.panelBody.innerHTML = rows.map(([k, v]) => {
    const good = k === '硬件解码' && v !== '软件 (软解)' && v !== '—';
    return `<div class="prow"><span class="k">${k}</span>` +
           `<span class="v${good ? ' good' : ''}">${escapeHtml(String(v))}</span></div>`;
  }).join('');
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ── 控制栏自动隐藏 ───────────────────────────────────────────────────────
// 刚进入全屏的保护期（毫秒时间戳）：期间忽略 mousemove，避免全屏切换
// 过程中 Chromium 重排产生的 mousemove 立刻把控制栏唤醒。
let fsGuardUntil = 0;

function wake(force) {
  // 全屏切换保护期内，非强制唤醒一律忽略
  if (!force && Date.now() < fsGuardUntil) return;

  const wasHidden = els.controls.classList.contains('hidden');

  els.topbar.classList.remove('hidden');
  els.controls.classList.remove('hidden');
  document.body.classList.remove('immersive');
  clearTimeout(hideTimer);

  const isFull = document.body.classList.contains('is-fullscreen');

  // 控制栏从隐藏变可见 → 让 mpv 让出底部空间（否则会被 mpv 盖住）
  if (wasHidden) {
    lastVrKey = '';
    reportVideoRect();
    // 等 #controls 的 0.25s 过渡结束后再校准一次
    setTimeout(() => { lastVrKey = ''; reportVideoRect(); }, 320);
  }

  // 窗口模式：控制栏常显，不自动隐藏
  if (!isFull) return;

  // 全屏模式：3 秒无操作后隐藏
  hideTimer = setTimeout(() => {
    if (!S.paused && S.file && !curModal && VIEW === 'player'
        && document.body.classList.contains('is-fullscreen')) {
      els.topbar.classList.add('hidden');
      els.controls.classList.add('hidden');
      document.body.classList.add('immersive');
      lastVrKey = '';
      reportVideoRect();
      setTimeout(() => { lastVrKey = ''; reportVideoRect(); }, 320);
    }
  }, 3000);
}

// ── 事件绑定 ─────────────────────────────────────────────────────────────
els.btnOpen.onclick = () => openFile();
const dzOpen = document.getElementById('dzOpen');
if (dzOpen) dzOpen.addEventListener('click', () => els.btnOpen.click());
if (els.btnStop) els.btnStop.onclick = () => stopPlayback();
if (els.btnViz) els.btnViz.onclick = () => showVizMenu(els.btnViz);
els.btnPlay.onclick = async () => {
  // 播放已结束 → 从头重播
  if (S.eof) {
    await window.hx.seek(0);
    S.eof = false;
    S.position = 0;
    render();
  }
  window.hx.toggle();
};
els.btnBack.onclick = () => window.hx.seekRel(-10);
els.btnFwd.onclick  = () => window.hx.seekRel(10);
els.btnPrev.onclick = () => toast('播放列表未启用');
els.btnNext.onclick = () => toast('播放列表未启用');
els.btnMute.onclick = () => window.hx.mute(!S.muted);
els.btnFull.onclick = () => window.hx.fullscreen();
els.btnShot.onclick = async () => {
  const p = await window.hx.screenshot();
  if (p) toast('截图已保存');
};
els.btnStats.onclick = () => {
  const open = els.panel.classList.toggle('open');
  if (open) { refreshStats(); statsTimer = setInterval(refreshStats, 1000); }
  else clearInterval(statsTimer);
};
els.panelClose.onclick = () => {
  els.panel.classList.remove('open');
  clearInterval(statsTimer);
};

els.btnSpeed.onclick = () => {
  const steps = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
  const i = steps.findIndex(v => v >= (S.speed || 1) - 0.01);
  const next = steps[(i + 1) % steps.length];
  window.hx.speed(next);
  toast('倍速 ' + next + '×');
};

els.vol.oninput = (e) => {
  const v = +e.target.value;
  window.hx.volume(v);
  if (v > 0 && S.muted) window.hx.mute(false);
};

// 进度条拖拽的唯一实现在 initProgressSeek()（实时 seek + rAF 合并）。

// ── 拖放（Electron 32+ 必须用 webUtils 取路径）─────────────────────────
let dragDepth = 0;
let dragEnteredAt = 0;

function filePathOf(f) {
  if (window.hx && window.hx.pathForFile) {
    try {
      const p = window.hx.pathForFile(f);
      if (p) return p;
    } catch {}
  }
  return f.path || '';
}

function collectDropFiles(e) {
  const dt = e.dataTransfer;
  if (!dt) return [];
  const out = [];
  if (dt.files && dt.files.length) {
    for (const f of dt.files) {
      const p = filePathOf(f);
      if (p) out.push(p);
    }
  }
  return out;
}

function showDropHint(count) {
  const dh = document.getElementById('dropHint');
  if (!dh) return;
  const inner = dh.querySelector('.dh-inner');
  if (inner) {
    inner.textContent = count > 1 ? `松开播放 ${count} 个文件` : '松开即可播放';
  }
  dh.classList.add('on');
}

function hideDropHint() {
  const dh = document.getElementById('dropHint');
  if (dh) dh.classList.remove('on');
}

window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  e.stopPropagation();
  dragDepth++;
  dragEnteredAt = Date.now();
  const types = e.dataTransfer?.types || [];
  if ([...types].includes('Files')) {
    const n = e.dataTransfer?.items?.length || 0;
    showDropHint(n);
  }
}, true);

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
}, true);

window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  e.stopPropagation();
  // 有些环境的 enter/leave 不成对，用深度 + 时间双保险
  if (--dragDepth <= 0) {
    dragDepth = 0;
    hideDropHint();
  }
}, true);

window.addEventListener('drop', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  dragDepth = 0;
  hideDropHint();

  const files = collectDropFiles(e);
  if (!files.length) {
    toast('没有识别到文件');
    return;
  }
  await handleDroppedFiles(files);
}, true);

async function handleDroppedFiles(files) {
  // 兜底：PL 尚未初始化
  if (!PL) {
    PL = window.Playlist ? new window.Playlist() : null;
    if (!PL) { toast('播放列表组件未加载'); return; }
  }

  // 目录展开：交给主进程递归收集媒体文件
  let list = files;
  if (window.hx && window.hx.expandPaths) {
    try {
      const r = await window.hx.expandPaths(files);
      if (r && r.files && r.files.length) {
        list = r.files;
        if (r.truncated) toast('文件过多，已截取前 500 个');
      }
    } catch {}
  }

  if (!list.length) {
    toast('没有找到可播放的媒体文件');
    return;
  }

  if (list.length === 1) {
    PL.setItems(list);
    PL.index = 0;
    renderPlaylist();
    await openFile(list[0]);
    return;
  }

  PL.setItems(list);
  PL.index = 0;
  renderPlaylist();
  await openFile(list[0]);
  togglePlaylistPanel(true);
  toast(`已加入 ${list.length} 个文件`);
}

// ── 快捷键表（同时用于帮助界面）─────────────────────────────────────────
const SHORTCUTS = [
  { g: '播放' },
  { k: '空格', d: '播放 / 暂停' },
  { k: '回车 / F', d: '全屏开关' },
  { k: 'S', d: '停止播放' },
  { k: 'Y', d: '可视效果' },
  { k: '← / →', d: '快退 / 快进' },
  { k: 'Shift + ← / →', d: '精确定位（1 秒）' },
  { k: 'Ctrl + ← / →', d: '后退 / 前进 10 秒' },
  { k: 'PageUp / PageDown', d: '上一个 / 下一个' },
  { k: 'Home / End', d: '跳到开头 / 结尾' },
  { k: '0 – 9', d: '跳到 0% – 90%' },
  { k: '↑ / ↓', d: '音量 ±5（最高 100%）' },
  { k: 'Ctrl + ↑ / ↓', d: '音量 ±5（最高 100%）' },
  { k: '鼠标滚轮', d: '音量增减' },
  { k: 'Ctrl + 滚轮', d: '快进 / 快退' },
  { k: 'Shift + 滚轮', d: '精确调音量 (±1)' },
  { k: 'M', d: '静音开关' },
  { k: '[ / ]', d: '减速 / 加速' },
  { k: 'Backspace', d: '恢复正常速度' },
  { k: '. / ,', d: '下一帧 / 上一帧' },

  { g: '画面与声音' },
  { k: 'F / 双击', d: '全屏开关' },
  { k: 'Esc', d: '退出全屏 / 关闭弹窗' },
  { k: 'A', d: '切换音轨' },
  { k: 'E', d: '音效 / 均衡器' },
  { k: 'V', d: '显示 / 隐藏字幕' },
  { k: 'B', d: '切换字幕轨' },

  { g: '截图与录制' },
  { k: 'Ctrl + S', d: '截图（存到输出目录）' },
  { k: 'Ctrl + Shift + S', d: '截图并选择保存位置' },
  { k: 'Ctrl + R', d: '开始 / 停止录制' },

  { g: '文件与工具' },
  { k: 'Ctrl + O', d: '打开文件' },
  { k: 'Ctrl + L', d: '打开网络地址' },
  { k: 'P', d: '播放列表' },
  { k: 'T', d: '智能字幕面板' },
  { k: 'I', d: '播放信息' },
  { k: '? / F1', d: '本页快捷键' },
];

function renderShortcuts() {
  if (!els.keysList) return;
  els.keysList.innerHTML = SHORTCUTS.map((s) =>
    s.g
      ? `<div class="kgroup">${s.g}</div>`
      : `<div class="krow"><span class="kd">${s.d}</span><span class="kk">${s.k}</span></div>`
  ).join('');
}

// ── 弹窗通用 ────────────────────────────────────────────────────────────
let modalReturnFocus = null;

function modalFocusable(el) {
  return [...el.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((n) => n.offsetParent !== null || n === document.activeElement);
}

function openModal(el) {
  if (!el) return;
  if (curModal && curModal !== el) curModal.classList.remove('open');
  // 保存触发焦点（关闭时归还），并把焦点移入弹窗首个可聚焦元素，让 aria-modal 名副其实
  if (!curModal) modalReturnFocus = document.activeElement;
  el.classList.add('open');
  document.body.classList.add('modal-open');
  curModal = el;
  // 弹窗打开时收起可能遮挡的浮动卡片/菜单
  if (typeof hideResumeCard === 'function') hideResumeCard();
  if (typeof closePlMenu === 'function') closePlMenu();
  if (typeof closeVizMenu === 'function') closeVizMenu();
  if (typeof closeVideoMenu === 'function') closeVideoMenu();
  if (typeof closeSortMenu === 'function') closeSortMenu();
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
  // 下一帧聚焦（给 .open 的显示生效时间）
  requestAnimationFrame(() => {
    if (curModal !== el) return;
    const f = modalFocusable(el);
    const target = f.find((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT') || f[0];
    if (target && target.focus) { try { target.focus(); } catch {} }
  });
}

function closeModal() {
  if (curModal) curModal.classList.remove('open');
  curModal = null;
  document.body.classList.remove('modal-open');
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
  // 焦点归还触发元素；归还前先确认元素还在且可见
  const back = modalReturnFocus;
  modalReturnFocus = null;
  if (back && document.contains(back) && back.offsetParent !== null && back.focus) {
    try { back.focus(); } catch {}
  }
}

// Tab 陷阱：弹窗打开时 Tab 只在弹窗内循环，不逃逸到被遮罩的播放器控件
document.addEventListener('keydown', (e) => {
  if (!curModal || e.key !== 'Tab') return;
  const f = modalFocusable(curModal);
  if (!f.length) return;
  const first = f[0];
  const last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault(); first.focus();
  }
}, true);

// ── 设置：文件关联 ──────────────────────────────────────────────────────
function updateAssocCounts() {
  if (!els.assocCats) return;
  els.assocCats.querySelectorAll('.assoc-cat').forEach((cat) => {
    const inputs = [...cat.querySelectorAll('input[data-ext]')];
    const on = inputs.filter((i) => i.checked).length;
    const count = cat.querySelector('.count');
    if (count) count.textContent = `${on}/${inputs.length}`;
    const btn = cat.querySelector('[data-cat-all]');
    if (btn) btn.textContent = on === inputs.length && inputs.length ? '全不选' : '全选';
  });
}

function renderAssocCatalog() {
  if (!els.assocCats || !assocData) return;
  els.assocCats.innerHTML = assocData.categories.map((cat) => `
    <section class="assoc-cat" data-cat="${cat.id}">
      <div class="assoc-cat-head">
        <span>${cat.label} <span class="count"></span></span>
        <button class="mini" type="button" data-cat-all="${cat.id}">全选</button>
      </div>
      <div class="assoc-grid">
        ${cat.items.map((it) => `
          <label class="assoc-chip${it.locked ? ' locked' : ''}" data-search="${it.ext}"
            title="${it.locked ? `Windows 当前默认：${it.userChoice}` : ''}">
            <input type="checkbox" data-ext="${it.ext}" ${(it.classesActive || it.active) ? 'checked' : ''}>
            <span>${it.ext.toUpperCase()}</span>${it.locked ? '<i class="assoc-lockdot"></i>' : ''}
          </label>`).join('')}
      </div>
    </section>`).join('');
  updateAssocCounts();
  const can = !!assocData.canApply;
  if (els.assocApply) els.assocApply.disabled = !can;
  if (els.assocClear) els.assocClear.disabled = !can;
  if (els.assocExe) {
    els.assocExe.textContent = can
      ? `关联程序：${assocData.exe}`
      : `开发模式预览：${assocData.exe}（安装版中才能写入系统关联）`;
  }
  const locked = assocData.lockedCount || 0;
  if (els.assocLock) els.assocLock.hidden = locked === 0;
  if (els.assocLockText && locked) {
    els.assocLockText.textContent = `Windows 当前仍用其他程序打开其中 ${locked} 个格式（系统 UserChoice 锁定）。勾选并应用后，点右侧按钮在系统「默认应用」里把幻响影音设为默认。`;
  }
}

async function loadAssocCatalog() {
  if (!els.assocCats) return;
  els.assocCats.innerHTML = '<div class="assoc-loading">正在读取系统文件关联…</div>';
  try {
    if (!window.hx || !window.hx.assocCatalog) throw new Error('当前版本不支持文件关联管理');
    assocData = await window.hx.assocCatalog();
    renderAssocCatalog();
  } catch (e) {
    els.assocCats.innerHTML = `<div class="assoc-loading">读取失败：${String(e.message || e)}</div>`;
  }
}

function setAssocSelection(checked, predicate) {
  if (!els.assocCats) return;
  els.assocCats.querySelectorAll('input[data-ext]').forEach((inp) => {
    if (!predicate || predicate(inp.dataset.ext)) inp.checked = checked;
  });
  updateAssocCounts();
}

function openSettings() {
  openModal(els.settingsWrap);
  if (assocData) renderAssocCatalog();
  else loadAssocCatalog();
}

if (els.btnSettings) els.btnSettings.onclick = openSettings;
if (els.settingsClose) els.settingsClose.onclick = closeModal;
if (els.settingsWrap) {
  els.settingsWrap.addEventListener('mousedown', (e) => {
    if (e.target === els.settingsWrap) closeModal();
  });
}
if (els.assocSearch) {
  els.assocSearch.addEventListener('input', () => {
    const q = els.assocSearch.value.trim().toLowerCase();
    els.assocCats.querySelectorAll('.assoc-chip').forEach((chip) => {
      chip.classList.toggle('hide', !!q && !chip.dataset.search.includes(q));
    });
    els.assocCats.querySelectorAll('.assoc-cat').forEach((cat) => {
      const any = [...cat.querySelectorAll('.assoc-chip')].some((c) => !c.classList.contains('hide'));
      cat.style.display = any ? '' : 'none';
    });
  });
}
if (els.assocCats) {
  els.assocCats.addEventListener('change', (e) => {
    if (e.target.matches('input[data-ext]')) updateAssocCounts();
  });
  els.assocCats.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat-all]');
    if (!b) return;
    const cat = b.getAttribute('data-cat-all');
    const inputs = [...els.assocCats.querySelectorAll(`[data-cat="${cat}"] input[data-ext]`)];
    const allOn = inputs.length > 0 && inputs.every((i) => i.checked);
    inputs.forEach((i) => { i.checked = !allOn; });
    updateAssocCounts();
  });
}
if (els.assocAll) els.assocAll.onclick = () => setAssocSelection(true);
if (els.assocNone) els.assocNone.onclick = () => setAssocSelection(false);
if (els.assocCommon) els.assocCommon.onclick = () => {
  if (!assocData) return;
  const common = new Set(assocData.common || []);
  els.assocCats.querySelectorAll('input[data-ext]').forEach((inp) => {
    inp.checked = common.has(inp.dataset.ext);
  });
  updateAssocCounts();
};
if (els.assocApply) els.assocApply.onclick = async () => {
  if (!assocData || !assocData.canApply) return;
  const exts = [...els.assocCats.querySelectorAll('input[data-ext]:checked')].map((i) => i.dataset.ext);
  const selected = new Set(exts);
  const needsConfirm = assocData.categories.some((c) =>
    c.items.some((it) => selected.has(it.ext) && (it.locked || !!it.userChoice)));
  elesApplyBusy(true);
  try {
    const r = await window.hx.assocApply(exts);
    if (r && r.ok) {
      toast(`已应用 ${r.selected} 个格式关联`);
      await loadAssocCatalog();
      if (needsConfirm) {
        toast('Windows 默认应用仍需确认，正在打开系统设置…');
        await window.hx.assocOpenSettings();
      }
    } else {
      toast((r && r.error) || '应用失败');
    }
  } catch (e) {
    toast('应用失败：' + (e.message || e));
  } finally {
    elesApplyBusy(false);
  }
};
if (els.assocClear) els.assocClear.onclick = async () => {
  if (!assocData || !assocData.canApply) return;
  if (!confirm('确定清除幻响影音在当前用户下的文件关联吗？\n不会影响其他播放器的关联。')) return;
  elesApplyBusy(true);
  try {
    const r = await window.hx.assocClear();
    if (r && r.ok) {
      toast('已清除本应用关联');
      await loadAssocCatalog();
    } else {
      toast((r && r.error) || '清除失败');
    }
  } catch (e) {
    toast('清除失败：' + (e.message || e));
  } finally {
    elesApplyBusy(false);
  }
};
if (els.assocOpenDefault) els.assocOpenDefault.onclick = async () => {
  try { await window.hx.assocOpenSettings(); toast('已打开 Windows 默认应用设置'); }
  catch (e) { toast('打开失败：' + (e.message || e)); }
};
if (els.assocFixDefault) els.assocFixDefault.onclick = async () => {
  try {
    await window.hx.assocOpenSettings();
    toast('已打开 Windows 默认应用，请把幻响影音设为默认');
  } catch (e) {
    toast('打开失败：' + (e.message || e));
  }
};
function elesApplyBusy(busy) {
  if (els.assocApply) els.assocApply.disabled = busy || !assocData || !assocData.canApply;
  if (els.assocClear) els.assocClear.disabled = busy || !assocData || !assocData.canApply;
  if (els.assocAll) els.assocAll.disabled = busy;
  if (els.assocNone) els.assocNone.disabled = busy;
  if (els.assocCommon) els.assocCommon.disabled = busy;
}

// ── 控制栏溢出：保持一行，放不下的功能收进“更多”菜单 ───────────────────
const OVERFLOW_PRIORITY = [
  'btnAbout', 'btnHelp', 'btnStats', 'btnPlaylist', 'btnAI',
  'btnRec', 'btnShot', 'btnViz', 'btnSpeed',
];

function controlsOverflow() {
  const row = document.querySelector('.btnrow');
  if (!row) return false;
  const rr = row.getBoundingClientRect();
  const left = row.querySelector('.left').getBoundingClientRect();
  const center = row.querySelector('.center').getBoundingClientRect();
  if (center.left < left.right + 1) return true;
  const rightBtns = [...row.querySelectorAll('.right .btn:not(.ov-hide)')];
  if (!rightBtns.length) return false;
  const first = rightBtns[0].getBoundingClientRect();
  const last = rightBtns[rightBtns.length - 1].getBoundingClientRect();
  return first.left < center.right - 1 || last.right > rr.right + 1;
}

function moreLabel(btn) {
  const raw = (btn.getAttribute('title') || btn.textContent || '').trim();
  return raw.replace(/\s*\([^)]*\)\s*$/, '').trim() || '功能';
}

function updateMoreMenu(hidden) {
  if (!els.moreMenu) return;
  els.moreMenu.innerHTML = hidden.map((id) => {
    const b = $(id);
    if (!b) return '';
    const svg = b.querySelector('svg')?.outerHTML || '';
    return `<button class="more-item" type="button" role="menuitem" data-target="${id}">${svg}<span>${moreLabel(b)}</span></button>`;
  }).join('');
}

function closeMoreMenu() {
  if (!els.moreMenu || !els.btnMore) return;
  els.moreMenu.classList.remove('open');
  els.btnMore.classList.remove('active');
}

function toggleMoreMenu(force) {
  if (!els.moreMenu || !els.btnMore) return;
  if (els.btnMore.classList.contains('ov-hide')) return;
  const open = force !== undefined ? force : !els.moreMenu.classList.contains('open');
  els.moreMenu.classList.toggle('open', open);
  els.btnMore.classList.toggle('active', open);
}

function layoutControls() {
  const row = document.querySelector('.btnrow');
  if (!row) return;
  for (const id of OVERFLOW_PRIORITY) {
    const b = $(id);
    if (b) b.classList.remove('ov-hide');
  }
  if (els.btnMore) els.btnMore.classList.add('ov-hide');
  const hidden = [];
  for (const id of OVERFLOW_PRIORITY) {
    if (!controlsOverflow()) break;
    const b = $(id);
    if (!b) continue;
    b.classList.add('ov-hide');
    hidden.push(id);
    if (els.btnMore) els.btnMore.classList.remove('ov-hide');
  }
  if (!hidden.length && els.btnMore) els.btnMore.classList.add('ov-hide');
  updateMoreMenu(hidden);
  if (!hidden.length) closeMoreMenu();
}

if (els.btnMore) {
  els.btnMore.onclick = (e) => { e.stopPropagation(); toggleMoreMenu(); };
}
if (els.moreMenu) {
  els.moreMenu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-target]');
    if (!item) return;
    const target = $(item.dataset.target);
    if (target) target.click();
    closeMoreMenu();
  });
}
document.addEventListener('mousedown', (e) => {
  if (!els.moreMenu || !els.moreMenu.classList.contains('open')) return;
  if (e.target.closest('#moreMenu') || e.target.closest('#btnMore')) return;
  closeMoreMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMoreMenu();
});
let controlsLayoutRaf = 0;
function scheduleControlsLayout() {
  if (controlsLayoutRaf) return;
  controlsLayoutRaf = requestAnimationFrame(() => {
    controlsLayoutRaf = 0;
    closeMoreMenu();
    layoutControls();
  });
}
window.addEventListener('resize', scheduleControlsLayout);
document.addEventListener('fullscreenchange', scheduleControlsLayout);
requestAnimationFrame(layoutControls);

// ── 录制 UI ─────────────────────────────────────────────────────────────
function fmtRec(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function renderRecording() {
  const on = !!S.recording;
  if (els.btnRec) els.btnRec.classList.toggle('recording', on);
  if (els.recBadge) els.recBadge.classList.toggle('on', on);
  if (els.recTime) els.recTime.textContent = fmtRec(S.recordingSeconds);
}

// ── 任务进度条 ──────────────────────────────────────────────────────────
let taskHideTimer = null;
// 任务栏取消按钮
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('taskCancel')?.addEventListener('click', async () => {
    await window.hx.subCancel().catch(() => {});
    hideTask(200);
    toast('已请求取消');
  });
});

function showTask(text, pct) {
  if (!els.taskBar) return;
  clearTimeout(taskHideTimer);
  els.taskBar.classList.add('on');
  els.taskTxt.textContent = text;
  els.taskPct.textContent = pct || '';
}
function hideTask(delay = 1400) {
  if (!els.taskBar) return;
  clearTimeout(taskHideTimer);
  taskHideTimer = setTimeout(() => {
    els.taskBar.classList.remove('on');
  }, delay);
}

function onTaskMsg(t) {
  if (!t) return;
  // 主进程用 kind 字段（旧代码里叫 task），两种都兼容
  const task = t.kind || t.task;
  if (task === 'translate') {
    if (t.phase === 'start') showTask('正在翻译字幕…', `0/${t.total}`);
    else if (t.phase === 'run') {
      const p = t.total ? Math.round((t.done / t.total) * 100) : 0;
      showTask('正在翻译字幕…', `${t.done}/${t.total}  ${p}%`);
    } else if (t.phase === 'done') {
      showTask('字幕翻译完成', `${t.total} 条`);
      hideTask(2000);
      toast(t.partial > 0 ? `双语字幕已生成（${t.partial} 批失败，已保留原文）` : '双语字幕已生成');
    } else if (t.phase === 'cancelled') {
      showTask('翻译已取消', '');
      hideTask(2500);
      toast('翻译已取消，已完成的进度已保存，可重新翻译续传');
    } else if (t.phase === 'error') {
      showTask('翻译失败', '');
      hideTask(2500);
      toast('翻译失败：' + t.error);
    }
  } else if (task === 'transcribe') {
    if (t.phase === 'start') showTask('准备语音识别…', t.segs > 1 ? `共 ${t.segs} 段` : '');
    else if (t.phase === 'extract') showTask(`抽取音频 ${t.seg}/${t.segs}`, '');
    else if (t.phase === 'upload') showTask(`上传识别 ${t.seg}/${t.segs}`, '');
    else if (t.phase === 'run') showTask(`识别中 ${t.seg}/${t.segs}`, `${t.lines} 行`);
    else if (t.phase === 'done') {
      showTask('字幕生成完成', `${t.lines} 行`);
      hideTask(2200);
      toast('识别字幕已生成');
    } else if (t.phase === 'cancelled') {
      showTask('识别已取消', '');
      hideTask(2500);
      toast('识别已取消');
    } else if (t.phase === 'error') {
      showTask('识别失败', '');
      hideTask(2600);
      toast('识别失败：' + t.error);
    }
  }
}

// ── 智能字幕面板 ────────────────────────────────────────────────────────
async function refreshSubLabel() {
  if (!els.subFile) return;
  if (currentSubFile) {
    els.subFile.textContent = currentSubFile.split(/[\\/]/).pop();
    els.subFile.title = currentSubFile;
    return;
  }
  els.subFile.textContent = S.file ? '未选择（可点「自动查找」）' : '请先打开媒体文件';
}

function fillApiForm() {
  if (!CFG) return;
  const a = CFG.ai || {};
  const set = (id, v) => { const el = $(id); if (el) el.value = v ?? ''; };
  set('cfgBaseURL', a.baseURL);
  // settings:get 只回传占位符 ***：已配置时显示掩码，未配置时留空；
  // 用户在保存时不改这个值就保留主进程原密钥，输入了新值才替换（saveApiForm 处理）
  const keyEl = $('cfgApiKey');
  if (keyEl) keyEl.value = a.apiKey === '***' ? '********' : (a.apiKey || '');
  set('cfgModel', a.model);
  set('cfgAsrModel', a.transcribeModel);
  set('cfgLang', a.targetLang);
  const cb = $('cfgBilingual');
  if (cb) cb.checked = !!a.bilingual;
}

async function loadSettings() {
  if (!window.hx || !window.hx.getSettings) return;
  try {
    const r = await window.hx.getSettings();
    CFG = r && r.settings ? r.settings : null;
  } catch { CFG = null; }
}

async function saveApiForm() {
  if (!window.hx || !window.hx.setSettings) { toast('预览模式无法保存'); return; }
  const keyVal = ($('cfgApiKey')?.value || '').trim();
  const patch = { ai: {
    baseURL: ($('cfgBaseURL')?.value || '').trim(),
    // 掩码占位（********）或空：不改主进程里已存的密钥，只发占位由主进程忽略；
    // 输入了非掩码的新值才替换；清空输入框 = 主动清除密钥
    apiKey: keyVal === '********' ? '***' : keyVal,
    model: ($('cfgModel')?.value || '').trim(),
    transcribeModel: ($('cfgAsrModel')?.value || '').trim(),
    targetLang: ($('cfgLang')?.value || '').trim() || '简体中文',
    bilingual: !!$('cfgBilingual')?.checked,
  } };
  const r = await window.hx.setSettings(patch);
  if (r && r.ok) { CFG = r.settings; toast('设置已保存'); }
  else toast('保存失败：' + (r?.error || '未知错误'));
}

// ── 字幕样式面板 ────────────────────────────────────────────────────────
let styleInited = false;

function initStylePanel() {
  if (styleInited) return;
  const ids = ['stFontSize', 'stColor', 'stBorderColor', 'stBorderSize', 'stMarginY', 'stBold'];
  if (!ids.every((id) => $(id))) return;
  styleInited = true;
  const sync = () => {
    const size = +$('stFontSize').value;
    const border = +$('stBorderSize').value;
    const margin = +$('stMarginY').value;
    $('stSizeVal').textContent = size;
    $('stBorderVal').textContent = border;
    $('stMarginVal').textContent = margin;

    // 实时预览
    const pv = $('spText');
    if (pv) {
      pv.style.fontSize = Math.round(size * 0.42) + 'px';
      pv.style.color = $('stColor').value;
      pv.style.fontWeight = $('stBold').checked ? '700' : '500';
      pv.style.webkitTextStroke = border > 0
        ? `${(border * 0.28).toFixed(1)}px ${$('stBorderColor').value}`
        : '0';
    }
  };

  ids.forEach((id) => {
    $(id).addEventListener('input', sync);
    $(id).addEventListener('change', sync);
  });

  if ($('btnApplyStyle')) {
    $('btnApplyStyle').onclick = async () => {
      const style = {
        fontSize: +$('stFontSize').value,
        color: $('stColor').value,
        borderColor: $('stBorderColor').value,
        borderSize: +$('stBorderSize').value,
        marginY: +$('stMarginY').value,
        bold: $('stBold').checked,
        assOverride: $('stAssOverride') ? $('stAssOverride').checked : false,
      };
      const r = await window.hx.subApplyStyle(style).catch(() => null);
      if (r && r.ok) toast(`样式已应用（${r.applied} 项）`);
      else toast('应用失败：' + (r && r.error ? r.error : '未知错误'));
    };
  }

  if ($('btnResetStyle')) {
    $('btnResetStyle').onclick = async () => {
      $('stFontSize').value = 55;
      $('stColor').value = '#ffffff';
      $('stBorderColor').value = '#000000';
      $('stBorderSize').value = 3;
      $('stMarginY').value = 24;
      $('stBold').checked = false;
      if ($('stAssOverride')) $('stAssOverride').checked = false;
      sync();
      const r = await window.hx.subApplyStyle({
        fontSize: 55, color: '#ffffff', borderColor: '#000000',
        borderSize: 3, marginY: 24, bold: false, assOverride: false,
      }).catch(() => null);
      toast(r && r.ok ? '已恢复默认样式' : '重置失败');
    };
  }

  sync();
}

async function fillStyleForm() {
  try {
    const r = await window.hx.subGetStyle().catch(() => null);
    const st = (r && r.style) || {};
    if ($('stFontSize') && Number.isFinite(st.fontSize)) $('stFontSize').value = st.fontSize;
    if ($('stColor') && st.color) $('stColor').value = st.color;
    if ($('stBorderColor') && st.borderColor) $('stBorderColor').value = st.borderColor;
    if ($('stBorderSize') && Number.isFinite(st.borderSize)) $('stBorderSize').value = st.borderSize;
    if ($('stMarginY') && Number.isFinite(st.marginY)) $('stMarginY').value = st.marginY;
    if ($('stBold')) $('stBold').checked = !!st.bold;
    if ($('stAssOverride')) $('stAssOverride').checked = !!st.assOverride;
    // 触发一次同步以更新预览
    const ev = new Event('input');
    $('stFontSize') && $('stFontSize').dispatchEvent(ev);
  } catch {}
}

function initAiPanel() {
  if (!els.btnAI) return;
  els.btnAI.onclick = () => {
    openModal(els.aiWrap);
    refreshSubLabel();
    fillApiForm();
    // 打开时刷新本地字幕列表（此时才知道当前文件）
    if (typeof renderSubLocal === 'function') renderSubLocal();
  };
  if (els.aiClose) els.aiClose.onclick = closeModal;
  if (els.aiWrap) {
    els.aiWrap.addEventListener('mousedown', (e) => { if (e.target === els.aiWrap) closeModal(); });
  }

  // 标签页
  document.querySelectorAll('#aiWrap .tab').forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll('#aiWrap .tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const name = tab.dataset.tab;
      $('pane-tools').hidden = name !== 'tools';
      const sp = $('pane-style'); if (sp) sp.hidden = name !== 'style';
      $('pane-api').hidden = name !== 'api';
      if (name === 'api') fillApiForm();
      if (name === 'style') fillStyleForm();
    };
  });

  initStylePanel();

  // 工具按钮
  $('btnSubAuto') && ($('btnSubAuto').onclick = async () => {
    const p = await window.hx.subAutoFind().catch(() => null);
    if (p) { currentSubFile = p; refreshSubLabel(); toast('已找到字幕'); }
    else toast('未找到同名字幕文件');
  });

  $('btnSubPick') && ($('btnSubPick').onclick = async () => {
    const p = await window.hx.subPick().catch(() => null);
    if (p) { currentSubFile = p; refreshSubLabel(); toast('已选择字幕'); }
  });

  $('btnSubLoad') && ($('btnSubLoad').onclick = async () => {
    if (!currentSubFile) { toast('请先选择字幕文件'); return; }
    const r = await window.hx.subtitle(currentSubFile).catch((e) => ({ error: e.message }));
    if (r && r.error) toast('字幕加载失败：' + r.error);
    else toast('字幕已加载');
  });

  $('btnTranslate') && ($('btnTranslate').onclick = async () => {
    if (!CFG || !CFG.ai || !CFG.ai.apiKey) {
      toast('请先在「接口设置」里填 API Key');
      document.querySelector('#aiWrap .tab[data-tab="api"]')?.click();
      return;
    }
    if (!currentSubFile) {
      const p = await window.hx.subAutoFind().catch(() => null);
      if (p) { currentSubFile = p; refreshSubLabel(); }
      else { toast('没有字幕可翻译，请先选择字幕文件'); return; }
    }
    closeModal();
    showTask('正在翻译字幕…', '');
    let r = null;
    try { r = await window.hx.subTranslate({ file: currentSubFile }); }
    catch (e) { r = { ok: false, error: e && e.message }; }
    if (!r || !r.ok) {
      hideTask(0);
      // 取消由进度通道的 cancelled 分支统一提示，这里不重复弹
      if (!r || !r.cancelled) toast('翻译失败：' + (r?.error || '未知错误'));
    }
  });

  renderSubLocal();

  $('btnTranscribe') && ($('btnTranscribe').onclick = async () => {
    if (!CFG || !CFG.ai || !CFG.ai.apiKey) {
      toast('请先在「接口设置」里填 API Key');
      document.querySelector('#aiWrap .tab[data-tab="api"]')?.click();
      return;
    }
    if (!S.file) { toast('请先打开一个视频或音频文件'); return; }
    closeModal();
    showTask('准备语音识别…', '');
    let r = null;
    try { r = await window.hx.subTranscribe({}); }
    catch (e) { r = { ok: false, error: e && e.message }; }
    if (!r || !r.ok) {
      hideTask(0);
      if (!r || !r.cancelled) toast('识别失败：' + (r?.error || '未知错误'));
    }
  });

  // 本地字幕列表
  // 本地字幕列表
  async function renderSubLocal() {
    const list = document.getElementById('subLocalList');
    const empty = document.getElementById('subLocalEmpty');
    if (!list) { console.warn('[subLocal] list element missing'); return; }
    list.innerHTML = '';
    let items = [];
    try {
      const r = await window.hx.subListLocal();
      items = (r && r.list) || [];
    } catch (e) {
      console.warn('[subLocal] ipc failed', e && e.message);
    }
    if (empty) empty.style.display = items.length ? 'none' : 'block';
    for (const it of items) {
      try {
      const el = document.createElement('div');
      el.className = 'av-item';
      // 高亮当前已加载的字幕
      if (currentSubFile && it.file === currentSubFile) el.classList.add('on');
      const kb = it.size >= 1024 ? (it.size / 1024).toFixed(1) + ' KB' : it.size + ' B';
      el.innerHTML = `
        <div class="av-ico">${String(it.ext || '?').toUpperCase()}</div>
        <div class="av-info">
          <div class="av-name"></div>
          <div class="av-meta">${kb} · ${String(it.ext || '').toUpperCase()}</div>
        </div>
        <button class="rec-del" title="删除">×</button>`;
      el.querySelector('.av-name').textContent = it.name;
      el.title = it.file;
      // 点击加载
      el.addEventListener('click', async (e) => {
        if (e.target.classList.contains('rec-del')) return;
        const r2 = await window.hx.subAdd({ path: it.file }).catch(() => null);
        if (r2 && r2.ok) {
          currentSubFile = it.file;
          refreshSubLabel();
          toast('已加载：' + it.name);
          renderSubLocal();     // 刷新高亮
        } else {
          toast('加载失败');
        }
      });
      // 删除
      el.querySelector('.rec-del')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('删除字幕文件？\n' + it.name)) return;
        const r3 = await window.hx.subDeleteLocal(it.file).catch(() => null);
        if (r3 && r3.ok) { toast('已删除'); renderSubLocal(); }
        else toast('删除失败：' + (r3 && r3.error ? r3.error : '未知错误'));
      });
      list.appendChild(el);
      } catch (e) {
        console.error('[subLocal] item failed:', it && it.name, e && e.message);
      }
    }
  }

  $('btnSubRefresh') && ($('btnSubRefresh').onclick = () => renderSubLocal());

  $('btnSaveCfg') && ($('btnSaveCfg').onclick = saveApiForm);
  $('btnResetCfg') && ($('btnResetCfg').onclick = async () => {
    if (!window.hx || !window.hx.setSettings) return;
    await window.hx.setSettings({ ai: {
      baseURL: 'https://api.openai.com/v1', apiKey: '',
      model: 'gpt-4o-mini', transcribeModel: 'whisper-1',
      targetLang: '简体中文', bilingual: true,
    } });
    await loadSettings();
    fillApiForm();
    toast('已恢复默认');
  });
}

function initHelp() {
  renderShortcuts();
  if (els.btnHelp) els.btnHelp.onclick = () => openModal(els.helpWrap);
  if (els.helpClose) els.helpClose.onclick = closeModal;
  if (els.helpWrap) {
    els.helpWrap.addEventListener('mousedown', (e) => { if (e.target === els.helpWrap) closeModal(); });
  }
}

// ── 键盘 ────────────────────────────────────────────────────────────────
const P = () => (CFG && CFG.player) || { seekStep: 5, seekStepFine: 1, volumeStep: 5,
                                          speedSteps: [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] };

function cycleSpeed(dir) {
  const steps = P().speedSteps || [1];
  const cur = S.speed || 1;
  let i = steps.findIndex((v) => Math.abs(v - cur) < 0.01);
  if (i < 0) i = steps.indexOf(1);
  const next = steps[Math.max(0, Math.min(steps.length - 1, i + dir))];
  window.hx.speed(next);
  toast('倍速 ' + next + '×');
}

window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  const tag = e.target && e.target.tagName;
  const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' ||
    !!(e.target && e.target.isContentEditable);

  // 输入框/下拉框里不拦截（但 Esc 放行）；弹窗内的 Esc 在输入框聚焦时也要能关弹窗，
  // 否则要按两次 Esc（第一次只 blur）
  if (isEditable) {
    if (k === 'escape') {
      if (curModal) { e.preventDefault(); closeModal(); }
      else if (e.target.blur) e.target.blur();
    }
    return;
  }

  // 按钮/链接获焦时把 Space/Enter 交回原生激活（否则 Tab 到按钮按空格会变成播放/暂停、按回车会进全屏）
  const onButton = tag === 'BUTTON' || tag === 'A' || !!(e.target && e.target.closest && e.target.closest('button, a'));
  if (onButton && (k === ' ' || k === 'enter' || k === 'space' || k === 'spacebar' || e.code === 'Space')) {
    return;
  }

  // 弹窗打开时只处理 Esc
  // 健壮性：如果 curModal 指向的元素已经不可见（DOM 被外部移除 class），自动重置
  if (curModal && !curModal.classList.contains('open')) curModal = null;
  if (curModal) {
    if (k === 'escape') { e.preventDefault(); closeModal(); }
    return;
  }

  // 非播放页禁用播放类快捷键（媒体库/追剧页按空格方向键不应在后台改播放状态）
  if (VIEW !== 'player') return;

  // 长按重复：切换型按键只响应首次按下，步进型（方向键/逐帧）放行重复
  const STEP_KEYS = ['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ',', '.', '[', ']'];
  if (e.repeat && !STEP_KEYS.includes(k)) return;

  const cfg = P();
  const step = cfg.seekStep ?? 5;
  const fine = cfg.seekStepFine ?? 1;
  const vstep = cfg.volumeStep ?? 5;

  // Ctrl 组合
  if (e.ctrlKey || e.metaKey) {
    switch (k) {
      case 'o': e.preventDefault(); openFile(); return;
      case 's':
        e.preventDefault();
        if (e.shiftKey) {
          window.hx.screenshotAsk().then((r) => { if (r && r.ok) toast('截图已保存'); });
        } else {
          window.hx.screenshot().then((r) => {
            if (r && r.ok) toast('截图已保存');
            else toast('截图失败');
          });
        }
        return;
      case 'r':
        e.preventDefault();
        if (e.shiftKey) {
          // Ctrl+Shift+R = 打开录制文件列表
          openRecPanel();
        } else {
          toggleRecord();
        }
        return;
      case 'l': e.preventDefault(); openUrl(); return;
      case 'arrowleft': e.preventDefault(); window.hx.seekRel(-step * 2); wake(); return;
      case 'arrowright': e.preventDefault(); window.hx.seekRel(step * 2); wake(); return;
      case 'arrowup': e.preventDefault(); window.hx.volume(Math.min(100, (S.volume || 0) + vstep)); return;
      case 'arrowdown': e.preventDefault(); window.hx.volume(Math.max(0, (S.volume || 0) - vstep)); return;
    }
    return;
  }

  // 空格：显式判断（兼容 key=' ' / key='Space' / code='Space'）
  if (k === ' ' || k === 'space' || k === 'spacebar' || e.code === 'Space') {
    e.preventDefault();
    (async () => {
      try {
        if (S.eof) {
          await window.hx.seek(0);
          S.eof = false;
          S.position = 0;
          render();
        }
        await window.hx.toggle();
      } catch {}
    })();
    wake();
    return;
  }

  switch (k) {
    case ' ': {
      // 空格 = 播放/暂停。EOF 状态下先 seek(0)，必须等它完成再 toggle，
      // 否则异步竞态会导致按空格没反应
      e.preventDefault();
      (async () => {
        try {
          if (S.eof) {
            await window.hx.seek(0);
            S.eof = false;
            S.position = 0;
            render();
          }
          await window.hx.toggle();
        } catch {}
      })();
      wake();
      break;
    }

    case 'enter':
      // 回车 = 全屏切换（用户要求：回车不管播放）
      e.preventDefault();
      window.hx.fullscreen();
      wake();
      break;

    case 'arrowleft':
      e.preventDefault();
      window.hx.seekRel(e.shiftKey ? -fine : -step); wake(); break;
    case 'arrowright':
      e.preventDefault();
      window.hx.seekRel(e.shiftKey ? fine : step); wake(); break;
    case 'arrowup':
      e.preventDefault(); window.hx.volume(Math.min(100, (S.volume || 0) + vstep)); break;
    case 'arrowdown':
      e.preventDefault(); window.hx.volume(Math.max(0, (S.volume || 0) - vstep)); break;

    case 'pageup':   e.preventDefault(); playPrev(); wake(); break;
    case 'pagedown': e.preventDefault(); playNext(); wake(); break;

    case 'home': e.preventDefault(); window.hx.seek(0); wake(); break;
    case 'end':  e.preventDefault(); if (S.duration) window.hx.seek(Math.max(0, S.duration - 0.5)); wake(); break;

    case 'm': window.hx.mute(!S.muted); toast(S.muted ? '取消静音' : '静音'); break;
    case 's': e.preventDefault(); stopPlayback(); wake(); break;
    case 'y': e.preventDefault(); showVizMenu(els.btnViz); wake(); break;
    case 'f': window.hx.fullscreen(); break;

    case '[': cycleSpeed(-1); break;
    case ']': cycleSpeed(1); break;
    case 'backspace': e.preventDefault(); window.hx.speed(1); toast('倍速 1.0×'); break;

    case ',': window.hx.framePrev(); break;
    case '.': window.hx.frameNext(); break;

    case 'a': window.hx.audioNext(); toast('已切换音轨'); break;
    case 'c': openAvPanel('color'); break;
    case 'e': openAvPanel('fx'); break;
    case 'v': window.hx.subToggle(); toast('字幕开关'); break;
    case 'b': window.hx.subNext(); toast('已切换字幕轨'); break;

    case 'i': els.btnStats.onclick(); break;
    case 't': els.btnAI.onclick(); break;
    case 'p': e.preventDefault(); togglePlaylistPanel(); break;
    case '?': case 'f1': e.preventDefault(); els.btnHelp.onclick(); break;

    case 'escape': {
      // 只退出全屏，绝不进入（之前 toggle 导致非全屏按 Esc 反而进全屏）
      if (document.body.classList.contains('is-fullscreen')) {
        if (window.hx.setFullscreen) window.hx.setFullscreen(false);
        else window.hx.fullscreen();
      }
      break;
    }

    default:
      // 数字键跳转百分比
      if (/^[0-9]$/.test(k)) {
        const pct = parseInt(k, 10) / 10;
        if (S.duration > 0) { window.hx.seek(S.duration * pct); toast(`跳到 ${pct * 100}%`); }
      }
      break;
  }
  wake();
});

// 打开网络地址
async function openUrl() {
  const url = prompt('输入网络地址（URL）：', '');
  if (!url || !url.trim()) return;
  await window.hx.open(url.trim());
  toast('正在打开网络地址…');
}

// 录制开关
async function toggleRecord() {
  if (!S.file) { toast('请先打开一个媒体文件'); return; }
  const r = await window.hx.recordToggle().catch(() => null);
  if (!r) { toast('录制操作失败'); return; }

  if (!r.ok) {
    toast(r.reason || '录制失败', 4000);
    return;
  }

  // 停止：返回里有 size
  if (typeof r.size === 'number') {
    const mb = (r.size / 1024 / 1024).toFixed(1);
    if (r.size > 0) toast(`录制已保存（${mb} MB）· Ctrl+Shift+R 查看`, 4000);
    else toast('录制文件为空，可能源文件已结束', 4000);
    S.recording = false;
    S.recordingSeconds = 0;
    if (typeof renderRecording === 'function') renderRecording();
    return;
  }

  // 开始：返回里有 file
  if (r.file) {
    const name = String(r.file).split(/[\\/]/).pop();
    toast('录制中：' + name);
    S.recording = true;
    S.recordingSeconds = 0;
    if (typeof renderRecording === 'function') renderRecording();
  } else {
    toast('录制操作完成');
  }
}

// 注意：全屏时 mpv 盖住画面，Electron 收不到 mousemove；
// 全屏的唤醒靠 mpv 上报的 mouse-pos（见 handleMpvMousePos）。
// 这里只在窗口模式下唤醒，避免全屏切换时的重排事件误唤醒。
window.addEventListener('mousemove', (e) => {
  wake();
});

// ── 窗口拖拽（顶栏拖 + 画面顶部边缘拖）──────────────────────────────────
// 画面被 mpv 子窗口覆盖，Chromium 收不到鼠标事件，
// 因此提供两种方式：
//   1) 顶栏（-webkit-app-region:drag，系统级，最顺滑）
//   2) 画面顶部 40px 热区（用 IPC 让主进程移动窗口）
let winDragging = false;
let winDragStart = null;

function initWindowDrag() {
  // 顶栏已经用 app-region:drag，这里只处理画面顶部热区
  const hot = document.getElementById('dragHotzone');
  if (!hot) return;

  hot.addEventListener('mousedown', async (e) => {
    if (e.button !== 0) return;
    // 已经最大化的窗口先还原，再开始拖
    winDragging = true;
    winDragStart = { x: e.screenX, y: e.screenY };
    hot.classList.add('dragging');
    await window.hx.dragStart({ sx: e.screenX, sy: e.screenY }).catch(() => null);
    e.preventDefault();
  });

  window.addEventListener('mousemove', async (e) => {
    if (!winDragging) return;
    await window.hx.dragMove({ sx: e.screenX, sy: e.screenY }).catch(() => null);
  });

  window.addEventListener('mouseup', async () => {
    if (!winDragging) return;
    winDragging = false;
    hot.classList.remove('dragging');
    await window.hx.dragEnd().catch(() => null);
  });
}


// ── 滚轮操作：音量 / 进度 ───────────────────────────────────────────────
// 默认：滚轮调音量；按住 Ctrl：滚轮快进/快退；按住 Shift：精确定位
let wheelAccum = 0;
let wheelTimer = null;
let wheelMode = '';       // 'vol' | 'seek'

function showWheelOsd(icon, text) {
  let osd = document.getElementById('wheelOsd');
  if (!osd) {
    osd = document.createElement('div');
    osd.id = 'wheelOsd';
    osd.className = 'wheel-osd';
    document.body.appendChild(osd);
  }
  osd.innerHTML = `<span class="wo-ico">${icon}</span><span class="wo-txt">${text}</span>`;
  osd.classList.add('on');
  clearTimeout(osd._t);
  osd._t = setTimeout(() => osd.classList.remove('on'), 900);
}

window.addEventListener('wheel', (e) => {
  // 弹窗/侧栏/资源页里不拦截
  if (curModal) return;
  if (VIEW !== 'player') return;
  if (!S.file) return;
  // 在可滚动容器里滚动时不拦截
  const t = e.target;
  if (t && t.closest && t.closest('.pl-list, .panel-body, #zhuijuView, .side-panel, #aiWrap, #helpWrap')) {
    return;
  }

  e.preventDefault();

  const dir = e.deltaY > 0 ? -1 : 1;   // 上滚 = 增

  // Ctrl + 滚轮 = 快进/快退
  if (e.ctrlKey) {
    wheelMode = 'seek';
    const cfg = P();
    const step = e.shiftKey ? (cfg.seekStepFine ?? 1) : (cfg.seekStep ?? 5);
    const delta = dir * step * 2;
    window.hx.seekRel(delta);
    const target = Math.max(0, Math.min(S.duration || 0, (S.position || 0) + delta));
    showWheelOsd('↔', `${delta > 0 ? '+' : ''}${delta}s  →  ${fmt(target)}`);
    return;
  }

  // 默认 = 调音量
  wheelMode = 'vol';
  const cfg = P();
  const step = e.shiftKey ? 1 : (cfg.volumeStep ?? 5);
  const next = Math.max(0, Math.min(100, (S.volume || 0) + dir * step));
  window.hx.volume(next);
  if (next > 0 && S.muted) window.hx.mute(false);
  showWheelOsd('♪', `音量 ${next}%`);
  wake();
}, { passive: false });

// 调整音量时的滑块同步由 render() 处理，这里只做兜底
window.addEventListener('resize', () => {
  const osd = document.getElementById('wheelOsd');
  if (osd) osd.classList.remove('on');
});


// ── 台标：若存在 logo.png / logo.svg 则优先使用，否则用 CSS 绘制的文字标 ──
function initBrand() {
  const candidates = ['logo.png', 'logo.svg', 'logo.webp'];
  let idx = 0;
  const tryNext = () => {
    if (idx >= candidates.length) return;           // 全部失败 → 保留 CSS 文字标
    const src = candidates[idx++];
    const probe = new Image();
    probe.onload = () => {
      ['brandImg', 'aboutImg'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) { el.src = src; el.hidden = false; }
      });
      ['brandMark', 'aboutMark'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.hidden = true;
      });
    };
    probe.onerror = tryNext;
    probe.src = src;
  };
  tryNext();
}

// ── 关于 ────────────────────────────────────────────────────────────────
function openAbout() {
  if (!els.aboutWrap) return;
  openModal(els.aboutWrap);
  refreshUpdater();
  // 异步补版本信息
  if (window.hx && window.hx.appInfo) {
    window.hx.appInfo().then((i) => {
      if (!i) return;
      const parts = [`v${i.version}`];
      if (i.mpv) parts.push(`mpv ${i.mpv.replace(/^mpv\s*/i, '')}`);
      if (i.electron) parts.push(`Electron ${i.electron}`);
      const el = document.getElementById('aboutVer');
      if (el) el.textContent = parts.join('  ·  ');
    }).catch(() => {});
  }
}

// ── 自动更新（关于窗口）────────────────────────────────────────────────
const updateEls = {
  status: $('updateStatus'),
  check: $('updateCheckBtn'),
  download: $('updateDownloadBtn'),
  install: $('updateInstallBtn'),
  bar: $('updateBar'),
  fill: $('updateBarFill'),
};
let updaterChecking = false;

function renderUpdater(st) {
  if (!st || !updateEls.status) return;
  updateEls.status.textContent = st.message || '自动更新';
  if (updateEls.bar) updateEls.bar.hidden = st.state !== 'downloading';
  if (updateEls.fill) updateEls.fill.style.width = `${Number(st.progress) || 0}%`;
  if (updateEls.check) {
    updateEls.check.hidden = st.state === 'downloading' || st.state === 'downloaded';
    updateEls.check.disabled = updaterChecking || st.state === 'checking';
    updateEls.check.textContent = (updaterChecking || st.state === 'checking') ? '检查中…' : '检查更新';
  }
  if (updateEls.download) updateEls.download.hidden = st.state !== 'available';
  if (updateEls.install) updateEls.install.hidden = st.state !== 'downloaded';
}

function refreshUpdater() {
  if (!window.hx || !window.hx.updaterStatus) return;
  window.hx.updaterStatus().then(renderUpdater).catch(() => {});
}

if (window.hx && window.hx.onUpdaterStatus) window.hx.onUpdaterStatus(renderUpdater);
// 启动时同步一次状态（关于窗口未打开时元素也在 DOM 里，打开即是最新文案）
refreshUpdater();

if (updateEls.check) updateEls.check.onclick = async () => {
  if (!window.hx || !window.hx.updaterCheck) return;
  updaterChecking = true;
  updateEls.check.disabled = true;
  updateEls.check.textContent = '检查中…';
  const r = await window.hx.updaterCheck().catch((e) => ({ ok: false, error: e.message }));
  updaterChecking = false;
  if (r && r.status) renderUpdater(r.status);
  if (r && !r.ok && r.error) toast('检查更新失败：' + r.error);
};

if (updateEls.download) updateEls.download.onclick = async () => {
  if (!window.hx || !window.hx.updaterDownload) return;
  updateEls.download.disabled = true;
  const r = await window.hx.updaterDownload().catch((e) => ({ ok: false, error: e.message }));
  updateEls.download.disabled = false;
  if (r && r.status) renderUpdater(r.status);
  if (r && !r.ok && r.error) toast('下载失败：' + r.error);
};

if (updateEls.install) updateEls.install.onclick = async () => {
  if (!window.hx || !window.hx.updaterInstall) return;
  const r = await window.hx.updaterInstall().catch((e) => ({ ok: false, error: e.message }));
  if (r && r.status) renderUpdater(r.status);
  if (r && !r.ok && r.error) toast(r.error);
};

if (els.btnAbout) els.btnAbout.onclick = openAbout;
if (els.aboutClose) els.aboutClose.onclick = closeModal;
if (els.aboutWrap) {
  els.aboutWrap.addEventListener('mousedown', (e) => {
    if (e.target === els.aboutWrap) closeModal();
  });
}

// 截图 / 录制按钮
if (els.btnShot) els.btnShot.onclick = () => {
  window.hx.screenshot().then((r) => {
    if (r && r.ok) toast('截图已保存');
    else toast('截图失败');
  }).catch(() => toast('截图失败'));
};
if (els.btnRec) els.btnRec.onclick = () => toggleRecord();

// 外链：交给主进程用系统浏览器打开（有域名白名单）
document.querySelectorAll('.link-btn').forEach((a) => {
  a.addEventListener('click', async (e) => {
    e.preventDefault();
    const url = a.dataset.url;
    if (!url) return;
    if (!window.hx || !window.hx.openExternal) {
      toast('预览模式无法打开链接');
      return;
    }
    const r = await window.hx.openExternal(url).catch(() => null);
    if (r && r.ok) toast('已在浏览器中打开');
    else toast('打开失败：' + (r?.reason || '未知原因'));
  });
});

// ── 可视效果菜单 ────────────────────────────────────────────────────────
let vizMenuEl = null;

function closeVizMenu() {
  if (vizMenuEl) { vizMenuEl.remove(); vizMenuEl = null; }
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

function vizPlayerCfg() {
  if (!CFG) CFG = {};
  if (!CFG.player) CFG.player = { vizMode: 'auto', vizStyle: 'aurora' };
  return CFG.player;
}

function showVizMenu(anchorEl) {
  if (vizMenuEl) { closeVizMenu(); return; }
  if (!window.Viz || !anchorEl) return;
  const p = vizPlayerCfg();
  const mode = window.Viz.getMode();
  const style = window.Viz.getStyle() || p.vizStyle || 'bars';

  const menu = document.createElement('div');
  menu.className = 'ctx-menu viz-menu';
  menu.innerHTML = `
    <div class="ctx-item" data-viz-mode="auto">自动（音频文件）<span class="vm-sub">${mode === 'auto' ? '✓' : ''}</span></div>
    <div class="ctx-item" data-viz-mode="off">关闭<span class="vm-sub">${mode === 'off' ? '✓' : ''}</span></div>
    <div class="ctx-sep"></div>
    ${window.Viz.STYLES.map((s) =>
      `<div class="ctx-item" data-viz-style="${s.key}">${s.label}<span class="vm-sub">${s.key === style ? '✓' : ''}</span></div>`
    ).join('')}
    ${style === 'milkdrop' ? `
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-viz-milk="next">下一个 Milkdrop 预设</div>
    <div class="ctx-item" data-viz-milk="random">随机 Milkdrop 预设</div>` : ''}
  `;
  document.body.appendChild(menu);
  vizMenuEl = menu;

  const r = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = Math.max(6, Math.min(r.left + r.width / 2 - mw / 2, window.innerWidth - mw - 6)) + 'px';
  menu.style.top = Math.max(6, r.top - mh - 8) + 'px';
  if (typeof refreshMpvZ === 'function') refreshMpvZ();

  menu.querySelectorAll('.ctx-item').forEach((item) => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const cfg = vizPlayerCfg();
      if (item.dataset.vizMilk) {
        const name = window.Viz.nextPreset(item.dataset.vizMilk === 'random');
        if (name) toast('Milkdrop：' + String(name).slice(0, 42));
        closeVizMenu();
        return;
      }
      if (item.dataset.vizMode) {
        cfg.vizMode = item.dataset.vizMode;
        window.Viz.setMode(cfg.vizMode);
        toast(cfg.vizMode === 'off' ? '可视效果已关闭' : '音频文件将显示可视效果');
      } else if (item.dataset.vizStyle) {
        cfg.vizStyle = item.dataset.vizStyle;
        cfg.vizMode = 'auto';
        window.Viz.setStyle(cfg.vizStyle);
        window.Viz.setMode('auto');
        toast('可视效果：' + window.Viz.labelOf(cfg.vizStyle));
      }
      closeVizMenu();
      render();
      try {
        await window.hx.setSettings({ player: { vizMode: cfg.vizMode, vizStyle: cfg.vizStyle } });
      } catch {}
    });
  });
}

window.addEventListener('mousedown', (e) => {
  if (!vizMenuEl) return;
  if (vizMenuEl.contains(e.target)) return;
  if (els.btnViz && els.btnViz.contains(e.target)) return;
  closeVizMenu();
}, true);
window.addEventListener('scroll', closeVizMenu, true);
window.addEventListener('resize', closeVizMenu);

// ── 播放列表 ────────────────────────────────────────────────────────────
let plDragFrom = -1;      // 拖拽起点索引
let plDragOver = -1;      // 拖拽悬停索引

function renderPlaylist() {
  const list = els.plList;
  if (!list) return;
  // 列表内容/顺序变化后旧索引作废：框选集合不失效会在随后按 Delete 时删错移位后的文件
  if (plSel && plSel.size) {
    plSel.clear();
    updatePlSelBar();
  }
  const n = PL ? PL.items.length : 0;
  if (els.plCount) els.plCount.textContent = String(n);

  if (!n) {
    list.innerHTML = '<div class="pl-empty">列表为空<br><span>把文件拖进来，或点右上角的 +</span></div>';
  } else {
    list.innerHTML = PL.items.map((it, i) => `
      <div class="pl-item${i === PL.index ? ' active' : ''}" data-i="${i}"
           draggable="true" title="${escapeHtml(it.path)}">
        <span class="pl-grip">⋮⋮</span>
        <span class="pl-idx">${i + 1}</span>
        <span class="pl-nm">${escapeHtml(it.title)}</span>
        <span class="pl-del" data-del="${i}" title="移除">×</span>
      </div>`).join('');

    bindPlaylistEvents(list);
  }

  // 循环 / 随机按钮文案
  if (els.plRepeat) {
    const m = PL ? PL.repeat : 'off';
    els.plRepeat.textContent = m === 'one' ? '单曲循环' : m === 'all' ? '列表循环' : '不循环';
  }
  if (els.plShuffle) {
    els.plShuffle.textContent = PL && PL.shuffle ? '随机播放' : '顺序播放';
  }
}

function bindPlaylistEvents(list) {
  const items = list.querySelectorAll('.pl-item');

  // 点击播放 / 删除
  items.forEach((el) => {
    el.addEventListener('click', async (e) => {
      if (e.target.dataset.del !== undefined) return;
      const i = +el.dataset.i;

      // Ctrl/Cmd 点选多选；Shift 连选
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (plSel.has(i)) plSel.delete(i); else plSel.add(i);
        el.classList.toggle('sel', plSel.has(i));
        if (typeof updatePlSelBar === 'function') updatePlSelBar();
        return;
      }
      if (e.shiftKey && plSel.size > 0) {
        e.preventDefault();
        const arr = [...plSel];
        const anchor = Math.min(...arr);
        const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)];
        for (let k = a; k <= b; k++) plSel.add(k);
        document.querySelectorAll('#plList .pl-item').forEach((x) => {
          x.classList.toggle('sel', plSel.has(+x.dataset.i));
        });
        if (typeof updatePlSelBar === 'function') updatePlSelBar();
        return;
      }

      // 普通点击：清空多选后播放
      if (plSel.size > 0) {
        if (typeof clearPlSelection === 'function') clearPlSelection();
        document.querySelectorAll('#plList .pl-item.sel').forEach((x) => x.classList.remove('sel'));
      }
      if (i === PL.index) return;
      const it = PL.select(i);
      if (it) await openFile(it.path);
      renderPlaylist();
    });

    // 右键菜单
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showPlMenu(e.clientX, e.clientY, +el.dataset.i);
    });

    // 拖拽源
    el.addEventListener('dragstart', (e) => {
      plDragFrom = +el.dataset.i;
      el.classList.add('dragging');
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(plDragFrom));
      } catch {}
    });
    el.addEventListener('dragend', () => {
      plDragFrom = -1;
      plDragOver = -1;
      list.querySelectorAll('.pl-item').forEach((x) => {
        x.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom');
      });
    });

    // 拖拽经过：判断落在上半还是下半
    el.addEventListener('dragover', (e) => {
      if (plDragFrom < 0) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const r = el.getBoundingClientRect();
      const upper = e.clientY < r.top + r.height / 2;
      el.classList.toggle('drag-over-top', upper);
      el.classList.toggle('drag-over-bottom', !upper);
      plDragOver = +el.dataset.i;
    });
    el.addEventListener('dragleave', () => {
      el.classList.remove('drag-over-top', 'drag-over-bottom');
    });

    el.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (plDragFrom < 0) return;
      const target = +el.dataset.i;
      const r = el.getBoundingClientRect();
      const upper = e.clientY < r.top + r.height / 2;
      let to = target;
      if (!upper && plDragFrom < target) to = target;
      if (!upper && plDragFrom > target) to = target;
      if (upper && plDragFrom < target) to = target - 1;
      if (upper && plDragFrom > target) to = target;
      if (plDragFrom !== to && PL.move(plDragFrom, to)) {
        renderPlaylist();
        savePlaylistSoon();
      }
      plDragFrom = -1;
      list.querySelectorAll('.pl-item').forEach((x) => {
        x.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom');
      });
    });
  });

  // 删除按钮
  list.querySelectorAll('.pl-del').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      PL.remove(+el.dataset.del);
      renderPlaylist();
      savePlaylistSoon();
    });
  });
}

// ── 播放列表右键菜单 ────────────────────────────────────────────────────
let plMenuEl = null;

function closePlMenu() {
  if (plMenuEl) {
    plMenuEl.remove();
    plMenuEl = null;
  }
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

function showPlMenu(x, y, index) {
  closePlMenu();
  if (!PL || !PL.items || index < 0 || index >= PL.items.length) return;
  const it = PL.items[index];

  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.innerHTML = `
    <div class="ctx-item" data-act="play">播放</div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="up"${index === 0 ? ' data-dis="1"' : ''}>上移</div>
    <div class="ctx-item" data-act="down"${index === PL.items.length - 1 ? ' data-dis="1"' : ''}>下移</div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="locate">打开文件位置</div>
    <div class="ctx-item" data-act="copy">复制路径</div>
    <div class="ctx-item" data-act="copyName">复制文件名</div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="remove">从列表移除</div>
    <div class="ctx-item danger" data-act="removeFile">移除并删除文件</div>
  `;
  document.body.appendChild(menu);
  plMenuEl = menu;
  if (typeof refreshMpvZ === 'function') refreshMpvZ();

  // 定位（防止超出视口）
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  menu.style.left = Math.min(x, vw - mw - 8) + 'px';
  menu.style.top = Math.min(y, vh - mh - 8) + 'px';

  menu.querySelectorAll('.ctx-item').forEach((el) => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (el.dataset.dis) return;
      const act = el.dataset.act;
      closePlMenu();

      switch (act) {
        case 'play': {
          const sel = PL.select(index);
          if (sel) { await openFile(sel.path); renderPlaylist(); }
          break;
        }
        case 'up':
          if (PL.moveUp(index)) { renderPlaylist(); savePlaylistSoon(); }
          break;
        case 'down':
          if (PL.moveDown(index)) { renderPlaylist(); savePlaylistSoon(); }
          break;
        case 'locate':
          if (window.hx && window.hx.showInFolder) {
            const r = await window.hx.showInFolder(it.path).catch(() => null);
            if (r && r.ok) toast('已在资源管理器中显示');
            else toast('无法打开文件位置');
          }
          break;
        case 'copy':
          if (window.hx && window.hx.copyText) {
            await window.hx.copyText(it.path);
            toast('路径已复制');
          }
          break;
        case 'copyName':
          if (window.hx && window.hx.copyText) {
            await window.hx.copyText(it.title);
            toast('文件名已复制');
          }
          break;
        case 'remove':
          PL.remove(index);
          renderPlaylist();
          savePlaylistSoon();
          toast('已从列表移除');
          break;
        case 'removeFile': {
          const yes = confirm(`确定要永久删除这个文件吗？\n\n${it.title}\n\n此操作不可撤销！`);
          if (!yes) break;
          if (window.hx && window.hx.trashFile) {
            const r = await window.hx.trashFile(it.path).catch(() => null);
            if (r && r.ok) {
              PL.remove(index);
              renderPlaylist();
              savePlaylistSoon();
              toast('文件已移入回收站');
            } else {
              toast('删除失败：' + (r && r.reason ? r.reason : '未知错误'));
            }
          }
          break;
        }
      }
    });
  });
}

// 点击别处关闭菜单
window.addEventListener('mousedown', (e) => {
  if (plMenuEl && !plMenuEl.contains(e.target)) closePlMenu();
}, true);
window.addEventListener('scroll', closePlMenu, true);
window.addEventListener('resize', closePlMenu);

// 播放列表持久化状态：加载失败时置为 false，禁止用空列表覆盖磁盘上的好数据
let plLoadOk = true;
let plDirty = false;

// 播放列表保存节流
let plSaveTimer = null;
function savePlaylistSoon() {
  plDirty = true;
  if (plSaveTimer) return;
  plSaveTimer = setTimeout(flushPlaylistSave, 600);
}

async function flushPlaylistSave() {
  plSaveTimer = null;
  if (!plLoadOk || !plDirty) return;
  plDirty = false;
  try {
    if (PL && window.hx && window.hx.saveState) {
      const r = await window.hx.saveState({ playlist: PL.toJSON() });
      if (r && r.ok === false) {
        console.error('[playlist] save failed', r.error || r);
        toast('播放列表保存失败，下次启动可能恢复旧列表');
        plDirty = true;   // 下个周期重试，不假装已保存
      }
    }
  } catch (e) {
    console.error('[playlist] save failed', e);
    plDirty = true;
  }
}

// ── 播放列表框选多选 ────────────────────────────────────────────────────
// 用户要求：按住鼠标拖拽框选多个项目
let plSel = new Set();        // 选中的索引集合
let marquee = null;           // 框选元素
let marqueeStart = null;      // 起点坐标
let marqueeActive = false;

function clearPlSelection() {
  plSel.clear();
  document.querySelectorAll('#plList .pl-item.sel').forEach((el) => el.classList.remove('sel'));
  updatePlSelBar();
}

function updatePlSelBar() {
  const bar = document.getElementById('plSelBar');
  if (!bar) return;
  const n = plSel.size;
  bar.classList.toggle('on', n > 0);
  const cnt = bar.querySelector('.psb-count');
  if (cnt) cnt.textContent = `已选 ${n} 项`;
}

function initPlMarquee() {
  const list = els.plList;
  if (!list || list._marqueeBound) return;
  list._marqueeBound = true;

  list.addEventListener('mousedown', (e) => {
    // 只在空白区域或按住 Ctrl/Shift 时启动框选
    if (e.button !== 0) return;
    const item = e.target.closest('.pl-item');
    if (item && !e.ctrlKey && !e.shiftKey) {
      // 点击单项：清空其他选择
      clearPlSelection();
      return;
    }
    if (e.target.closest('.pl-del')) return;

    e.preventDefault();
    marqueeActive = true;
    const r = list.getBoundingClientRect();
    marqueeStart = { x: e.clientX - r.left + list.scrollLeft, y: e.clientY - r.top + list.scrollTop };

    if (!marquee) {
      marquee = document.createElement('div');
      marquee.className = 'pl-marquee';
      list.appendChild(marquee);
    }
    marquee.style.display = 'block';
    marquee.style.left = marqueeStart.x + 'px';
    marquee.style.top = marqueeStart.y + 'px';
    marquee.style.width = '0px';
    marquee.style.height = '0px';

    if (!e.ctrlKey && !e.shiftKey) clearPlSelection();
  });

  list.addEventListener('mousemove', (e) => {
    if (!marqueeActive || !marqueeStart || !marquee) return;
    const r = list.getBoundingClientRect();
    const cx = e.clientX - r.left + list.scrollLeft;
    const cy = e.clientY - r.top + list.scrollTop;

    const x1 = Math.min(marqueeStart.x, cx);
    const y1 = Math.min(marqueeStart.y, cy);
    const w = Math.abs(cx - marqueeStart.x);
    const h = Math.abs(cy - marqueeStart.y);

    marquee.style.left = x1 + 'px';
    marquee.style.top = y1 + 'px';
    marquee.style.width = w + 'px';
    marquee.style.height = h + 'px';

    // 命中检测
    const boxTop = y1, boxBottom = y1 + h;
    list.querySelectorAll('.pl-item').forEach((el) => {
      const ir = el.getBoundingClientRect();
      const it = ir.top - r.top + list.scrollTop;
      const ib = ir.bottom - r.top + list.scrollTop;
      const hit = !(ib < boxTop || it > boxBottom);
      const idx = +el.dataset.i;
      if (hit) {
        plSel.add(idx);
        el.classList.add('sel');
      } else {
        plSel.delete(idx);
        el.classList.remove('sel');
      }
    });
    updatePlSelBar();
  });

  window.addEventListener('mouseup', () => {
    if (!marqueeActive) return;
    marqueeActive = false;
    marqueeStart = null;
    if (marquee) marquee.style.display = 'none';
    updatePlSelBar();
  });

  // Ctrl+点击 追加选择
  list.addEventListener('click', (e) => {
    const item = e.target.closest('.pl-item');
    if (!item) return;
    if (e.ctrlKey || e.shiftKey) {
      e.stopPropagation();
      const idx = +item.dataset.i;
      if (plSel.has(idx)) {
        plSel.delete(idx);
        item.classList.remove('sel');
      } else {
        plSel.add(idx);
        item.classList.add('sel');
      }
      updatePlSelBar();
    }
  }, true);

  // 删除选中 / 全选 快捷键
  window.addEventListener('keydown', (e) => {
    if (VIEW !== 'player') return;
    if (!els.plSide || !els.plSide.classList.contains('open')) return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!PL) return;
      clearPlSelection();
      PL.items.forEach((_, i) => plSel.add(i));
      document.querySelectorAll('#plList .pl-item').forEach((el) => el.classList.add('sel'));
      updatePlSelBar();
      toast(`已全选 ${plSel.size} 项`);
    }
    if (e.key === 'Delete' && plSel.size > 0) {
      e.preventDefault();
      const idxs = [...plSel].sort((a, b) => b - a);
      idxs.forEach((i) => PL.remove(i));
      clearPlSelection();
      renderPlaylist();
      savePlaylistSoon();
      toast(`已移除 ${idxs.length} 项`);
    }
  });
}

function removeSelectedPlItems() {
  if (!plSel.size) return;
  const idxs = [...plSel].sort((a, b) => b - a);
  idxs.forEach((i) => PL.remove(i));
  clearPlSelection();
  renderPlaylist();
  savePlaylistSoon();
  toast(`已移除 ${idxs.length} 项`);
}


// 播放列表排序
let plSortMenu = null;

function closeSortMenu() {
  if (plSortMenu) { plSortMenu.remove(); plSortMenu = null; }
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

async function showSortMenu(anchorEl) {
  closeSortMenu();
  if (!PL || !PL.items.length) { toast('播放列表为空'); return; }

  const menu = document.createElement('div');
  menu.className = 'ctx-menu sort-menu';
  menu.innerHTML = `
    <div class="ctx-item" data-by="name" data-dir="asc">按名称 ↑</div>
    <div class="ctx-item" data-by="name" data-dir="desc">按名称 ↓</div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-by="mtime" data-dir="desc">按修改时间（新→旧）</div>
    <div class="ctx-item" data-by="mtime" data-dir="asc">按修改时间（旧→新）</div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-by="size" data-dir="desc">按大小（大→小）</div>
    <div class="ctx-item" data-by="size" data-dir="asc">按大小（小→大）</div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="reverse">反转当前顺序</div>
    <div class="ctx-item" data-act="top">把当前项提到最前</div>
  `;
  document.body.appendChild(menu);
  plSortMenu = menu;
  if (typeof refreshMpvZ === 'function') refreshMpvZ();

  // 定位在按钮上方
  const r = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const left = Math.max(6, Math.min(r.left, window.innerWidth - mw - 6));
  const top = Math.max(6, r.top - mh - 6);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';

  menu.querySelectorAll('.ctx-item').forEach((item) => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const by = item.dataset.by;
      const dir = item.dataset.dir;
      const act = item.dataset.act;
      closeSortMenu();

      if (act === 'reverse') {
        PL.items.reverse();
        // 反转后重新定位当前项
        PL.index = PL.items.length - 1 - PL.index;
        PL._reshuffle();
        renderPlaylist();
        savePlaylistSoon();
        toast('已反转顺序');
        return;
      }

      if (act === 'top') {
        if (PL.moveCurrentToTop()) {
          renderPlaylist();
          savePlaylistSoon();
          toast('已把当前项提到最前');
        } else {
          toast('当前项已在最前');
        }
        return;
      }

      if (!by) return;

      // 读取文件元数据（仅 mtime/size 需要）
      let meta = {};
      if (by === 'mtime' || by === 'size') {
        if (window.hx && window.hx.statMany) {
          try {
            meta = await window.hx.statMany(PL.items.map((x) => x.path)) || {};
          } catch {}
        }
      }

      PL.sortBy(by, dir, meta);
      renderPlaylist();
      savePlaylistSoon();

      const label = { name: '名称', mtime: '修改时间', size: '大小' }[by] || by;
      toast(`已按${label}排序（${dir === 'asc' ? '升序' : '降序'}）`);
    });
  });
}

// 点击别处关闭排序菜单
window.addEventListener('mousedown', (e) => {
  if (plSortMenu && !plSortMenu.contains(e.target)) closeSortMenu();
}, true);



async function playNext(auto = false) {
  if (!PL || !PL.items.length) { toast('播放列表为空'); return; }
  const nxt = PL.next();
  if (!nxt) {
    if (auto) toast('播放列表结束');
    else toast('已经是最后一个');
    return;
  }
  await openFile(nxt.path);
  renderPlaylist();
}

async function playPrev() {
  if (!PL || !PL.items.length) { toast('播放列表为空'); return; }
  const prv = PL.prev();
  if (!prv) { toast('已经是第一个'); return; }
  await openFile(prv.path);
  renderPlaylist();
}

function togglePlaylistPanel(force) {
  const el = els.plSide;
  if (!el) return;
  const on = force !== undefined ? force : !el.classList.contains('open');
  el.classList.toggle('open', on);
  if (on) renderPlaylist();
  // 侧栏开合会改变视频可用宽度 → 让 mpv 重新对位
  if (typeof reportVideoRectSoon === 'function') reportVideoRectSoon(80);
  // canvas 也要按新宽度重新摆放，否则视频会停在旧位置只露一条边
  if (typeof window.__fitCanvas === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(() => window.__fitCanvas()));
  }
}

// ── 视图切换（播放 / 媒体库 / 追剧资源）────────────────────────────────
function switchView(v) {
  VIEW = v;
  document.querySelectorAll('#nav .navbtn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === v);
  });

  // 内嵌浏览器是全屏浮层，不关掉会盖住新视图（切到媒体库/播放都看不见）
  // 注意：要判断 DOM 上的实际状态，不能依赖 zjBrowserOpen 变量
  // （它是模块内 let，外部赋值改不到）
  if (typeof closeZjBrowser === 'function') {
    const zjb = document.getElementById('zjBrowser');
    if (zjb && zjb.classList.contains('open')) closeZjBrowser();
  }

  const zv = document.getElementById('zhuijuView');
  const lv = document.getElementById('libraryView');
  const stage = document.getElementById('stage');
  const controls = document.getElementById('controls');
  const recBadge = document.getElementById('recBadge');
  const plSide = document.getElementById('plSide');
  const isPlayer = v === 'player';
  const isZ = v === 'zhuiju';
  const isLib = v === 'library';

  if (zv) zv.classList.toggle('open', isZ);
  if (lv) lv.classList.toggle('open', isLib);
  if (stage) stage.style.visibility = isPlayer ? '' : 'hidden';

  // 非播放页：完全隐藏播放控制栏
  if (controls) {
    controls.classList.toggle('dim', !isPlayer);
    controls.classList.toggle('view-hidden', !isPlayer);
  }
  if (recBadge) recBadge.classList.toggle('suppressed', !isPlayer);
  if (plSide && !isPlayer) plSide.classList.remove('open');

  // 内容区铺满
  if (zv) zv.classList.toggle('full', isZ);
  if (lv) lv.classList.toggle('full', isLib);

  if (els.topbar) els.topbar.classList.remove('hidden');
  if (els.controls && isPlayer) els.controls.classList.remove('hidden');
  document.body.classList.remove('immersive');
  clearTimeout(hideTimer);

  if (isZ && window.initZhuiju) {
    window.initZhuiju().catch((e) => console.error(e));
  }
  if (isLib && window.initLibrary) {
    window.initLibrary().catch((e) => console.error(e));
  }

  // 视图切换改变了可用区域 → 重新对位
  if (typeof reportVideoRectSoon === 'function') reportVideoRectSoon(80);
  // 非播放视图时让 mpv 沉底（否则原生子窗口会盖住整个页面）
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
  // 切视图后 stage 尺寸变了，canvas 必须按新尺寸重新摆放
  if (typeof window.__fitCanvas === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(() => window.__fitCanvas()));
  }
}


// ── 启动 ────────────────────────────────────────────────────────────────
async function bootAfterEngine() {
  // 播放列表持久化
  if (window.hx && window.hx.loadState) {
    try {
      const st = await window.hx.loadState();
      PL = window.Playlist ? window.Playlist.fromJSON(st && st.playlist) : null;
    } catch (e) {
      // 加载失败不能静默置空：随后定时保存会把空列表覆盖磁盘上的好列表。
      // plLoadOk=false 时禁止一切落盘，直到用户明确产生新的增删操作。
      console.error('[playlist] load failed, saving disabled:', e);
      toast('播放列表读取失败，已临时以空列表启动（本次不会覆盖已保存的列表）');
      plLoadOk = false;
      PL = window.Playlist ? new window.Playlist() : null;
    }
  } else {
    PL = window.Playlist ? new window.Playlist() : null;
  }
  if (!PL && window.Playlist) PL = new window.Playlist();
  window.__pl = PL;
  renderPlaylist();

  // 引擎状态订阅
  window.hx.onState((s) => { S = { ...S, ...s }; render(); onPlayState(); });

  // 恢复位置提示（卡片式，带选择）
  if (window.hx && window.hx.onResumed) {
    window.hx.onResumed((info) => showResumeCard(info));
  }

  // 关闭时保存播放列表（flush 仍在途的节流；加载失败时不覆盖磁盘）
  window.addEventListener('beforeunload', () => {
    try {
      if (plLoadOk && plDirty && PL && window.hx && window.hx.saveState) {
        window.hx.saveState({ playlist: PL.toJSON() }).catch(() => {});
      }
    } catch {}
  });

  // 定时保存（每 15 秒，仅脏时写）
  setInterval(() => { flushPlaylistSave(); }, 15000);

  // 导航
  document.querySelectorAll('#nav .navbtn').forEach((b) => {
    b.onclick = () => switchView(b.dataset.view);
  });

  // 播放列表按钮
  if (els.btnPlaylist) els.btnPlaylist.onclick = () => togglePlaylistPanel();
  if (els.plClose) els.plClose.onclick = () => togglePlaylistPanel(false);
  if (els.plAdd) els.plAdd.onclick = async () => {
    const r = await window.hx.open().catch(() => null);
    if (r) {
      PL.add(r.file);
      if (r.extra && r.extra.length) PL.addMany(r.extra);
      renderPlaylist();
      savePlaylistSoon();
      plLoadOk = true;   // 用户已明确产生操作，恢复落盘
      if (!S.file) await openFile(r.file);
    }
  };
  if (els.plClear) els.plClear.onclick = () => {
    PL.clear();
    renderPlaylist();
    savePlaylistSoon();
    plLoadOk = true;
    toast('播放列表已清空');
  };
  if (els.plRepeat) els.plRepeat.onclick = () => {
    PL.repeat = PL.repeat === 'off' ? 'all' : PL.repeat === 'all' ? 'one' : 'off';
    renderPlaylist();
    savePlaylistSoon();
    toast('循环模式：' + (PL.repeat === 'off' ? '不循环' : PL.repeat === 'all' ? '列表循环' : '单曲循环'));
  };
  if (els.plShuffle) els.plShuffle.onclick = () => {
    PL.shuffle = !PL.shuffle;
    PL._reshuffle();
    renderPlaylist();
    savePlaylistSoon();
    toast('随机播放：' + (PL.shuffle ? '开' : '关'));
  };
  if (els.plSort) els.plSort.onclick = () => showSortMenu(els.plSort);

  // 多选操作栏
  initPlMarquee();
  const selDel = document.getElementById('plSelDel');
  const selCancel = document.getElementById('plSelCancel');
  if (selDel) selDel.onclick = () => removeSelectedPlItems();
  if (selCancel) selCancel.onclick = () => { clearPlSelection(); toast('已取消选择'); };

  // 上一个 / 下一个按钮
  if (els.btnPrev) els.btnPrev.onclick = () => playPrev();
  if (els.btnNext) els.btnNext.onclick = () => playNext();

  render();
}

// 播放状态变化时的附加处理（自动下一集 / 记忆位置）
let lastEof = false;
function onPlayState() {
  // 自动下一曲 / 单曲循环
  const canAdvance = !!(PL && PL.items.length > 0 &&
    (PL.items.length > 1 || PL.repeat !== 'off'));
  if (S.eof && !lastEof) {
    lastEof = true;
    if (canAdvance) playNext(true);
    else toast('播放结束');
    return;
  }
  if (!S.eof) lastEof = false;

  // 更新列表中当前项的时长
  if (PL && PL.index >= 0 && S.duration > 0) {
    const cur = PL.items[PL.index];
    if (cur && Math.abs((cur.duration || 0) - S.duration) > 1) {
      PL.setDuration(PL.index, S.duration);
    }
  }
}

// ── 错误提示条 ──────────────────────────────────────────────────────────
const ERROR_TITLES = {
  file_missing: '文件找不到',
  is_directory: '这是个文件夹',
  empty_file: '文件是空的',
  engine_down: '播放内核未启动',
  load_failed: '加载失败',
  decode_failed: '无法解码',
  engine_crash: '播放内核崩溃',
  network_error: '网络错误',
  unknown: '出错了',
};

let lastError = null;

function showError(err) {
  const bar = document.getElementById('errorBar');
  if (!bar || !err) return;
  lastError = err;

  const title = ERROR_TITLES[err.code] || ERROR_TITLES.unknown;
  const t = document.getElementById('ebTitle');
  const m = document.getElementById('ebMsg');
  if (t) t.textContent = title;

  if (m) {
    let msg = err.message || '';
    // 长日志折叠：只显示前 2 行
    const lines = msg.split('\n').filter(Boolean);
    if (lines.length > 2) msg = lines.slice(0, 2).join('\n') + ' …';
    m.textContent = msg;
    m.title = err.message || '';
  }

  bar.classList.add('on');
  if (typeof refreshMpvZ === 'function') refreshMpvZ();

  // 网络/解码类错误附带文件名
  if (err.title && m && !m.textContent.includes(err.title)) {
    m.textContent = `${err.title}  —  ${m.textContent}`;
  }

  // 8 秒后自动消失（崩溃类不自动消失）
  clearTimeout(showError._t);
  if (err.code !== 'engine_crash' && err.code !== 'engine_down') {
    showError._t = setTimeout(() => hideError(), 8000);
  }
}

function hideError() {
  const bar = document.getElementById('errorBar');
  if (bar) bar.classList.remove('on');
  clearTimeout(showError._t);
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

async function handleErrorRetry() {
  const err = lastError;
  hideError();

  // 内核崩溃 → 重启内核并恢复播放
  if (err && (err.code === 'engine_crash' || err.code === 'engine_down')) {
    toast('正在重启内核…');
    const r = await window.hx.restartEngine().catch(() => null);
    if (r && r.ok) toast('内核已重启');
    else toast('重启失败：' + (r?.error || '未知错误'));
    return;
  }

  // 加载/解码失败 → 重新加载同一个文件
  if (err && (err.code === 'load_failed' || err.code === 'decode_failed') && err.file) {
    await openFile(err.file);
    return;
  }

  // 文件问题 → 让用户重新选
  if (err && (err.code === 'file_missing' || err.code === 'empty_file' || err.code === 'is_directory')) {
    await openFile();
    return;
  }

  await openFile();
}

function initErrorBar() {
  const btnRetry = document.getElementById('ebRetry');
  const btnDismiss = document.getElementById('ebDismiss');
  if (btnRetry) btnRetry.onclick = handleErrorRetry;
  if (btnDismiss) btnDismiss.onclick = hideError;

  if (!window.hx) return;

  if (window.hx.onError) {
    window.hx.onError((err) => showError(err));
  }

  if (window.hx.onEngineCrash) {
    window.hx.onEngineCrash((info) => {
      showError({
        code: 'engine_crash',
        message: `播放内核异常退出（代码 ${info.code}）。点击「重试」可重启内核并恢复到原来的位置。`,
        file: info.file,
        title: info.file ? String(info.file).split(/[\\/]/).pop() : '',
      });
    });
  }

  // 定期健康检查：内核掉了主动提示
  setInterval(async () => {
    if (!window.hx || !window.hx.engineHealth) return;
    if (!S.file) return;
    try {
      const h = await window.hx.engineHealth();
      if (h && !h.alive && S.file) {
        showError({
          code: 'engine_down',
          message: '播放内核已停止响应。点击「重试」可重启。',
          file: S.file,
          title: String(S.file).split(/[\\/]/).pop(),
        });
      }
    } catch {}
  }, 15000);
}

let resumeState = null;
let resumeTimer = null;

function showResumeCard(info) {
  const card = document.getElementById('resumeCard');
  if (!card || !info) return;

  // 仅在弹窗确实显示时才跳过（避免层级冲突遮挡面板）
  const modalVisible = curModal && curModal.classList.contains('open');
  if (modalVisible) return;

  resumeState = info;
  const infoEl = document.getElementById('rcInfo');
  if (infoEl) {
    const name = String(info.file || '').split(/[\\/]/).pop();
    infoEl.textContent = `${name} · 上次看到 ${fmt(info.pos)}`;
    infoEl.title = info.file || '';
  }

  card.classList.add('on');
  if (typeof refreshMpvZ === 'function') refreshMpvZ();

  // 12 秒后自动收起（不打断播放）
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => hideResumeCard(), 12000);
}

function hideResumeCard() {
  const card = document.getElementById('resumeCard');
  if (card) card.classList.remove('on');
  clearTimeout(resumeTimer);
  resumeState = null;
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

function initResumeCard() {
  const card = document.getElementById('resumeCard');
  if (!card) return;

  const btnResume = document.getElementById('rcResume');
  const btnRestart = document.getElementById('rcRestart');
  const btnDismiss = document.getElementById('rcDismiss');

  if (btnResume) {
    btnResume.onclick = () => {
      // 已经在恢复位置播放了，只需关卡片
      hideResumeCard();
      toast('继续播放');
    };
  }

  if (btnRestart) {
    btnRestart.onclick = () => {
      window.hx.seek(0);
      hideResumeCard();
      toast('已从头开始');
    };
  }

  if (btnDismiss) {
    btnDismiss.onclick = () => hideResumeCard();
  }
}

// ── mpv 层级同步：有浮层时把视频降到底，否则提到最上 ──────────────────
// 根本矛盾：mpv 子窗口在 Chromium 之上 → 视频可见，但 HTML 浮层被遮挡。
// 所以浮层出现时降 mpv，关闭后提回来。
let lastMpvZ = null;

function isReallyVisible(el) {
  if (!el) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}

function hasAnyOverlay() {
  // 动态创建的菜单（播放列表右键 / 排序）
  // 注意：必须检查真实可见性，否则移除失败的空壳会让 mpv 一直降着不恢复
  // 动态创建的菜单（播放列表右键 / 排序）
  // 注意：必须排除 #videoMenu —— 它是 HTML 里的静态元素，isReallyVisible 对它
  // 可能误判为可见，导致 hasAnyOverlay 永远为 true，mpv 一直沉底、播放页看不到画面
  for (const m of document.querySelectorAll('body > .ctx-menu')) {
    if (m.id === 'videoMenu') continue;
    if (isReallyVisible(m)) return true;
  }

  const vm = document.getElementById('videoMenu');
  if (vm && vm.style.display === 'block' && isReallyVisible(vm)) return true;

  const modal = document.querySelector('.modal-wrap.open');
  if (modal && isReallyVisible(modal)) return true;

  const rc = document.getElementById('resumeCard');
  if (rc && rc.classList.contains('on') && isReallyVisible(rc)) return true;

  const eb = document.getElementById('errorBar');
  if (eb && eb.classList.contains('on') && isReallyVisible(eb)) return true;

  // 非播放视图（追剧资源 / 媒体库）：mpv 是原生子窗口，CSS 的 visibility:hidden
  // 对它无效，必须让它沉底/移出，否则会盖住整个页面
  const zv = document.getElementById('zhuijuView');
  if (zv && zv.classList.contains('open')) return true;
  const lv = document.getElementById('libraryView');
  if (lv && lv.classList.contains('open')) return true;

  return false;
}

const MPV_Z_READY_AT = Date.now() + 2500;

function syncMpvZ(force) {
  if (!window.hx || !window.hx.setMpvZ) return;
  // 启动阶段 UI 未稳定，跳过以免误把一个临时元素当成浮层
  if (Date.now() < MPV_Z_READY_AT) return;
  // 清理已不可见的「动态创建」菜单，避免一直判定为「有浮层」
  // 注意：必须排除 #videoMenu —— 它是 HTML 里的静态元素，删掉就再也弹不出菜单了
  for (const m of document.querySelectorAll('body > .ctx-menu')) {
    if (m.id === 'videoMenu') continue;
    // 刚创建的菜单还没完成布局（offsetWidth=0），不能当成失效清理掉
    const born = Number(m.dataset.born || 0);
    if (!born) { m.dataset.born = String(Date.now()); continue; }
    if (Date.now() - born < 800) continue;
    if (!isReallyVisible(m)) {
      try { m.remove(); } catch {}
      if (plMenuEl === m) plMenuEl = null;
      if (plSortMenu === m) plSortMenu = null;
    }
  }
  const want = hasAnyOverlay() ? 'bottom' : 'top';
  if (!force && want === lastMpvZ) return;
  lastMpvZ = want;
  window.hx.setMpvZ(want).catch(() => {});
}

// 立即刷新（用于浮层 show/hide 后显式调用，比轮询跟手）
function refreshMpvZ() {
  // 等一帧让 DOM/class 生效后再判断
  requestAnimationFrame(() => {
    requestAnimationFrame(() => syncMpvZ(true));
  });
}

// 只用显式调用（openModal/closeModal 等），不做轮询 ——
// 轮询会在启动/切换时误判，导致 mpv 被错误隐藏

// ── 视频区域上报（让 mpv 子窗口精确对位，不遮挡控制栏）──────────────────
// 核心：mpv 是独立 Win32 子窗口，只能由主进程用 SetWindowPos 摆放。
// 这里周期性把 #stage 的矩形上报给主进程，主进程据此摆放 mpv。
let vrTimer = null;
let lastVrKey = '';

function reportVideoRectSoon(delay) {
  lastVrKey = '';
  setTimeout(() => { lastVrKey = ''; reportVideoRect(); }, delay || 60);
  setTimeout(() => { lastVrKey = ''; reportVideoRect(); }, (delay || 60) + 300);
}

function reportVideoRect() {
  if (!window.hx || !window.hx.setVideoRect) return;

  const controls = document.getElementById('controls');
  if (!controls) return;

  const isFull = document.body.classList.contains('is-fullscreen');
  const ctrlH = Math.round(controls.offsetHeight) || 148;

  // 底部：控制栏
  let bottom = 0;
  if (!isFull) {
    // 窗口模式：控制栏常显，始终让位
    bottom = ctrlH;
  } else {
    // 全屏：只在控制栏可见时让位
    bottom = controls.classList.contains('hidden') ? 0 : ctrlH;
  }

  // 右侧：播放列表侧栏
  let right = 0;
  const plSide = document.getElementById('plSide');
  if (plSide && plSide.classList.contains('open')) {
    right = Math.round(plSide.offsetWidth) || 320;
  }

  // 顶部：顶栏必须让位，否则 mpv 置顶后会盖住 logo 和导航按钮（点不到）
  const topbar = document.getElementById('topbar');
  let top = 0;
  if (topbar) {
    // 顶栏隐藏时（全屏沉浸）不需要让位
    top = topbar.classList.contains('hidden') ? 0 : (Math.round(topbar.offsetHeight) || 52);
  }

  const inset = { left: 0, top, right, bottom };

  const key = `${inset.left},${inset.top},${inset.right},${inset.bottom}`;
  if (key === lastVrKey) return;
  lastVrKey = key;

  window.hx.setVideoRect(inset).catch(() => {});
}

// 同步全屏状态到 body class（CSS 据此决定视频区是否让出控制栏空间）
function applyFullscreenClass(isFs) {
  const had = document.body.classList.contains('is-fullscreen');
  if (!!isFs === had) return;

  document.body.classList.toggle('is-fullscreen', !!isFs);

  if (isFs) {
    // 进入全屏：设置 1.5 秒保护期，避免切换瞬间的鼠标事件把控制栏唤醒
    fsGuardUntil = Date.now() + 1500;
    // 进入全屏：隐藏控制栏和顶栏，让视频铺满
    els.topbar.classList.add('hidden');
    els.controls.classList.add('hidden');
    document.body.classList.add('immersive');
    clearTimeout(hideTimer);
    // 全屏里鼠标移到底部才唤醒
    hideTimer = setTimeout(() => {
      if (!S.paused && S.file && !curModal && VIEW === 'player') {
        els.topbar.classList.add('hidden');
        els.controls.classList.add('hidden');
        document.body.classList.add('immersive');
        lastVrKey = '';
        reportVideoRect();
      }
    }, 3000);
  } else {
    // 退出全屏：恢复常显
    document.body.classList.remove('immersive');
    els.topbar.classList.remove('hidden');
    els.controls.classList.remove('hidden');
    clearTimeout(hideTimer);
  }

  // 让 mpv 尺寸跟上（全屏 vs 窗口 inset 不同）
  lastVrKey = '';
  setTimeout(reportVideoRect, 150);
  setTimeout(reportVideoRect, 500);
}

async function syncFullscreenClass() {
  if (!window.hx || !window.hx.isFullscreen) return;
  try {
    const r = await window.hx.isFullscreen();
    applyFullscreenClass(!!(r && r.fullscreen));
  } catch {}
}

function startFullscreenSync() {
  // 主路径：主进程 enter-full-screen / leave-full-screen 事件推送（preload onFullscreen）
  if (window.hx && window.hx.onFullscreen) {
    window.hx.onFullscreen((v) => applyFullscreenClass(!!v));
  }
  // 初始对齐一次；此后不再 300ms 轮询 IPC
  syncFullscreenClass();
}

// ═══ v14：libmpv 渲染服务 → canvas ═══════════════════════════════════
// 视频帧由主进程通过 IPC 送来（原始 rgba，每帧 w*h*4 字节），
// 这里直接 putImageData，不涉及任何原生窗口坐标系，所以不存在 DPI 偏移。
let canvasVideoState = { w: 0, h: 0, frames: 0, fps: 0, lastT: 0, active: false };

function initCanvasVideo() {
  const canvas = document.getElementById('videoCanvas');
  if (!canvas) return;
  if (!window.hx || !window.hx.onVideoFrame) {
    console.log('[canvasVideo] onVideoFrame not available');
    return;
  }

  // 注意：不能用 desynchronized:true —— 本应用关掉了 Chromium 硬件加速
  // （让 mpv 独占 GPU），软件合成下 desynchronized 的 canvas 会不刷新，表现为黑屏
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  // object-fit 对 <canvas> 不生效（会被拉伸），所以手动按比例摆放
  function fitCanvas(w, h) {
    const host = canvas.parentElement;
    if (!host) return;
    const sw = host.clientWidth;
    const sh = host.clientHeight;
    if (!sw || !sh) return;
    const scale = Math.min(sw / w, sh / h);
    const dw = Math.round(w * scale);
    const dh = Math.round(h * scale);
    canvas.style.width = dw + 'px';
    canvas.style.height = dh + 'px';
    canvas.style.left = Math.round((sw - dw) / 2) + 'px';
    canvas.style.top = Math.round((sh - dh) / 2) + 'px';
    canvas.style.right = 'auto';
    canvas.style.bottom = 'auto';
  }
  // 供 switchView 等地方复用
  window.__fitCanvas = () => {
    const st = canvasVideoState;
    if (st && st.w && st.h) fitCanvas(st.w, st.h);
  };

  // 用一次分配复用 ImageData，避免每帧新建
  let img = null;
  let imgW = 0;
  let imgH = 0;
  let canvasFitKey = 0;
  let pendingFrame = null;
  let frameDrainScheduled = false;
  const dzEl = document.getElementById('dropzone');

  // 帧已上屏（管道与共享纹理两条路径共用）：统计、canvas 适配、隐藏空态
  function noteVideoFrameShown(w, h) {
    const st = canvasVideoState;
    st.frames++;
    st.active = true;
    const now = performance.now();
    if (!st.lastT) st.lastT = now;
    if (now - st.lastT >= 1000) {
      st.fps = Math.round(st.frames * 1000 / (now - st.lastT));
      st.frames = 0;
      st.lastT = now;
    }
    st.w = w;
    st.h = h;
    if (!canvas.classList.contains('on')) canvas.classList.add('on');
    // 保持宽高比居中（canvas 不支持 object-fit）：fit 键用数值比较，避免每帧拼字符串 `${w}x${h}`
    const fitKey = w * 100000 + h;
    if (fitKey !== canvasFitKey) {
      canvasFitKey = fitKey;
      canvas.dataset.fitted = `${w}x${h}`;
      fitCanvas(w, h);
    }
    // 有画面了就必须隐藏空态，否则 dropzone 会盖在 canvas 上面（引用已缓存，避免每帧 getElementById）
    if (dzEl && !dzEl.classList.contains('hide')) dzEl.classList.add('hide');
  }

  window.hx.onVideoFrame((payload) => {
    if (!payload || !payload.data || !payload.w || !payload.h) return;
    // 最新帧 mailbox：渲染线程被占时新帧覆盖待绘旧帧，保证 ack 只计最新序号、画面不演陈旧队列
    pendingFrame = payload;
    if (frameDrainScheduled) return;
    frameDrainScheduled = true;
    requestAnimationFrame(drainPendingFrame);
  });

  // 共享纹理通道（HX_FRAME_TRANSPORT=texture）：帧已由 preload 画到同一 canvas，
  // 这里只同步尺寸做适配与统计；失败时主进程自动回退管道，上面的 onVideoFrame 接续绘制。
  if (window.hx.onTextureFrameInfo) {
    window.hx.onTextureFrameInfo((info) => {
      if (!info || !(info.w > 0) || !(info.h > 0)) return;
      noteVideoFrameShown(info.w, info.h);
    });
  }

  // 页面不可见后 rAF 停摆，待绘帧一直堆在 mailbox 里等不到 ack：
  // 这里立刻把当前帧 ack 掉并丢弃，避免主进程背压暂停 stdout、恢复可见后还要靠看门狗兜底。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    const p = pendingFrame;
    pendingFrame = null;
    frameDrainScheduled = false;
    if (p && typeof p.seq === 'number' && window.hx.frameAck) {
      try { window.hx.frameAck(p.seq); } catch {}
    }
  });

  function drainPendingFrame() {
    frameDrainScheduled = false;
    const payload = pendingFrame;
    pendingFrame = null;
    if (!payload) return;
    const { data, w, h } = payload;
    const seq = payload.seq;
    try {
    // 页面不可见（最小化）时 rAF 停摆：mailbox 里这帧直接丢弃并补 ack，
    // 否则主进程背压会把 stdout 暂停住，恢复可见后还得等看门狗兜底。
    if (document.visibilityState === 'hidden') return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      img = null;
    }

    if (!img || imgW !== w || imgH !== h) {
      img = ctx.createImageData(w, h);
      imgW = w;
      imgH = h;
    }

    // Python 侧已经把 alpha 置为 255（rgb0 的第 4 字节本来是 padding），
    // 这里只需一次内存拷贝 + putImageData，不再做 92 万次 JS 循环。
    const dst = img.data;
    const n = w * h * 4;
    dst.set(data.subarray ? data.subarray(0, n) : data);

    ctx.putImageData(img, 0, 0);

    noteVideoFrameShown(w, h);
    } finally {
      // 背压 ack：告诉主进程本帧已消费（被 mailbox 覆盖掉的序号也一并视为已处理）。
      // 必须在 finally：绘制抛错时 ack 也要回，否则主进程背压唯一恢复路径断裂、画面永久冻结。
      if (typeof seq === 'number' && window.hx.frameAck) {
        try { window.hx.frameAck(seq); } catch {}
      }
    }
  }

  // 窗口尺寸变化时重新摆放
  window.addEventListener('resize', () => {
    const st = canvasVideoState;
    if (st.w && st.h) fitCanvas(st.w, st.h);
  });

  // 关键：侧栏开合、切视图都会改变 stage 尺寸，但这些变化不会触发 window.resize。
  // 用 ResizeObserver 盯住 stage，任何尺寸变化都重新按比例摆放 canvas，
  // 否则视频会停在旧位置上（表现为只露出一条边）。
  if (typeof ResizeObserver === 'function') {
    let rafPending = false;
    const ro = new ResizeObserver(() => {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        const st = canvasVideoState;
        if (st.w && st.h) fitCanvas(st.w, st.h);
      });
    });
    ro.observe(canvas.parentElement);
  }

  // 播放到结尾由 onPlayState 统一处理（自动下一曲/单曲循环/提示），
  // 这里不再注册 window.PL 版监听，避免重复推进。

  if (window.hx.onVideoEnded) {
    window.hx.onVideoEnded((payload) => {
      canvasVideoState.active = false;
      canvas.classList.remove('on');
      // 只有「意外退出」才提示。主动停止（切文件、重启内核、退出应用）
      // 主进程不会再发这个事件；这里再用 unexpected 二次确认，
      // 避免每次加载新文件都弹「播放内核崩溃」。
      if (payload && payload.unexpected) {
        showError({
          code: 'engine_crash',
          message: '播放内核意外退出（可能是解码错误）。\n点下方「重试」可以恢复。',
        });
      }
    });
  }

  // 暴露给测试/调试用
  window.__canvasVideo = canvasVideoState;
  console.log('[canvasVideo] ready');
}

function initVideoRectSync() {  reportVideoRect();
  // 窗口尺寸变化 / 控制栏显隐 / 视图切换 都重新上报
  window.addEventListener('resize', () => {
    lastVrKey = '';
    setTimeout(reportVideoRect, 60);
  });
  // 优先 ResizeObserver：观察 #stage 尺寸变化即上报（控制栏显隐、侧栏开合都会改变它）
  if (typeof ResizeObserver !== 'undefined') {
    const stage = document.getElementById('stage');
    if (stage) {
      let roPending = false;
      const ro = new ResizeObserver(() => {
        if (roPending) return;
        roPending = true;
        requestAnimationFrame(() => {
          roPending = false;
          lastVrKey = '';
          reportVideoRect();
        });
      });
      ro.observe(stage);
    }
  } else if (!vrTimer) {
    // 无 ResizeObserver 的兜底（旧环境极少见）：2 秒低频
    vrTimer = setInterval(() => { lastVrKey = ''; reportVideoRect(); }, 2000);
  }
}

// ── 画面右键菜单 ────────────────────────────────────────────────────────
let videoMenuEl = null;

function closeVideoMenu() {
  const el = document.getElementById('videoMenu');
  if (el) el.classList.remove('open');
  if (el) el.style.display = 'none';
  videoMenuEl = null;
  if (typeof refreshMpvZ === 'function') refreshMpvZ();
}

function showVideoMenu(x, y) {
  const el = document.getElementById('videoMenu');
  if (!el) return;

  const hasMedia = !!S.file;
  const isFull = document.fullscreenElement != null;

  el.innerHTML = `
    <div class="ctx-item" data-act="playpause">${S.paused ? '播放' : '暂停'}<span class="vm-sub">空格</span></div>
    <div class="ctx-item" data-act="stop">停止<span class="vm-sub">S</span></div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="shot">截图<span class="vm-sub">Ctrl+S</span></div>
    <div class="ctx-item" data-act="shotAs">截图另存为…<span class="vm-sub">Ctrl+Shift+S</span></div>
    <div class="ctx-item" data-act="rec">${S.recording ? '停止录制' : '开始录制'}<span class="vm-sub">Ctrl+R</span></div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="sub">显示/隐藏字幕<span class="vm-sub">V</span></div>
    <div class="ctx-item" data-act="avpanel">画面与轨道<span class="vm-sub">C</span></div>
    <div class="ctx-item" data-act="fx">音效与均衡器<span class="vm-sub">E</span></div>
    <div class="ctx-item" data-act="audio">切换音轨<span class="vm-sub">A</span></div>
    <div class="ctx-item" data-act="speed">倍速 ${(S.speed || 1).toFixed(1)}×<span class="vm-sub">[ ]</span></div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="full">${isFull ? '退出全屏' : '全屏'}<span class="vm-sub">F</span></div>
    <div class="ctx-item" data-act="stats">播放信息<span class="vm-sub">I</span></div>
    <div class="ctx-item" data-act="pl">播放列表<span class="vm-sub">P</span></div>
    <div class="ctx-item" data-act="viz">可视效果<span class="vm-sub">Y</span></div>
    <div class="ctx-sep"></div>
    <div class="ctx-item" data-act="open">打开文件…<span class="vm-sub">Ctrl+O</span></div>
    ${hasMedia ? '<div class="ctx-item" data-act="locate">打开文件位置</div>' : ''}
    ${hasMedia ? '<div class="ctx-item" data-act="copyPath">复制文件路径</div>' : ''}
  `;

  el.classList.add('open');
  el.style.display = 'block';

  // 定位（防溢出）
  const mw = el.offsetWidth, mh = el.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  el.style.left = Math.max(6, Math.min(x, vw - mw - 6)) + 'px';
  el.style.top = Math.max(6, Math.min(y, vh - mh - 6)) + 'px';

  videoMenuEl = el;
  if (typeof refreshMpvZ === 'function') refreshMpvZ();

  el.querySelectorAll('.ctx-item').forEach((item) => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const act = item.dataset.act;
      closeVideoMenu();
      await handleVideoMenuAction(act);
    });
  });
}

async function handleVideoMenuAction(act) {
  switch (act) {
    case 'playpause': {
      if (S.eof) { window.hx.seek(0); S.eof = false; S.position = 0; render(); }
      window.hx.toggle();
      break;
    }
    case 'stop': await stopPlayback(); break;
    case 'shot': {
      const r = await window.hx.screenshot().catch(() => null);
      toast(r && r.ok ? '截图已保存' : '截图失败');
      break;
    }
    case 'shotAs': {
      const r = await window.hx.screenshotAsk().catch(() => null);
      if (r && r.ok) toast('截图已保存');
      break;
    }
    case 'rec': await toggleRecord(); break;
    case 'avpanel': closeVideoMenu(); setTimeout(() => openAvPanel('color'), 120); break;
    case 'fx': closeVideoMenu(); setTimeout(() => openAvPanel('fx'), 120); break;
    case 'sub': window.hx.subToggle(); toast('字幕开关'); break;
    case 'audio': window.hx.audioNext(); toast('已切换音轨'); break;
    case 'speed': {
      const steps = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
      const i = steps.findIndex((v) => v >= (S.speed || 1) - 0.01);
      const next = steps[(i + 1) % steps.length];
      window.hx.speed(next);
      toast('倍速 ' + next + '×');
      break;
    }
    case 'full': window.hx.fullscreen(); break;
    case 'stats': els.btnStats.onclick(); break;
    case 'pl': togglePlaylistPanel(); break;
    case 'viz': setTimeout(() => showVizMenu(els.btnViz), 120); break;
    case 'open': openFile(); break;
    case 'locate': {
      if (S.file && window.hx.showInFolder) {
        const r = await window.hx.showInFolder(S.file).catch(() => null);
        toast(r && r.ok ? '已在资源管理器中显示' : '无法打开位置');
      }
      break;
    }
    case 'copyPath': {
      if (S.file && window.hx.copyText) {
        await window.hx.copyText(S.file);
        toast('路径已复制');
      }
      break;
    }
  }
}

// ── mpv 内部事件（右键 / 上一集 / 下一集 / 鼠标位置）────────────────────
// 处理 mpv 上报的鼠标位置：全屏时接近底部则弹出控制栏
function handleMpvMousePos(mx, my) {
  if (!document.body.classList.contains('is-fullscreen')) return;
  if (!Number.isFinite(my)) return;
  const h = window.innerHeight || 1000;
  // 底部 80px 触发
  if (my > h - 80) {
    wake(true);   // 全屏时鼠标主动移到底部 → 强制唤醒
  }
}

let dragActive = false;
let dragMoveTimer = null;

// ── 画面与轨道面板 ────────────────────────────────────────────────────
const AV_RATIOS = ['no', '16:9', '4:3', '21:9', '1:1', '9:16'];

// ── 音效（均衡器/延迟/归一化）──────────────────────────────────────────
const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [6, 5, 4, 2, 0, 0, -1, -1, -2, -2],
  vocal: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -2],
  rock: [4, 3, 1, -1, -2, 0, 2, 3, 4, 4],
  pop: [-1, 0, 2, 4, 4, 2, 0, -1, -1, -1],
  classical: [0, 0, 0, 0, 0, 0, -2, -2, -3, -4],
};
let eqGains = EQ_PRESETS.flat.slice();
let eqAudioDelay = 0;
let eqReplaygain = 'no';
let audioDevice = '';
let eqApplyTimer = null;
let eqAppliedFile = null;
let subDelaySec = 0;

function eqFilterString() {
  const parts = [];
  eqGains.forEach((g, i) => {
    if (g) parts.push(`equalizer=f=${EQ_FREQS[i]}:width_type=o:width=1:g=${g}`);
  });
  return parts.length ? `lavfi=[${parts.join(',')}]` : '';
}

function savePlayerSetting(patch) {
  try {
    if (!CFG) CFG = {};
    if (!CFG.player) CFG.player = {};
    Object.assign(CFG.player, patch);
    window.hx.setSettings({ player: patch }).catch(() => {});
  } catch {}
}

async function applyEqNow() {
  try { await window.hx.mpvSetProp({ name: 'af', value: eqFilterString() }); } catch {}
  try { await window.hx.mpvSetProp({ name: 'audio-delay', value: String(eqAudioDelay) }); } catch {}
  try { await window.hx.mpvSetProp({ name: 'replaygain', value: eqReplaygain }); } catch {}
  try {
    const on = !!(CFG && CFG.player && CFG.player.deband);
    await window.hx.mpvSetProp({ name: 'deband', value: on ? 'yes' : 'no' });
  } catch {}
  try {
    const dev = (CFG && CFG.player && CFG.player.audioDevice) || '';
    if (dev) await window.hx.mpvSetProp({ name: 'audio-device', value: dev });
  } catch {}
}

function applyEqSoon() {
  clearTimeout(eqApplyTimer);
  eqApplyTimer = setTimeout(async () => {
    await applyEqNow();
    savePlayerSetting({
      eq: eqGains.slice(),
      eqAudioDelay,
      eqReplaygain,
    });
  }, 120);
}

function renderEqUi() {
  const bands = document.querySelectorAll('#eqBands input');
  bands.forEach((input, i) => {
    input.value = String(eqGains[i] ?? 0);
    const v = input.closest('.eq-band')?.querySelector('.eq-val');
    if (v) v.textContent = (eqGains[i] > 0 ? '+' : '') + (eqGains[i] ?? 0);
  });
  document.querySelectorAll('#eqPresets .av-chip').forEach((c) => {
    const p = EQ_PRESETS[c.dataset.eqPreset];
    c.classList.toggle('on', !!p && p.every((v, i) => v === eqGains[i]));
  });
  const ad = document.getElementById('eqAudioDelay');
  if (ad) ad.textContent = (eqAudioDelay > 0 ? '+' : '') + eqAudioDelay.toFixed(1) + 's';
  const rg = document.getElementById('eqReplaygain');
  if (rg) rg.value = eqReplaygain;
}

function setEqPreset(name) {
  const p = EQ_PRESETS[name];
  if (!p) return;
  eqGains = p.slice();
  renderEqUi();
  applyEqSoon();
}

function setAudioDelay(v) {
  eqAudioDelay = Math.max(-5, Math.min(5, Math.round(v * 10) / 10));
  renderEqUi();
  applyEqSoon();
}

function setReplaygain(v) {
  eqReplaygain = ['no', 'track', 'album'].includes(v) ? v : 'no';
  renderEqUi();
  applyEqSoon();
}

function resetEq() {
  eqGains = EQ_PRESETS.flat.slice();
  eqAudioDelay = 0;
  eqReplaygain = 'no';
  renderEqUi();
  applyEqSoon();
  toast('音效已恢复默认');
}

function loadEqFromCfg() {
  const p = (CFG && CFG.player) || {};
  if (Array.isArray(p.eq) && p.eq.length === EQ_FREQS.length) {
    eqGains = p.eq.map((v) => Math.max(-12, Math.min(12, Number(v) || 0)));
  }
  eqAudioDelay = Math.max(-5, Math.min(5, Number(p.eqAudioDelay) || 0));
  eqReplaygain = ['no', 'track', 'album'].includes(p.eqReplaygain) ? p.eqReplaygain : 'no';
  audioDevice = String(p.audioDevice || '');
  const cb = document.getElementById('avDeband');
  if (cb) cb.checked = !!p.deband;
  const rq = document.getElementById('avRenderQuality');
  if (rq) rq.value = p.renderQuality === '720' ? '720' : '1080';
}

async function refreshAudioDevices() {
  const sel = document.getElementById('eqAudioDevice');
  if (!sel) return;
  let list = [];
  try {
    const r = await window.hx.mpvGetProp('audio-device-list');
    if (r && r.value) list = JSON.parse(r.value);
  } catch {}
  let cur = audioDevice;
  try {
    const r = await window.hx.mpvGetProp('audio-device');
    if (r && r.value) cur = r.value;
  } catch {}
  sel.innerHTML = '';
  if (!list.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '自动';
    sel.appendChild(o);
  } else {
    for (const d of list) {
      const o = document.createElement('option');
      o.value = d.name || '';
      o.textContent = d.description || d.name || '未知设备';
      sel.appendChild(o);
    }
  }
  const match = [...sel.options].some((o) => o.value === cur);
  sel.value = match ? cur : (sel.options[0]?.value || '');
}

async function refreshSubDelay() {
  try {
    const r = await window.hx.getSubDelay();
    if (r && r.ok) subDelaySec = Number(r.delay) || 0;
  } catch {}
  const el = document.getElementById('subDelayVal');
  if (el) el.textContent = (subDelaySec > 0 ? '+' : '') + subDelaySec.toFixed(1) + 's';
}

async function setSubDelay(v) {
  subDelaySec = Math.max(-60, Math.min(60, Math.round(v * 10) / 10));
  const el = document.getElementById('subDelayVal');
  if (el) el.textContent = (subDelaySec > 0 ? '+' : '') + subDelaySec.toFixed(1) + 's';
  try { await window.hx.subDelay(subDelaySec); } catch {}
}

async function refreshDeband() {
  try {
    const r = await window.hx.mpvGetProp('deband');
    const on = r && (r.value === 'yes' || r.value === true);
    const cb = document.getElementById('avDeband');
    if (cb) cb.checked = !!on;
  } catch {}
}

function avSetSliderFill(input) {
  const min = Number(input.min), max = Number(input.max), v = Number(input.value);
  // 从「0 值位置」向当前值方向填充，视觉上更直观
  const zero = ((0 - min) / (max - min)) * 100;
  const pct = ((v - min) / (max - min)) * 100;
  const a = Math.min(zero, pct);
  const b = Math.max(zero, pct);
  input.style.background =
    `linear-gradient(90deg, #1c2434 0%, #1c2434 ${a}%, #3b82f6 ${a}%, #22d3ee ${b}%, #1c2434 ${b}%, #1c2434 100%)`;
}

async function avLoadTracks() {
  const [al, sl] = [document.getElementById('avAudioList'), document.getElementById('avSubList')];
  if (!al || !sl) return;

  const r = await window.hx.getTracks().catch(() => ({ tracks: [] }));
  const tracks = (r && r.tracks) || [];

  const render = (list, type, icon) => {
    const items = tracks.filter((t) => t.type === type);
    if (!items.length) {
      list.innerHTML = `<div class="av-empty">没有可用的${type === 'audio' ? '音轨' : '字幕轨'}</div>`;
      return;
    }
    // 关闭项
    const off = `<div class="av-item ${items.some((t) => t.selected) ? '' : 'on'}" data-tid="no">
      <div class="av-ico">∅</div>
      <div class="av-info"><div class="av-name">关闭${type === 'audio' ? '声音' : '字幕'}</div></div>
      <div class="av-dot"></div>
    </div>`;
    list.innerHTML = off + items.map((t) => {
      // 名称优先：文件名 > 标题 > 语言 > 序号
      let name = '';
      const raw = String(t.title || '');
      if (raw) {
        // 如果 title 是完整路径，只取文件名
        name = raw.includes('\\') || raw.includes('/')
          ? raw.split(/[\\/]/).pop()
          : raw;
      }
      if (!name || name === 'und') {
        const lang = String(t.lang || '');
        name = (lang && lang !== 'und') ? `${lang} 轨道` : `轨道 ${t.id}`;
      }
      const codecMap = { subrip: 'SRT', ass: 'ASS', ssa: 'SSA', webvtt: 'VTT', mov_text: 'MOV' };
      const meta = [
        (t.lang && t.lang !== 'und') ? t.lang : '',
        codecMap[t.codec] || t.codec || '',
        t.external ? '外挂' : '',
      ].filter(Boolean).join(' · ');
      const safeId = Number.isFinite(Number(t.id)) ? Number(t.id) : -1;
      return `<div class="av-item ${t.selected ? 'on' : ''}" data-tid="${safeId}">
        <div class="av-ico">${icon}</div>
        <div class="av-info">
          <div class="av-name">${escapeHtml(name)}</div>
          ${meta ? `<div class="av-meta">${escapeHtml(meta)}</div>` : ''}
        </div>
        <div class="av-dot"></div>
      </div>`;
    }).join('');

    list.querySelectorAll('.av-item').forEach((el) => {
      el.onclick = async () => {
        const tid = el.dataset.tid;
        const val = tid === 'no' ? 'no' : Number(tid);
        await window.hx.setTrack({ type, id: val }).catch(() => {});
        await avLoadTracks();
        toast(type === 'audio' ? '已切换音轨' : '已切换字幕');
      };
    });
  };

  render(al, 'audio', '♪');
  render(sl, 'sub', '字');
}

async function avLoadColor() {
  const r = await window.hx.getVideoProps().catch(() => null);
  const vals = (r && r.values) || {};
  document.querySelectorAll('.av-slider').forEach((box) => {
    const prop = box.dataset.prop;
    const input = box.querySelector('input');
    const valEl = box.querySelector('.av-val');
    let v = Number(vals[prop]);
    if (!Number.isFinite(v)) v = 0;
    input.value = String(v);
    valEl.textContent = String(Math.round(v));
    avSetSliderFill(input);
  });
  // 比例高亮
  const cur = String(vals['video-aspect-override'] || 'no');
  document.querySelectorAll('#avRatio .av-chip').forEach((c) => {
    const on = c.dataset.aspect === cur || (cur === 'no' && c.dataset.aspect === 'no');
    c.classList.toggle('on', on);
  });
  const rot = Number(vals['video-rotate']) || 0;
  document.querySelectorAll('#avRotate .av-chip').forEach((c) => {
    c.classList.toggle('on', Number(c.dataset.rotate) === rot);
  });
}

function openAvPanel(tab) {
  const wrap = document.getElementById('avWrap');
  if (!wrap) return;
  openModal(wrap);
  if (tab) switchAvTab(tab);
  avLoadColor();
  avLoadTracks();
  renderEqUi();
  refreshSubDelay();
  refreshDeband();
  refreshAudioDevices();
  const rq = document.getElementById('avRenderQuality');
  if (rq) rq.value = (CFG && CFG.player && CFG.player.renderQuality) === '720' ? '720' : '1080';
}

function switchAvTab(name) {
  document.querySelectorAll('.av-tab').forEach((t) => {
    t.classList.toggle('on', t.dataset.tab === name);
  });
  document.querySelectorAll('.av-pane').forEach((p) => {
    p.classList.toggle('on', p.dataset.pane === name);
  });
  if (name === 'audio' || name === 'sub') avLoadTracks();
  if (name === 'sub') refreshSubDelay();
  if (name === 'fx') { renderEqUi(); refreshAudioDevices(); }
  if (name === 'color') refreshDeband();
}

function initAvPanel() {
  const wrap = document.getElementById('avWrap');
  if (!wrap) return;

  // Tab 切换
  wrap.querySelectorAll('.av-tab').forEach((t) => {
    t.onclick = () => switchAvTab(t.dataset.tab);
  });

  // 滑块
  wrap.querySelectorAll('.av-slider input').forEach((input) => {
    const box = input.closest('.av-slider');
    const prop = box.dataset.prop;
    const valEl = box.querySelector('.av-val');
    avSetSliderFill(input);

    let timer = null;
    input.addEventListener('input', () => {
      const v = Number(input.value);
      valEl.textContent = String(v);
      avSetSliderFill(input);
      clearTimeout(timer);
      timer = setTimeout(() => {
        window.hx.setVideoProp({ name: prop, value: v }).catch(() => {});
      }, 60);
    });
  });

  // 恢复默认
  const reset = document.getElementById('avReset');
  if (reset) reset.onclick = async () => {
    await window.hx.resetVideoProps().catch(() => {});
    await window.hx.mpvSetProp({ name: 'deband', value: 'no' }).catch(() => {});
    savePlayerSetting({ deband: false });
    const db = document.getElementById('avDeband');
    if (db) db.checked = false;
    await avLoadColor();
    toast('画面调节已恢复默认');
  };

  // 音效：均衡器
  const eqBands = document.getElementById('eqBands');
  if (eqBands) {
    eqBands.querySelectorAll('input').forEach((input, i) => {
      input.addEventListener('input', () => {
        eqGains[i] = Number(input.value);
        renderEqUi();
        applyEqSoon();
      });
    });
  }
  document.querySelectorAll('#eqPresets .av-chip').forEach((c) => {
    c.onclick = () => setEqPreset(c.dataset.eqPreset);
  });
  const eqReset = document.getElementById('eqReset');
  if (eqReset) eqReset.onclick = resetEq;

  // 音效：音频延迟
  document.querySelectorAll('[data-ad]').forEach((b) => {
    b.onclick = () => setAudioDelay(eqAudioDelay + Number(b.dataset.ad));
  });
  const adReset = document.getElementById('eqAudioDelayReset');
  if (adReset) adReset.onclick = () => setAudioDelay(0);

  // 音效：ReplayGain
  const rg = document.getElementById('eqReplaygain');
  if (rg) rg.onchange = () => setReplaygain(rg.value);

  // 音效：输出设备
  const devSel = document.getElementById('eqAudioDevice');
  if (devSel) {
    devSel.onchange = async () => {
      audioDevice = devSel.value || '';
      await window.hx.mpvSetProp({ name: 'audio-device', value: audioDevice || 'auto' }).catch(() => {});
      savePlayerSetting({ audioDevice });
      toast('输出设备已切换');
    };
  }

  // 字幕延迟
  document.querySelectorAll('[data-subdelay]').forEach((b) => {
    b.onclick = () => setSubDelay(subDelaySec + Number(b.dataset.subdelay));
  });
  const sdReset = document.getElementById('subDelayReset');
  if (sdReset) sdReset.onclick = () => setSubDelay(0);

  // 去色带
  const db = document.getElementById('avDeband');
  if (db) {
    db.onchange = async () => {
      await window.hx.mpvSetProp({ name: 'deband', value: db.checked ? 'yes' : 'no' }).catch(() => {});
      savePlayerSetting({ deband: db.checked });
      toast(db.checked ? '去色带：开' : '去色带：关');
    };
  }

  // 渲染质量
  const rq = document.getElementById('avRenderQuality');
  if (rq) {
    rq.onchange = async () => {
      const q = rq.value === '720' ? '720' : '1080';
      savePlayerSetting({ renderQuality: q });
      toast(q === '720' ? '渲染质量：720p' : '渲染质量：1080p');
      if (S.file && window.hx.restartEngine) {
        toast('正在按新分辨率重启内核…');
        await window.hx.restartEngine().catch(() => {});
      }
    };
  }

  // 比例
  wrap.querySelectorAll('#avRatio .av-chip').forEach((c) => {
    c.onclick = async () => {
      const a = c.dataset.aspect;
      await window.hx.setVideoProp({ name: 'video-aspect-override', value: a }).catch(() => {});
      wrap.querySelectorAll('#avRatio .av-chip').forEach((x) => x.classList.remove('on'));
      c.classList.add('on');
      toast('画面比例：' + (a === 'no' ? '原始' : a));
    };
  });

  // 旋转
  wrap.querySelectorAll('#avRotate .av-chip').forEach((c) => {
    c.onclick = async () => {
      const r = Number(c.dataset.rotate);
      await window.hx.setVideoProp({ name: 'video-rotate', value: r }).catch(() => {});
      wrap.querySelectorAll('#avRotate .av-chip').forEach((x) => x.classList.remove('on'));
      c.classList.add('on');
      toast('旋转：' + r + '°');
    };
  });
}

window.openAvPanel = openAvPanel;

// ── 内置浏览器（追剧直连）─────────────────────────────────────────────
let zjDetectedMedia = null;
let zjBrowserOpen = false;

function zjUpdateWatchBtn() {
  const btn = document.getElementById('zjbWatch');
  if (!btn) return;
  if (zjDetectedMedia) {
    btn.style.opacity = '1';
    btn.style.pointerEvents = 'auto';
    btn.textContent = '播放器打开';
  } else {
    btn.style.opacity = '.45';
    btn.style.pointerEvents = 'none';
    btn.textContent = '等待视频…';
  }
}

function openZjBrowser(url, name) {
  const box = document.getElementById('zjBrowser');
  const web = document.getElementById('zjWeb');
  if (!box || !web) return;

  zjBrowserOpen = true;
  zjDetectedMedia = null;
  zjUpdateWatchBtn();

  box.classList.add('open');
  try { web.src = url; } catch (e) { console.error(e); }
  const u = document.getElementById('zjbUrl');
  if (u) u.textContent = (name ? name + ' · ' : '') + url;

  // mpv 是置顶独立窗口，会盖住浏览器 → 先隐藏
  if (window.hx && window.hx.setMpvZ) window.hx.setMpvZ('bottom').catch(() => {});
}

function closeZjBrowser() {
  const box = document.getElementById('zjBrowser');
  if (!box) return;
  zjBrowserOpen = false;
  box.classList.remove('open');
  const web = document.getElementById('zjWeb');
  try { if (web) web.src = 'about:blank'; } catch {}
  zjDetectedMedia = null;

  if (window.hx && window.hx.setMpvZ) window.hx.setMpvZ('top').catch(() => {});
  if (typeof reportVideoRectSoon === 'function') reportVideoRectSoon(120);
}

function playDetectedMedia() {
  if (!zjDetectedMedia) return;
  const url = zjDetectedMedia;
  closeZjBrowser();
  setTimeout(() => {
    if (typeof loadUrl === 'function') loadUrl(url);
    else if (window.hx && window.hx.loadUrl) window.hx.loadUrl(url);
  }, 260);
  toast('用播放器播放检测到的视频');
}

function initZjBrowser() {
  const back = document.getElementById('zjbBack');
  const rel = document.getElementById('zjbReload');
  const close = document.getElementById('zjbClose');
  const watch = document.getElementById('zjbWatch');
  const web = document.getElementById('zjWeb');
  if (!web) return;

  if (back) back.onclick = () => { try { if (web.canGoBack && web.canGoBack()) web.goBack(); } catch {} };
  if (rel) rel.onclick = () => { try { web.reload(); } catch {} };
  if (close) close.onclick = () => closeZjBrowser();
  if (watch) watch.onclick = () => playDetectedMedia();

  // 地址栏跟随
  try {
    web.addEventListener('did-navigate', (e) => {
      const u = document.getElementById('zjbUrl');
      if (u) u.textContent = e.url || '';
    });
    web.addEventListener('did-navigate-in-page', (e) => {
      const u = document.getElementById('zjbUrl');
      if (u) u.textContent = e.url || '';
    });
  } catch {}

  // 媒体地址检测（主进程 webRequest 上报）
  if (window.hx && window.hx.onMediaFound) {
    window.hx.onMediaFound((url) => {
      if (!zjBrowserOpen) return;
      // 忽略已经在播放的
      if (url === zjDetectedMedia) return;
      zjDetectedMedia = url;
      zjUpdateWatchBtn();
      toast('检测到视频，点「播放器打开」');
    });
  }

  // Esc 关闭
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && zjBrowserOpen) {
      e.preventDefault();
      closeZjBrowser();
    }
  });
}

window.openZjBrowser = openZjBrowser;
window.closeZjBrowser = closeZjBrowser;

// ── 录制文件面板 ──────────────────────────────────────────────────────
function fmtSize(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024 * 1024) return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}

function fmtWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = Date.now();
  const diff = (now - ts) / 1000;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function bindRecPanelClose() {
  if (window.recWrapCloseBound) return;
  window.recWrapCloseBound = true;
  document.querySelectorAll('#recWrap .modal-x').forEach((b) => {
    b.addEventListener('click', closeModal);
  });
  const wrap = document.getElementById('recWrap');
  if (wrap) wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) closeModal(); });
}
bindRecPanelClose();

// 录制设置读写
async function loadRecSettings() {
  try {
    const s = await window.hx.getSettings();
    const rec = (s && s.settings && s.settings.recording) || {};
    const dirLabel = document.getElementById('recDirLabel');
    if (dirLabel) dirLabel.textContent = rec.dir ? rec.dir : '默认（视频同目录）';
    const fmt = document.getElementById('recFormat');
    if (fmt) fmt.value = rec.container === 'ts' ? 'ts' : 'mkv';
    const mh = document.getElementById('recMaxHours');
    if (mh) {
      const v = String(rec.maxHours || 2);
      // 没有对应选项就补一个
      if (![...mh.options].some((o) => o.value === v)) {
        const opt = document.createElement('option');
        opt.value = v; opt.textContent = v + ' 小时';
        mh.appendChild(opt);
      }
      mh.value = v;
    }

    // 截图设置
    const shot = (s && s.settings && s.settings.screenshot) || {};
    const sdLabel = document.getElementById('shotDirLabel');
    if (sdLabel) sdLabel.textContent = shot.dir ? shot.dir : '默认（视频同目录）';
    const sf = document.getElementById('shotFormat');
    if (sf) sf.value = shot.format === 'jpg' ? 'jpg' : 'png';
  } catch {}
}

async function saveRecSettings(patch) {
  try {
    const s = await window.hx.getSettings();
    const rec = Object.assign({}, (s && s.settings && s.settings.recording) || {}, patch);
    await window.hx.setSettings({ recording: rec });
    await loadRecSettings();
  } catch (e) {
    toast('保存失败：' + e.message);
  }
}

function initRecSettings() {
  document.getElementById('recFormat')?.addEventListener('change', (e) => {
    saveRecSettings({ container: e.target.value });
    toast('容器格式：' + e.target.value.toUpperCase());
  });
  document.getElementById('recMaxHours')?.addEventListener('change', (e) => {
    saveRecSettings({ maxHours: Number(e.target.value) });
    toast('时长上限：' + e.target.value + ' 小时');
  });
  document.getElementById('recPickDir')?.addEventListener('click', async () => {
    const r = await window.hx.pickDirectory?.().catch(() => null);
    if (r && r.ok && r.dir) {
      await saveRecSettings({ dir: r.dir });
      toast('已设置保存位置');
    }
  });
  document.getElementById('recResetDir')?.addEventListener('click', async () => {
    await saveRecSettings({ dir: '' });
    toast('已恢复默认位置');
  });

  // 截图设置
  document.getElementById('shotFormat')?.addEventListener('change', async (e) => {
    const s = await window.hx.getSettings();
    const shot = Object.assign({}, (s.settings.screenshot || {}), { format: e.target.value });
    await window.hx.setSettings({ screenshot: shot });
    toast('截图格式：' + e.target.value.toUpperCase());
  });
  document.getElementById('shotPickDir')?.addEventListener('click', async () => {
    const r = await window.hx.pickDirectory?.().catch(() => null);
    if (r && r.ok && r.dir) {
      const s = await window.hx.getSettings();
      const shot = Object.assign({}, (s.settings.screenshot || {}), { dir: r.dir });
      await window.hx.setSettings({ screenshot: shot });
      await loadRecSettings();
      toast('已设置截图位置');
    }
  });
  document.getElementById('shotResetDir')?.addEventListener('click', async () => {
    const s = await window.hx.getSettings();
    const shot = Object.assign({}, (s.settings.screenshot || {}), { dir: '' });
    await window.hx.setSettings({ screenshot: shot });
    await loadRecSettings();
    toast('已恢复默认位置');
  });
}

async function openRecPanel() {
  const wrap = document.getElementById('recWrap');
  if (!wrap) return;
  openModal(wrap);

  loadRecSettings();

  const list = document.getElementById('recList');
  const empty = document.getElementById('recEmpty');
  list.innerHTML = '';
  empty.style.display = 'none';

  let items = [];
  try {
    const r = await window.hx.recordingRecent();
    items = (r && r.list) || [];
  } catch {}

  if (!items.length) {
    empty.style.display = 'block';
    return;
  }

  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'av-item';
    const name = String(it.file).split(/[\\/]/).pop();
    el.innerHTML = `
      <div class="av-ico">▶</div>
      <div class="av-info">
        <div class="av-name"></div>
        <div class="av-meta">${fmtSize(it.size)} · ${fmtWhen(it.at)}</div>
      </div>
      <div class="av-dot"></div>
      <button class="rec-del" title="删除">×</button>`;
    el.querySelector('.av-name').textContent = name;
    el.title = it.file;

    el.querySelector('.rec-del')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`删除录制文件？\n${name}`)) return;
      const r = await window.hx.recordingDelete(it.file).catch(() => null);
      if (r && r.ok) {
        toast('已删除');
        openRecPanel();   // 刷新
      } else {
        toast('删除失败：' + (r && r.error ? r.error : '未知错误'));
      }
    });
    el.addEventListener('click', async () => {
      closeModal();
      await openFile(it.file);
    });
    // 右键：打开所在文件夹
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      window.hx.recordingOpenFolder(it.file).catch(() => {});
    });
    list.appendChild(el);
  }
}

// ── 录制 UI：状态同步 + 时长计时 ────────────────────────────────────────
let recTickTimer = null;
let recStartedAt = 0;

function startRecTick() {
  stopRecTick();
  recStartedAt = Date.now();
  recTickTimer = setInterval(() => {
    if (!S.recording) { stopRecTick(); return; }
    S.recordingSeconds = Math.floor((Date.now() - recStartedAt) / 1000);
    if (typeof renderRecording === 'function') renderRecording();
  }, 1000);
}
function stopRecTick() {
  if (recTickTimer) { clearInterval(recTickTimer); recTickTimer = null; }
}

function initRecordingUi() {
  if (!window.hx || !window.hx.onRecordingState) return;

  window.hx.onRecordingState((st) => {
    if (!st) return;
    if (st.active) {
      S.recording = true;
      startRecTick();
      if (typeof renderRecording === 'function') renderRecording();
    } else {
      S.recording = false;
      stopRecTick();
      if (typeof renderRecording === 'function') renderRecording();
      // 自动停止（源文件播完）时给个提示
      if (st.auto && st.size > 0) {
        toast(`录制完成（${(st.size / 1024 / 1024).toFixed(1)} MB）· Ctrl+Shift+R 查看`, 4000);
      }
    }
  });

  // 启动时同步一次（防止界面重载后状态丢失）
  window.hx.recordingStatus().then((r) => {
    if (r && r.active) {
      S.recording = true;
      recStartedAt = r.startedAt || Date.now();
      startRecTick();
      if (typeof renderRecording === 'function') renderRecording();
    }
  }).catch(() => {});
}

// ── 视频区鼠标交互（mpv 子窗口已设为鼠标穿透，事件全在这里处理）──────────
// ── 进度条点击/拖动跳转 ────────────────────────────────────────────────
function initProgressSeek() {
  const wrap = document.querySelector('.progress-wrap');
  const bar = document.getElementById('progress');
  if (!bar) return;

  // 键盘 seek（slider 语义）：←/→ 步进、Shift 精细、Home/End、PageUp/Down 跳 10%
  bar.addEventListener('keydown', (e) => {
    const dur = S.duration || 0;
    if (!(dur > 0)) return;
    const step = (P().seekStep ?? 5);
    const fine = (P().seekStepFine ?? 1);
    let handled = true;
    if (e.key === 'ArrowLeft') window.hx.seekRel(e.shiftKey ? -fine : -step);
    else if (e.key === 'ArrowRight') window.hx.seekRel(e.shiftKey ? fine : step);
    else if (e.key === 'Home') window.hx.seek(0);
    else if (e.key === 'End') window.hx.seek(Math.max(0, dur - 0.5));
    else if (e.key === 'PageUp') window.hx.seekRel(dur * 0.1);
    else if (e.key === 'PageDown') window.hx.seekRel(-dur * 0.1);
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); wake(); }
  });

  // 只保留这一套拖拽（旧的 seekFromEvent/window.on* 已删）：拖动中实时 seek，
  // mousemove 用 rAF 合并一帧内的多次事件，避免逐事件强制布局读 + 全量 render + IPC 风暴
  let seekRaf = 0;
  let pendingX = 0;
  const seekAt = (clientX) => {
    const r = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const dur = S.duration || 0;
    if (dur <= 0) return;
    const target = dur * pct;
    S.position = target;
    S.eof = false;
    render();
    window.hx.seek(target).catch(() => {});
  };
  const seekAtRaf = (clientX) => {
    pendingX = clientX;
    if (seekRaf) return;
    seekRaf = requestAnimationFrame(() => { seekRaf = 0; seekAt(pendingX); });
  };

  let seeking = false;

  bar.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    seeking = true;
    dragging = true;
    bar.classList.add('seeking');
    seekAt(e.clientX);
  });

  window.addEventListener('mousemove', (e) => {
    if (!seeking) return;
    seekAtRaf(e.clientX);
  });

  window.addEventListener('mouseup', () => {
    if (!seeking) return;
    seeking = false;
    dragging = false;
    if (seekRaf) { cancelAnimationFrame(seekRaf); seekRaf = 0; seekAt(pendingX); }
    bar.classList.remove('seeking');
  });

  // 进度条上滚轮微调（±1s）
  bar.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.hx.seekRel(e.deltaY < 0 ? 1 : -1).catch(() => {});
  }, { passive: false });
}

function initStageMouse() {
  const stage = document.getElementById('stage');
  if (!stage) return;

  let downAt = null;       // { x, y, t }
  let dragged = false;

  // 单击 / 拖拽判定
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea')) return;
    // 全屏时也允许（全屏下 stage 铺满）
    downAt = { x: e.screenX, y: e.screenY, t: Date.now() };
    dragged = false;
    dragActive = false;
  });

  window.addEventListener('mousemove', (e) => {
    if (!downAt) return;
    const dx = e.screenX - downAt.x;
    const dy = e.screenY - downAt.y;
    if (!dragged && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
      dragged = true;
      dragActive = true;
      if (window.hx && window.hx.dragBegin) window.hx.dragBegin().catch(() => {});
    }
    if (dragged) {
      // 节流到 ~60fps
      if (dragMoveTimer) return;
      dragMoveTimer = setTimeout(() => {
        dragMoveTimer = null;
        if (window.hx && window.hx.dragMoveToCursor) window.hx.dragMoveToCursor().catch(() => {});
      }, 16);
    }
  });

  const finish = (e) => {
    if (!downAt) return;
    const dt = Date.now() - downAt.t;
    const wasDrag = dragged;
    downAt = null;

    if (wasDrag) {
      dragActive = false;
      if (dragMoveTimer) { clearTimeout(dragMoveTimer); dragMoveTimer = null; }
      if (window.hx && window.hx.dragFinish) window.hx.dragFinish().catch(() => {});
    } else if (dt < 600) {
      // 单击 → 播放/暂停
      if (S.eof) { window.hx.seek(0); S.eof = false; S.position = 0; render(); }
      window.hx.toggle();
    }
  };

  stage.addEventListener('mouseup', finish);
  stage.addEventListener('mouseleave', (e) => { if (downAt) finish(e); });

  // 双击 → 全屏（只作用于画面区域，避免点按钮/输入框误触）
  stage.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a, input, select, textarea')) return;
    e.preventDefault();
    if (window.hx && window.hx.setFullscreen) {
      window.hx.isFullscreen().then((r) => {
        window.hx.setFullscreen(!(r && r.fullscreen)).catch(() => {});
      }).catch(() => {});
    }
  });

  // 滚轮音量/快进统一由 window wheel 处理，这里不再重复绑定（会双倍加减）

  // 右键 → 菜单
  stage.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showVideoMenu(e.clientX, e.clientY);
  });
}

function initMpvEvents() {
  if (!window.hx || !window.hx.onMpvEvent) return;

  window.hx.onMpvEvent((ev) => {
    if (!ev || !ev.name) return;

    switch (ev.name) {
      case 'rightclick': {
        // mpv 里按右键 → 在我们这层弹菜单
        const st = document.getElementById('stage');
        const r = st ? st.getBoundingClientRect() : { left: 200, top: 200, width: 800, height: 400 };
        showVideoMenu(
          Math.round(r.left + r.width / 2),
          Math.round(r.top + r.height / 3)
        );
        break;
      }
      case 'click':
        // Lua 判定为单击（250ms 内没有拖动）→ 播放/暂停
        if (S.eof) { window.hx.seek(0); S.eof = false; S.position = 0; render(); }
        window.hx.toggle();
        break;

      case 'dragstart':
        // 画面拖拽开始
        dragActive = true;
        if (window.hx && window.hx.dragBegin) window.hx.dragBegin().catch(() => {});
        break;

      case 'dragmove':
        // 画面拖拽中（节流到 ~60fps）
        if (!dragActive) break;
        if (dragMoveTimer) break;
        dragMoveTimer = setTimeout(() => {
          dragMoveTimer = null;
          if (window.hx && window.hx.dragMoveToCursor) window.hx.dragMoveToCursor().catch(() => {});
        }, 16);
        break;

      case 'dragend':
        dragActive = false;
        if (dragMoveTimer) { clearTimeout(dragMoveTimer); dragMoveTimer = null; }
        if (window.hx && window.hx.dragFinish) window.hx.dragFinish().catch(() => {});
        break;

      case 'prev':
        playPrev();
        break;
      case 'next':
        playNext();
        break;
      case 'mousepos': {
        const parts = String(ev.value || '').split(',');
        handleMpvMousePos(Number(parts[0]), Number(parts[1]));
        break;
      }
    }
  });
}

function initVideoMenu() {
  const stage = document.getElementById('stage');
  if (!stage) return;

  stage.addEventListener('contextmenu', (e) => {
    // 资源页/弹窗里不弹
    if (VIEW !== 'player' || curModal) return;
    e.preventDefault();
    e.stopPropagation();
    showVideoMenu(e.clientX, e.clientY);
  });

  // 点别处/滚动/切换视图关闭
  window.addEventListener('mousedown', (e) => {
    const el = document.getElementById('videoMenu');
    if (el && el.style.display === 'block' && !el.contains(e.target)) closeVideoMenu();
  }, true);
  window.addEventListener('scroll', closeVideoMenu, true);
  window.addEventListener('resize', closeVideoMenu);
}


// ── 自检：把运行状态写进 DOM，供外部自动化审计读取 ──────────────────────
// 默认只在启动后写一次（供审计脚本读取初始状态），不再每秒拼 JSON 写 DOM 属性；
// 需要持续刷新时由外部调用 window.__hxSelfCheck()，或加 ?hxSelfCheck=1 开启 5 秒间隔。
function publishSelfCheck() {
  try {
    const info = {
      hx: !!window.hx,
      hxKeys: window.hx ? Object.keys(window.hx).length : 0,
      hasPathForFile: !!(window.hx && window.hx.pathForFile),
      hasExpandPaths: !!(window.hx && window.hx.expandPaths),
      hasOpenExternal: !!(window.hx && window.hx.openExternal),
      hasSubTranslate: !!(window.hx && window.hx.subTranslate),
      hasRecordToggle: !!(window.hx && window.hx.recordToggle),
      playlistReady: !!window.Playlist,
      plCount: (window.__pl && window.__pl.length) || 0,
      mediaLoaded: !!S.file,
      duration: S.duration || 0,
      position: S.position || 0,
      speed: S.speed || 1,
      paused: !!S.paused,
      eof: !!S.eof,
      view: VIEW,
      ts: Date.now(),
    };
    document.documentElement.setAttribute('data-selfcheck', JSON.stringify(info));
  } catch (e) {
    document.documentElement.setAttribute('data-selfcheck', JSON.stringify({ err: String(e) }));
  }
}
setTimeout(publishSelfCheck, 300);
if (location.search.includes('hxSelfCheck=1')) setInterval(publishSelfCheck, 5000);

// 暴露给测试用（不依赖 preload）
window.__hxSelfCheck = publishSelfCheck;

// ── 调试 / 自动化接口（仅用于本地验证，不对外暴露网络能力）──────────────
window.__hxDebug = {
  /** 用路径数组填充播放列表（测试拖拽、右键菜单用） */
  fillPlaylist(paths) {
    if (!PL) PL = window.Playlist ? new window.Playlist() : null;
    if (!PL) return false;
    PL.setItems(paths || ['A.mp4', 'B.mp4', 'C.mp4']);
    PL.index = 0;
    window.__pl = PL;
    togglePlaylistPanel(true);
    renderPlaylist();
    return true;
  },
  /** 读取播放列表当前顺序 */
  playlistOrder() {
    return PL ? PL.items.map((x) => x.title) : [];
  },
  /** 直接调用 move，验证排序逻辑 */
  moveItem(from, to) {
    if (!PL) return false;
    const r = PL.move(from, to);
    renderPlaylist();
    return r;
  },
  /** 打开列表右键菜单 */
  openMenu(index) {
    const el = document.querySelector(`#plList .pl-item[data-i="${index}"]`);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    showPlMenu(Math.round(r.left + 20), Math.round(r.top + 10), index);
    return true;
  },
  /** 读取播放列表右键菜单项（排除画面菜单） */
  menuItems() {
    const m = document.querySelector('body > .ctx-menu:not(.video-menu)');
    return m ? [...m.querySelectorAll('.ctx-item')].map((x) => x.textContent.trim()) : [];
  },
  closeMenu() { closePlMenu(); closeVideoMenu(); return true; },

  // ── 第5轮新增 ──
  /** 打开画面右键菜单 */
  openVideoMenu(x = 300, y = 300) { showVideoMenu(x, y); return true; },
  /** 读取画面菜单项 */
  videoMenuItems() {
    const el = document.getElementById('videoMenu');
    return el ? [...el.querySelectorAll('.ctx-item')].map((x) => x.textContent.trim()) : [];
  },
  closeVideoMenu() { closeVideoMenu(); },
  /** 模拟触发记忆播放卡片 */
  showResume(info) {
    showResumeCard(info || {
      file: 'D:\\demo\\episode01.mkv',
      pos: 1287,
      dur: 3540,
    });
    return true;
  },
  /** 卡片状态 */
  resumeCardState() {
    const c = document.getElementById('resumeCard');
    return {
      exists: !!c,
      visible: c ? c.classList.contains('on') : false,
      info: document.getElementById('rcInfo')?.textContent || '',
    };
  },
  hideResume() { hideResumeCard(); },
  /** 模拟 mpv 上报鼠标位置（测试全屏控制栏弹出用） */
  simulateMousePos(x, y) {
    handleMpvMousePos(x, y);
    return true;
  },

  // ── 第10轮：排序 ──
  /** 打开排序菜单 */
  openSortMenu() {
    if (!els.plSort) return false;
    showSortMenu(els.plSort);
    return true;
  },
  /** 读取排序菜单项 */
  sortMenuItems() {
    const m = document.querySelector('.sort-menu');
    return m ? [...m.querySelectorAll('.ctx-item')].map((x) => x.textContent.trim()) : [];
  },
  closeSortMenu() { closeSortMenu(); return true; },
  /** 直接排序（测试用）*/
  async sortBy(by, dir) {
    if (!PL) return false;
    let meta = {};
    if ((by === 'mtime' || by === 'size') && window.hx && window.hx.statMany) {
      try { meta = await window.hx.statMany(PL.items.map((x) => x.path)) || {}; } catch {}
    }
    const r = PL.sortBy(by, dir, meta);
    renderPlaylist();
    return r;
  },
  /** 反转顺序 */
  reverseOrder() {
    if (!PL) return false;
    PL.items.reverse();
    PL.index = PL.items.length - 1 - PL.index;
    PL._reshuffle();
    renderPlaylist();
    return true;
  },
};

// ── 启动 ────────────────────────────────────────────────────────────────
initBrand();
initAiPanel();
initHelp();
initResumeCard();
initVideoMenu();
initRecordingUi();
initRecSettings();

document.getElementById('recOpenDir')?.addEventListener('click', () => {
  window.hx.recordingOpenFolder().catch(() => {});
});
initProgressSeek();
initStageMouse();
initMpvEvents();

// 命令行传入的文件已由 engine:init 里的 playPendingFile() 自动播放（main.js:2243），这里不再重复调 openPending()
initZjBrowser();
initAvPanel();
initErrorBar();
initWindowDrag();
initVideoRectSync();
// v14：libmpv 渲染服务 → canvas 显示
initCanvasVideo();
// 内嵌浏览器（追剧资源）全屏时隐藏顶栏，否则全屏画面上会压着一行软件标题
function applyHtmlFullscreen(isFs) {
  document.body.classList.toggle('html-fullscreen', isFs);
  if (els.topbar) els.topbar.classList.toggle('hidden', isFs);
  if (els.controls) els.controls.classList.toggle('view-hidden', isFs);
}
document.addEventListener('fullscreenchange', () => {
  applyHtmlFullscreen(document.fullscreenElement != null);
});
if (window.hx && window.hx.onHtmlFullscreen) {
  window.hx.onHtmlFullscreen((v) => applyHtmlFullscreen(!!v));
}
startFullscreenSync();
init();
bootAfterEngine();
