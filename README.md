# 幻响影音 · HuanXiang Player

一个面向 Windows 的本地媒体播放器：Electron 界面 + Rust 渲染侧车 + mpv / FFmpeg 内核。
以 **GPL-3.0-or-later** 开源。
仓库：https://github.com/lx67621956-create/HuanXiang-Player

## 功能

- **播放与解码**：libmpv / FFmpeg 最新构建，支持 H.264 / HEVC / AV1 / H.266(VVC) / VP9、148 种扩展名（70 视频容器 + 55 音频 + 16 字幕 + 7 播放列表）
- **渲染**：自研 Rust 侧车 `hx-render.exe`，D3D11 硬解（`d3d11va`）优先、自动回退软件渲染；音频文件使用 64×36 轻量渲染面
- **帧通道**：默认走 `HXFR` stdout 管道；可选 `HX_FRAME_TRANSPORT=texture` 走 D3D11 共享纹理（3 槽轮转 + 消费确认，失败自动回退，见 [spikes/shared-texture/FINDINGS.md](spikes/shared-texture/FINDINGS.md)）
- **播放体验**：媒体库、播放列表、最近播放、断点续播、倍速记忆、音轨/字幕轨切换、逐帧、响应式控制栏（窄窗口自动收纳）
- **字幕**：SRT / ASS / VTT / PGS；字幕样式、延迟微调；AI 字幕翻译与语音识别（用户自填 API Key，密钥只存本机）
- **画面与音效**：Milkdrop 风格音频可视化（Butterchurn）、10 段均衡器、音频延迟、ReplayGain、输出设备选择、去色带、720p/1080p 渲染质量
- **截图与录制**：窗口截图、带字幕截图；`mpv` 流录制（优雅收尾写盘）
- **系统集成**：用户级安装（不需要管理员权限）、38 种媒体格式关联与卸载恢复、Windows 默认应用列表、单实例
- **追剧导航**：内置第三方资源目录（只做索引，点击用系统浏览器打开）
- **自动更新**：electron-updater（generic 源，默认未配置更新源时不联网）

详细使用说明见 [使用说明.md](使用说明.md)。

## 架构

```
Electron Renderer (contextIsolation + preload 白名单)
        │  IPC
        ▼
   src/main.js ── stdin/stdout JSON + HXFR 帧协议 ──► hx-render.exe（Rust 侧车）
        │                                                │ mpv render API (D3D11 / SW)
        │                                                ▼
        │                                           libmpv-2.dll + FFmpeg
        ├── 共享纹理可选通道（D3D11 NT handle → sharedTexture → VideoFrame）
        ├── mpv.exe：录制、时长探测、ASR 音频抽取
        └── 设置 / 媒体库 / 字幕 / 截图 / 更新（src/settings.js、subtitle.js、updater.js）
```

- 界面进程无 Node 权限，全部通过 `src/preload.js` 暴露的白名单 API 通信
- 设置保存在 `%APPDATA%\HuanXiang Player\settings.json`
- 帧背压：渲染端 `frameAck` + 1 秒看门狗，防止 IPC 队列堆积或死锁

## 目录

```
├── src/                    Electron 主进程、preload、渲染端 UI 与模块
│   ├── main.js             主进程：窗口、渲染服务、IPC、设置、录制
│   ├── preload.js          contextBridge 白名单 API
│   ├── updater.js          electron-updater 封装
│   ├── mpv-core.py         Python 渲染后备后端（诊断用）
│   ├── subtitle.js         AI 翻译 / 语音识别 / 字幕工具
│   └── ui/                 界面、媒体库、播放列表、追剧、可视化、第三方 Butterchurn（MIT）
├── native/hx-render/       Rust 渲染侧车源码（含 shared_texture.rs）
├── build/                  构建脚本、NSIS 扩展、图标、vendor 来源清单、第三方声明
├── build.mjs               一键打包（候选构建 → 自检 → 冒烟 → 晋级 → verify）
├── install.mjs             本机安装/覆盖脚本
├── verify.mjs              交付物自检
├── test/                   发布冒烟与长时稳定性脚本
└── spikes/shared-texture/  共享纹理帧通道实验与缺陷记录
```

## 从源码构建

### 前置

- Windows 10/11 x64
- Node.js 22+（本机验证：Node 24.14 / npm 11）
- Rust 稳定版（本机验证：rustc 1.100，`x86_64-pc-windows-gnu`；MSVC 工具链同样可用）
- 可选：Python 3.12 + numpy（仅诊断包需要 Python 后备后端）

### 1. 安装 npm 依赖

```powershell
npm install
```

### 2. 准备 vendor 二进制（不随仓库提交）

仓库不包含体积较大的第三方二进制，需要放到以下位置：

| 路径 | 说明 |
|---|---|
| `vendor/mpv/libmpv-2.dll` | libmpv，供 `hx-render.exe` 与 `mpv-core.py` 加载 |
| `vendor/mpv/libmpv.dll.a` | libmpv 导入库，仅构建期链接 Rust 侧车 |
| `vendor/mpv-full/mpv.exe` | 独立 mpv，用于录制、时长探测、ASR 音频抽取 |

本机验证的版本是 `mpv v0.42.0-38-gbcde6b93c`（GPLv2+ 构建，来自 shinchiro/mpv-winbuild-cmake 发布包）。
`build/vendor-manifest.json` 记录了各文件的版本、来源说明与 SHA-256：

```powershell
node build/check-vendor.mjs            # 校验哈希；不一致会阻断打包
node build/check-vendor.mjs --update   # 换用你自己的 mpv 构建后更新哈希（同时人工核对 source 字段）
```

### 3. 可选：Python 诊断运行时

标准安装包不内置 Python。如果要用 Python 后备后端（`HX_RENDER=python`）打包诊断包：

```powershell
node prepare-python.mjs                # 默认从 C:\Python312 复制，可用 HX_PY_SRC 指定
```

### 4. 运行与打包

```powershell
npm start                              # 开发态启动
node build.mjs                         # 完整打包：编译侧车 → 候选构建 → 自检 → 真机冒烟 → NSIS
node build.mjs --with-python           # 诊断包（内置 Python 运行时）
node build.mjs --install               # 打包后调用 install.mjs 安装到本机
node verify.mjs                        # 独立复核交付物
```

- `build.mjs` 会调用 `build/build-render.mjs` 自动编译 `hx-render.exe`。项目路径含中文等非 ASCII 字符时，脚本会自动把 Cargo 目标目录和链接目录放到系统临时目录，规避 mingw 链接器限制。
- 安装包为当前用户级 NSIS（`perMachine: false`），不需要代码签名证书；未签名构建在 Windows 上可能触发 SmartScreen 提示。

## 自动更新（可选）

`package.json` 的 `build.publish.url` 默认是占位地址。配置真实更新服务器后，把
`HuanXiang-Player-Setup-<版本>.exe`、同名 `.blockmap` 与 `latest.yml` 上传到该地址即可。
未配置时「关于」窗口会显示「未配置更新服务端」，不会联网。本地联调可用 `HX_UPDATE_URL` 覆盖更新源。

## 环境变量

| 变量 | 作用 |
|---|---|
| `HX_FRAME_TRANSPORT=texture` | 启用共享纹理帧通道（默认管道，失败自动回退） |
| `HX_DEBUG=1` | 输出详细启动/帧率日志到 `%TEMP%\huanxiang-boot.log` |
| `HX_RENDER=python` | 强制使用 Python 后备后端（需诊断包） |
| `HX_UPDATE_URL` | 覆盖更新源地址（联调用） |
| `HX_USERDATA` | 指定独立 userData 目录（自动化测试隔离用） |
| `HX_SKIP_SMOKE=1` | 打包时跳过真机冒烟（仅无桌面环境，视同未验证发布） |
| `HX_INCLUDE_PYTHON=1` | 等价于 `--with-python` |

## 测试

```powershell
# 打包冒烟（隔离 userData，自动启动候选 exe 并验证首帧/运动/音频/截图/退出）
node test/release-smoke.mjs --dist "dist/HuanXiang Player-win32-x64"

# 长时稳定性（需先以 --remote-debugging-port=9588 启动应用并打开视频）
node test/soak.mjs 5
```

## 许可与第三方组件

- 本项目：**GPL-3.0-or-later**，全文见 [LICENSE](LICENSE)。
- 内置的 `libmpv-2.dll` / `mpv.exe` 为 GPLv2+ 构建（内嵌功能列表含 `gpl`），FFmpeg 遵循 LGPLv2.1+ 或 GPL；Electron 为 MIT；Butterchurn 为 MIT；Python 运行时为 PSF 许可（仅诊断包）。
- 追剧导航数据来自 [awesome-zhuiju-free](https://github.com/laoma528/awesome-zhuiju-free)（CC BY 4.0），项目仅做索引展示，不托管、不代理任何第三方内容。
- 归属声明与源码获取方式见 [build/THIRD-PARTY-NOTICES.txt](build/THIRD-PARTY-NOTICES.txt)。
- 对应源码：本项目仓库即自研代码（Electron 主进程、UI、Rust 侧车、构建脚本）的完整源码；
  mpv 对应源码见 https://github.com/mpv-player/mpv/tree/bcde6b93c 。

## 免责声明

本软件按“现状”提供，不附带任何明示或暗示的担保。AI 字幕功能需要用户自行提供第三方接口密钥；
追剧导航仅展示第三方公开索引，内容与可用性由对应站点负责。
