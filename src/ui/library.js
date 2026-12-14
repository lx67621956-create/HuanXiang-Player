/**
 * library.js — 媒体库（最近播放 + 观看进度）
 *
 * 数据来源：
 *   settings.resume   { [path]: { pos, dur, at } }  观看进度
 *   settings.recent   [path, ...]                   最近打开顺序
 */
'use strict';

let LIB_ITEMS = [];
let LIB_Q = '';
let LIB_UNFINISHED = false;

function libEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function libFmt(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function libBaseName(p) {
  return String(p || '').split(/[\\/]/).pop() || '';
}

/** 路径比较用的规范化：统一分隔符和大小写（Windows） */
function libNorm(p) {
  return String(p || '').replace(/\//g, '\\').toLowerCase();
}

function libExt(p) {
  const m = String(p || '').match(/\.([a-zA-Z0-9]+)$/);
  return m ? m[1].toLowerCase() : '';
}

// 媒体扩展名判定走 formats.js 单一事实来源（主进程经 state:load 注入 EXT_RE 字符串）：
// 过去这里手写 33 项正则，150 项格式里 118 项（如 mxf/hevc/mka）播完后永不显示在媒体库
let LIB_MEDIA_RE = null;
function libIsMedia(p) {
  const s = String(p || '');
  if (LIB_MEDIA_RE) {
    try { if (LIB_MEDIA_RE.test(s)) return true; } catch {}
  }
  // 兜底：仍按常见视频/音频（不含字幕文件单独卡片，但保留兼容）
  return /\.(mp4|mkv|avi|mov|flv|wmv|webm|ts|m2ts|mpg|mpeg|rmvb|rm|3gp|m4v|ogv|mp3|flac|wav|aac|m4a|ogg|opus|wma|ape|alac|wv|flac|mka)$/i.test(s);
}

function libTimeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo} 个月前`;
  return `${Math.floor(mo / 12)} 年前`;
}

/** 读取媒体库数据 */
async function loadLibrary() {
  try {
    const s = await window.hx.getSettings();
    const st = (s && s.settings) || {};
    const resume = st.resume || {};
    const recent = st.recent || [];
    // 手动从媒体库移除的文件：目录扫描补全时不再加回来
    const hidden = new Set((st.libraryHidden || []).map(libNorm));
    const isHidden = (p) => hidden.has(libNorm(p));

    // 以 resume 为主，补上 recent 里没有进度的
    const seen = new Set();
    const items = [];

    // 媒体判定见 libIsMedia（formats.js 单一来源经 state:load 注入；此处只做垃圾路径过滤）
    let mediaReStr = st && st.mediaExtReStr;
    if (mediaReStr) {
      try { LIB_MEDIA_RE = new RegExp(mediaReStr, 'i'); } catch { LIB_MEDIA_RE = null; }
    }
    const isJunk = (p) => {
      const s = String(p).toLowerCase().replace(/\\/g, '/');
      if (s.includes('/temp/') || s.includes('/tmp/') ||
          s.includes('hx-testfmt') || s.includes('hx-inst') ||
          s.includes('/appdata/local/temp/')) return true;
      if (!libIsMedia(s)) return true;
      return false;
    };
    // 本应用录制的文件（xxx_录制_yyy.mkv）：默认折叠起来，
    // 否则每录一次就多一张卡片，把真正的影片全挤下去
    const isRecording = (p) => /_录制_\d{8}_\d{6}\.(mkv|ts|mp4)$/i.test(String(p));
    const SHOW_RECORDINGS = false;   // 录制文件在「录制」面板里管，不混进媒体库
    const dropIfRecording = (p) => !SHOW_RECORDINGS && isRecording(p);

    for (const [path, info] of Object.entries(resume)) {
      if (!path || isHidden(path) || isJunk(path) || dropIfRecording(path)) continue;
      seen.add(libNorm(path));
      const pos = Number(info && info.pos) || 0;
      const dur = Number(info && info.dur) || 0;
      const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
      items.push({
        path,
        name: libBaseName(path),
        ext: libExt(path),
        pos, dur, pct,
        at: (info && info.at) || 0,
        finished: dur > 0 && pos >= dur - 10,
      });
    }

    // recent 里但 resume 没有的，也列出来（未播放过或刚打开）
    for (const path of recent) {
      if (!path || isHidden(path) || isJunk(path) || dropIfRecording(path) || seen.has(libNorm(path))) continue;
      seen.add(libNorm(path));
      items.push({
        path,
        name: libBaseName(path),
        ext: libExt(path),
        pos: 0, dur: 0, pct: 0,
        at: 0,
        finished: false,
      });
    }

    // 按时间倒序
    items.sort((a, b) => (b.at || 0) - (a.at || 0));

    // 如果历史记录太少（比如被清理过），扫描常用目录补全
    if (items.length < 8) {
      try {
        const scanned = await window.hx.scanMediaDirs?.();
        for (const f of (scanned && scanned.list) || []) {
          const p = f.path || f;
          if (!p || isHidden(p) || seen.has(libNorm(p)) || isJunk(p) || dropIfRecording(p)) continue;
          seen.add(libNorm(p));
          items.push({
            path: p,
            name: libBaseName(p),
            ext: libExt(p),
            pos: 0,
            dur: Number(f.size ? 0 : 0),
            pct: 0,
            at: Number(f.mtime) || 0,
            finished: false,
            scanned: true,
            size: f.size,
          });
        }
        if (scanned && scanned.list && scanned.list.length) {
          items.sort((a, b) => (b.at || 0) - (a.at || 0));
        }
      } catch {}
    }

    LIB_ITEMS = items;
  } catch (e) {
    console.warn('[library] load failed', e);
    LIB_ITEMS = [];
  }
  return LIB_ITEMS;
}

function libFilter() {
  const q = LIB_Q.trim().toLowerCase();
  return LIB_ITEMS.filter((it) => {
    if (LIB_UNFINISHED && (it.finished || it.pct <= 0)) return false;
    if (!q) return true;
    return it.name.toLowerCase().includes(q);
  });
}

function renderLibrary() {
  const grid = document.getElementById('libGrid');
  const empty = document.getElementById('libEmpty');
  if (!grid) return;

  const list = libFilter();

  if (!list.length) {
    grid.innerHTML = '';
    if (empty) {
      empty.hidden = false;
      empty.textContent = LIB_ITEMS.length
        ? '没有匹配的记录'
        : '还没有观看记录，播放过的文件会出现在这里';
    }
    return;
  }
  if (empty) empty.hidden = true;

  grid.innerHTML = list.map((it) => {
    const pct = Math.max(0, Math.min(100, it.pct));
    const badge = it.finished
      ? '<span class="lib-badge done">已看完</span>'
      : pct > 0
        ? `<span class="lib-badge prog">看到 ${pct.toFixed(0)}%</span>`
        : '<span class="lib-badge new">未播放</span>';
    return `
      <article class="lib-card" data-path="${libEsc(it.path)}">
        <div class="lib-thumb">
          <span class="lib-ext">${libEsc((it.ext || '?').toUpperCase())}</span>
          <div class="lib-progress"><i style="width:${pct}%"></i></div>
        </div>
        <div class="lib-body">
          <div class="lib-name" title="${libEsc(it.path)}">${libEsc(it.name)}</div>
          <div class="lib-meta">
            ${it.dur > 0 ? `<span>${libFmt(it.pos)} / ${libFmt(it.dur)}</span>` : '<span>—</span>'}
            ${badge}
          </div>
          <div class="lib-time">${libEsc(libTimeAgo(it.at))}</div>
        </div>
        <button class="lib-del" data-del="${libEsc(it.path)}" title="从媒体库移除">×</button>
      </article>`;
  }).join('');

  // 点击播放
  grid.querySelectorAll('.lib-card').forEach((el) => {
    el.addEventListener('click', async (e) => {
      if (e.target.closest('.lib-del')) return;
      const p = el.dataset.path;
      if (!p) return;
      await openFile(p);
      switchView('player');
    });
  });

  // 移除记录
  grid.querySelectorAll('.lib-del').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const p = btn.dataset.del;
      if (!p) return;
      try {
        const s = await window.hx.getSettings();
        const st = (s && s.settings) || {};
        const resume = { ...(st.resume || {}) };
        const key = libNorm(p);
        const recent = (st.recent || []).filter((x) => libNorm(x) !== key);
        for (const k of Object.keys(resume)) {
          if (libNorm(k) === key) delete resume[k];
        }
        // 扫描补全出来的文件不在 resume/recent 里，必须记入隐藏名单才删得掉
        const libraryHidden = [
          ...(st.libraryHidden || []).filter((x) => libNorm(x) !== key),
          String(p).replace(/\//g, '\\'),
        ].slice(-200);
        await window.hx.setSettings({ resume, recent, libraryHidden });
        await loadLibrary();
        renderLibrary();
        toast('已从媒体库移除');
      } catch {}
    });
  });
}

async function initLibrary() {
  await loadLibrary();

  const inp = document.getElementById('libSearch');
  if (inp && !inp._bound) {
    inp._bound = true;
    let t = null;
    inp.oninput = () => {
      clearTimeout(t);
      t = setTimeout(() => { LIB_Q = inp.value; renderLibrary(); }, 150);
    };
  }

  const fb = document.getElementById('libFilterUnfinished');
  if (fb && !fb._bound) {
    fb._bound = true;
    fb.onclick = () => {
      LIB_UNFINISHED = !LIB_UNFINISHED;
      fb.classList.toggle('on', LIB_UNFINISHED);
      renderLibrary();
    };
  }

  const cb = document.getElementById('libClear');
  if (cb && !cb._bound) {
    cb._bound = true;
    cb.onclick = async () => {
      if (!confirm('确定清空全部观看记录吗？（不会删除视频文件）')) return;
      try {
        await window.hx.setSettings({ resume: {}, recent: [] });
        await loadLibrary();
        renderLibrary();
        toast('已清空观看记录');
      } catch {}
    };
  }

  renderLibrary();
}

// 调试接口
window.__libDebug = {
  count: () => LIB_ITEMS.length,
  items: () => LIB_ITEMS.map((x) => ({ name: x.name, pct: Math.round(x.pct), finished: x.finished })),
  reload: async () => { await loadLibrary(); renderLibrary(); return LIB_ITEMS.length; },
  unfinished: (v) => { LIB_UNFINISHED = !!v; renderLibrary(); },
  cards: () => document.querySelectorAll('#libGrid .lib-card').length,
};

window.initLibrary = initLibrary;
window.renderLibrary = renderLibrary;
