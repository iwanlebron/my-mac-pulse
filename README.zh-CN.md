<p align="center">
  <img src="src-tauri/icons/128x128.png" width="88" height="88" alt="MyMacPulse 应用图标">
</p>

<h1 align="center">MyMacPulse</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  macOS 菜单栏监控与开发工具箱<br>
  <a href="https://iwanlebron.github.io/mymacpulse/?lang=zh-CN">官网</a> · <a href="https://github.com/iwanlebron/my-mac-pulse/releases/latest">下载 Universal 2 安装包</a> · <a href="LICENSE">MIT 许可证</a>
</p>

MyMacPulse 把网速、CPU、内存、GPU 占用或芯片温度放在 Mac 菜单栏。网速突然变慢时，点开图标就能看到哪些进程占用带宽最多。磁盘忙时，也能直接看到读写最频繁的进程。

打开主窗口，可以查看各进程的实时速率和累计流量，管理 Homebrew、Docker 和 Go，连接远程服务器，或在 Apple Silicon 上运行本地模型。

<p align="center">
  <a href="docs/screenshots/zh-CN/hardware.png"><img src="docs/screenshots/zh-CN/hardware.png" width="72%" alt="硬件概览中的 CPU 各核心负载、内存压力、GPU 曲线和高负载进程"></a>
  <a href="docs/screenshots/zh-CN/menu-bar.png"><img src="docs/screenshots/zh-CN/menu-bar.png" width="26%" alt="菜单栏面板中的网络和磁盘读写排行与服务状态"></a>
</p>

## 功能

| 模块 | 可以做什么 |
| --- | --- |
| 硬件概览 | 查看 CPU 各核心负载、占用最高的 6 个进程、内存压力和 GPU 曲线。在「温控与供电」查看机型支持的温度、风扇、电池和功耗读数。 |
| 磁盘与 I/O | 查看可用空间、实时读写曲线和各进程的读写速率，运行顺序读写测速。 |
| 网络监控 | 按上下行速率或累计流量排序，筛选活跃进程或暂停刷新。用 macOS 自带的 `networkQuality` 测量带宽、空闲延迟和响应能力（RPM）。 |
| 已连接设备 | 查看 iPhone 电池健康、存储和已安装应用，检查 AirPods 电量与信号，调节内置屏和兼容外接显示器的亮度。 |
| Homebrew 与 Go | 搜索、安装和升级软件包，锁定版本、清理缓存、启停服务。用 `g` 切换 Go 版本，用 `gotip` 试用开发版工具链。 |
| Docker | 启停 OrbStack 或 Docker Desktop，管理容器、Compose 项目、镜像和数据卷，跟踪日志、打开容器终端或清理构建缓存。 |
| 远程服务器 | 按组管理主机，在分屏 SSH 终端中同时操作多台服务器，用 SFTP 浏览目录、上传和下载文件。 |
| 配额用量 | 查看 Codex 与 Antigravity 的剩余配额，按今日、近 7 天、近 30 天或全部历史统计 Token 用量，比较各模型消耗。 |
| 本地模型 | 根据统一内存容量选择 Hugging Face 上的 MLX 模型，下载并启动推理服务。可切换到兼容 OpenAI 的接口，保留多组对话。 |
| 剪贴板与工具集合 | 找回最近复制的文本或文件，格式化 JSON、转换时间戳，录制全屏或选区，倍速播放本地视频或打开直播流。 |

### 界面预览

点击图片查看原图。上排为进程带宽与磁盘 I/O，下排为 Homebrew 与本地模型管理。截图中的 IP 为示例地址，网络列表已隐藏部分应用。

<p align="center">
  <a href="docs/screenshots/zh-CN/network.png"><img src="docs/screenshots/zh-CN/network.png" width="49%" alt="进程带宽、上传与下载速率及累计流量"></a>
  <a href="docs/screenshots/zh-CN/disk.png"><img src="docs/screenshots/zh-CN/disk.png" width="49%" alt="磁盘空间、实时读写曲线与活跃进程"></a>
</p>

<p align="center">
  <a href="docs/screenshots/zh-CN/homebrew.png"><img src="docs/screenshots/zh-CN/homebrew.png" width="49%" alt="Homebrew 已安装软件包、筛选和升级操作"></a>
  <a href="docs/screenshots/zh-CN/models.png"><img src="docs/screenshots/zh-CN/models.png" width="49%" alt="MLX 模型列表、功能标签和内存需求"></a>
</p>

## 安装与运行

从 [GitHub Releases](https://github.com/iwanlebron/my-mac-pulse/releases/latest) 下载 Universal 2 DMG，打开后将 MyMacPulse 拖入「应用程序」。安装包包含 Apple Silicon 和 Intel 两种架构，Intel Mac 尚未经过真机验证。部分传感器读数和 MLX 本地推理需要 Apple Silicon。

项目使用 Tauri 2、Rust 和 React 19。从源码运行需安装 Xcode Command Line Tools、Rust 稳定版（含 Cargo）和 Bun。

```bash
git clone https://github.com/iwanlebron/my-mac-pulse.git
cd my-mac-pulse
bun install --frozen-lockfile
bun run tauri dev
```

默认跟随 macOS 的首选语言（中文系统显示简体中文，其他系统显示英文）。打开「设置」（`⌘,`）可调整以下选项。

- **语言**　在「跟随系统」「简体中文」「English」之间切换，立即生效并自动保存。
- **顶部菜单栏显示**　选择「仅图标」或搭配实时网速、CPU、内存、GPU、芯片温度显示。在仅图标且窗口隐藏时，后台硬件采样会自动暂停以降低功耗。
- **关闭主窗口时**　选择「退居菜单栏常驻」或「直接退出应用」。
- **开机自动启动**　登录 macOS 时静默常驻顶部菜单栏。
- **软件更新**　在设置窗口或应用菜单的「检查更新…」中手动检查 GitHub Releases 新版本，可在应用内更新，有校验文件时会核对 SHA-256。

硬件和网络监控可独立使用。iPhone 详细读数需要 `libimobiledevice`，应用列表需要 `ideviceinstaller`。本地推理使用 `mlx-lm`。录屏需要 macOS 屏幕录制权限，安装 `ffmpeg` 后还可转换 MP4/GIF 和播放 RTMP/RTSP 直播流。

## 数据来源与使用注意事项

- **网络测速**　点击「开始测速」才会产生带宽测试流量。应用在本地保存最近 5 次测速结果。
- **磁盘测速**　点击「开始磁盘测速」会在系统临时目录写入并读取临时测试文件（上限 1 GB），测试完成后自动删除，并在本地保存最近 5 次结果。
- **AI 用量**　菜单栏会定期刷新配额并将最近一次成功快照缓存到本地，重启后可立即展示。历史用量来自本机的 Antigravity 会话日志和以只读方式打开的 `~/.codex/state_5.sqlite`。Codex 按会话最后更新时间归入统计窗口，跨天会话的累计用量可能集中在最后一天。分享截图前请留意会话标题、项目路径和 IP 地址。
- **远程连接与 AI 对话**　保存的 SSH 密码和私钥口令由 macOS 钥匙串保管。对话内容发送到当前选中的模型服务，输入敏感数据前请先确认接口地址。
- **剪贴板与录屏**　最近 10 条剪贴板记录保存在本机，可逐条删除或清空。录屏默认保存到 `~/Movies/MyMacPulse/`。
- **Docker 清理**　深度清理会删除停用容器、未使用镜像和构建缓存，保留数据卷。手动删除数据卷前请备份重要数据。
- **应用内更新**　手动从 GitHub Releases 检查版本，下载 DMG 后在提供校验文件时核对 SHA-256。若当前 `.app` 安装路径可写会自动替换并重启，否则打开 DMG 供手动安装。
- **Brewfile 导出**　当前界面使用固定的本机路径。在其他 Mac 上可先进入目标目录，运行 `brew bundle dump --file=./Brewfile` 导出。

## 构建与测试

正式版使用 Universal 2，同一个 DMG 可用于 Apple Silicon 和 Intel Mac。首次打包前运行 `rustup target add aarch64-apple-darwin x86_64-apple-darwin`。

| 命令 | 用途 |
| --- | --- |
| `bun run build:universal` | 生成通用安装包，输出到 `src-tauri/target/universal-apple-darwin/release/bundle/dmg/`。 |
| `bun run build:release` | 使用 `scripts/build-signed-release.sh` 执行本地签名与公证打包（可先用 `bun run build:release:check` 检查环境）。 |
| `bun run tauri build` | 按本机架构打包，默认输出到 `src-tauri/target/release/bundle/`。 |
| `bun run build` | 运行 TypeScript 检查并构建前端。 |
| `bun test` | 运行中英文文案、格式化和工具函数测试。 |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 运行 Rust 测试。部分测试依赖本机硬件和已有的 AI 会话记录，真实带宽测试默认跳过。 |

只运行 `bun run dev` 会启动 Vite 页面。硬件采集、菜单栏和本机命令需要通过 `bun run tauri dev` 启动桌面应用。

## 许可证

本项目采用 [MIT 许可证](LICENSE)，版权归 iwanlebron 所有。
