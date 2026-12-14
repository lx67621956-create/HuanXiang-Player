'use strict';
/**
 * preload.js — 安全的桥接层
 * 只暴露白名单 API，渲染进程无 Node 权限。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// ── 共享纹理帧通道（HX_FRAME_TRANSPORT=texture，可回退管道）──────────────
// setSharedTextureReceiver 只在渲染进程可用，且接收端必须先于主进程的
// sendSharedTexture 注册，所以在 preload 启动时立刻注册。
// 绘制在 preload 完成：VideoFrame 不能跨 contextBridge 传给主世界，
// 但 preload 与页面共享同一 DOM，可以直接画到 videoCanvas。
const textureInfoListeners = new Set();
let sharedTextureApi = null;
try { sharedTextureApi = require('electron').sharedTexture || null; } catch {}

function drawSharedTextureFrame(importedSharedTexture) {
  const vf = importedSharedTexture.getVideoFrame();
  try {
    const w = vf.displayWidth || vf.codedWidth || 0;
    const h = vf.displayHeight || vf.codedHeight || 0;
    if (!(w > 0 && h > 0)) return null;
    if (document.visibilityState !== 'hidden') {
      const canvas = document.getElementById('videoCanvas');
      if (canvas) {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext('2d', { alpha: false });
        if (ctx) ctx.drawImage(vf, 0, 0, w, h);
      }
    }
    return { w, h };
  } finally {
    vf.close();
  }
}

// 理论上应调用 importedSharedTexture.release()，但 Electron 45.3.1 实测：
// 该包装函数内部经原生回调再 ipcRenderer.invoke 通知浏览器，调用一次后
// 主进程 -> 渲染端的 IPC 全部停摆（状态推送/全屏事件都收不到，画面还在动）。
// 因此改为直接释放本进程的 native import（subtle.release），再在主序列上
// 自行补发浏览器侧的引用计数通知（内容与 Electron 内部实现相同）。
// 重试一次覆盖「通知先于主进程登记引用」的竞态。
function notifyTextureReleased(textureId, attempt = 0) {
  if (!textureId) return;
  ipcRenderer.invoke('IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN', textureId).catch(() => {
    if (attempt < 1) setTimeout(() => notifyTextureReleased(textureId, attempt + 1), 150);
  });
}

function releaseSharedTexture(importedSharedTexture) {
  if (!importedSharedTexture) return;
  if (importedSharedTexture.subtle && typeof importedSharedTexture.subtle.release === 'function') {
    try {
      importedSharedTexture.subtle.release();
      notifyTextureReleased(importedSharedTexture.textureId);
    } catch (e) {
      ipcRenderer.send('video:textureError', 'subtle.release: ' + ((e && e.message) || e));
    }
    return;
  }
  // 没有 subtle（API 形态不符）：不调用有缺陷的 release()，按失败处理让主进程回退管道
  ipcRenderer.send('video:textureError', 'importedSharedTexture.subtle missing');
}

if (sharedTextureApi && typeof sharedTextureApi.setSharedTextureReceiver === 'function') {
  try {
    sharedTextureApi.setSharedTextureReceiver(async ({ importedSharedTexture } = {}) => {
      try {
        const info = importedSharedTexture ? drawSharedTextureFrame(importedSharedTexture) : null;
        if (info) {
          // 主世界只拿到尺寸通知（VideoFrame 无法跨世界传递），用于 fit/统计
          for (const cb of textureInfoListeners) {
            try { cb(info); } catch {}
          }
        }
      } catch (e) {
        ipcRenderer.send('video:textureError', String((e && e.message) || e));
      } finally {
        releaseSharedTexture(importedSharedTexture);
        ipcRenderer.send('video:textureAck', (importedSharedTexture && importedSharedTexture.textureId) || '');
      }
    });
    ipcRenderer.send('video:textureReceiverReady');
  } catch (e) {
    ipcRenderer.send('video:textureError', 'setSharedTextureReceiver: ' + ((e && e.message) || e));
  }
}

contextBridge.exposeInMainWorld('hx', {
  // 初始化引擎
  init: () => ipcRenderer.invoke('engine:init'),

  // 打开文件
  open: (file) => ipcRenderer.invoke('player:open', file),
  scanMediaDirs: () => ipcRenderer.invoke('media:scanDirs'),

  /**
   * 拖拽打开的关键：Electron 32+ 移除了 File.path，
   * 必须用 webUtils.getPathForFile 拿真实路径。
   */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch (e) {
      return '';
    }
  },

  // 展开目录为媒体文件列表
  expandPaths: (paths) => ipcRenderer.invoke('fs:expandPaths', paths),

  // 批量读取文件元数据（排序用）
  statMany: (paths) => ipcRenderer.invoke('fs:statMany', paths),

  // 文件操作
  showInFolder: (p) => ipcRenderer.invoke('fs:showInFolder', p),
  copyText:     (t) => ipcRenderer.invoke('fs:copyText', t),
  trashFile:    (p) => ipcRenderer.invoke('fs:trashFile', p),

  // 控制
  play:   () => ipcRenderer.invoke('player:cmd', { cmd: 'play' }),
  pause:  () => ipcRenderer.invoke('player:cmd', { cmd: 'pause' }),
  toggle: () => ipcRenderer.invoke('player:cmd', { cmd: 'toggle' }),
  stop:   () => ipcRenderer.invoke('player:cmd', { cmd: 'stop' }),
  seek:   (s) => ipcRenderer.invoke('player:cmd', { cmd: 'seek', args: s }),
  seekRel:(d) => ipcRenderer.invoke('player:cmd', { cmd: 'seekRel', args: d }),
  volume: (v) => ipcRenderer.invoke('player:cmd', { cmd: 'volume', args: v }),
  mute:   (m) => ipcRenderer.invoke('player:cmd', { cmd: 'mute', args: m }),
  speed:  (s) => ipcRenderer.invoke('player:cmd', { cmd: 'speed', args: s }),
  subtitle:(f) => ipcRenderer.invoke('player:cmd', { cmd: 'subtitle', args: f }),
  cycleAudio:() => ipcRenderer.invoke('player:cmd', { cmd: 'cycleAudio' }),
  cycleSub:  () => ipcRenderer.invoke('player:cmd', { cmd: 'cycleSub' }),
  fullscreen:() => ipcRenderer.invoke('player:cmd', { cmd: 'fullscreen' }),
  stats:      () => ipcRenderer.invoke('player:stats'),

  // 截图 / 录制
  screenshot:      () => ipcRenderer.invoke('player:cmd', { cmd: 'screenshot' }),
  screenshotAsk:   () => ipcRenderer.invoke('player:cmd', { cmd: 'screenshotAsk' }),
  screenshotWindow:() => ipcRenderer.invoke('player:cmd', { cmd: 'screenshotWindow' }),
  recordToggle:    () => ipcRenderer.invoke('player:cmd', { cmd: 'recordToggle' }),

  // 字幕
  subToggle:   () => ipcRenderer.invoke('player:cmd', { cmd: 'subToggle' }),
  subNext:     () => ipcRenderer.invoke('player:cmd', { cmd: 'subNext' }),
  audioNext:   () => ipcRenderer.invoke('player:cmd', { cmd: 'audioNext' }),
  frameNext:   () => ipcRenderer.invoke('player:cmd', { cmd: 'frameNext' }),
  framePrev:   () => ipcRenderer.invoke('player:cmd', { cmd: 'framePrev' }),
  subPick:     () => ipcRenderer.invoke('subtitle:pick'),
  subAutoFind: () => ipcRenderer.invoke('subtitle:autoFind'),
  subTranslate:(opts) => ipcRenderer.invoke('subtitle:translate', opts || {}),
  subTranscribe:(opts) => ipcRenderer.invoke('subtitle:transcribe', opts || {}),
  subCancel:    () => ipcRenderer.invoke('subtitle:cancel'),
  subListLocal: () => ipcRenderer.invoke('subtitle:listLocal'),
  subDeleteLocal: (f) => ipcRenderer.invoke('subtitle:deleteLocal', f),
  clearSubCache:(prefix) => ipcRenderer.invoke('subtitle:clearCache', prefix),
  subApplyStyle:(style) => ipcRenderer.invoke('subtitle:applyStyle', style || {}),
  subGetStyle:() => ipcRenderer.invoke('subtitle:getStyle'),

  // 设置
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  // 文件关联管理（设置面板）
  assocCatalog: () => ipcRenderer.invoke('assoc:catalog'),
  assocApply: (exts) => ipcRenderer.invoke('assoc:apply', exts),
  assocClear: () => ipcRenderer.invoke('assoc:clear'),
  assocOpenSettings: () => ipcRenderer.invoke('assoc:openSettings'),

  // 关于 / 外链
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  openRepo:     (url) => ipcRenderer.invoke('app:openRepo', url),
  appInfo:      () => ipcRenderer.invoke('app:info'),

  // 自动更新
  updaterStatus:   () => ipcRenderer.invoke('updater:status'),
  updaterCheck:    () => ipcRenderer.invoke('updater:check'),
  updaterDownload: () => ipcRenderer.invoke('updater:download'),
  updaterInstall:  () => ipcRenderer.invoke('updater:install'),
  onUpdaterStatus: (cb) => {
    const h = (_e, st) => cb(st);
    ipcRenderer.on('updater:status', h);
    return () => ipcRenderer.removeListener('updater:status', h);
  },

  // 窗口控制
  dragStart:      (p) => ipcRenderer.invoke('win:dragStart', p || {}),
  dragBegin:      () => ipcRenderer.invoke('win:dragBegin'),
  dragMoveToCursor: () => ipcRenderer.invoke('win:dragMoveToCursor'),
  dragFinish:     () => ipcRenderer.invoke('win:dragFinish'),
  dragMove:       (p) => ipcRenderer.invoke('win:dragMove', p || {}),
  dragEnd:        () => ipcRenderer.invoke('win:dragEnd'),
  setIgnoreMouse: (v) => ipcRenderer.invoke('win:setIgnoreMouse', v),
  winMinimize:    () => ipcRenderer.invoke('win:minimize'),
  winToggleMax:   () => ipcRenderer.invoke('win:toggleMaximize'),
  winClose:       () => ipcRenderer.invoke('win:close'),
  isFullscreen:   () => ipcRenderer.invoke('win:isFullscreen'),
  mpvGetProp:     (n) => ipcRenderer.invoke('mpv:getProp', n),
  openPending:    () => ipcRenderer.invoke('file:openPending'),
  mpvSetProp:     (o) => ipcRenderer.invoke('mpv:setProp', o),
  setVideoProp:   (o) => ipcRenderer.invoke('mpv:setVideoProp', o),
  getVideoProps:  () => ipcRenderer.invoke('mpv:getVideoProps'),
  resetVideoProps:() => ipcRenderer.invoke('mpv:resetVideoProps'),
  getTracks:      () => ipcRenderer.invoke('mpv:getTracks'),
  setTrack:       (o) => ipcRenderer.invoke('mpv:setTrack', o),
  subAdd:         (o) => ipcRenderer.invoke('mpv:subAdd', o),
  subDelay:       (v) => ipcRenderer.invoke('mpv:subDelay', v),
  recordingStatus:() => ipcRenderer.invoke('recording:status'),
  recordingOpenFolder: (f) => ipcRenderer.invoke('recording:openFolder', f),
  recordingRecent: () => ipcRenderer.invoke('recording:recent'),
  recordingDelete: (f) => ipcRenderer.invoke('recording:delete', f),
  pickDirectory:  () => ipcRenderer.invoke('dialog:pickDir'),
  onRecordingState: (cb) => {
    const h = (_e, st) => cb(st);
    ipcRenderer.on('recording:state', h);
    return () => ipcRenderer.removeListener('recording:state', h);
  },
  getSubDelay:    () => ipcRenderer.invoke('mpv:getSubDelay'),
  setMpvZ:        (w) => ipcRenderer.invoke('win:setMpvZ', w),
  setFullscreen:  (on) => ipcRenderer.invoke('win:setFullscreen', on),
  setVideoRect:   (r) => ipcRenderer.invoke('win:setVideoRect', r || {}),

  // 播放列表持久化
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (patch) => ipcRenderer.invoke('state:save', patch),

  // 事件订阅
  onTask: (cb) => {
    const h = (_e, t) => cb(t);
    ipcRenderer.on('task:progress', h);
    return () => ipcRenderer.removeListener('task:progress', h);
  },
  onResumed: (cb) => {
    const h = (_e, info) => cb(info);
    ipcRenderer.on('player:resumed', h);
    return () => ipcRenderer.removeListener('player:resumed', h);
  },
  // 内置浏览器检测到视频地址
  onMediaFound: (cb) => {
    const h = (_e, url) => cb(url);
    ipcRenderer.on('hx:media-found', h);
    return () => ipcRenderer.removeListener('hx:media-found', h);
  },

  // mpv 内部事件（右键、上一集/下一集、暂停状态）
  onMpvEvent: (cb) => {
    const h = (_e, ev) => cb(ev);
    ipcRenderer.on('mpv:event', h);
    return () => ipcRenderer.removeListener('mpv:event', h);
  },
  // v14：libmpv 渲染服务送来的视频帧
  onVideoFrame: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('video:frame', h);
    return () => ipcRenderer.removeListener('video:frame', h);
  },
  // 帧背压 ack：渲染端绘完一帧后通知主进程（渲染进程慢时主进程暂停读帧、不再往 IPC 队列塞）
  frameAck: (seq) => ipcRenderer.send('video:frameAck', seq),
  // 共享纹理帧已由 preload 画到 videoCanvas，这里只通知主世界尺寸（fit/统计）
  onTextureFrameInfo: (cb) => {
    if (typeof cb !== 'function') return () => {};
    textureInfoListeners.add(cb);
    return () => { textureInfoListeners.delete(cb); };
  },
  // 内嵌浏览器 HTML 全屏状态
  onHtmlFullscreen: (cb) => {
    const h = (_e, v) => cb(v);
    ipcRenderer.on('ui:html-fullscreen', h);
    return () => ipcRenderer.removeListener('ui:html-fullscreen', h);
  },
  // 原生窗口全屏状态（主进程事件推送，避免渲染端 300ms 轮询 IPC）
  onFullscreen: (cb) => {
    const h = (_e, v) => cb(v);
    ipcRenderer.on('ui:fullscreen', h);
    return () => ipcRenderer.removeListener('ui:fullscreen', h);
  },
  // 播放到结尾（正常播完，不是崩溃）
  onEof: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('player:eof', h);
    return () => ipcRenderer.removeListener('player:eof', h);
  },
  // 主动停止（清空播放状态，回到空闲界面）
  onStopped: (cb) => {
    const h = () => cb();
    ipcRenderer.on('player:stopped', h);
    return () => ipcRenderer.removeListener('player:stopped', h);
  },
  // v14：渲染服务结束（文件播完 / 进程退出）
  onVideoEnded: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('video:ended', h);
    return () => ipcRenderer.removeListener('video:ended', h);
  },
  // 统一错误通知
  onError: (cb) => {
    const h = (_e, err) => cb(err);
    ipcRenderer.on('app:error', h);
    return () => ipcRenderer.removeListener('app:error', h);
  },
  // 内核崩溃通知
  onEngineCrash: (cb) => {
    const h = (_e, info) => cb(info);
    ipcRenderer.on('engine:crashed', h);
    return () => ipcRenderer.removeListener('engine:crashed', h);
  },
  // 内核重启 / 健康检查
  restartEngine: () => ipcRenderer.invoke('engine:restart'),
  engineHealth:  () => ipcRenderer.invoke('engine:health'),
  onState: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on('mpv:state', h);
    return () => ipcRenderer.removeListener('mpv:state', h);
  },
  onLog: (cb) => {
    const h = (_e, l) => cb(l);
    ipcRenderer.on('mpv:log', h);
    return () => ipcRenderer.removeListener('mpv:log', h);
  },
});
