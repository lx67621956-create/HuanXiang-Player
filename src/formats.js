/**
 * formats.js — 支持的媒体格式清单（单一事实来源）
 *
 * 依据：mpv v0.42.0 (2026-11-11) + FFmpeg N-128766 实测
 *   视频解码器 299 个 / 音频解码器 226 个 / 容器全支持
 *
 * 本文件被 main.js（命令行解析、文件对话框）和 app.js（拖放过滤）共用。
 */
'use strict';

// ── 视频容器 ────────────────────────────────────────────────────────────
const VIDEO = [
  // 主流
  'mp4', 'm4v', 'mkv', 'webm', 'avi', 'mov', 'qt', 'flv', 'f4v',
  'wmv', 'asf', 'ts', 'm2ts', 'mts', 'm2t', 'mpg', 'mpeg', 'mpe', 'm1v', 'm2v',
  'vob', 'ifo', 'ogv', 'ogm', 'rmvb', 'rm', 'divx', '3gp', '3g2',
  // 专业/广播
  'mxf', 'm2p', 'dv', 'dv25', 'dv50', 'wtv', 'dvr-ms', 'nut', 'y4m', 'yuv',
  'm4p', 'mts', 'trp', 'tp', 'tod', 'mod', 'rec',
  // 复古/其他
  'amv', 'bik', 'smk', 'roq', 'vmd', 'yop', 'tk5', 'sanm', 'paf',
  // 图片序列（mpv 可播）
  'gif', 'apng', 'png', 'jpg', 'jpeg', 'bmp', 'webp', 'tga', 'tif', 'tiff',
  // AV1/H.266 常见后缀
  'av1', 'ivf', 'obu', 'hevc', 'h265',
  // 3D/VR
  'mk3d', 'sbs', 'tb',
];

// ── 音频容器/格式 ───────────────────────────────────────────────────────
const AUDIO = [
  // 主流
  'mp3', 'm4a', 'm4b', 'm4r', 'aac', 'ac3', 'eac3', 'dts', 'dtshd', 'truehd',
  'flac', 'wav', 'wma', 'ogg', 'oga', 'opus', 'aiff', 'aif', 'aifc', 'caf',
  'ape', 'tak', 'tta', 'wv', 'mpc', 'mpp', 'ofr', 'alac', 'wavpack',
  // 广播/专业
  'au', 'snd', 'voc', 'ra', 'rm', 'amr', 'Awb', 'spx', 'gsm', 'dsp',
  'mka', 'mlp', 'thd', 'dff', 'dsf', 'w64', 'rf64', 'bwf',
  // 无损高解析
  'ape', 'wv', 'tta', 'tak', 'ofr', 'shn', 'm4a',
  // 复古
  '8svx', 's3m', 'xm', 'it', 'mod', 'mtm', '669', 'stm', 'far',
];

// ── 字幕 ────────────────────────────────────────────────────────────────
const SUBTITLE = [
  'srt', 'ass', 'ssa', 'vtt', 'sub', 'idx', 'sup', 'pgs', 'ttml', 'dfxp',
  'smi', 'sami', 'sbv', 'lrc', 'mpl2', 'jss',
];

// ── 播放列表 ────────────────────────────────────────────────────────────
const PLAYLIST = ['m3u', 'm3u8', 'pls', 'cue', 'xspf', 'asx', 'wpl'];

// ── 去重合并 ────────────────────────────────────────────────────────────
function uniq(arr) {
  return [...new Set(arr.map(s => s.toLowerCase()))].sort();
}

const ALL_VIDEO = uniq(VIDEO);
const ALL_AUDIO = uniq(AUDIO.filter(a => !ALL_VIDEO.includes(a.toLowerCase())));
const ALL_SUB = uniq(SUBTITLE);
const ALL_PLAYLIST = uniq(PLAYLIST);
const ALL_MEDIA = uniq([...ALL_VIDEO, ...ALL_AUDIO, ...ALL_SUB, ...ALL_PLAYLIST]);

// 安装包默认注册的常用格式（与 assoc.bat 保持一致），供设置面板的“常用”预设使用
const COMMON = uniq([
  'mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'ts', 'm2ts', 'mpg',
  'mpeg', 'rmvb', 'rm', 'vob', 'ogv', '3gp', 'm4v', 'mxf',
  'mp3', 'flac', 'aac', 'ape', 'tak', 'tta', 'wv', 'mpc', 'ofr', 'alac',
  'wav', 'ogg', 'opus', 'm4a', 'dts', 'ac3', 'av1', 'hevc', 'h265', 'mka',
]).filter(e => ALL_MEDIA.includes(e));

// 对话框用的 Electron filters
const DIALOG_FILTERS = [
  { name: '所有支持的媒体', extensions: ALL_MEDIA },
  { name: '视频', extensions: ALL_VIDEO },
  { name: '音频', extensions: ALL_AUDIO },
  { name: '字幕', extensions: ALL_SUB },
  { name: '播放列表', extensions: ALL_PLAYLIST },
  { name: '所有文件', extensions: ['*'] },
];

// 命令行参数 / 拖放 的匹配正则
const EXT_RE = new RegExp(
  '\\.(' + ALL_MEDIA.map(e => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$',
  'i'
);

module.exports = {
  VIDEO: ALL_VIDEO,
  AUDIO: ALL_AUDIO,
  SUBTITLE: ALL_SUB,
  PLAYLIST: ALL_PLAYLIST,
  ALL: ALL_MEDIA,
  COMMON,
  DIALOG_FILTERS,
  EXT_RE,
  STATS: {
    video: ALL_VIDEO.length,
    audio: ALL_AUDIO.length,
    subtitle: ALL_SUB.length,
    playlist: ALL_PLAYLIST.length,
    total: ALL_MEDIA.length,
  },
};
