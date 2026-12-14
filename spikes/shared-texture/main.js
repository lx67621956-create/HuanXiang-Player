'use strict';
/**
 * sharedTexture 最小实验（Electron 端）
 *
 * 验证链路：Rust D3D11 纹理 → NT 共享句柄（DuplicateHandle 到本进程）
 * → sharedTexture.importSharedTexture → sendSharedTexture → 渲染端
 * setSharedTextureReceiver → VideoFrame → canvas → 像素颜色校验。
 *
 * 不接入产品，只回答「Electron 45 的共享纹理通道在本机是否可用」。
 * 运行：npx electron spikes/shared-texture
 */
const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');

const W = 640;
const H = 360;
const EXE = path.join(__dirname, 'native', 'target', 'release', 'hx-tex-spike.exe');
const WAIT_MS = 20000;

let child = null;
let finished = false;

function finish(code, detail) {
  if (finished) return;
  finished = true;
  if (detail) console.log('SPIKE RESULT:', detail);
  try { if (child) child.stdin.end(); } catch {}
  setTimeout(() => {
    try { child && child.kill(); } catch {}
    app.exit(code);
  }, 300);
}

function waitForJsonLine(proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('timed out waiting for handle line')), timeoutMs);
    const onData = (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      proc.stdout.off('data', onData);
      resolve(buf.slice(0, nl).trim());
    };
    proc.stdout.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('child exited early: ' + code));
    });
  });
}

async function main() {
  if (!sharedTexture) {
    console.error('SPIKE FAIL: sharedTexture 模块不可用');
    finish(2, 'sharedTexture module missing');
    return;
  }
  const win = new BrowserWindow({
    width: 760,
    height: 520,
    show: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
    },
  });
  win.webContents.on('console-message', (...args) => {
    const msg = args[1] && typeof args[1] === 'object' ? args[1].message : args[2];
    console.log('[renderer]', msg);
  });
  await win.loadFile(path.join(__dirname, 'index.html'));

  const ready = new Promise((resolve) => ipcMain.once('spike-ready', () => resolve()));
  await Promise.race([ready, new Promise((r) => setTimeout(r, 5000))]);

  child = spawn(EXE, [String(W), String(H), String(process.pid)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.on('data', (d) => process.stderr.write('[spike] ' + d));

  const timer = setTimeout(() => finish(4, 'timeout'), WAIT_MS);

  ipcMain.once('spike-result', (_e, r) => {
    clearTimeout(timer);
    const ok = !!(r && r.ok);
    console.log('samples:', JSON.stringify(r && r.samples));
    finish(ok ? 0 : 5, ok ? 'PASS' : 'color mismatch ' + JSON.stringify(r && r.errors));
  });

  let line;
  try {
    line = await waitForJsonLine(child, WAIT_MS);
  } catch (e) {
    clearTimeout(timer);
    finish(3, 'handle transfer failed: ' + e.message);
    return;
  }
  console.log('handle line:', line);
  let info;
  try { info = JSON.parse(line); } catch (e) {
    clearTimeout(timer);
    finish(3, 'bad handle json: ' + e.message);
    return;
  }

  const handleBuf = Buffer.alloc(8);
  handleBuf.writeBigUInt64LE(BigInt(info.handle));

  let imported;
  try {
    imported = sharedTexture.importSharedTexture({
      textureInfo: {
        handle: { ntHandle: handleBuf },
        codedSize: { width: W, height: H },
        pixelFormat: 'bgra',
        timestamp: 0,
      },
      allReferencesReleased: () => console.log('allReferencesReleased'),
    });
    console.log('imported textureId:', imported.textureId);
  } catch (e) {
    clearTimeout(timer);
    finish(6, 'importSharedTexture failed: ' + e.message);
    return;
  }

  try {
    await sharedTexture.sendSharedTexture(
      { frame: win.webContents.mainFrame, importedSharedTexture: imported },
      'spike'
    );
    console.log('sendSharedTexture done');
  } catch (e) {
    clearTimeout(timer);
    finish(7, 'sendSharedTexture failed: ' + e.message);
  }
}

app.whenReady().then(() => {
  main().catch((e) => finish(8, 'uncaught: ' + e.message));
});
app.on('window-all-closed', () => app.quit());
