'use strict';
/**
 * updater.js — 自动更新（electron-updater / generic 源）
 *
 * 设计：
 *  - 只在打包态启用；开发态、未配置更新源时给出明确状态，不联网。
 *  - autoDownload = false：发现新版本只提示，下载与安装都由用户确认。
 *  - 更新包为当前用户级 NSIS 安装器，安装不需要管理员权限。
 *  - 主进程只负责状态机，UI 通过 IPC 订阅。
 */
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const FIRST_CHECK_DELAY_MS = 30 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function readFeedUrl() {
  try {
    const yml = fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8');
    const m = yml.match(/^url:\s*(.+?)\s*$/m);
    if (m) return m[1].replace(/^["']|["']$/g, '');
  } catch {}
  return '';
}

// 占位域名视为未配置：避免每次启动都去请求 example.com
function isFeedConfigured(url) {
  return !!url && !/(^|\/\/)([^/]*\.)?example\.(com|org|net)(\/|$)/i.test(url);
}

function initUpdater({ send, log }) {
  const status = {
    state: 'disabled',
    currentVersion: app.getVersion(),
    version: '',
    progress: 0,
    message: '',
    feedUrl: '',
  };
  const publish = () => {
    try { send({ ...status }); } catch {}
  };
  const setState = (patch) => {
    Object.assign(status, patch);
    publish();
  };

  const api = {
    status: () => ({ ...status }),
    check: async () => ({ ok: false, error: '更新未启用', status: { ...status } }),
    download: async () => ({ ok: false, error: '更新未启用', status: { ...status } }),
    install: async () => ({ ok: false, error: '更新未启用', status: { ...status } }),
  };

  if (!app.isPackaged) {
    status.state = 'disabled';
    status.message = '开发模式不检查更新';
    publish();
    return api;
  }

  const feedUrl = process.env.HX_UPDATE_URL || readFeedUrl();
  status.feedUrl = feedUrl;
  if (!isFeedConfigured(feedUrl)) {
    status.state = 'unconfigured';
    status.message = '未配置更新服务端';
    publish();
    return api;
  }

  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    status.state = 'error';
    status.message = '自动更新模块缺失：' + e.message;
    publish();
    return api;
  }

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  // 本地测试/私有镜像可通过环境变量覆盖 app-update.yml 里的源
  if (process.env.HX_UPDATE_URL) {
    try { autoUpdater.setFeedURL({ provider: 'generic', url: process.env.HX_UPDATE_URL }); } catch {}
  }
  autoUpdater.logger = {
    info: (m) => log('updater:', m),
    warn: (m) => log('updater WARN:', m),
    error: (m) => log('updater ERROR:', m),
    debug: () => {},
  };

  autoUpdater.on('checking-for-update', () => {
    setState({ state: 'checking', message: '正在检查更新…' });
  });
  autoUpdater.on('update-available', (info) => {
    const v = info && info.version ? String(info.version) : '';
    setState({ state: 'available', version: v, progress: 0, message: `发现新版本 v${v}` });
  });
  autoUpdater.on('update-not-available', () => {
    setState({ state: 'idle', version: '', progress: 0, message: '已是最新版本' });
  });
  autoUpdater.on('download-progress', (p) => {
    const pct = Math.max(0, Math.min(100, Number(p && p.percent) || 0));
    setState({ state: 'downloading', progress: Math.round(pct), message: `下载中 ${Math.round(pct)}%` });
  });
  autoUpdater.on('update-downloaded', (info) => {
    const v = info && info.version ? String(info.version) : status.version;
    setState({ state: 'downloaded', version: v, progress: 100, message: `v${v} 已下载，重启即可安装` });
  });
  autoUpdater.on('error', (e) => {
    const msg = e && (e.message || String(e));
    setState({ state: 'error', message: '更新失败：' + String(msg).slice(0, 200) });
  });

  let checking = false;
  const check = async () => {
    if (checking) return { ok: false, busy: true, status: { ...status } };
    checking = true;
    try {
      const r = await autoUpdater.checkForUpdates();
      return {
        ok: true,
        version: r && r.updateInfo ? r.updateInfo.version : null,
        status: { ...status },
      };
    } catch (e) {
      return { ok: false, error: String(e && (e.message || e)), status: { ...status } };
    } finally {
      checking = false;
    }
  };

  const download = async () => {
    if (status.state !== 'available' && status.state !== 'error') {
      return { ok: false, error: '没有可下载的更新', status: { ...status } };
    }
    setState({ state: 'downloading', progress: 0, message: '开始下载…' });
    try {
      await autoUpdater.downloadUpdate();
      return { ok: true, status: { ...status } };
    } catch (e) {
      setState({ state: 'error', message: '下载失败：' + String(e && (e.message || e)).slice(0, 200) });
      return { ok: false, error: String(e && (e.message || e)), status: { ...status } };
    }
  };

  const install = async () => {
    if (status.state !== 'downloaded') {
      return { ok: false, error: '更新尚未下载完成', status: { ...status } };
    }
    // 异步收尾统一走 before-quit（录制落盘 + 设置 flush），这里只触发退出
    setTimeout(() => {
      try { autoUpdater.quitAndInstall(true, true); } catch (e) { log('updater quitAndInstall ERR:', e.message); }
    }, 300);
    return { ok: true, status: { ...status } };
  };

  const first = setTimeout(() => { check().catch(() => {}); }, FIRST_CHECK_DELAY_MS);
  const timer = setInterval(() => {
    if (status.state === 'idle' || status.state === 'error') check().catch(() => {});
  }, CHECK_INTERVAL_MS);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();

  status.state = 'idle';
  status.message = '可手动检查更新';
  publish();

  return { status: () => ({ ...status }), check, download, install };
}

module.exports = { initUpdater };
