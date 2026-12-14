//! hx-render — Rust replacement for src/mpv-core.py.
//!
//! Protocol is identical to the Python render service:
//!   argv: <width> <height> <file>
//!   stdout: "HXFR" + u32 w + u32 h, then raw RGBA frames (w*h*4 bytes each)
//!   stdin:  JSON lines ({"cmd":"play"} etc.)
//!   stderr: JSON events ({"event":"state",...})
//!
//! Everything that touches libmpv runs on the render thread, exactly like the
//! Python service: commands from stdin are queued and drained in the main loop,
//! then state is polled. This avoids cross-thread property calls, which can
//! stall under heavy render load.

use std::env;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::io::{self, BufRead, Write};
use std::ptr;
use std::sync::atomic::{fence, AtomicBool, Ordering};
use std::sync::mpsc::{self, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

type MpvHandle = *mut c_void;
type RenderCtx = *mut c_void;

#[link(name = "mpv")]
extern "C" {
    fn mpv_create() -> MpvHandle;
    fn mpv_set_option_string(h: MpvHandle, name: *const c_char, data: *const c_char) -> c_int;
    fn mpv_initialize(h: MpvHandle) -> c_int;
    fn mpv_command(h: MpvHandle, args: *const *const c_char) -> c_int;
    fn mpv_command_string(h: MpvHandle, args: *const c_char) -> c_int;
    fn mpv_set_property_string(h: MpvHandle, name: *const c_char, data: *const c_char) -> c_int;
    fn mpv_get_property_string(h: MpvHandle, name: *const c_char) -> *mut c_char;
    fn mpv_free(data: *mut c_void);
    fn mpv_terminate_destroy(h: MpvHandle);
    fn mpv_error_string(code: c_int) -> *const c_char;
    fn mpv_wait_event(h: MpvHandle, timeout: f64) -> *mut c_void;
    fn mpv_render_context_create(
        res: *mut RenderCtx,
        h: MpvHandle,
        params: *mut MpvRenderParam,
    ) -> c_int;
    fn mpv_render_context_render(ctx: RenderCtx, params: *mut MpvRenderParam) -> c_int;
    fn mpv_render_context_update(ctx: RenderCtx) -> u64;
    fn mpv_render_context_free(ctx: RenderCtx);
}

#[link(name = "kernel32")]
extern "system" {
    fn MapViewOfFile(
        mapping: *mut c_void,
        access: u32,
        offset_high: u32,
        offset_low: u32,
        bytes: usize,
    ) -> *mut c_void;
    fn UnmapViewOfFile(base: *const c_void) -> i32;
}

/// Optional shared-memory frame sink used by the Tauri/WebView2 spike.
/// The Electron app keeps using the HXFR stdout path.
struct Shared {
    views: Vec<*mut u8>,
    bytes: usize,
    slots: usize,
    seq: u64,
}

impl Shared {
    fn map(v: &Value, frame_len: usize) -> Result<Shared, String> {
        let handles: Vec<u64> = if let Some(arr) = v.get("handles").and_then(|x| x.as_array()) {
            arr.iter().filter_map(|h| h.as_u64()).collect()
        } else if let Some(h) = v.get("handle").and_then(|x| x.as_u64()) {
            vec![h]
        } else {
            return Err("missing shared handles".into());
        };
        if handles.is_empty() {
            return Err("empty shared handles".into());
        }
        let bytes = v.get("bytes").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
        if bytes < frame_len {
            return Err(format!("shared slot too small: {bytes} < {frame_len}"));
        }
        let mut views = Vec::with_capacity(handles.len());
        for handle in handles {
            // FILE_MAP_ALL_ACCESS; the mappings are created by WebView2 and
            // the handles are duplicated into this process by the Tauri host.
            let ptr = unsafe {
                MapViewOfFile(handle as usize as *mut c_void, 0x000F_001F, 0, 0, bytes)
            };
            if ptr.is_null() {
                for view in &views {
                    unsafe {
                        UnmapViewOfFile(*view as *const c_void);
                    }
                }
                return Err(format!(
                    "MapViewOfFile failed: {}",
                    io::Error::last_os_error()
                ));
            }
            views.push(ptr as *mut u8);
        }
        let slots = views.len();
        Ok(Shared {
            views,
            bytes,
            slots,
            seq: 0,
        })
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        for view in &self.views {
            unsafe {
                UnmapViewOfFile(*view as *const c_void);
            }
        }
    }
}

#[repr(C)]
struct MpvRenderParam {
    type_: c_int,
    data: *mut c_void,
}

const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
const MPV_RENDER_PARAM_D3D11_INIT_PARAMS: c_int = 21;
const MPV_RENDER_PARAM_D3D11_FBO: c_int = 22;
const MPV_RENDER_PARAM_SW_SIZE: c_int = 17;
const MPV_RENDER_PARAM_SW_FORMAT: c_int = 18;
const MPV_RENDER_PARAM_SW_STRIDE: c_int = 19;
const MPV_RENDER_PARAM_SW_POINTER: c_int = 20;
const MPV_RENDER_UPDATE_FRAME: u64 = 1;

/// 共享纹理输出通道（HX_FRAME_TRANSPORT=texture，可选，失败回退 stdout 管道）。
#[cfg(windows)]
mod shared_texture;

// D3D11 render backend: decodes with d3d11va, renders into a BGRA texture on
// the GPU, then copies to a staging texture for the raw RGBA stdout protocol.
#[cfg(windows)]
mod gpu {
    use super::*;
    use windows::core::{Interface, Vtable};
    use windows::Win32::Foundation::HINSTANCE;
    use windows::Win32::Graphics::Direct3D::{
        D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_10_0,
        D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0,
    };
    use windows::Win32::Graphics::Direct3D11::*;
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
    };

    #[repr(C)]
    struct InitParams {
        device: *mut c_void,
    }

    #[repr(C)]
    struct Fbo {
        tex: *mut c_void,
    }

    pub struct Gpu {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        texture: ID3D11Texture2D,
        texture_res: ID3D11Resource,
        staging_res: ID3D11Resource,
        w: usize,
        h: usize,
    }

    impl Gpu {
        pub fn create(w: usize, h: usize) -> Result<Gpu, String> {
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            let mut level: D3D_FEATURE_LEVEL = D3D_FEATURE_LEVEL_11_0;
            let levels = [
                D3D_FEATURE_LEVEL_11_0,
                D3D_FEATURE_LEVEL_10_1,
                D3D_FEATURE_LEVEL_10_0,
            ];
            unsafe {
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HINSTANCE(0),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    Some(&mut level),
                    Some(&mut context),
                )
                .map_err(|e| format!("D3D11CreateDevice: {e}"))?;
            }
            let device = device.ok_or("D3D11 device is null")?;
            let context = context.ok_or("D3D11 context is null")?;

            let desc = D3D11_TEXTURE2D_DESC {
                Width: w as u32,
                Height: h as u32,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_FLAG(
                    D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0,
                ),
                CPUAccessFlags: D3D11_CPU_ACCESS_FLAG(0),
                MiscFlags: D3D11_RESOURCE_MISC_FLAG(0),
            };
            let mut staging_desc = desc;
            staging_desc.Usage = D3D11_USAGE_STAGING;
            staging_desc.BindFlags = D3D11_BIND_FLAG(0);
            staging_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

            unsafe {
                let texture = device
                    .CreateTexture2D(&desc, None)
                    .map_err(|e| format!("CreateTexture2D: {e}"))?;
                let staging = device
                    .CreateTexture2D(&staging_desc, None)
                    .map_err(|e| format!("CreateTexture2D(staging): {e}"))?;
                let texture_res: ID3D11Resource = texture
                    .cast()
                    .map_err(|e| format!("texture cast: {e}"))?;
                let staging_res: ID3D11Resource = staging
                    .cast()
                    .map_err(|e| format!("staging cast: {e}"))?;
                Ok(Gpu {
                    device,
                    context,
                    texture,
                    texture_res,
                    staging_res,
                    w,
                    h,
                })
            }
        }

        pub fn make_ctx(&self, handle: MpvHandle) -> Result<RenderCtx, c_int> {
            let api_type = CString::new("d3d11").unwrap();
            let mut init = InitParams { device: self.device.as_raw() };
            let mut cp = [
                MpvRenderParam {
                    type_: MPV_RENDER_PARAM_API_TYPE,
                    data: api_type.as_ptr() as *mut c_void,
                },
                MpvRenderParam {
                    type_: MPV_RENDER_PARAM_D3D11_INIT_PARAMS,
                    data: &mut init as *mut InitParams as *mut c_void,
                },
                MpvRenderParam { type_: 0, data: ptr::null_mut() },
            ];
            let mut ctx: RenderCtx = ptr::null_mut();
            let rc = unsafe { mpv_render_context_create(&mut ctx, handle, cp.as_mut_ptr()) };
            if rc < 0 {
                return Err(rc);
            }
            Ok(ctx)
        }

        /// Renders the current mpv frame into the FBO texture only. Used by the
        /// shared-texture path, which copies the FBO texture to a shared slot
        /// instead of reading it back to the CPU.
        pub fn render_to_fbo(&mut self, ctx: RenderCtx) -> Result<(), String> {
            unsafe {
                let mut fbo = Fbo { tex: self.texture.as_raw() };
                let mut params = [
                    MpvRenderParam {
                        type_: MPV_RENDER_PARAM_D3D11_FBO,
                        data: &mut fbo as *mut Fbo as *mut c_void,
                    },
                    MpvRenderParam { type_: 0, data: ptr::null_mut() },
                ];
                let rc = mpv_render_context_render(ctx, params.as_mut_ptr());
                if rc < 0 {
                    return Err(format!("render {rc}"));
                }
                Ok(())
            }
        }

        pub fn device(&self) -> &ID3D11Device {
            &self.device
        }

        pub fn context(&self) -> &ID3D11DeviceContext {
            &self.context
        }

        pub fn frame_resource(&self) -> &ID3D11Resource {
            &self.texture_res
        }

        /// Renders the current mpv frame into the shared texture and copies it
        /// back to `buf` as RGBA (alpha forced opaque).
        pub fn render_frame(&mut self, ctx: RenderCtx, buf: &mut [u8]) -> Result<(), String> {
            unsafe {
                let mut fbo = Fbo { tex: self.texture.as_raw() };
                let mut params = [
                    MpvRenderParam {
                        type_: MPV_RENDER_PARAM_D3D11_FBO,
                        data: &mut fbo as *mut Fbo as *mut c_void,
                    },
                    MpvRenderParam { type_: 0, data: ptr::null_mut() },
                ];
                let rc = mpv_render_context_render(ctx, params.as_mut_ptr());
                if rc < 0 {
                    return Err(format!("render {rc}"));
                }
                self.context.CopyResource(&self.staging_res, &self.texture_res);
                let mapped = self
                    .context
                    .Map(&self.staging_res, 0, D3D11_MAP_READ, 0)
                    .map_err(|e| format!("Map: {e}"))?;
                let src = mapped.pData as *const u8;
                let pitch = mapped.RowPitch as usize;
                // Treat each BGRA pixel as one u32 and swap R/B in place of the
                // per-byte loop; alpha is forced opaque.
                for y in 0..self.h {
                    let row = src.add(y * pitch) as *const u32;
                    let out = buf[y * self.w * 4..].as_mut_ptr() as *mut u32;
                    for x in 0..self.w {
                        let p = ptr::read_unaligned(row.add(x));
                        ptr::write_unaligned(
                            out.add(x),
                            0xFF00_0000 | ((p & 0xFF) << 16) | (p & 0xFF00) | ((p >> 16) & 0xFF),
                        );
                    }
                }
                self.context.Unmap(&self.staging_res, 0);
                Ok(())
            }
        }
    }
}

struct Api;

impl Api {
    fn err(&self, code: c_int) -> String {
        unsafe {
            let p = mpv_error_string(code);
            if p.is_null() {
                return format!("mpv error {code}");
            }
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }

    fn set_opt(&self, h: MpvHandle, name: &str, value: &str) -> c_int {
        let n = CString::new(name).unwrap();
        let v = CString::new(value).unwrap();
        unsafe { mpv_set_option_string(h, n.as_ptr(), v.as_ptr()) }
    }

    fn set_prop(&self, h: MpvHandle, name: &str, value: &str) {
        if let (Ok(n), Ok(v)) = (CString::new(name), CString::new(value)) {
            unsafe {
                mpv_set_property_string(h, n.as_ptr(), v.as_ptr());
            }
        }
    }

    fn get_prop(&self, h: MpvHandle, name: &str) -> Option<String> {
        let n = CString::new(name).ok()?;
        unsafe {
            let p = mpv_get_property_string(h, n.as_ptr());
            if p.is_null() {
                return None;
            }
            let s = CStr::from_ptr(p).to_string_lossy().into_owned();
            mpv_free(p as *mut c_void);
            Some(s)
        }
    }

    fn cmd(&self, h: MpvHandle, cmd: &str) {
        if let Ok(c) = CString::new(cmd) {
            unsafe {
                mpv_command_string(h, c.as_ptr());
            }
        }
    }

    fn cmd_args(&self, h: MpvHandle, args: &[&str]) {
        let cstrings: Vec<CString> = args.iter().filter_map(|a| CString::new(*a).ok()).collect();
        if cstrings.len() != args.len() {
            return;
        }
        let mut ptrs: Vec<*const c_char> = cstrings.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(ptr::null());
        unsafe {
            mpv_command(h, ptrs.as_ptr());
        }
    }
}

fn send_event(obj: Value) {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut err = io::stderr().lock();
    let _ = writeln!(err, "{}", obj);
    let _ = err.flush();
}

fn log_line(msg: &str) {
    let _ = send_event(json!({ "event": "diag", "msg": msg }));
}

fn parse_f64(v: Option<String>) -> f64 {
    v.and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0)
}

fn parse_bool(v: Option<String>) -> bool {
    matches!(v.as_deref(), Some("yes") | Some("true"))
}

enum Backend {
    Sw,
    #[cfg(windows)]
    Gpu(gpu::Gpu),
}

/// Executes one command. Returns false when the process should quit.
fn handle_cmd(api: &Api, h: MpvHandle, v: &Value) -> bool {
    let name = v.get("cmd").and_then(|x| x.as_str()).unwrap_or("");
    let val = v.get("value").cloned().unwrap_or(Value::Null);
    let at_eof = || api.get_prop(h, "eof-reached").as_deref() == Some("yes");
    match name {
        "play" => {
            // Setting pause=no at EOF leaves mpv parked on the last frame.
            if at_eof() {
                api.cmd_args(h, &["seek", "0", "absolute"]);
                api.cmd(h, "set pause no");
            } else {
                api.cmd(h, "set pause no");
            }
        }
        "pause" => api.cmd(h, "set pause yes"),
        "toggle" => {
            if at_eof() {
                api.cmd_args(h, &["seek", "0", "absolute"]);
                api.cmd(h, "set pause no");
            } else {
                let paused = api.get_prop(h, "pause").as_deref() == Some("yes");
                api.cmd(h, if paused { "set pause no" } else { "set pause yes" });
            }
        }
        "seek" => {
            api.cmd(h, &format!("seek {} absolute", val.as_f64().unwrap_or(0.0)));
        }
        "seekRel" => {
            api.cmd(h, &format!("seek {} relative", val.as_f64().unwrap_or(0.0)));
        }
        "volume" => {
            let vol = val.as_f64().unwrap_or(100.0).clamp(0.0, 100.0);
            api.cmd(h, &format!("set volume {vol}"));
        }
        "mute" => {
            let on = val.as_bool().unwrap_or(false);
            api.cmd(h, if on { "set mute yes" } else { "set mute no" });
        }
        "speed" => {
            let raw = val.as_f64().unwrap_or(1.0);
            let sp = if raw.is_finite() { raw.clamp(0.01, 100.0) } else { 1.0 };
            api.cmd(h, &format!("set speed {sp}"));
        }
        "load" => {
            if let Some(f) = val.as_str() {
                api.cmd_args(h, &["loadfile", f, "replace"]);
            }
        }
        "sub" => {
            if let Some(f) = val.as_str() {
                api.cmd_args(h, &["sub-add", f, "select", "hx"]);
            }
        }
        "subRemove" => api.cmd_args(h, &["sub-remove"]),
        "prop" => {
            let p = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
            if !p.is_empty() {
                let s = match &val {
                    Value::Bool(b) => {
                        if *b { "yes".to_string() } else { "no".to_string() }
                    }
                    Value::String(s) => s.clone(),
                    Value::Null => String::new(),
                    other => other.to_string(),
                };
                api.set_prop(h, p, &s);
            }
        }
        "getProp" => {
            let p = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let rid = v.get("rid").cloned().unwrap_or(Value::Null);
            let value = api.get_prop(h, p);
            send_event(json!({
                "event": "prop", "rid": rid, "name": p, "value": value
            }));
        }
        "setSubVis" => {
            let on = val.as_bool().unwrap_or(false);
            api.cmd(h, if on { "set sub-visibility yes" } else { "set sub-visibility no" });
        }
        "cycleAudio" => api.cmd(h, "cycle audio"),
        "cycleSub" => api.cmd(h, "cycle sub"),
        "quit" => return false,
        other => log_line(&format!("unknown cmd {other}")),
    }
    true
}

fn main() {
    if let Err(e) = run() {
        send_event(json!({ "event": "error", "msg": e }));
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    let w: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(1280);
    let h: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(720);
    let file = args.get(3).cloned();
    if w == 0 || h == 0 || w > 16384 || h > 16384 || (w as u64) * (h as u64) > 34_000_000 {
        return Err("invalid render size".into());
    }

    // 共享纹理通道：主进程用 HX_FRAME_TRANSPORT=texture + HX_PARENT_PID 请求；
    // 句柄要复制到父进程（Electron 主进程）才能被 importSharedTexture 使用。
    #[cfg(windows)]
    let texture_requested = env::var("HX_FRAME_TRANSPORT").as_deref() == Ok("texture");
    #[cfg(windows)]
    let parent_pid: Option<u32> = env::var("HX_PARENT_PID").ok().and_then(|s| s.parse().ok());

    let api = Api;

    // Prefer the D3D11 backend (hardware decode). Any failure falls back to
    // software rendering, so the app still works on machines without a GPU.
    #[cfg(windows)]
    let gpu = if w >= 320 && h >= 180 && env::var("HX_RENDER_BACKEND").map(|v| v != "sw").unwrap_or(true) {
        match gpu::Gpu::create(w, h) {
            Ok(g) => {
                log_line("d3d11 device ready");
                Some(g)
            }
            Err(e) => {
                log_line(&format!("d3d11 unavailable: {e}"));
                None
            }
        }
    } else {
        None
    };
    #[cfg(not(windows))]
    let gpu: Option<()> = None;

    let handle = unsafe { mpv_create() };
    if handle.is_null() {
        return Err("mpv_create failed".into());
    }

    let hwdec = if gpu.is_some() { "d3d11va" } else { "auto-copy-safe" };
    let start_paused = env::var("HX_START_PAUSED").as_deref() == Ok("1");
    let pause = if start_paused { "yes" } else { "no" };
    for (k, v) in [
        ("vo", "libmpv"),
        ("ao", "wasapi"),
        ("hwdec", hwdec),
        ("volume-max", "100"),
        ("gapless-audio", "yes"),
        ("keep-open", "yes"),
        ("idle", "yes"),
        ("pause", pause),
        ("terminal", "no"),
        ("config", "no"),
        ("input-default-bindings", "no"),
        ("osc", "no"),
        ("osd-level", "0"),
        ("osd-bar", "no"),
        ("sub-auto", "no"),
        ("vd-lavc-threads", "4"),
        ("audio-client-name", "HuanXiangPlayer"),
    ] {
        api.set_opt(handle, k, v);
    }
    if env::var("HX_LOOP").as_deref() == Ok("1") {
        api.set_opt(handle, "loop-file", "inf");
    }

    let rc = unsafe { mpv_initialize(handle) };
    if rc < 0 {
        let e = api.err(rc);
        unsafe { mpv_terminate_destroy(handle) };
        return Err(format!("mpv_initialize: {e}"));
    }

    let mut backend = Backend::Sw;
    let mut ctx: RenderCtx = ptr::null_mut();
    #[cfg(windows)]
    let mut texture_out: Option<shared_texture::SharedTextureOutput> = None;
    #[cfg(windows)]
    if let Some(g) = gpu {
        match g.make_ctx(handle) {
            Ok(c) => {
                ctx = c;
                if texture_requested {
                    match parent_pid {
                        Some(pid) => {
                            match shared_texture::SharedTextureOutput::create(g.device(), w, h, 3, pid) {
                                Ok(out) => {
                                    send_event(json!({
                                        "event": "sharedTexture",
                                        "handles": out.handles(),
                                        "width": w,
                                        "height": h,
                                        "slots": out.slot_count(),
                                    }));
                                    log_line(&format!(
                                        "shared texture output ready: {} slots",
                                        out.slot_count()
                                    ));
                                    texture_out = Some(out);
                                }
                                Err(e) => {
                                    send_event(json!({ "event": "sharedTextureError", "msg": e }));
                                    log_line("shared texture unavailable, using pipe");
                                }
                            }
                        }
                        None => send_event(json!({
                            "event": "sharedTextureError",
                            "msg": "HX_PARENT_PID missing"
                        })),
                    }
                }
                backend = Backend::Gpu(g);
                log_line(&format!("hx-render d3d11 {w}x{h}"));
            }
            Err(rc) => {
                log_line(&format!("d3d11 context failed: {}", api.err(rc)));
                // Keep hardware decode with a CPU copy; the SW renderer cannot
                // share the GPU texture but still benefits from d3d11va-copy.
                api.set_prop(handle, "hwdec", "auto-copy-safe");
            }
        }
    }
    #[cfg(windows)]
    if texture_requested && texture_out.is_none() {
        // D3D11 后端不可用（sw 渲染 / 无 GPU）：明确告诉主进程回退管道。
        send_event(json!({
            "event": "sharedTextureError",
            "msg": "d3d11 backend unavailable"
        }));
    }
    if ctx.is_null() {
        let api_type = CString::new("sw").unwrap();
        let mut cp = [
            MpvRenderParam {
                type_: MPV_RENDER_PARAM_API_TYPE,
                data: api_type.as_ptr() as *mut c_void,
            },
            MpvRenderParam {
                type_: 0,
                data: ptr::null_mut(),
            },
        ];
        let rc = unsafe { mpv_render_context_create(&mut ctx, handle, cp.as_mut_ptr()) };
        if rc < 0 {
            let e = api.err(rc);
            unsafe { mpv_terminate_destroy(handle) };
            return Err(format!("render_context_create(sw): {e}"));
        }
        log_line(&format!("hx-render sw {w}x{h}"));
    }

    if let Some(f) = &file {
        api.cmd_args(handle, &["loadfile", f]);
    }

    // Fixed-size RGBA buffer for the stdout protocol. The SW renderer writes
    // rgb0; alpha is forced to 255 so the canvas never receives a transparent
    // frame. The D3D11 readback already emits opaque RGBA.
    let mut buf = vec![0u8; w * h * 4];
    let mut sw_size: [c_int; 2] = [w as c_int, h as c_int];
    let sw_format = CString::new("rgb0").unwrap();
    let mut stride: usize = w * 4;
    let mut params = [
        MpvRenderParam {
            type_: MPV_RENDER_PARAM_SW_SIZE,
            data: sw_size.as_mut_ptr() as *mut c_void,
        },
        MpvRenderParam {
            type_: MPV_RENDER_PARAM_SW_FORMAT,
            data: sw_format.as_ptr() as *mut c_void,
        },
        MpvRenderParam {
            type_: MPV_RENDER_PARAM_SW_STRIDE,
            data: &mut stride as *mut usize as *mut c_void,
        },
        MpvRenderParam {
            type_: MPV_RENDER_PARAM_SW_POINTER,
            // The surface address itself, not a pointer to a pointer.
            data: buf.as_mut_ptr() as *mut c_void,
        },
        MpvRenderParam {
            type_: 0,
            data: ptr::null_mut(),
        },
    ];

    let stop = Arc::new(AtomicBool::new(false));
    // 有界通道（与 Python 备胎 queue.Queue(maxsize=64) 对齐）：主循环被渲染卡住时，
    // stdin 线程不能无限积压旧命令——积压的 seek 会在恢复渲染后逐条「补执行」成解码抖动。
    let (tx, rx) = mpsc::sync_channel::<Value>(64);
    // seek/volume/speed 同名只保留最新：stdin 线程攒一个待发槽，发送时若队列里已有同名旧命令
    // 就原地顶替（try_recv 冲突窗口内至多多留一条，主循环预算与合并后语义等价于 Python 版）。
    struct MergeSlot {
        inner: std::sync::Mutex<Option<Value>>,
    }
    impl MergeSlot {
        fn take_latest(&self, v: Value) {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            *g = Some(v);
        }
        fn take(&self) -> Option<Value> {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.take()
        }
    }
    let merge_slot = Arc::new(MergeSlot { inner: std::sync::Mutex::new(None) });

    // stdin thread only parses JSON; all mpv calls stay on the render thread.
    // stdin EOF means the parent process died — quit instead of lingering.
    {
        let stop = Arc::clone(&stop);
        let tx = tx.clone();
        let merge = Arc::clone(&merge_slot);
        thread::spawn(move || {
            let stdin = io::stdin();
            for line in stdin.lock().lines().flatten() {
                let t = line.trim();
                if t.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(t) {
                    Ok(v) => {
                        let cmd_name = v.get("cmd").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        let quit = cmd_name == "quit";
                        // frameAck 是累计语义：队列满时直接丢弃，下一条 ack 序号更大，
                        // 会一并覆盖；不能让 60/s 的 ack 堵塞 stdin 线程延误 seek/音量。
                        if cmd_name == "frameAck" {
                            match tx.try_send(v) {
                                Ok(()) => {}
                                Err(mpsc::TrySendError::Full(_)) => {}
                                Err(mpsc::TrySendError::Disconnected(_)) => break,
                            }
                            continue;
                        }
                        // seek/volume/speed：连续同名只保留最新一条（先攒后发，发送时顶替）
                        if matches!(cmd_name.as_str(), "seek" | "volume" | "speed") {
                            merge.take_latest(v);
                            // 先把槽里攒的最新值冲进队列；队列满时丢弃旧待发值（保留语义：只留最新）
                            if let Some(latest) = merge.take() {
                                match tx.try_send(latest) {
                                    Ok(()) => {}
                                    Err(mpsc::TrySendError::Full(v)) => {
                                        // 队列满：把最新值放回槽，不阻塞 stdin 线程；
                                        // 主循环消费后下一条同类命令到达时再冲进队列
                                        merge.take_latest(v);
                                    }
                                    Err(mpsc::TrySendError::Disconnected(_)) => break,
                                }
                            }
                            if quit { break; }
                            continue;
                        }
                        if tx.send(v).is_err() || quit {
                            break;
                        }
                    }
                    Err(e) => log_line(&format!("bad command: {e}")),
                }
            }
            // EOF：槽里的最新 seek/volume/speed 若还没发出，补发一次（父进程已死时发送必然失败，无害）
            if let Some(latest) = merge.take() {
                let _ = tx.try_send(latest);
            }
            stop.store(true, Ordering::SeqCst);
        });
    }
    drop(tx);

    // Render / command / state loop (single thread for all libmpv calls).
    let stdout = io::stdout();
    let mut out = stdout.lock();
    out.write_all(b"HXFR").map_err(|e| e.to_string())?;
    out.write_all(&(w as u32).to_le_bytes()).map_err(|e| e.to_string())?;
    out.write_all(&(h as u32).to_le_bytes()).map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())?;
    log_line(&format!("ready {w}x{h}"));

    let frame_len = w * h * 4;
    let mut last_err = String::new();
    let mut last_out = Instant::now() - Duration::from_secs(1);
    let mut last_state = Instant::now() - Duration::from_secs(1);
    let mut frames: u64 = 0;
    let mut fps_t = Instant::now();
    let mut fps_n: u64 = 0;
    let mut fail_streak: u32 = 0;
    let mut shared: Option<Shared> = None;
    let mut render_ms_sum = 0.0f64;
    let mut render_ms_n = 0u64;
    let mut state_ms_sum = 0.0f64;
    let mut state_ms_n = 0u64;
    let mut upd_n = 0u64;
    let mut last_slow_log = Instant::now() - Duration::from_secs(10);

    while !stop.load(Ordering::SeqCst) {
        // Drain queued commands first (same order as the Python service).
        // 每轮限额 8 条（与 Python 版预算对齐）：命令洪峰时也不能饿死渲染线程；
        // quit 优先——若队列里有 quit，先执行它再退出，不必等旧命令排队。
        let mut budget = 8u32;
        let mut saw_quit = false;
        loop {
            if budget == 0 && !saw_quit {
                break;
            }
            match rx.try_recv() {
                Ok(v) => {
                    budget = budget.saturating_sub(1);
                    if v.get("cmd").and_then(|x| x.as_str()) == Some("quit") {
                        saw_quit = true;
                    }
                    if v.get("cmd").and_then(|x| x.as_str()) == Some("shared") {
                        match Shared::map(&v, frame_len) {
                            Ok(s) => {
                                log_line(&format!("shared buffer mapped: {} slots", s.slots));
                                shared = Some(s);
                            }
                            Err(e) => log_line(&format!("shared buffer error: {e}")),
                        }
                        continue;
                    }
                    let cmd_name = v.get("cmd").and_then(|x| x.as_str()).unwrap_or("");
                    if cmd_name == "textureFallback" {
                        // 主进程导入/投递失败：停用共享纹理，下一帧起回到 stdout 管道。
                        #[cfg(windows)]
                        if texture_out.take().is_some() {
                            log_line("texture output disabled by main, switching to pipe");
                        }
                        continue;
                    }
                    if cmd_name == "frameAck" {
                        // 渲染端已消费到 seq：释放对应槽位供后续帧覆盖。
                        #[cfg(windows)]
                        if let Some(t) = texture_out.as_mut() {
                            if let Some(seq) = v.get("seq").and_then(|x| x.as_u64()) {
                                t.note_ack(seq);
                            }
                        }
                        continue;
                    }
                    if !handle_cmd(&api, handle, &v) {
                        stop.store(true, Ordering::SeqCst);
                        break;
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    stop.store(true, Ordering::SeqCst);
                    break;
                }
            }
        }
        if stop.load(Ordering::SeqCst) {
            break;
        }

        unsafe {
            mpv_wait_event(handle, 0.002);
        }
        let flags = unsafe { mpv_render_context_update(ctx) };
        if flags & MPV_RENDER_UPDATE_FRAME != 0 {
            upd_n += 1;
        }
        let now = Instant::now();
        // Render on new frames, and periodically otherwise: the SW renderer
        // needs to be pumped even when the update flag is not set yet.
        if flags & MPV_RENDER_UPDATE_FRAME != 0
            || now.duration_since(last_out) > Duration::from_millis(500)
        {
            let t_render = Instant::now();
            #[cfg(windows)]
            let share_texture_frame = texture_out.is_some();
            #[cfg(not(windows))]
            let share_texture_frame = false;
            let rendered = if share_texture_frame {
                // 共享纹理路径：只渲染到 FBO，再拷进空闲槽位；不做 CPU 回读与 stdout 写入。
                #[cfg(windows)]
                match &mut backend {
                    Backend::Gpu(g) => {
                        let r = g.render_to_fbo(ctx);
                        if r.is_ok() {
                            let tex = texture_out.as_mut().unwrap();
                            if let Some(notice) = tex.present(g.context(), g.frame_resource()) {
                                send_event(json!({
                                    "event": "sharedFrame",
                                    "seq": notice.seq,
                                    "slot": notice.slot,
                                    "w": tex.width(),
                                    "h": tex.height(),
                                }));
                            }
                        }
                        r
                    }
                    Backend::Sw => Err("texture transport without gpu backend".to_string()),
                }
                #[cfg(not(windows))]
                Err("texture transport is windows-only".to_string())
            } else {
                match &mut backend {
                    Backend::Sw => {
                        let rc = unsafe { mpv_render_context_render(ctx, params.as_mut_ptr()) };
                        if rc >= 0 {
                            // rgb0 -> RGBA: force alpha opaque (canvas uses alpha:false).
                            // One u32 store per pixel is much faster than per-byte.
                            let px = buf.as_mut_ptr() as *mut u32;
                            unsafe {
                                for i in 0..(frame_len / 4) {
                                    let p = ptr::read_unaligned(px.add(i));
                                    ptr::write_unaligned(px.add(i), p | 0xFF00_0000);
                                }
                            }
                            Ok(())
                        } else {
                            Err(api.err(rc))
                        }
                    }
                    #[cfg(windows)]
                    Backend::Gpu(g) => g.render_frame(ctx, &mut buf),
                }
            };
            let render_ms = t_render.elapsed().as_secs_f64() * 1000.0;
            render_ms_sum += render_ms;
            render_ms_n += 1;
            if render_ms > 100.0 && last_slow_log.elapsed() > Duration::from_secs(2) {
                last_slow_log = Instant::now();
                log_line(&format!("slow frame {render_ms:.0}ms"));
            }
            match rendered {
                Ok(()) => {
                    fail_streak = 0;
                    last_out = now;
                    if share_texture_frame {
                        // 共享纹理帧已在上面送出；stdout 无人读时会写阻塞，不能再写。
                    } else if let Some(sh) = shared.as_mut() {
                        let slot = (sh.seq as usize) % sh.slots;
                        let dst = sh.views[slot];
                        unsafe {
                            ptr::copy_nonoverlapping(buf.as_ptr(), dst, frame_len);
                        }
                        fence(Ordering::Release);
                        sh.seq += 1;
                        send_event(json!({
                            "event": "sharedFrame",
                            "slot": slot,
                            "seq": sh.seq,
                            "w": w,
                            "h": h,
                            "frameBytes": frame_len
                        }));
                    } else {
                        if out.write_all(&buf).is_err() {
                            break;
                        }
                        let _ = out.flush();
                    }
                    frames += 1;
                    fps_n += 1;
                }
                Err(e) => {
                    fail_streak += 1;
                    if e != last_err {
                        last_err = e.clone();
                        log_line(&format!("render error: {e}"));
                    }
                    #[cfg(windows)]
                    if matches!(backend, Backend::Gpu(_)) && fail_streak == 120 {
                        // GPU 持续失败（device removed/驱动重置）：切回 SW 渲染继续，
                        // 而不是 500 次后整进程退出让用户黑屏。先释放 D3D11 上下文、
                        // hwdec 改 auto-copy-safe，再建 SW 上下文并清零失败计数。
                        log_line("d3d11 render failing persistently, falling back to SW");
                        unsafe { mpv_render_context_free(ctx) };
                        api.set_prop(handle, "hwdec", "auto-copy-safe");
                        let api_type = CString::new("sw").unwrap();
                        let mut cp = [
                            MpvRenderParam { type_: MPV_RENDER_PARAM_API_TYPE, data: api_type.as_ptr() as *mut c_void },
                            MpvRenderParam { type_: 0, data: ptr::null_mut() },
                        ];
                        let rc = unsafe { mpv_render_context_create(&mut ctx, handle, cp.as_mut_ptr()) };
                        if rc >= 0 {
                            backend = Backend::Sw;
                            fail_streak = 0;
                            last_err = String::new();
                            if texture_out.take().is_some() {
                                // SW 后端无法写共享纹理：通知主进程回退管道。
                                send_event(json!({
                                    "event": "sharedTextureError",
                                    "msg": "gpu fell back to sw rendering"
                                }));
                            }
                            log_line("fell back to SW rendering");
                        } else {
                            log_line(&format!("SW fallback failed: {}", api.err(rc)));
                            return Err(format!("render failing: {e}"));
                        }
                    } else if fail_streak > 500 {
                        return Err(format!("render failing: {e}"));
                    }
                    #[cfg(not(windows))]
                    if fail_streak > 500 {
                        return Err(format!("render failing: {e}"));
                    }
                    thread::sleep(Duration::from_millis(2));
                }
            }
        } else {
            thread::sleep(Duration::from_millis(2));
        }

        if fps_t.elapsed() >= Duration::from_secs(2) {
            fps_t = Instant::now();
            let hw = api.get_prop(handle, "hwdec-current").unwrap_or_default();
            let codec = api.get_prop(handle, "video-codec").unwrap_or_default();
            let pos = api.get_prop(handle, "time-pos").unwrap_or_default();
            let avg = if render_ms_n > 0 { render_ms_sum / render_ms_n as f64 } else { 0.0 };
            let savg = if state_ms_n > 0 { state_ms_sum / state_ms_n as f64 } else { 0.0 };
            log_line(&format!(
                "render {} frames / 2s avg={avg:.1}ms state_avg={savg:.1}ms upd={upd_n} hwdec={hw} pos={pos} codec={codec}",
                fps_n / 2
            ));
            fps_n = 0;
            render_ms_sum = 0.0;
            render_ms_n = 0;
            state_ms_sum = 0.0;
            state_ms_n = 0;
            upd_n = 0;
        }

        // State every 250ms, on the same thread as rendering.
        if last_state.elapsed() >= Duration::from_millis(250) {
            last_state = Instant::now();
            let t_state = Instant::now();
            let pos = parse_f64(api.get_prop(handle, "time-pos"));
            let dur = parse_f64(api.get_prop(handle, "duration"));
            let volume = parse_f64(api.get_prop(handle, "volume"));
            let speed = parse_f64(api.get_prop(handle, "speed"));
            let paused = parse_bool(api.get_prop(handle, "pause"));
            let eof = parse_bool(api.get_prop(handle, "eof-reached"));
            send_event(json!({
                "event": "state",
                "pos": pos,
                "dur": dur,
                "paused": paused,
                "volume": volume,
                "speed": speed,
                "eof": eof,
                "subCount": api.get_prop(handle, "sub-count"),
                "subVis": api.get_prop(handle, "sub-visibility"),
                "subText": api.get_prop(handle, "sub-text"),
                "aid": api.get_prop(handle, "aid"),
                "mute": api.get_prop(handle, "mute"),
                "audioCodec": api.get_prop(handle, "audio-codec-name"),
                "audioDevice": api.get_prop(handle, "audio-device"),
                "audioChannels": api.get_prop(handle, "audio-params/channel-count"),
                "aidCount": api.get_prop(handle, "track-list/count"),
                "frames": frames,
            }));
            let sms = t_state.elapsed().as_secs_f64() * 1000.0;
            state_ms_sum += sms;
            state_ms_n += 1;
            if sms > 100.0 && last_slow_log.elapsed() > Duration::from_secs(2) {
                last_slow_log = Instant::now();
                log_line(&format!("slow state {sms:.0}ms"));
            }
        }
    }

    unsafe {
        mpv_render_context_free(ctx);
        mpv_terminate_destroy(handle);
    }
    Ok(())
}
