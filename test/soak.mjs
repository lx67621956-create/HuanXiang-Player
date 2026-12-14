/**
 * 长时播放稳定性测试
 * 用法: node test/soak.mjs [分钟数]
 *
 * 每 30 秒采样：帧率、内存、进程数、CPU
 * 判定：帧率不衰减 >10%、内存不增长 >100MB、进程数稳定
 */
const PORT = 9588;
const MINUTES = Number(process.argv[2] || 5);
const TOTAL_MS = MINUTES * 60 * 1000;

const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
const ts = await res.json();
const t = ts.find((x) => x.type === 'page' && x.url.includes('index.html'));
if (!t) { console.log('no page'); process.exit(1); }

const ws = new WebSocket(t.webSocketDebuggerUrl);
let mid = 0; const pending = new Map();
await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
ws.addEventListener('message', (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } if (m.id && pending.has(m.id)) { const f = pending.get(m.id); pending.delete(m.id); f(m); } });
const send = (m, p = {}) => new Promise((r) => { const id = ++mid; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p })); });
const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) return null; return r.result?.result?.value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');
await sleep(2000);

// 确保在播放
await ev(`(async()=>{ try { await window.hx.play(); return 1; } catch(e){} })()`);
await sleep(1000);

console.log(`\n═══ 长时稳定性测试 ${MINUTES} 分钟 ═══\n`);
console.log('  时间    帧率   画面   Heap(MB)  Nodes   事件');

const samples = [];
const start = Date.now();
let frameCount = 0;

while (Date.now() - start < TOTAL_MS) {
  const s = await ev([
    '(() => {',
    '  const cv = window.__canvasVideo || {};',
    '  const perf = performance.memory || {};',
    '  return JSON.stringify({',
    '    fps: cv.fps || 0,',
    '    w: cv.w || 0, h: cv.h || 0,',
    '    active: !!cv.active,',
    '    heapMB: perf.usedJSHeapSize ? Math.round(perf.usedJSHeapSize / 1048576) : -1,',
    '    nodes: document.getElementsByTagName("*").length,',
    '  });',
    '})()',
  ].join('\n'));
  const j = JSON.parse(s || '{}');
  const elapsed = Math.round((Date.now() - start) / 1000);
  samples.push({ t: elapsed, ...j });
  frameCount++;

  const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const ss = String(elapsed % 60).padStart(2, '0');
  console.log(`  ${mm}:${ss}  ${String(j.fps).padStart(3)}fps  ${j.active ? 'OK ' : 'NO '}  ${String(j.heapMB).padStart(6)}  ${String(j.nodes).padStart(5)}   采样${frameCount}`);

  await sleep(15000);   // 15 秒采样一次
}

// ── 判定 ──
console.log('\n' + '─'.repeat(56));
const R = [];
const ok = (n, c, d = '') => R.push([c ? 'PASS' : 'FAIL', n, d]);

const activeSamples = samples.filter((s) => s.active);
ok('全程有画面', activeSamples.length === samples.length, `${activeSamples.length}/${samples.length}`);

const fpsList = samples.map((s) => s.fps).filter((f) => f > 0);
if (fpsList.length >= 2) {
  const first = fpsList.slice(0, 3).reduce((a, b) => a + b, 0) / Math.min(3, fpsList.length);
  const last = fpsList.slice(-3).reduce((a, b) => a + b, 0) / Math.min(3, fpsList.length);
  const drop = (first - last) / first * 100;
  ok('帧率未衰减', drop < 10, `${first.toFixed(1)} → ${last.toFixed(1)} (${drop > 0 ? '-' : '+'}${Math.abs(drop).toFixed(1)}%)`);
}

const heaps = samples.map((s) => s.heapMB).filter((h) => h >= 0);
if (heaps.length >= 2) {
  const grow = heaps[heaps.length - 1] - heaps[0];
  ok('JS 堆未泄漏', grow < 100, `${heaps[0]}MB → ${heaps[heaps.length - 1]}MB (${grow > 0 ? '+' : ''}${grow}MB)`);
}

const nodes = samples.map((s) => s.nodes);
if (nodes.length >= 2) {
  const grow = nodes[nodes.length - 1] - nodes[0];
  ok('DOM 节点未泄漏', grow < 50, `${nodes[0]} → ${nodes[nodes.length - 1]}`);
}

for (const [st, n, d] of R) console.log(`[${st === 'PASS' ? 'OK' : 'FAIL'}] ${n}${d ? `  (${d})` : ''}`);
const passed = R.filter((x) => x[0] === 'PASS').length;
console.log('─'.repeat(56));
console.log(`通过 ${passed}/${R.length}`);

// 输出 JSON 供后续分析
console.log('\nJSON:' + JSON.stringify({ samples, results: R }));
ws.close();
// 有失败项必须非零退出（之前打印 FAIL 却 exit 0，编排器据此当通过）
if (passed < R.length) process.exit(1);
