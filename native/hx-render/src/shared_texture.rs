//! 共享纹理帧输出（Windows / D3D11）。
//!
//! 与 Electron 侧的 sharedTexture API 对接：创建 N 张 BGRA 纹理，
//! 每张以 NT 共享句柄导出并 DuplicateHandle 到 Electron 主进程；主进程
//! importSharedTexture 后逐帧 sendSharedTexture 给渲染进程。
//!
//! 关键约束（见 spikes/shared-texture/FINDINGS.md）：
//! - MiscFlags 必须是 SHARED_NTHANDLE | SHARED_KEYEDMUTEX（0x900）。
//!   单独 SHARED_NTHANDLE 在本机 CreateTexture2D 直接 E_INVALIDARG。
//! - 写入前 AcquireSync(0)、写完 ReleaseSync(0)，否则消费端读到未提交内容。
//! - Chromium 消费端不会替生产端加锁，因此用「消费完成反馈」防覆盖：
//!   渲染端绘完一帧回 ack，主进程转发 frameAck 到这里；只有 last_seq 已
//!   被 ack 的槽位才允许写入。槽位数量 >= 背压窗口 + 1。

use std::io;

use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE,
};
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Device, ID3D11DeviceContext, ID3D11Resource,
    D3D11_BIND_FLAG, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
    D3D11_CPU_ACCESS_FLAG, D3D11_RESOURCE_MISC_FLAG, D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX,
    D3D11_RESOURCE_MISC_SHARED_NTHANDLE, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIKeyedMutex, IDXGIResource1, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE,
};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_DUP_HANDLE};

pub struct FrameNotice {
    pub seq: u64,
    pub slot: usize,
}

pub struct SharedTextureOutput {
    width: u32,
    height: u32,
    /// 已复制到父进程（Electron 主进程）的句柄值，十进制字符串。
    handle_strings: Vec<String>,
    resources: Vec<ID3D11Resource>,
    mutexes: Vec<IDXGIKeyedMutex>,
    /// 每个槽位最后写入的帧序号（0 = 尚未写过）。
    last_seq: Vec<u64>,
    acked_seq: u64,
    seq: u64,
    cursor: usize,
}

impl SharedTextureOutput {
    pub fn create(
        device: &ID3D11Device,
        width: usize,
        height: usize,
        slots: usize,
        parent_pid: u32,
    ) -> Result<SharedTextureOutput, String> {
        if slots == 0 {
            return Err("shared texture: no slots".into());
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width as u32,
            Height: height as u32,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_FLAG(
                D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0,
            ),
            CPUAccessFlags: D3D11_CPU_ACCESS_FLAG(0),
            MiscFlags: D3D11_RESOURCE_MISC_FLAG(
                D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0,
            ),
        };
        let mut textures = Vec::with_capacity(slots);
        let mut resources = Vec::with_capacity(slots);
        let mut mutexes = Vec::with_capacity(slots);
        unsafe {
            for i in 0..slots {
                let texture = device
                    .CreateTexture2D(&desc, None)
                    .map_err(|e| format!("CreateTexture2D(shared slot {i}): {e}"))?;
                let resource: ID3D11Resource = texture
                    .cast()
                    .map_err(|e| format!("shared slot {i} cast: {e}"))?;
                let mutex: IDXGIKeyedMutex = texture
                    .cast()
                    .map_err(|e| format!("shared slot {i} keyed mutex: {e}"))?;
                textures.push(texture);
                resources.push(resource);
                mutexes.push(mutex);
            }

            let parent = OpenProcess(PROCESS_DUP_HANDLE, false, parent_pid)
                .map_err(|e| format!("OpenProcess({parent_pid}): {e}"))?;
            let mut handle_strings = Vec::with_capacity(slots);
            for (i, texture) in textures.iter().enumerate() {
                let result = (|| -> Result<String, String> {
                    let dxgi: IDXGIResource1 = texture
                        .cast()
                        .map_err(|e| format!("shared slot {i} IDXGIResource1: {e}"))?;
                    let shared = dxgi
                        .CreateSharedHandle(
                            None,
                            DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE,
                            PCWSTR::null(),
                        )
                        .map_err(|e| format!("CreateSharedHandle(slot {i}): {e}"))?;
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
                    let _ = CloseHandle(shared);
                    if !ok.as_bool() {
                        return Err(format!(
                            "DuplicateHandle(slot {i}): {}",
                            io::Error::last_os_error()
                        ));
                    }
                    Ok((dup.0 as usize).to_string())
                })();
                match result {
                    Ok(s) => handle_strings.push(s),
                    Err(e) => {
                        let _ = CloseHandle(parent);
                        return Err(e);
                    }
                }
            }
            let _ = CloseHandle(parent);

            Ok(SharedTextureOutput {
                width: width as u32,
                height: height as u32,
                handle_strings,
                resources,
                mutexes,
                last_seq: vec![0; slots],
                acked_seq: 0,
                seq: 0,
                cursor: 0,
            })
        }
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn slot_count(&self) -> usize {
        self.resources.len()
    }

    pub fn handles(&self) -> &[String] {
        &self.handle_strings
    }

    /// 渲染端已消费到 seq（含）之前的所有帧。
    pub fn note_ack(&mut self, seq: u64) {
        if seq > self.acked_seq {
            self.acked_seq = seq;
        }
    }

    /// 把 src（mpv 的 FBO 纹理）拷进一个空闲槽位。
    /// 所有槽位都还有未 ack 的帧时返回 None（消费端卡住，跳过本帧）。
    pub fn present(
        &mut self,
        context: &ID3D11DeviceContext,
        src: &ID3D11Resource,
    ) -> Option<FrameNotice> {
        let n = self.resources.len();
        let mut chosen = None;
        for i in 0..n {
            let s = (self.cursor + i) % n;
            if self.last_seq[s] <= self.acked_seq {
                chosen = Some(s);
                break;
            }
        }
        let slot = chosen?;
        let mutex = &self.mutexes[slot];
        // keyed mutex 只用于本进程写侧串行化；消费端不加锁，超时就跳过本帧。
        if unsafe { mutex.AcquireSync(0, 100) }.is_err() {
            return None;
        }
        unsafe {
            context.CopyResource(&self.resources[slot], src);
            let _ = mutex.ReleaseSync(0);
            context.Flush();
        }
        self.seq += 1;
        self.last_seq[slot] = self.seq;
        self.cursor = (slot + 1) % n;
        Some(FrameNotice {
            seq: self.seq,
            slot,
        })
    }
}
