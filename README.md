<p align="center">
  <img src="src-tauri/icons/128x128.png" width="88" height="88" alt="MyMacPulse app icon">
</p>

<h1 align="center">MyMacPulse</h1>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  A menu bar monitor and developer toolkit for macOS<br>
  <a href="https://iwanlebron.github.io/mymacpulse/?lang=en">Website</a> · <a href="https://github.com/iwanlebron/my-mac-pulse/releases/latest">Download Universal 2 DMG</a> · <a href="LICENSE">MIT License</a>
</p>

MyMacPulse puts a live reading in your Mac’s menu bar. Choose network speed, CPU, memory, GPU usage, or chip temperature. When a download slows down, click the icon to see which processes are using the most bandwidth. You can also see which processes are reading and writing the most data.

Open the main window to compare per-process rates and traffic totals, manage Homebrew, Docker, and Go, connect to remote servers, or run local models on Apple Silicon.

<p align="center">
  <a href="docs/screenshots/en/hardware.png"><img src="docs/screenshots/en/hardware.png" width="72%" alt="Hardware Overview with per-core CPU load, memory pressure, GPU history and the top six CPU processes"></a>
  <a href="docs/screenshots/en/menu-bar.png"><img src="docs/screenshots/en/menu-bar.png" width="26%" alt="Menu bar panel with network and disk activity by process and service status"></a>
</p>

## Features

| View | What you can do |
| --- | --- |
| Hardware Overview | Track per-core load, the six busiest CPU processes, memory pressure, and GPU activity. Check temperatures, fans, battery health, and power draw on supported Macs. |
| Disk & I/O | Compare free space, live throughput, and read and write rates by process. Run a sequential disk benchmark. |
| Network | Sort by upload speed, download speed, or total traffic. Filter active processes or pause the list. Use macOS `networkQuality` to measure bandwidth, idle latency, and responsiveness (RPM). |
| Connected Devices | Check iPhone battery health, storage, and installed apps. See AirPods battery levels and signal strength. Adjust brightness on built-in and compatible external displays. |
| Homebrew & Go | Find, install, upgrade, and pin packages. Clear caches and control services. Switch Go releases with `g` or try the development toolchain with `gotip`. |
| Docker | Start or stop OrbStack or Docker Desktop. Manage containers, Compose projects, images, and volumes. Follow logs, open a container shell, or clear the build cache. |
| Remote Servers | Organize hosts into groups, open SSH terminals side by side, and browse, upload, or download files over SFTP. |
| Usage & Quotas | Check Codex and Antigravity quotas. Compare token usage by model for today, the last 7 or 30 days, or all time. |
| Local Models | Browse MLX models on Hugging Face by memory requirements, download a model, and start a local server. Switch to an OpenAI-compatible endpoint and keep separate chat histories. |
| Clipboard History & Toolbox | Reuse copied text and files, format JSON, convert timestamps, record the screen or a selected area, play local videos at different speeds, and watch live streams. |

### Screenshots

Click to enlarge. The first row shows network and disk activity by process. The second shows Homebrew and the MLX model browser. Screenshots use an example IP address and omit some apps from the network list.

<p align="center">
  <a href="docs/screenshots/en/network.png"><img src="docs/screenshots/en/network.png" width="49%" alt="Upload and download rates and traffic totals by process"></a>
  <a href="docs/screenshots/en/disk.png"><img src="docs/screenshots/en/disk.png" width="49%" alt="Free space, live disk activity and per-process I/O"></a>
</p>

<p align="center">
  <a href="docs/screenshots/en/homebrew.png"><img src="docs/screenshots/en/homebrew.png" width="49%" alt="Installed Homebrew packages, filters and upgrades"></a>
  <a href="docs/screenshots/en/models.png"><img src="docs/screenshots/en/models.png" width="49%" alt="MLX models with capabilities and estimated memory requirements"></a>
</p>

## Install and run

Download the [Universal 2 DMG](https://github.com/iwanlebron/my-mac-pulse/releases/latest), open it, and drag MyMacPulse into Applications. The package includes Apple Silicon and Intel binaries. Intel hardware remains untested. Some sensor readings and local MLX inference require Apple Silicon.

MyMacPulse uses Tauri 2, Rust, and React 19. To run it from source, install Xcode Command Line Tools, stable Rust with Cargo, and Bun.

```bash
git clone https://github.com/iwanlebron/my-mac-pulse.git
cd my-mac-pulse
bun install --frozen-lockfile
bun run tauri dev
```

MyMacPulse uses Simplified Chinese when the primary macOS language is Chinese and English otherwise. Open **Settings** (`⌘,`) to change these options.

- **Language** — switch between **System default**, **English**, and **简体中文** (takes effect immediately).
- **Menu bar display** — show **Icon only** or pair it with live network speed, CPU, memory, GPU, or chip temperature. When set to **Icon only** and all windows are hidden, background hardware sampling pauses automatically.
- **When closing the main window** — choose **Keep in menu bar** or **Quit the app**.
- **Launch at login** — start quietly in the menu bar when you log in to macOS.
- **Software Update** — check GitHub Releases manually from Settings or the app menu (**Check for Updates…**) and install updates in place with SHA-256 verification when checksums are available.

Hardware and network monitoring work without extra tools. Detailed iPhone readings use `libimobiledevice`, and the app list uses `ideviceinstaller`. Local inference uses `mlx-lm`. Recording requires macOS screen recording permission. Install `ffmpeg` for MP4/GIF conversion and RTMP/RTSP playback.

## Data sources and usage notes

- **Network speed tests** run only when you click **Start test**. The app saves the last 5 results locally.
- **Disk benchmarks** run only when you click **Run disk test**, writing and reading a temporary file (up to 1 GB) in the system temp directory that is automatically deleted afterward. The last 5 results are saved locally.
- **AI usage** refreshes periodically in the menu bar and caches the latest successful snapshot locally so it restores immediately across restarts. Historical usage comes from local Antigravity session logs and a read-only connection to `~/.codex/state_5.sqlite`. MyMacPulse counts each Codex session's full token total on the date it was last updated, even if it spanned several days. Check screenshots for session titles, project paths, and IP addresses before sharing.
- **Remote access and chat** — macOS Keychain stores saved SSH passwords and private key passphrases. Chats go to the selected model endpoint. Check its address before sending sensitive data.
- **Clipboard and recordings** — The last 10 clipboard entries are stored locally. Delete individual items or clear the history. Recordings go to `~/Movies/MyMacPulse/` by default.
- **Docker cleanup** — Deep clean removes stopped containers, unused images, and build cache while keeping volumes. Back up important data before deleting volumes manually.
- **In-app updates** fetch release metadata from GitHub Releases, verify the downloaded DMG against `SHA256SUMS.txt` when available, and replace the installed `.app` automatically if writable (otherwise the DMG is opened for manual installation).
- **Brewfile export** currently uses a fixed path in the app. To export on another Mac, open the destination directory in Terminal and run `brew bundle dump --file=./Brewfile`.

## Build and test

The Universal 2 release uses one DMG for both Apple Silicon and Intel Macs. Before your first universal build, run `rustup target add aarch64-apple-darwin x86_64-apple-darwin`.

| Command | Purpose |
| --- | --- |
| `bun run build:universal` | Build the universal DMG in `src-tauri/target/universal-apple-darwin/release/bundle/dmg/`. |
| `bun run build:release` | Build, sign, and notarize a release DMG using `scripts/build-signed-release.sh` (verify prerequisites with `bun run build:release:check`). |
| `bun run tauri build` | Build for the host architecture in `src-tauri/target/release/bundle/`. |
| `bun run build` | Type-check and build the frontend. |
| `bun test` | Run the language, formatting, and utility tests. |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | Run the Rust tests. Some tests require local hardware and existing AI session data. The live bandwidth test is skipped by default. |

`bun run dev` starts the Vite frontend alone. Use `bun run tauri dev` for hardware monitoring, menu bar integration, and local commands.

## License

[MIT License](LICENSE) · Copyright © 2026 iwanlebron
