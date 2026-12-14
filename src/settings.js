/**
 * settings.js — 用户设置持久化
 * 存放于 userData/settings.json
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  screenshot: {
    dir: '',              // 空 = 视频同目录
    format: 'png',        // png | jpg
    copyPath: true,       // 截图后把路径复制到剪贴板
  },
  recording: {
    dir: '',              // 空 = 视频同目录
    container: 'mkv',     // mkv | ts
  },
  ai: {
    // OpenAI 兼容接口，用户自己填
    baseURL: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',           // 翻译用
    transcribeModel: 'whisper-1',   // 语音识别用
    targetLang: '简体中文',
    bilingual: true,                // 双语字幕
    maxBatch: 30,
  },
  player: {
    seekStep: 5,          // ← → 步长（秒）
    seekStepFine: 1,      // Shift+← → 步长
    volumeStep: 5,
    speedSteps: [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4],
    volume: 100,
    muted: false,
    vizMode: 'auto',      // auto = 仅音频文件显示；off = 关闭
    vizStyle: 'aurora',   // bars|ring|wave|kaleido|tunnel|particles|aurora|terrain|pulse|ink|vinyl|bauhaus|milkdrop
    deband: false,        // 视频去色带
    eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],  // 10 段均衡器增益 dB
    eqAudioDelay: 0,      // 音频延迟（秒）
    eqReplaygain: 'no',   // no | track | album
    audioDevice: '',      // mpv audio-device 名称；空 = 自动
    renderQuality: '1080', // 渲染服务输出：720 | 1080（宽高 1280x720 / 1920x1080）
  },
  // 追剧资源：收藏与最近打开
  zhuiju: {
    favorites: [],        // 资源 id 数组
    recent: [],           // { id, name, url, at } 最近打开
    lastCategory: '',     // 上次筛选的分类
  },
  // 字幕翻译断点续传缓存 { [文件hash]: { batches: {...}, updatedAt } }
  subCache: {},
  // 每个文件的播放速度记忆 { [path]: speed }
  speedMemo: {},
  // 媒体库手动移除的文件（目录扫描补全时跳过；再次播放会自动恢复）
  libraryHidden: [],
  // 字幕样式
  subStyle: {
    fontSize: 55,
    color: '#ffffff',
    borderColor: '#000000',
    borderSize: 3,
    marginY: 24,
    bold: false,
    assOverride: false,
  },
  // 窗口状态
  window: {
    width: 1280,
    height: 760,
    x: null,
    y: null,
    maximized: false,
  },
};

let cache = null;
let filePath = null;

function init(userDataDir) {
  filePath = path.join(userDataDir, 'settings.json');
  cache = deepMerge(structuredClone(DEFAULTS), readRaw());
  return cache;
}

function readRaw() {
  try {
    if (fs.existsSync(filePath)) {
      const t = fs.readFileSync(filePath, 'utf8');
      try {
        return JSON.parse(t);
      } catch (e) {
        // JSON 损坏：先备份损坏文件再用默认值，避免下次保存静默覆盖用户全部设置且无恢复点
        try {
          const bak = filePath + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
          fs.copyFileSync(filePath, bak);
          console.error('[settings] settings.json 损坏，已备份到', bak, '—', e.message);
        } catch (be) {
          console.error('[settings] settings.json 损坏且备份失败:', e.message, be.message);
        }
        return {};
      }
    }
  } catch (e) {
    console.error('[settings] 读取设置失败（用默认）:', e.message);
  }
  return {};
}

const DANGER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(base, extra) {
  for (const [k, v] of Object.entries(extra || {})) {
    // 原型污染拦截：__proto__/constructor/prototype 一律跳过（每一层都查）
    if (DANGER_KEYS.has(k)) continue;
    // 默认分区为对象时，null/非对象不能覆盖（会让 ai/player 等变 null，下游解引用必崩）
    const cur = base[k];
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        deepMerge(cur, v);
      }
      // v 为 null/标量/数组：保留默认对象，不覆盖
      continue;
    }
    // 标量默认：类型不一致时回退默认为，避免坏类型静默入缓存
    if (cur !== undefined && cur !== null && typeof v !== typeof cur) {
      continue;
    }
    if (v === undefined) continue;
    base[k] = v;
  }
  return base;
}

function get() {
  return cache || structuredClone(DEFAULTS);
}

// 原子写入：先写临时文件再替换，避免断电/崩溃留下半个 JSON
function writeCacheNow() {
  const json = JSON.stringify(cache, null, 2);
  const tmp = filePath + '.tmp';
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, json, 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      // Windows 上偶发占用：退回直接写，至少保证数据落盘
      fs.writeFileSync(filePath, json, 'utf8');
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  } catch (e) {
    // 写盘失败必须留痕：调用方普遍丢弃返回值，只记这里能保证可查
    console.error('[settings] 写入 settings.json 失败:', filePath, e.message);
    return { ok: false, error: e.message };
  }
  return { ok: true };
}

// 合并防抖写：进度保存、速度记忆、翻译缓存等高频小改动在 500ms 窗口内只落盘一次，
// 避免每次都全量 stringify 含 2MB subCache 的整个文件并同步阻塞主线程。
// 退出路径继续走 flushSync 立即写。
let writeTimer = null;
let writeDirty = false;

function writeCache() {
  writeDirty = true;
  if (writeTimer) return { ok: true, debounced: true };
  writeTimer = setTimeout(() => { flushSync(); }, 500);
  if (writeTimer.unref) writeTimer.unref();
  return { ok: true, debounced: true };
}

function flushSync() {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  if (!writeDirty) return { ok: true };
  writeDirty = false;
  const r = writeCacheNow();
  // 写失败时恢复脏标记：下一次 save/flush 会重试，不能一次磁盘错误就静默丢改动
  if (!r.ok) writeDirty = true;
  return r;
}

function set(patch) {
  cache = deepMerge(get(), patch || {});
  const r = writeCache();
  return r.ok ? { ok: true, settings: cache } : r;
}

/**
 * 覆盖式设置：patch 里的一级键直接替换，不做深合并。
 * 用于需要「清空」的场景（如删除缓存条目），deepMerge 无法删除已有键。
 */
function replace(patch) {
  cache = get();
  for (const [k, v] of Object.entries(patch || {})) {
    if (DANGER_KEYS.has(k)) continue;
    cache[k] = (v && typeof v === 'object' && !Array.isArray(v))
      ? structuredClone(v)
      : v;
  }
  const r = writeCache();
  return r.ok ? { ok: true, settings: cache } : r;
}

function getPath() { return filePath; }

module.exports = { init, get, set, replace, getPath, flushSync, DEFAULTS };
