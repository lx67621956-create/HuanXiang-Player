'use strict';
/**
 * 隔离世界实验：验证产品架构（contextIsolation:true + preload 绘制）可行。
 * - preload 里 require('electron').sharedTexture 是否可用
 * - preload 注册 setSharedTextureReceiver 并直接画到页面 canvas
 * - 同一 importedSharedTexture 连续 sendSharedTexture 多次是否可行
 * - 主世界脚本能否读到 preload 画出的像素
 */
const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');

const W = 640;
const H = 360;
const SENDS = 5;
const EXE = path.join(__dirname, '..', 'native', 'target', 'release', 'hx-tex-spike.exe');

let child = null;
let win = null;
let acks = 0;
let allOk = true;
let done = false;

function finish(code, tag) {
  if (done) return;
  done = true;
  console.log('RESULT', tag);
  try { child && child.stdin.end(); } catch {}
  setTimeout(() => {
    try { child && child.kill(); } catch {}
    app.exit(code);
  }, 300);
}

function waitForJsonLine(proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    const onData = (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      proc.stdout.off('data', onData);
      resolve(buf.slice(0, nl).trim());
    };
    proc.stdout.on('data', onData);
    proc.once('exit', (c) => reject(new Error('early exit ' + c)));
  });
}

async function main() {
  win = new BrowserWindow({
    width: 760,
    height: 520,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.webContents.on('console-message', (...args) => {
    const msg = args[1] && typeof args[1] === 'object' ? args[1].message : args[2];
    console.log('[renderer]', msg);
  });
  ipcMain.on('iso-ready', () => console.log('preload: receiver registered'));
  ipcMain.on('iso-fail', (_e, msg) => { allOk = false; finish(2, 'preload fail: ' + msg); });
  ipcMain.on('iso-release', (_e, msg) => console.log('release:', msg));
  ipcMain.on('iso-ack', (_e, r) => {
    acks++;
    if (!r || !r.ok) allOk = false;
    console.log('ack', acks, JSON.stringify(r));
    if (acks === SENDS) {
      // 纹理投递后逐 300ms 打点，定位入站 IPC 死亡时刻
      for (let i = 0; i < 16; i++) {
        setTimeout(() => win.webContents.send('iso-ping', 't' + i), 300 * i);
      }
      
      setTimeout(() => {
        win.webContents.executeJavaScript(`({ pingCount: window.__pingCount || 0 })`).then((pr) => {
          console.log('pongs total:', pongs, 'page pingCount:', pr && pr.pingCount);
          const ipcOk = pongs >= 17 && pr && pr.pingCount >= 17;
          // 主世界可见性：页面脚本读 canvas 像素
          return win.webContents.executeJavaScript(`(() => {
            const c = document.getElementById('c');
            const ctx = c.getContext('2d');
            const d = ctx.getImageData(40, 180, 1, 1).data;
            return { w: c.width, h: c.height, px: [d[0], d[1], d[2], d[3]] };
          })()`).then((r2) => {
            console.log('mainworld canvas:', JSON.stringify(r2));
            const pxOk = r2 && r2.w === W && r2.h === H && r2.px && r2.px[0] > 200 && r2.px[1] > 200 && r2.px[2] > 200;
            finish(allOk && ipcOk && pxOk ? 0 : 3,
              (allOk && ipcOk && pxOk ? 'PASS' : 'FAIL') +
              ' ipcOk=' + ipcOk + ' pixelOk=' + pxOk + ' ' + JSON.stringify(r2));
          });
        }).catch((e) => finish(4, 'executeJavaScript: ' + e.message));
      }, 5200);
    }
  });

  await win.loadFile(path.join(__dirname, 'index.html'));
  await new Promise((r) => setTimeout(r, 500));

  // 基线：纹理投递前主进程 -> 渲染端 IPC
  let pongs = 0;
  ipcMain.on('iso-pong', (_e, tag) => { pongs++; console.log('pong', tag); });
  win.webContents.send('iso-ping', 'before');
  await new Promise((r) => setTimeout(r, 500));
  console.log('pre-texture pongs:', pongs, '(before texture sends)');

  child = spawn(EXE, [String(W), String(H), String(process.pid)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.on('data', (d) => process.stderr.write('[spike] ' + d));

  const line = await waitForJsonLine(child, 20000);
  console.log('handle line:', line);
  const info = JSON.parse(line);
  const handleBuf = Buffer.alloc(8);
  handleBuf.writeBigUInt64LE(BigInt(info.handle));

  const imported = sharedTexture.importSharedTexture({
    textureInfo: {
      handle: { ntHandle: handleBuf },
      codedSize: { width: W, height: H },
      pixelFormat: 'bgra',
      timestamp: 0,
    },
    allReferencesReleased: () => console.log('allReferencesReleased'),
  });
  console.log('imported textureId:', imported.textureId);

  // 同一个 imported texture 连续发送多次
  for (let i = 0; i < SENDS; i++) {
    try {
      await sharedTexture.sendSharedTexture(
        { frame: win.webContents.mainFrame, importedSharedTexture: imported },
        'iso' + i
      );
      console.log('send', i, 'ok');
    } catch (e) {
      allOk = false;
      finish(5, 'send ' + i + ' failed: ' + e.message);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  setTimeout(() => {
    if (!done && acks < SENDS) finish(6, 'acks incomplete ' + acks + '/' + SENDS);
  }, 8000);
}

app.whenReady().then(() => main().catch((e) => finish(8, 'uncaught: ' + e.message)));
app.on('window-all-closed', () => app.quit());
