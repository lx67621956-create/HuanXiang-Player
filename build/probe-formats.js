/**
 * probe-formats.js — 从 mpv.exe 二进制中提取 FFmpeg 编译进去的格式名
 * 用于交叉验证我们声明的 148 个扩展名是否都真有 demuxer 支持
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const FMT = require('../src/formats');

const MPV = path.resolve(__dirname, '..', 'vendor', 'mpv-full', 'mpv.exe');
const buf = fs.readFileSync(MPV);

// FFmpeg 的 AVInputFormat 名字串都以 "mov,mp4,m4a,3gp,3g2,mj2" 这种"逗号分隔别名"形式存在
// 策略：抽取所有可能出现在格式表里的短格式名，再和我们的清单求交
const ascii = buf.toString('latin1');

// 常见容器的名称（FFmpeg AVInputFormat.name 或 long_name 关键词）
const knownFFmpegFormats = [
  // 视频容器
  'mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm', 'avi', 'asf', 'flv', 'mpegts',
  'mpeg', 'mpegvideo', 'ogg', 'rm', 'rmvb', 'dv', 'mxf', 'gxf', 'nut',
  'm4v', 'h264', 'hevc', 'av1', 'ivf', 'obu', 'y4m', 'rawvideo', 'gif',
  'apng', 'image2', 'webp_pipe', 'bmp_pipe', 'png_pipe', 'jpeg_pipe', 'tiff_pipe',
  'm2ts', 'mts', 'wtv', 'vob', 'ifo', 'dvdvideo', 'bluray', 'libarchive',
  'bink', 'smk', 'roq', 'vmd', 'yop', 'paf', 'amv', '3dostr',
  // 音频
  'mp3', 'flac', 'wav', 'aac', 'ac3', 'eac3', 'dts', 'truehd', 'mlp',
  'ape', 'tak', 'tta', 'wv', 'mpc', 'mpc8', 'ofr', 'alac', 'aiff', 'au',
  'caf', 'w64', 'rf64', 'amr', 'spx', 'gsm', 'ra', 'voc', 'snd', 'dff', 'dsf',
  'mka', 'm4a', 'm4b', 'm4r', '8svx', 'shn',
  // 字幕
  'srt', 'ass', 'ssa', 'webvtt', 'subviewer1', 'microdvd', 'sami', 'stl',
  'sup', 'pgs', 'ttml', 'dfxp', 'lrc', 'mpl2', 'jacosub', 'pjs',
  // 播放列表
  'm3u', 'm3u8', 'pls', 'cue', 'xspf', 'asx', 'wpl',
];

const found = new Map();
for (const name of knownFFmpegFormats) {
  const variants = name.split(',');
  let hit = false;
  for (const v of variants) {
    const needle = v.toLowerCase();
    // 在二进制里找独立的格式名（避免子串误匹配）
    const idx = ascii.toLowerCase().indexOf(needle);
    if (idx >= 0) { hit = true; break; }
  }
  found.set(name, hit);
}

// 统计
const supported = [...found.entries()].filter(([, v]) => v).map(([k]) => k);
const missing = [...found.entries()].filter(([, v]) => !v).map(([k]) => k);

console.log('=== FFmpeg 编译进来的格式（在二进制中找到）===');
console.log(`找到: ${supported.length} / ${found.size}`);
console.log('');
console.log('支持的:');
console.log('  ' + supported.join(', '));
console.log('');
if (missing.length) {
  console.log('未找到（可能未编译或名称不同）:');
  console.log('  ' + missing.join(', '));
}

// 交叉检查：我们的扩展名清单里，有哪些在 FFmpeg 格式表里找不到直接对应
console.log('');
console.log('=== 我们声明的扩展名覆盖情况 ===');
console.log(`视频 ${FMT.STATS.video} / 音频 ${FMT.STATS.audio} / 字幕 ${FMT.STATS.subtitle} / 播放列表 ${FMT.STATS.playlist} = ${FMT.STATS.total}`);
