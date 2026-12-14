/**
 * zhuiju.js — 追剧资源导航（内嵌 awesome-zhuiju-free 数据）
 *
 * 数据来源：https://github.com/laoma528/awesome-zhuiju-free
 * 许可：CC BY 4.0
 *
 * 本模块只做「索引与展示」，不托管、不代理、不缓存任何第三方内容。
 * 点击资源 → 用系统浏览器打开（经主进程域名白名单校验）。
 */
'use strict';

const ZJ_CATS = {
  // 能直接看片的排前面
  online_video:  { label: '在线影视',   ico: '🎬', watch: true },
  video_app:     { label: '影视 APP',   ico: '📱', watch: true },
  cloud_search:  { label: '网盘搜索',   ico: '🔍', watch: true },
  magnet_search: { label: '磁力 & BT',  ico: '🧲', watch: true },
  subtitles:     { label: '字幕资源',   ico: '💬', watch: true },
  subscription:  { label: '直播源',     ico: '📡', watch: true },
  player:        { label: 'TVBox / 影视仓', ico: '📺', watch: false },
  tvbox_config:  { label: 'TVBox 配置', ico: '⚙️', watch: false },
  open_source:   { label: '开源项目',   ico: '🐙', watch: false },
};

// 能直接看片的分类（默认只显示这些）
const WATCH_CATS = Object.keys(ZJ_CATS).filter((k) => ZJ_CATS[k].watch);

const ZJ_STATUS = {
  recommended: { text: '推荐', cls: 'ok' },
  caution:     { text: '注意', cls: 'warn' },
  removed:     { text: '已下架', cls: 'bad' },
  pending:     { text: '待验证', cls: 'dim' },
};

const ZJ_RISK = {
  low: { text: '低', cls: 'ok' },
  medium: { text: '中', cls: 'warn' },
  high: { text: '高', cls: 'bad' },
  unknown: { text: '未知', cls: 'dim' },
};

let ZJ_DATA = null;     // 原始资源数组（加载失败保持 null 以便重试）
let ZJ_LOAD_FAILED = false;
let ZJ_FILTERED = [];   // 当前过滤结果
let ZJ_CAT = '';        // 当前分类
let ZJ_Q = '';          // 搜索词
let ZJ_FAV_ONLY = false;    // 只看收藏
let ZJ_RECENT_ONLY = false; // 只看最近
let ZJ_FAV = [];        // 收藏的 id
let ZJ_RECENT = [];     // 最近打开 [{id,name,url,at}]

// ── 收藏 / 最近 持久化 ──────────────────────────────────────────────────
async function loadZjPrefs() {
  try {
    if (window.hx && window.hx.getSettings) {
      const s = await window.hx.getSettings();
      const z = (s && s.settings && s.settings.zhuiju) || {};
      ZJ_FAV = Array.isArray(z.favorites) ? z.favorites.slice() : [];
      ZJ_RECENT = Array.isArray(z.recent) ? z.recent.slice() : [];
      ZJ_CAT = z.lastCategory || '';
    }
  } catch (e) {
    console.warn('[zhuiju] prefs load failed', e);
  }
}

async function saveZjPrefs() {
  try {
    if (window.hx && window.hx.setSettings) {
      await window.hx.setSettings({
        zhuiju: { favorites: ZJ_FAV, recent: ZJ_RECENT, lastCategory: ZJ_CAT },
      });
    }
  } catch (e) {
    console.warn('[zhuiju] prefs save failed', e);
  }
}

function isFav(id) { return ZJ_FAV.includes(id); }

async function toggleFav(id) {
  const i = ZJ_FAV.indexOf(id);
  if (i >= 0) ZJ_FAV.splice(i, 1);
  else ZJ_FAV.unshift(id);
  await saveZjPrefs();
  zhuijuFilter();
  return i < 0;
}

async function pushZjRecent(res) {
  if (!res || !res.id) return;
  ZJ_RECENT = ZJ_RECENT.filter((x) => x.id !== res.id);
  ZJ_RECENT.unshift({
    id: res.id,
    name: res.name,
    url: res.url,
    at: Date.now(),
  });
  if (ZJ_RECENT.length > 30) ZJ_RECENT.length = 30;
  await saveZjPrefs();
}

// ── 数据加载 ────────────────────────────────────────────────────────────
async function loadZhuiju() {
  if (ZJ_DATA) return ZJ_DATA;
  // 注意：本文件在 src/ui/ 下，数据在 src/data/ 下，必须用 ../
  const CANDIDATES = [
    '../data/zhuiju-resources.json',
    './data/zhuiju-resources.json',
    'data/zhuiju-resources.json',
  ];
  let lastErr = null;
  for (const url of CANDIDATES) {
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) { lastErr = new Error(url + ' -> HTTP ' + res.status); continue; }
      const j = await res.json();
      const arr = Array.isArray(j.resources) ? j.resources : Array.isArray(j) ? j : [];
      if (!arr.length) { lastErr = new Error(url + ' -> 空数据'); continue; }
      ZJ_DATA = arr.filter((x) => x && x.name && x.url);
      // 排序：能直接看片的分类优先；同分类内推荐优先、评分高的优先
      const catRank = (r) => {
        const i = WATCH_CATS.indexOf(r.category);
        return i < 0 ? 999 : i;
      };
      ZJ_DATA.sort((a, b) => {
        const ca = catRank(a), cb = catRank(b);
        if (ca !== cb) return ca - cb;
        const sa = (a.verification && a.verification.status) === 'recommended' ? 1 : 0;
        const sb = (b.verification && b.verification.status) === 'recommended' ? 1 : 0;
        if (sa !== sb) return sb - sa;
        const st = (x) => (x.scores ? Object.values(x.scores).reduce((p, c) => p + c, 0) : 0);
        return st(b) - st(a);
      });
      console.log('[zhuiju] loaded', ZJ_DATA.length, 'from', url);
      return ZJ_DATA;
    } catch (e) {
      lastErr = e;
    }
  }
  console.error('[zhuiju] load failed:', lastErr && lastErr.message);
  // 失败不写缓存（保持 null）：下次切到追剧页还会重试，而不是本会话永远空、
  // 且把「加载失败」误显示成「没有匹配的资源」
  ZJ_LOAD_FAILED = true;
  return null;
}

function zjStars(scores) {
  if (!scores) return '';
  const vals = Object.values(scores).filter((v) => typeof v === 'number');
  if (!vals.length) return '';
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const n = Math.round(avg);
  return '★'.repeat(Math.max(0, Math.min(5, n))) + '☆'.repeat(Math.max(0, 5 - n));
}

function zjInitial(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  // 英文取首字母，中文取首字
  return /[a-zA-Z]/.test(s[0]) ? s[0].toUpperCase() : s[0];
}

function zjEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function zjHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

function renderZhuiju() {
  const grid = document.getElementById('zjGrid');
  const empty = document.getElementById('zjEmpty');
  if (!grid) return;

  if (!ZJ_FILTERED.length) {
    grid.innerHTML = '';
    if (empty) {
      empty.hidden = false;
      // 加载失败与搜索无结果分开显示，别让用户以为是没匹配的资源而放弃重试
      empty.textContent = ZJ_LOAD_FAILED
        ? '资源加载失败，请检查网络后切回本页重试'
        : '没有匹配的资源';
    }
    return;
  }
  if (empty) empty.hidden = true;

  grid.innerHTML = ZJ_FILTERED.map((r) => {
    const cat = ZJ_CATS[r.category] || { label: r.category || '其他', ico: '•' };
    const st = ZJ_STATUS[(r.verification && r.verification.status) || 'pending'] || ZJ_STATUS.pending;
    const risk = ZJ_RISK[(r.risks && r.risks.copyright) || 'unknown'] || ZJ_RISK.unknown;
    const stars = zjStars(r.scores);
    const desc = r.summary_short || r.summary || '';
    const fav = isFav(r.id);
    const isWatch = WATCH_CATS.includes(r.category);
    return `
      <article class="zj-card${isWatch ? ' watchable' : ''}" data-url="${zjEsc(r.url)}" data-name="${zjEsc(r.name)}" data-id="${zjEsc(r.id)}">
        <div class="zj-card-top">
          <div class="zj-avatar">${zjEsc(zjInitial(r.name))}</div>
          <div class="zj-main">
            <div class="zj-name" title="${zjEsc(r.name)}">${zjEsc(r.name)}</div>
            <div class="zj-url">${zjEsc(zjHost(r.url))}</div>
          </div>
          <button class="zj-fav${fav ? ' on' : ''}" data-fav="${zjEsc(r.id)}" title="${fav ? '取消收藏' : '收藏'}">${fav ? '★' : '☆'}</button>
          <span class="zj-badge ${st.cls}">${st.text}</span>
        </div>
        <div class="zj-desc">${zjEsc(desc)}</div>
        <div class="zj-meta">
          <span class="zj-cat">${cat.ico} ${zjEsc(cat.label)}</span>
          ${stars ? `<span class="zj-stars" title="推荐指数">${stars}</span>` : ''}
          <span class="zj-risk ${risk.cls}" title="版权风险">版 ${risk.text}</span>
          ${isWatch ? '<span class="zj-go">去看 →</span>' : ''}
        </div>
      </article>`;
  }).join('');

  // 点击打开
  grid.querySelectorAll('.zj-card').forEach((el) => {
    el.addEventListener('click', async (e) => {
      // 点收藏按钮不触发打开
      if (e.target.closest('.zj-fav')) return;
      const url = el.dataset.url;
      const name = el.dataset.name;
      const id = el.dataset.id;
      if (!url) return;
      // 打开内置浏览器（不跳转外部）
      if (typeof window.openZjBrowser === 'function') {
        window.openZjBrowser(url, name);
        const res = ZJ_DATA.find((x) => x.id === id);
        if (res) await pushZjRecent(res);
      } else if (window.hx && window.hx.openExternal) {
        await window.hx.openExternal(url).catch(() => null);
      } else {
        window.open(url, '_blank');
      }
    });
  });

  // 收藏按钮
  grid.querySelectorAll('.zj-fav').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.fav;
      const nowFav = await toggleFav(id);
      toast(nowFav ? '已收藏' : '已取消收藏');
    });
  });
}

function zhuijuFilter() {
  const q = ZJ_Q.trim().toLowerCase();

  // 「最近」模式：按最近打开的 id 顺序展示
  if (ZJ_RECENT_ONLY) {
    const ids = ZJ_RECENT.map((x) => x.id);
    ZJ_FILTERED = ids
      .map((id) => (ZJ_DATA || []).find((r) => r.id === id))
      .filter(Boolean);
    renderZhuiju();
    return;
  }

  ZJ_FILTERED = (ZJ_DATA || []).filter((r) => {
    // 默认只显示「能直接看片」的分类；选了具体分类则不受限
    if (!ZJ_CAT && !WATCH_CATS.includes(r.category)) return false;
    if (ZJ_CAT && r.category !== ZJ_CAT) return false;
    if (ZJ_FAV_ONLY && !isFav(r.id)) return false;
    if (!q) return true;
    const hay = [
      r.name, r.summary, r.summary_short, r.url,
      (r.tags || []).join(' '),
      (r.verification && r.verification.notes) || '',
    ].join(' ').toLowerCase();
    return hay.includes(q);
  });
  renderZhuiju();
}

async function initZhuiju() {
  await loadZhuiju();
  await loadZjPrefs();

  // 分类下拉
  const sel = document.getElementById('zjCat');
  if (sel) {
    const cats = {};
    for (const r of ZJ_DATA) cats[r.category] = (cats[r.category] || 0) + 1;

    // 「全部」只统计能直接看片的
    const watchTotal = ZJ_DATA.filter((r) => WATCH_CATS.includes(r.category)).length;
    const opts = [`<option value="">全部可看（${watchTotal}）</option>`];

    // 能看片的分类按预设顺序排
    for (const k of WATCH_CATS) {
      if (!cats[k]) continue;
      const c = ZJ_CATS[k];
      opts.push(`<option value="${zjEsc(k)}">${c.ico} ${zjEsc(c.label)}（${cats[k]}）</option>`);
    }
    // 其余分类放最后
    const rest = Object.keys(cats).filter((k) => !WATCH_CATS.includes(k))
      .sort((a, b) => cats[b] - cats[a]);
    if (rest.length) {
      opts.push('<option value="" disabled>─────── 工具 / 配置 ───────</option>');
      for (const k of rest) {
        const c = ZJ_CATS[k] || { label: k, ico: '' };
        opts.push(`<option value="${zjEsc(k)}">${c.ico} ${zjEsc(c.label)}（${cats[k]}）</option>`);
      }
    }

    sel.innerHTML = opts.join('');
    sel.value = ZJ_CAT || '';
    sel.onchange = () => { ZJ_CAT = sel.value; saveZjPrefs(); zhuijuFilter(); };
  }

  // 搜索框（防抖）
  const inp = document.getElementById('zjSearch');
  if (inp) {
    let t = null;
    inp.oninput = () => {
      clearTimeout(t);
      t = setTimeout(() => { ZJ_Q = inp.value; zhuijuFilter(); }, 160);
    };
  }

  // 只看收藏
  const favBtn = document.getElementById('zjFavFilter');
  if (favBtn) {
    favBtn.onclick = () => {
      ZJ_FAV_ONLY = !ZJ_FAV_ONLY;
      if (ZJ_FAV_ONLY) ZJ_RECENT_ONLY = false;
      favBtn.classList.toggle('on', ZJ_FAV_ONLY);
      const rb = document.getElementById('zjRecentFilter');
      if (rb) rb.classList.remove('on');
      zhuijuFilter();
    };
  }

  // 只看最近
  const recBtn = document.getElementById('zjRecentFilter');
  if (recBtn) {
    recBtn.onclick = () => {
      ZJ_RECENT_ONLY = !ZJ_RECENT_ONLY;
      if (ZJ_RECENT_ONLY) ZJ_FAV_ONLY = false;
      recBtn.classList.toggle('on', ZJ_RECENT_ONLY);
      const fb = document.getElementById('zjFavFilter');
      if (fb) fb.classList.remove('on');
      zhuijuFilter();
    };
  }

  // 仓库链接
  const repo = document.getElementById('zjRepo');
  if (repo) {
    repo.onclick = async (e) => {
      e.preventDefault();
      if (window.hx && window.hx.openRepo) {
        const r = await window.hx.openRepo('https://github.com/laoma528/awesome-zhuiju-free').catch(() => null);
        if (r && r.ok) return;
      }
      toast('请手动访问 GitHub');
    };
  }

  zhuijuFilter();
}

// 供调试 / 测试
window.__zjDebug = {
  favs: () => ZJ_FAV.slice(),
  recent: () => ZJ_RECENT.slice(),
  toggleFav: (id) => toggleFav(id),
  favOnly: (v) => { ZJ_FAV_ONLY = !!v; zhuijuFilter(); },
  recentOnly: (v) => { ZJ_RECENT_ONLY = !!v; zhuijuFilter(); },
  pushRecent: (id) => {
    const r = (ZJ_DATA || []).find((x) => x.id === id);
    return r ? pushZjRecent(r).then(() => true) : Promise.resolve(false);
  },
  count: () => ZJ_FILTERED.length,
  total: () => (ZJ_DATA || []).length,
};

window.initZhuiju = initZhuiju;
window.renderZhuiju = renderZhuiju;
