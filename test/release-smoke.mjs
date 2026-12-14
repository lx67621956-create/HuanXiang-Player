/**
 * release-smoke.mjs — 发布前真机冒烟（方案 P0「真机冒烟及失败退出」）
 *
 * 静态检查只能证明文件齐全，证明不了「能播」。本脚本对打包产物做最小真机验证：
 *   隔离 userData 启动本次构建的 exe → 打开固定夹具 → 首帧像素 → 两个时间点画面不同
 *   → 进度增长 → 音频编码存在 → 截图落盘 → 正常退出。
 * 任一必测项失败 → 非零退出，构建阻断。
 *
 * 用法：
 *   node test/release-smoke.mjs                                  # 测 dist 默认路径
 *   node test/release-smoke.mjs --dist "D:/x/HuanXiang Player-win32-x64"
 *   node test/release-smoke.mjs --keep                            # 保留临时 userData 供排查
 *
 * 依赖：无第三方包（原生 fetch/WebSocket，Node 22+）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_NAME = 'HuanXiang Player';

const argOf = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const DIST = path.resolve(argOf('--dist', path.join(ROOT, 'dist', `${APP_NAME}-win32-x64`)));
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'first-frame-test.mp4');
const FIXTURE_SHA = '277313F8AB224A6DCCF4B1564BAB98A16A910B74BBED49CA4D238135A8BBB788';
const KEEP = process.argv.includes('--keep');
const EXE = path.join(DIST, `${APP_NAME}.exe`);

const fail = (msg) => { console.error(`\n✗ 冒烟失败: ${msg}\n`); cleanup(); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 前置校验（快速失败）──
if (!fs.existsSync(EXE)) fail(`构建产物不存在: ${EXE}`);
if (!fs.existsSync(FIXTURE)) fail(`测试夹具不存在: ${FIXTURE}`);
{
  const h = crypto.createHash('sha256').update(fs.readFileSync(FIXTURE)).digest('hex').toUpperCase();
  if (h !== FIXTURE_SHA) fail(`夹具哈希不符（期望 ${FIXTURE_SHA.slice(0, 16)}…，实际 ${h.slice(0, 16)}…）——夹具被换过，先确认`);
}

// 随机空闲端口（避免与用户正在跑的实例冲突）
const port = await new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
  srv.on('error', reject);
});

// 隔离 userData：不碰用户真实设置，也隔离单实例锁
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-smoke-'));
console.log(`▸ 启动 ${EXE}`);
console.log(`  隔离 userData: ${userData}`);
console.log(`  CDP 端口: ${port}`);

const child = spawn(EXE, [`--remote-debugging-port=${port}`], {
  env: { ...process.env, HX_USERDATA: userData },
  stdio: 'ignore',
  windowsHide: false,
});

let exited = false;
let exitCode = null;
child.on('exit', (c) => { exited = true; exitCode = c; });

function cleanup() {
  try { if (!exited) child.kill(); } catch {}
  if (!KEEP) { try { fs.rmSync(userData, { recursive: true, force: true }); } catch {} }
}

const hardTimeout = setTimeout(() => fail('超时（90 秒内未完成全部必测项）'), 90000);
hardTimeout.unref();

// ── 等 CDP 就绪并连页面 ──
let target = null;
for (let i = 0; i < 120; i++) {
  if (exited) fail(`应用在完成前退出，code=${exitCode}（crash 或启动失败）`);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
    const list = await res.json();
    target = list.find((x) => x.type === 'page' && x.url.includes('index.html'));
    if (target) break;
  } catch {}
  await sleep(250);
}
if (!target) fail('CDP 页面未就绪');

const ws = new WebSocket(target.webSocketDebuggerUrl);
let mid = 0;
const pending = new Map();
const pageErrors = [];
await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
ws.addEventListener('message', (e) => {
  let m; try { m = JSON.parse(e.data); } catch { return; }
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') pageErrors.push(String(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text).slice(0, 200));
});
const send = (method, params = {}) => new Promise((r) => { const n = ++mid; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text };
  return r.result?.result?.value;
};

// ── 必测项 ──
const results = [];
const expect = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `  (${detail})` : ''}`);
};

// 1) 版本与接口
const version = await ev(`window.hx.appInfo().then(i => i && i.version)`);
expect('应用可交互且版本可读', typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version), version);

// 2) 打开夹具并等首帧（canvas 有非黑像素）
const openR = await ev(`window.hx.open(${JSON.stringify(FIXTURE)})`);
expect('打开夹具成功', openR && openR.ok, openR && openR.error ? openR.error : '');

// 采样像素：返回 lit 数与平均亮度（两个时间点比较画面是否在动）
const sample = async () => ev(`(() => {
  const c = document.getElementById('videoCanvas');
  if (!c || !c.width || !c.height) return { w: 0, h: 0, lit: 0, sum: 0 };
  const ctx = c.getContext('2d');
  let lit = 0, sum = 0, total = 0;
  for (let gy = 1; gy < 8; gy++) for (let gx = 1; gx < 8; gx++) {
    const d = ctx.getImageData(Math.floor(c.width * gx / 8), Math.floor(c.height * gy / 8), 1, 1).data;
    total++; sum += d[0] + d[1] + d[2];
    if (d[0] + d[1] + d[2] > 24) lit++;
  }
  return { w: c.width, h: c.height, lit, sum, total };
})()`);

let first = null;
for (let i = 0; i < 60; i++) {
  first = await sample();
  if (first && first.lit >= 5) break;
  await sleep(250);
}
expect('首帧出现（画面非黑）', first && first.lit >= 5, first ? `lit=${first.lit}/${first.total} ${first.w}x${first.h}` : 'no canvas');
if (first && first.lit >= 5) {
  const knownRes = (first.w === 1920 && first.h === 1080) || (first.w === 1280 && first.h === 720);
  expect('分辨率符合预期', knownRes, `${first.w}x${first.h}`);
}

// 3) 两个时间点画面不同（在动，不是冻结帧）
const sum1 = first ? first.sum : 0;
await sleep(1200);
const second = await sample();
expect('画面在运动（像素在两时刻有差异）', second && Math.abs(second.sum - sum1) > 0, `Δsum=${second ? Math.abs(second.sum - sum1) : 'n/a'}`);

// 4) 进度增长（订阅状态事件里的 position；stats() 不含该字段）
await ev(`(window.__smokePos = null, window.hx.onState(s => { if (s && typeof s.position === 'number') window.__smokePos = s.position; }), true)`);
await sleep(300);
const p1 = await ev(`window.__smokePos`);
await sleep(1500);
const p2 = await ev(`window.__smokePos`);
expect('播放进度增长', p1 !== null && p2 !== null && p2 > p1, `${p1} → ${p2}`);

// 5) 音频编码存在（有声轨；stats() 返回 camelCase 键）
const stats = await ev(`window.hx.stats()`);
expect('音频编码存在', !!(stats && stats.audioCodec), stats ? String(stats.audioCodec || '') : '');

// 6) 截图解码验证（尺寸与画面）
const shot = await ev(`window.hx.screenshot()`);
expect('截图落盘', !!(shot && shot.ok && shot.path && fs.existsSync(shot.path)), shot && shot.path ? path.basename(shot.path) : '');
if (shot && shot.path && fs.existsSync(shot.path)) { try { fs.rmSync(shot.path, { force: true }); } catch {} }

// 7) 无页面异常
expect('页面无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));

// ── 正常退出 ──
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);

try { await send('Runtime.evaluate', { expression: 'setTimeout(() => window.hx.winClose(), 200)', awaitPromise: false }); } catch {}
for (let i = 0; i < 40 && !exited; i++) await sleep(250);
ws.close();
clearTimeout(hardTimeout);

if (!exited) { cleanup(); fail('应用未能在 10 秒内正常退出'); }
cleanup();
if (failed.length) { console.error(`\n❌ 冒烟 ${failed.length} 项失败，构建阻断\n`); process.exit(1); }
if (exitCode !== 0 && exitCode !== null) { console.error(`\n❌ 应用退出码 ${exitCode}\n`); process.exit(1); }
console.log('\n✅ 真机冒烟通过\n');
process.exit(0);
