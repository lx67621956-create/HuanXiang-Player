//! hx-tex-spike — sharedTexture 最小实验的生产端。
//!
//! 1. 用 D3D11 创建一张 BGRA 纹理，填入 8 条彩条；
//! 2. 以 NT 共享句柄（IDXGIResource1::CreateSharedHandle）导出；
//! 3. 通过 DuplicateHandle 把句柄复制到父进程（Electron 主进程）；
//! 4. 在 stdout 输出一行 JSON：{"handle":"<十进制>","width":..,"height":..}。
//!
//! 之后保持存活，直到 stdin 关闭或父进程退出。

use std::env;
use std::io::{self, BufRead, Write};
use std::thread;
use std::time::Duration;

use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE, HINSTANCE,
};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIResource1, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE,
};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_DUP_HANDLE};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().collect();
    let w: u32 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(640);
    let h: u32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(360);
    let parent_pid: u32 = args
        .get(3)
        .and_then(|s| s.parse().ok())
        .ok_or("usage: hx-tex-spike <width> <height> <parentPid>")?;

    unsafe {
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        let mut level: D3D_FEATURE_LEVEL = D3D_FEATURE_LEVEL_11_0;
        let levels = [D3D_FEATURE_LEVEL_11_0];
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
        let device = device.ok_or("D3D11 device is null")?;
        let context = context.ok_or("D3D11 context is null")?;

        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_FLAG(
                D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0,
            ),
            CPUAccessFlags: D3D11_CPU_ACCESS_FLAG(0),
            MiscFlags: D3D11_RESOURCE_MISC_SHARED_NTHANDLE,
        };
        let mut last_err = String::new();
        let mut texture = None;
        for misc in [
            D3D11_RESOURCE_MISC_SHARED_NTHANDLE,
            D3D11_RESOURCE_MISC_FLAG(
                D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0
                    | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0,
            ),
        ] {
            let mut d = desc;
            d.MiscFlags = misc;
            match device.CreateTexture2D(&d, None) {
                Ok(t) => {
                    eprintln!("[hx-tex-spike] texture created, MiscFlags=0x{:x}", misc.0);
                    texture = Some(t);
                    break;
                }
                Err(e) => {
                    last_err = format!("CreateTexture2D(MiscFlags=0x{:x}): {e} (hr=0x{:08x})", misc.0, e.code().0 as u32);
                    eprintln!("[hx-tex-spike] {last_err}");
                }
            }
        }
        let texture = texture.ok_or(last_err)?;

        // 8 条彩条，每像素 BGRA。颜色顺序（RGB）：白、黄、青、绿、品红、红、蓝、黑。
        let bars: [[u8; 4]; 8] = [
            [255, 255, 255, 255],
            [0, 255, 255, 255],
            [255, 255, 0, 255],
            [0, 255, 0, 255],
            [255, 0, 255, 255],
            [0, 0, 255, 255],
            [255, 0, 0, 255],
            [0, 0, 0, 255],
        ];
        let pitch = (w * 4) as usize;
        let mut pixels = vec![0u8; pitch * h as usize];
        for y in 0..h as usize {
            for x in 0..w as usize {
                let bar = (x * 8 / w as usize).min(7);
                let o = y * pitch + x * 4;
                pixels[o..o + 4].copy_from_slice(&bars[bar]);
            }
        }
        let resource: ID3D11Resource = texture.cast()?;
        // 共享纹理带 keyed mutex：写入前必须 Acquire，写完 Release，否则
        // 消费端（Chromium）看到的是未提交内容（实测全透明）。
        let keyed: Option<windows::Win32::Graphics::Dxgi::IDXGIKeyedMutex> = texture.cast().ok();
        if let Some(ref m) = keyed {
            m.AcquireSync(0, 0xFFFF_FFFF)
                .map_err(|e| format!("AcquireSync: {e}"))?;
        }
        context.UpdateSubresource(
            &resource,
            0,
            None,
            pixels.as_ptr() as *const _,
            pitch as u32,
            0,
        );
        if let Some(ref m) = keyed {
            m.ReleaseSync(0)
                .map_err(|e| format!("ReleaseSync: {e}"))?;
        }

        // 导出 NT 共享句柄（跨进程共享纹理必须用 IDXGIResource1::CreateSharedHandle）
        let dxgi_resource: IDXGIResource1 = texture.cast()?;
        let shared: HANDLE = dxgi_resource
            .CreateSharedHandle(
                None,
                DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE,
                PCWSTR::null(),
            )
            .map_err(|e| format!("CreateSharedHandle: {e}"))?;

        // 句柄默认只对当前进程有效，复制一份到 Electron 主进程
        let parent = OpenProcess(PROCESS_DUP_HANDLE, false, parent_pid)
            .map_err(|e| format!("OpenProcess({parent_pid}): {e}"))?;
        let mut dup = HANDLE(0);
        let ok = DuplicateHandle(
            HANDLE(-1isize as isize), // GetCurrentProcess()
            shared,
            parent,
            &mut dup,
            0,
            false,
            DUPLICATE_SAME_ACCESS,
        );
        if !ok.as_bool() {
            return Err(format!("DuplicateHandle: {}", io::Error::last_os_error()).into());
        }
        let _ = CloseHandle(parent);
        let _ = CloseHandle(shared);

        let out = format!(
            "{{\"handle\":\"{}\",\"width\":{},\"height\":{}}}\n",
            dup.0 as usize, w, h
        );
        print!("{out}");
        io::stdout().flush()?;
        eprintln!("[hx-tex-spike] handle duplicated into pid {parent_pid}");

        // 保活：stdin 关闭（Electron 退出）即结束
        let stdin = io::stdin();
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.lock().read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => break,
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
    Ok(())
}
