"""libmpv 渲染服务 v3 —— 渲染 + 控制 + 状态回传

stdout（二进制）：
  握手头 12 字节: magic("HXFR",4) + w(u32) + h(u32)
  之后每帧固定 w*h*4 字节 rgb0

stdin（JSON lines）：
  {"cmd":"play"}                    恢复播放
  {"cmd":"pause"}                   暂停
  {"cmd":"toggle"}                  切换
  {"cmd":"seek","value":12.5}       绝对跳转（秒）
  {"cmd":"seekRel","value":5}       相对跳转
  {"cmd":"volume","value":80}       音量 0-100
  {"cmd":"mute","value":true}
  {"cmd":"speed","value":1.5}
  {"cmd":"load","value":"路径"}      换片
  {"cmd":"sub","value":"路径"}       加载字幕
  {"cmd":"subRemove"}
  {"cmd":"quit"}
  {"cmd":"prop","name":"brightness","value":0}   画面属性

stderr（JSON lines，带 "event" 字段）：
  {"event":"ready","w":1280,"h":720}
  {"event":"state","pos":1.23,"dur":5.05,"paused":false,"volume":100,"speed":1.0}
  {"event":"eof"}
  {"event":"error","msg":"..."}
"""
import ctypes
import json
import os
import queue
import struct
import sys
import threading
import time
from ctypes import c_char_p, c_int, c_uint64, c_void_p, POINTER, Structure

try:
    import numpy as _np
except ImportError:
    _np = None

def _find_libmpv():
    """按以下顺序找 libmpv-2.dll：环境变量 → 脚本同级 → 打包后的 resources/mpv
    → 开发态 vendor/mpv。绝不写死开发机的绝对路径。"""
    here = os.path.dirname(os.path.abspath(__file__))
    cands = [
        os.environ.get("HX_LIBMPV_DLL"),
        os.path.join(here, "libmpv-2.dll"),
        os.path.join(here, "..", "..", "mpv", "libmpv-2.dll"),
        os.path.join(here, "..", "vendor", "mpv", "libmpv-2.dll"),
        os.path.join(here, "..", "..", "vendor", "mpv", "libmpv-2.dll"),
        "libmpv-2.dll",
    ]
    for c in cands:
        if c and os.path.isfile(c):
            return os.path.abspath(c)
    return "libmpv-2.dll"


DLL = _find_libmpv()

W = int(sys.argv[1]) if len(sys.argv) > 1 else 1280
H = int(sys.argv[2]) if len(sys.argv) > 2 else 720
VIDEO = sys.argv[3] if len(sys.argv) > 3 else ""

mpv = ctypes.CDLL(DLL)
mpv.mpv_create.restype = c_void_p
mpv.mpv_initialize.restype = c_int
mpv.mpv_initialize.argtypes = [c_void_p]
mpv.mpv_set_option_string.restype = c_int
mpv.mpv_set_option_string.argtypes = [c_void_p, c_char_p, c_char_p]
mpv.mpv_command.restype = c_int
mpv.mpv_command.argtypes = [c_void_p, POINTER(c_char_p)]
mpv.mpv_command_string.restype = c_int
mpv.mpv_command_string.argtypes = [c_void_p, c_char_p]
mpv.mpv_terminate_destroy.restype = None
mpv.mpv_terminate_destroy.argtypes = [c_void_p]
mpv.mpv_wait_event.restype = c_void_p
mpv.mpv_wait_event.argtypes = [c_void_p, ctypes.c_double]
mpv.mpv_render_context_create.restype = c_int
mpv.mpv_render_context_create.argtypes = [POINTER(c_void_p), c_void_p, c_void_p]
mpv.mpv_render_context_render.restype = c_int
mpv.mpv_render_context_render.argtypes = [c_void_p, c_void_p]
mpv.mpv_render_context_update.restype = c_uint64
mpv.mpv_render_context_update.argtypes = [c_void_p]
mpv.mpv_render_context_free.restype = None
mpv.mpv_render_context_free.argtypes = [c_void_p]
mpv.mpv_error_string.restype = c_char_p
mpv.mpv_error_string.argtypes = [c_int]
mpv.mpv_get_property_string.restype = c_void_p
mpv.mpv_get_property_string.argtypes = [c_void_p, c_char_p]
mpv.mpv_free.restype = None
mpv.mpv_free.argtypes = [c_void_p]

MPV_RENDER_UPDATE_FRAME = 1


class MPV_RENDER_PARAM(Structure):
    _fields_ = [("type", c_int), ("data", c_void_p)]


def err(c):
    s = mpv.mpv_error_string(c)
    return s.decode("utf-8", "replace") if s else str(c)


def gstr(h, name):
    p = mpv.mpv_get_property_string(h, name.encode())
    if not p:
        return None
    try:
        s = ctypes.cast(p, c_char_p).value
        if not s:
            return None
        try:
            return s.decode("utf-8")
        except UnicodeDecodeError:
            # Windows 音频设备名可能来自系统代码页
            try:
                return s.decode("gbk")
            except UnicodeDecodeError:
                return s.decode("utf-8", "replace")
    finally:
        mpv.mpv_free(p)


def send_event(obj):
    # diag 是附加诊断事件：默认不发，避免每条命令都在渲染线程同步写一条 stderr。
    # 需要排查时用环境变量 HX_DIAG=1 打开（与主进程 HX_DEBUG 对应）。
    if obj.get("event") == "diag" and os.environ.get("HX_DIAG") != "1":
        return
    try:
        # 必须显式写 UTF-8 字节：Windows 上 sys.stderr 默认走 GBK，
        # 主进程按 UTF-8 读取会把中文设备名/字幕等解成乱码。
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
        sys.stderr.buffer.write(data)
        sys.stderr.buffer.flush()
    except Exception:
        pass


# ── 创建实例 ──
h = mpv.mpv_create()
if not h:
    send_event({"event": "error", "msg": "mpv_create failed"})
    sys.exit(1)

for k, v in [
    ("vo", "libmpv"), ("ao", "wasapi"), ("hwdec", "auto-copy-safe"),
    ("volume-max", "100"), ("gapless-audio", "yes"),
    ("keep-open", "yes"), ("terminal", "no"), ("config", "no"),
    ("idle", "yes"), ("pause", "no"), ("loop-file", "inf" if __import__("os").environ.get("HX_LOOP") == "1" else "no"),
    ("vd-lavc-threads", "4"), ("audio-client-name", "HuanXiangPlayer"),
    ("sub-auto", "no"), ("osd-level", "0"), ("osd-bar", "no"),
]:
    mpv.mpv_set_option_string(h, k.encode(), v.encode())

r = mpv.mpv_initialize(h)
if r < 0:
    send_event({"event": "error", "msg": f"init failed: {err(r)}"})
    sys.exit(1)

api_type = ctypes.create_string_buffer(b"sw")
cp = (MPV_RENDER_PARAM * 2)()
cp[0].type = 1
cp[0].data = ctypes.cast(api_type, c_void_p)
cp[1].type = 0
ctx = c_void_p()
r = mpv.mpv_render_context_create(ctypes.byref(ctx), h, ctypes.cast(cp, c_void_p))
if r < 0:
    send_event({"event": "error", "msg": f"ctx failed: {err(r)}"})
    sys.exit(1)

if VIDEO:
    mpv.mpv_command(h, (c_char_p * 3)(b"loadfile", VIDEO.encode(), None))

sw_size = (c_int * 2)(W, H)
sw_format = ctypes.create_string_buffer(b"rgb0")
sw_stride = (ctypes.c_size_t * 1)(W * 4)
buf = (c_ubyte_arr := ctypes.c_ubyte * (W * H * 4))()

rp = (MPV_RENDER_PARAM * 5)()
rp[0].type = 17; rp[0].data = ctypes.cast(sw_size, c_void_p)
rp[1].type = 18; rp[1].data = ctypes.cast(sw_format, c_void_p)
rp[2].type = 19; rp[2].data = ctypes.cast(sw_stride, c_void_p)
rp[3].type = 20; rp[3].data = ctypes.cast(buf, c_void_p)
rp[4].type = 0
rp_ptr = ctypes.cast(rp, c_void_p)

out = sys.stdout.buffer
out.write(struct.pack("<4sII", b"HXFR", W, H))
out.flush()
send_event({"event": "ready", "w": W, "h": H})

# 复用同一个 memoryview 写帧：bytes(buf) 每帧会新建 3.52MB 不可变对象，
# 24fps 下就是 84MB/s 的分配速率，Python 堆碎片会把 Private 撑到 600MB+
# （实测 Private 646MB / WS 143MB）。memoryview 是零拷贝视图，直接写进管道。
frame_view = memoryview(buf).cast("B")

# 预创建 alpha 处理视图（复用，避免每帧新建 numpy 数组）
arr_u32 = None
mv_u32 = None
if _np is not None:
    arr_u32 = _np.ctypeslib.as_array(buf).view(_np.uint32)
else:
    mv_u32 = memoryview(buf).cast("I")

# ── stdin 命令线程 ──
# 有界队列（64）：父进程停读帧时读线程不再无界灌入内存；满时按合并策略丢弃可合并的旧命令
cmd_q = queue.Queue(maxsize=64)


def _enqueue_cmd(c):
    try:
        # 可合并命令只保留最新：seek(绝对)/volume/speed 同名先清旧再入队
        if isinstance(c, dict) and c.get("cmd") in ("seek", "volume", "speed"):
            try:
                items = list(cmd_q.queue)
                keep = [x for x in items if not (isinstance(x, dict) and x.get("cmd") == c.get("cmd"))]
                if len(keep) != len(items):
                    cmd_q.queue.clear()
                    cmd_q.queue.extend(keep)
                    cmd_q.all_tasks_done.notify_all()
            except Exception:
                pass
        cmd_q.put_nowait(c)
    except queue.Full:
        # 队列满：合并类丢弃（下次状态同步会纠正），quit 优先（清掉一条再入）
        if isinstance(c, dict) and c.get("cmd") == "quit":
            try:
                cmd_q.get_nowait()
            except Exception:
                pass
            try:
                cmd_q.put_nowait(c)
            except Exception:
                pass


def stdin_reader():
    # 必须按原始字节读再 UTF-8 解码：sys.stdin 在 Windows 上默认用 GBK，
    # 直接迭代会把 UTF-8 的中文路径解成乱码（导致 sub-add/loadfile 找不到文件）
    try:
        for raw in sys.stdin.buffer:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                _enqueue_cmd(json.loads(line))
            except Exception as e:
                send_event({"event": "diag", "msg": f"bad cmd: {e}"})
    except Exception:
        pass
    finally:
        # stdin 关闭 == 父进程退出（或被强杀），这里必须自杀，
        # 否则父进程死后本进程会变成孤儿常驻，越积越多
        try:
            _enqueue_cmd({"cmd": "quit"})
        except Exception:
            pass


threading.Thread(target=stdin_reader, daemon=True).start()


def handle(c):
    name = c.get("cmd")
    val = c.get("value")
    send_event({"event": "diag", "msg": f"cmd: {name!r} val={val!r}"})

    def _chk(rc):
        # mpv 返回负错误码时发 error 事件（带命令名），让主进程转成用户可见提示，
        # 不再静默当成功（load 失败/解码不支持时界面至少有反馈）
        if isinstance(rc, int) and rc < 0:
            try:
                _errfn = mpv.mpv_error_string
                _errfn.restype = c_char_p
                _msg = _errfn(rc)
                _txt = _msg.decode("utf-8", "replace") if _msg else str(rc)
            except Exception:
                _txt = str(rc)
            send_event({"event": "error", "code": "cmd_failed", "cmd": name, "msg": f"{name}: {_txt} (rc={rc})"})
        return rc

    try:
        if name == "quit":
            return False
        if name == "play":
            # EOF 状态下单设 pause=no 不会重新播放（mpv 停在末帧），
            # 必须先 seek 回开头再解除暂停。
            if gstr(h, "eof-reached") == "yes":
                mpv.mpv_command(h, (c_char_p * 4)(b"seek", b"0", b"absolute", None))
                time.sleep(0.05)
                send_event({"event": "diag", "msg": "play from EOF -> seek 0"})
            mpv.mpv_command(h, (c_char_p * 4)(b"set", b"pause", b"no", None))
        elif name == "pause":
            # 必须用 command：mpv_set_option_string 只对初始化前的选项生效，
            # 运行时设 pause 无效（之前这里写错了，导致「暂停」按钮完全不起作用）
            mpv.mpv_command(h, (c_char_p * 4)(b"set", b"pause", b"yes", None))
        elif name == "toggle":
            cur = gstr(h, "pause")
            at_eof = gstr(h, "eof-reached")
            send_event({"event": "diag", "msg": f"toggle: cur={cur!r} eof={at_eof!r}"})
            if at_eof == "yes":
                # 播完后 toggle 应该是"重播"，而不是在末帧上切暂停
                mpv.mpv_command(h, (c_char_p * 4)(b"seek", b"0", b"absolute", None))
                time.sleep(0.05)
                mpv.mpv_command(h, (c_char_p * 4)(b"set", b"pause", b"no", None))
                send_event({"event": "diag", "msg": "toggle from EOF -> replay"})
            else:
                # 取反：当前暂停(yes) -> 恢复播放(no)；当前播放(no) -> 暂停(yes)。
                # 之前写成 b"yes" if cur == "yes" else b"no"，等于永远设成原值，
                # 所以「暂停按钮」点了完全没反应。
                nxt = b"no" if cur == "yes" else b"yes"
                mpv.mpv_command(h, (c_char_p * 4)(b"set", b"pause", nxt, None))
                send_event({"event": "diag", "msg": f"toggle: set pause={nxt.decode()}"})
        elif name == "seek":
            _chk(mpv.mpv_command_string(h, f"seek {float(val)} absolute".encode()))
        elif name == "seekRel":
            _chk(mpv.mpv_command_string(h, f"seek {float(val)} relative".encode()))
        elif name == "volume":
            _vol = 100.0 if val is None else float(val)
            import math as _math
            if not _math.isfinite(_vol):
                _vol = 100.0
            _vol = max(0.0, min(100.0, _vol))
            _chk(mpv.mpv_command_string(h, f"set volume {_vol}".encode()))
        elif name == "mute":
            _chk(mpv.mpv_command_string(h, f"set mute {'yes' if val else 'no'}".encode()))
        elif name == "speed":
            import math as _math2
            _sp = float(val) if val is not None else 1.0
            if not _math2.isfinite(_sp):
                _sp = 1.0
            _sp = max(0.01, min(100.0, _sp))
            _chk(mpv.mpv_command_string(h, f"set speed {_sp}".encode()))
        elif name == "cycleAudio":
            _chk(mpv.mpv_command_string(h, b"cycle audio"))
        elif name == "cycleSub":
            _chk(mpv.mpv_command_string(h, b"cycle sub"))
        elif name == "load":
            _chk(mpv.mpv_command(h, (c_char_p * 3)(b"loadfile", str(val).encode(), None)))
        elif name == "sub":
            # sub-add <url> [<flags> [<title> [<lang>]]]，数组必须以 NULL 结尾
            _p = str(val)
            _b = _p.encode("utf-8")
            import os as _os
            _exists = _os.path.exists(_p)
            rc = mpv.mpv_command(h, (c_char_p * 5)(b"sub-add", _b, b"select", b"hx", None))
            send_event({"event": "diag", "msg": f"sub-add rc={rc} exists={_exists} len={len(_p)} path={_p[:70]!r}"})
        elif name == "subRemove":
            mpv.mpv_command(h, (c_char_p * 2)(b"sub-remove", None))
        elif name == "prop":
            pname = str(c.get("name"))
            # mpv 的 set 命令对布尔属性（yes/no）要求原样字符串，
            # 直接 f"set {pname} {val}" 在 val=True 时会变成 "set sub-visibility True" 而无效。
            # 统一转换成 yes/no。
            if isinstance(val, bool):
                v = b"yes" if val else b"no"
            elif val is True or val == "true":
                v = b"yes"
            elif val is False or val == "false":
                v = b"no"
            else:
                v = str(val).encode()
            rc = mpv.mpv_command(h, (c_char_p * 4)(b"set", pname.encode(), v, None))
            send_event({"event": "diag", "msg": f"set {pname}={v.decode()} rc={rc} now={gstr(h, pname)}"})
        elif name == "getProp":
            # 实时查询单个属性（缓存只有 state 事件里的固定字段，读其他属性会拿不到）
            pname = str(c.get("name"))
            _rid = c.get("rid")
            send_event({"event": "prop", "rid": _rid, "name": pname, "value": gstr(h, pname)})
        elif name == "setSubVis":
            mpv.mpv_command_string(h, f"set sub-visibility {'yes' if val else 'no'}".encode())
            # 立刻回读，让调用方拿到真实结果
            send_event({"event": "diag", "msg": f"sub-visibility -> {gstr(h, 'sub-visibility')}"})
        else:
            send_event({"event": "error", "msg": f"unknown cmd {name}"})
    except Exception as e:
        send_event({"event": "error", "msg": f"{name}: {e}"})
    return True


frames = 0
fail_streak = 0
py_fps_t = 0.0
py_fps_n = 0
t_last_out = 0.0
t_last_state = 0.0
MAX_IDLE_GAP = 0.5
running = True

try:
    while running:
        # 处理命令：每轮最多消费 8 条再去渲染，保证帧节奏不被突发命令饿死
        _budget = 8
        while _budget > 0:
            try:
                c = cmd_q.get_nowait()
            except queue.Empty:
                break
            _budget -= 1
            if not handle(c):
                running = False
                break
        if not running:
            break

        mpv.mpv_wait_event(h, 0.002)

        flags = mpv.mpv_render_context_update(ctx)
        now = time.perf_counter()
        need = (flags & MPV_RENDER_UPDATE_FRAME) != 0 or (now - t_last_out) > MAX_IDLE_GAP
        if need:
            rc = mpv.mpv_render_context_render(ctx, rp_ptr)
            if rc >= 0:
                fail_streak = 0
                t_last_out = now
                frames += 1
                # rgb0 的第 4 字节是 padding(0)，作为 alpha 会全透明，
                # 这里用 numpy 批量置 255（纯 Python 循环要 100ms/帧）
                if arr_u32 is not None:
                    arr_u32 |= 0xFF000000
                else:
                    for _i in range(len(mv_u32)):
                        mv_u32[_i] |= 0xFF000000
                _tw = time.perf_counter()
                out.write(frame_view)
                out.flush()
                _wt = time.perf_counter() - _tw
                py_fps_n += 1
                if _wt > 0.05:
                    send_event({"event": "diag", "msg": f"stdout write blocked {_wt*1000:.0f}ms"})
            else:
                fail_streak += 1
                if fail_streak > 500:
                    send_event({"event": "error", "msg": f"render failing: {err(rc)}"})
                    break
                time.sleep(0.002)

        if now - py_fps_t > 2.0:
            py_fps_t = now
            send_event({"event": "diag", "msg": f"render {py_fps_n} frames / 2s = {py_fps_n/2:.1f} fps"})
            py_fps_n = 0

        # 状态回传（每 250ms）
        if now - t_last_state > 0.25:
            t_last_state = now
            try:
                send_event({
                    "event": "state",
                    "pos": float(gstr(h, "time-pos") or 0),
                    "dur": float(gstr(h, "duration") or 0),
                    "paused": gstr(h, "pause") == "yes",
                    "volume": float(gstr(h, "volume") or 0),
                    "speed": float(gstr(h, "speed") or 1),
                    "eof": gstr(h, "eof-reached") == "yes",
                    "subCount": gstr(h, "sub-count"),
                    "subVis": gstr(h, "sub-visibility"),
                    "subText": gstr(h, "sub-text"),
                    "aid": gstr(h, "aid"),
                    "mute": gstr(h, "mute"),
                    "audioCodec": gstr(h, "audio-codec-name"),
                    "audioDevice": gstr(h, "audio-device"),
                    "audioChannels": gstr(h, "audio-params/channel-count"),
                    "aidCount": gstr(h, "track-list/count"),
                    "frames": frames,
                })
            except Exception:
                pass
except BrokenPipeError:
    pass
except KeyboardInterrupt:
    pass
finally:
    try:
        mpv.mpv_render_context_free(ctx)
    except Exception:
        pass
    try:
        mpv.mpv_terminate_destroy(h)
    except Exception:
        pass
