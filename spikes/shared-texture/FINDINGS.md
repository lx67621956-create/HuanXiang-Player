# sharedTexture 帧通道实验结论（2026-12-13）

## 结果：PASS

本机（Windows 11 / Electron 45.3.1）跑通完整链路：

```
Rust D3D11 纹理（BGRA 彩条）
  → IDXGIResource1::CreateSharedHandle 导出 NT 句柄
  → DuplicateHandle 复制到 Electron 主进程
  → sharedTexture.importSharedTexture({ handle:{ ntHandle: Buffer(8) }, pixelFormat:'bgra' })
  → sharedTexture.sendSharedTexture → 渲染端 setSharedTextureReceiver
  → importedSharedTexture.getVideoFrame() → canvas.drawImage
  → getImageData 采样 8 条彩条，颜色全部正确（含 alpha=255）
```

运行方式：

```powershell
cargo build --release --manifest-path spikes/shared-texture/native/Cargo.toml
# 产物复制到 spikes/shared-texture/native/target/release/hx-tex-spike.exe
npx electron spikes/shared-texture
```

退出码 0 即 PASS（渲染端逐条比对颜色）。本实验**不进入安装包**，产品仍走 HXFR 管道。

## 关键事实（接产品前必须知道）

1. **句柄格式**：`ntHandle` 是 8 字节 Buffer，内容是本地进程内有效的 HANDLE 值（小端）。
   Electron 导入时会自己再 DuplicateHandle 一次并接管关闭。
2. **必须跨进程复制**：`CreateSharedHandle` 返回的句柄只在 Rust 进程有效；
   Rust 需 `OpenProcess(PROCESS_DUP_HANDLE)` + `DuplicateHandle` 到 Electron 主进程 PID。
3. **必须用 KeyedMutex 同步**：`D3D11_RESOURCE_MISC_SHARED_NTHANDLE` 单独创建纹理在本机
   `CreateTexture2D` 直接 `E_INVALIDARG (0x80070057)`；要加
   `D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX`（组合值 0x900）。
   写入前 `AcquireSync(0)`、写完 `ReleaseSync(0)`，否则消费端读到全透明帧（实测）。
4. **Electron 侧不需要 keyed mutex 信息**：文档说 bgra 句柄无 keyed mutex，
   但实际导入带 keyed mutex 的 bgra 纹理成功。消费端不会替生产端加锁——
   流式逐帧写入时生产端必须自建「消费完成」反馈，不能直接覆盖正在读的纹理。
5. **适配器一致性**：本机（单适配器）通过。多 GPU 机器上 Rust 设备与 Electron GPU 进程
   可能选中不同适配器，跨适配器共享纹理不可用；接入时需固定 LUID 或失败回退管道。

## 接入产品的下一步（未做）

- hx-render 在 mpv 渲染目标之后增加共享纹理拷贝（双/三缓冲轮转）。
- 主进程一次性导入句柄，逐帧 `sendSharedTexture`；渲染端 `release` 作为背压信号。
- 开关 `HX_FRAME_TRANSPORT=pipe|texture`，默认 pipe，任一环节失败自动回退。
- 验收：同机 600 秒 × 3 轮，95% 的 1 秒窗口 ≥ 58fps，音画同步不劣化。

## 产品接入时发现的 Electron 45.3.1 缺陷（2026-12-14）

**现象**：渲染端对收到的 `importedSharedTexture` 调用包装版 `release()`（Electron 内部会在
原生回调里再 `ipcRenderer.invoke(IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN)` 通知浏览器），
**只要调用一次，主进程 → 该渲染端的 IPC 全部停止投递**（`webContents.send('mpv:state')`、
`event.reply`、全屏事件都收不到），而渲染端 → 主进程的 IPC 仍然正常，画面也还在继续渲染。
页面重载后 IPC 恢复；再次 `release()` 又会复发。复现脚本见 `isolated/`。

**绕过**：不要调用包装版 `release()`，改为
1. `importedSharedTexture.subtle.release()` —— 直接释放渲染进程侧的 native import（不会破坏 IPC）；
2. 自行 `ipcRenderer.invoke('IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN', textureId)`
   —— 补发浏览器侧的引用计数通知（内容与 Electron 内部实现一致，主进程会正常递减引用）。

实测：每帧 `subtle.release()` + 手动通知，连续投递 + 逐 300ms 探活 5 秒，IPC 全程存活、
颜色正确；单次调用包装版 `release()` 则 1 秒内 IPC 死亡。产品接入后 60fps 长时运行稳定
（600 秒 × 3 轮数据见交付报告）。

**另**：`sendSharedTexture` 是「一次发送一次引用」，渲染端收到的 import 对象每次都是新的；
主进程 import 的对象可以跨帧重复发送（实测同一对象连发 5 次 OK）。
