use crate::env_path;
use crate::i18n::tr;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::process::Command;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut u32,
        display_count: *mut u32,
    ) -> i32;
}

#[derive(Clone, Debug)]
struct ActiveRecording {
    pid: u32,
    output_path: PathBuf,
    started_at_ms: u64,
    mode: String,
    max_duration_sec: Option<u32>,
}

pub struct ScreenRecorderState {
    active: Mutex<Option<ActiveRecording>>,
    save_dir: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
pub struct RecorderStatus {
    pub recording: bool,
    pub started_at_ms: Option<u64>,
    pub mode: Option<String>,
    pub output_path: Option<String>,
    pub max_duration_sec: Option<u32>,
    pub has_permission: bool,
    pub has_ffmpeg: bool,
    pub save_dir: String,
    pub display_count: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct RecordingFile {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub size_bytes: u64,
    pub created_at_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RecordingFinishedEvent {
    pub file: Option<RecordingFile>,
    pub cancelled: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecordingRegion {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct StartRecordingOptions {
    pub mode: String, // "fullscreen" | "selection"
    pub display_index: Option<u32>,
    pub region: Option<RecordingRegion>,
    pub capture_mic: bool,
    pub capture_system_audio: bool,
    pub show_clicks: bool,
    pub show_cursor: bool,
    pub max_duration_sec: Option<u32>,
    pub hide_window: Option<bool>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_timestamp_filename() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as libc::time_t)
        .unwrap_or(0);
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe {
        libc::localtime_r(&secs, &mut tm);
    }
    format!(
        "MyMacPulse_{:04}{:02}{:02}_{:02}{:02}{:02}.mov",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

fn active_display_count() -> usize {
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if err == 0 && count > 0 {
        count as usize
    } else {
        1
    }
}

fn has_screen_recording_permission() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
}

fn file_to_recording_entry(path: &Path) -> Option<RecordingFile> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    if !matches!(ext.as_str(), "mov" | "mp4" | "gif") {
        return None;
    }
    let name = path.file_name()?.to_string_lossy().into_owned();
    let created_at_ms = meta
        .modified()
        .or_else(|_| meta.created())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some(RecordingFile {
        path: path.to_string_lossy().into_owned(),
        name,
        ext,
        size_bytes: meta.len(),
        created_at_ms,
    })
}

impl ScreenRecorderState {
    pub fn new() -> Arc<Self> {
        let save_dir = env_path::home_dir().join("Movies").join("MyMacPulse");
        Arc::new(Self {
            active: Mutex::new(None),
            save_dir,
        })
    }

    pub fn snapshot(&self) -> RecorderStatus {
        let active = self.active.lock().ok().and_then(|g| g.clone());
        RecorderStatus {
            recording: active.is_some(),
            started_at_ms: active.as_ref().map(|a| a.started_at_ms),
            mode: active.as_ref().map(|a| a.mode.clone()),
            output_path: active
                .as_ref()
                .map(|a| a.output_path.to_string_lossy().into_owned()),
            max_duration_sec: active.as_ref().and_then(|a| a.max_duration_sec),
            has_permission: has_screen_recording_permission(),
            has_ffmpeg: env_path::resolve_binary("ffmpeg", &[]).is_some(),
            save_dir: self.save_dir.to_string_lossy().into_owned(),
            display_count: active_display_count(),
        }
    }

    pub fn list_files(&self) -> Vec<RecordingFile> {
        let Ok(entries) = std::fs::read_dir(&self.save_dir) else {
            return Vec::new();
        };
        let mut files: Vec<RecordingFile> = entries
            .flatten()
            .filter_map(|e| file_to_recording_entry(&e.path()))
            .collect();
        files.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        files.truncate(30);
        files
    }

    pub fn shutdown_sync(&self) {
        if let Ok(mut guard) = self.active.lock() {
            if let Some(rec) = guard.take() {
                unsafe {
                    libc::kill(rec.pid as libc::pid_t, libc::SIGINT);
                }
            }
        }
    }

    fn ensure_inside_save_dir(&self, path: &Path) -> Result<PathBuf, String> {
        let canonical_dir = self
            .save_dir
            .canonicalize()
            .map_err(|_| tr("录屏目录不存在", "Recordings folder does not exist").to_string())?;
        let canonical_file = path
            .canonicalize()
            .map_err(|_| tr("录屏文件不存在", "Recording file does not exist").to_string())?;
        if !canonical_file.starts_with(&canonical_dir) {
            return Err(tr("仅允许操作录屏目录内的文件", "Only files inside the recordings folder are allowed").to_string());
        }
        Ok(canonical_file)
    }
}

#[tauri::command]
pub fn get_recorder_status(state: State<'_, Arc<ScreenRecorderState>>) -> RecorderStatus {
    state.snapshot()
}

#[tauri::command]
pub fn list_recordings(state: State<'_, Arc<ScreenRecorderState>>) -> Vec<RecordingFile> {
    state.list_files()
}

#[tauri::command]
pub async fn start_screen_recording(
    app: AppHandle,
    state: State<'_, Arc<ScreenRecorderState>>,
    options: StartRecordingOptions,
) -> Result<RecorderStatus, String> {
    {
        let guard = state.active.lock().map_err(|e| e.to_string())?;
        if guard.is_some() {
            return Err(tr("当前正在录屏中", "A screen recording is already in progress").to_string());
        }
    }

    std::fs::create_dir_all(&state.save_dir).map_err(|e| {
        format!(
            "{}: {}",
            tr("无法创建录屏目录", "Failed to create recordings folder"),
            e
        )
    })?;

    let output_path = state.save_dir.join(format_timestamp_filename());
    let mode = if options.mode == "selection" {
        "selection".to_string()
    } else {
        "fullscreen".to_string()
    };

    let mut cmd = Command::new("/usr/sbin/screencapture");
    cmd.arg("-v").arg("-x");

    if mode == "selection" {
        let region = options.region.ok_or_else(|| {
            tr("请先框选录制区域", "Please select a recording region first").to_string()
        })?;
        if region.width < 16 || region.height < 16 {
            return Err(tr("框选区域过小", "Selected region is too small").to_string());
        }
        cmd.arg(format!(
            "-R{},{},{},{}",
            region.x, region.y, region.width, region.height
        ));
    } else {
        let display_idx = options.display_index.unwrap_or(1).max(1);
        cmd.arg(format!("-D{}", display_idx));
    }

    if options.show_cursor {
        cmd.arg("-C");
    }
    if options.show_clicks {
        cmd.arg("-k");
    }
    if options.capture_mic {
        cmd.arg("-g");
    }
    if options.capture_system_audio {
        cmd.arg("-A");
    }
    let max_duration_sec = options.max_duration_sec.filter(|&s| s > 0);
    if let Some(secs) = max_duration_sec {
        cmd.arg(format!("-V{}", secs));
    }

    cmd.arg(&output_path);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::null());
    cmd.stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| {
        format!(
            "{}: {}",
            tr("启动录屏失败", "Failed to start screen recording"),
            e
        )
    })?;

    let pid = child.id().ok_or_else(|| {
        tr("无法获取录屏进程 ID", "Failed to get recorder process ID").to_string()
    })?;

    let started = now_ms();
    {
        let mut guard = state.active.lock().map_err(|e| e.to_string())?;
        *guard = Some(ActiveRecording {
            pid,
            output_path: output_path.clone(),
            started_at_ms: started,
            mode: mode.clone(),
            max_duration_sec,
        });
    }

    if options.hide_window.unwrap_or(false) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.hide();
        }
    } else if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
    }

    let status = state.snapshot();
    let _ = app.emit("recorder://state", &status);

    let state_clone = Arc::clone(&state);
    let app_clone = app.clone();
    let out_clone = output_path.clone();
    let should_restore = options.hide_window.unwrap_or(false);

    tauri::async_runtime::spawn(async move {
        let output_res = child.wait_with_output().await;

        {
            if let Ok(mut guard) = state_clone.active.lock() {
                if guard.as_ref().map(|a| a.pid) == Some(pid) {
                    *guard = None;
                }
            }
        }

        // Give macOS a brief moment to flush the finalized .mov metadata.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;

        let file = file_to_recording_entry(&out_clone);
        let (cancelled, error) = match output_res {
            Ok(out) => {
                if file.is_some() {
                    (false, None)
                } else {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    if out.status.success() || stderr.is_empty() {
                        (true, None)
                    } else {
                        (false, Some(stderr))
                    }
                }
            }
            Err(e) => (false, Some(e.to_string())),
        };

        let _ = app_clone.emit("recorder://state", state_clone.snapshot());
        let _ = app_clone.emit(
            "recorder://finished",
            RecordingFinishedEvent {
                file,
                cancelled,
                error,
            },
        );

        if should_restore {
            if let Some(win) = app_clone.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }
    });

    Ok(status)
}

#[tauri::command]
pub fn stop_screen_recording(state: State<'_, Arc<ScreenRecorderState>>) -> Result<(), String> {
    let pid = {
        let guard = state.active.lock().map_err(|e| e.to_string())?;
        guard.as_ref().map(|a| a.pid)
    };
    let Some(pid) = pid else {
        return Ok(());
    };
    let ret = unsafe { libc::kill(pid as libc::pid_t, libc::SIGINT) };
    if ret != 0 {
        return Err(tr("停止录屏失败", "Failed to stop screen recording").to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn convert_recording(
    state: State<'_, Arc<ScreenRecorderState>>,
    path: String,
    target_format: String,
) -> Result<RecordingFile, String> {
    let ffmpeg = env_path::resolve_binary("ffmpeg", &[]).ok_or_else(|| {
        tr(
            "未检测到 ffmpeg，请先在 Homebrew 页面安装 ffmpeg",
            "ffmpeg not found. Install ffmpeg from the Homebrew tab first.",
        )
        .to_string()
    })?;

    let input_path = state.ensure_inside_save_dir(Path::new(&path))?;
    let stem = input_path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| tr("无效的文件名", "Invalid filename").to_string())?;

    let (ext, args): (&str, Vec<String>) = match target_format.as_str() {
        "mp4" => {
            let out = state.save_dir.join(format!("{}.mp4", stem));
            (
                "mp4",
                vec![
                    "-y".into(),
                    "-i".into(),
                    input_path.to_string_lossy().into_owned(),
                    "-c:v".into(),
                    "libx264".into(),
                    "-preset".into(),
                    "fast".into(),
                    "-crf".into(),
                    "24".into(),
                    "-pix_fmt".into(),
                    "yuv420p".into(),
                    "-movflags".into(),
                    "+faststart".into(),
                    "-c:a".into(),
                    "aac".into(),
                    "-b:a".into(),
                    "128k".into(),
                    out.to_string_lossy().into_owned(),
                ],
            )
        }
        "gif" => {
            let out = state.save_dir.join(format!("{}.gif", stem));
            (
                "gif",
                vec![
                    "-y".into(),
                    "-i".into(),
                    input_path.to_string_lossy().into_owned(),
                    "-vf".into(),
                    "fps=12,scale='min(960,iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse".into(),
                    out.to_string_lossy().into_owned(),
                ],
            )
        }
        _ => {
            return Err(tr("仅支持转换为 MP4 或 GIF", "Only MP4 and GIF conversions are supported").to_string());
        }
    };

    let output_path = state.save_dir.join(format!("{}.{}", stem, ext));
    let output = env_path::command_with_env(&ffmpeg)
        .args(&args)
        .output()
        .await
        .map_err(|e| format!("{}: {}", tr("调用 ffmpeg 失败", "Failed to run ffmpeg"), e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last_line = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("ffmpeg error");
        return Err(format!(
            "{}: {}",
            tr("转换失败", "Conversion failed"),
            last_line.trim()
        ));
    }

    file_to_recording_entry(&output_path).ok_or_else(|| {
        tr("转换完成但未找到输出文件", "Conversion finished but output file was not found").to_string()
    })
}

#[tauri::command]
pub fn open_recording_file(
    state: State<'_, Arc<ScreenRecorderState>>,
    path: String,
) -> Result<(), String> {
    let valid = state.ensure_inside_save_dir(Path::new(&path))?;
    std::process::Command::new("/usr/bin/open")
        .arg(valid)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_recording_file(
    state: State<'_, Arc<ScreenRecorderState>>,
    path: String,
) -> Result<Vec<RecordingFile>, String> {
    let valid = state.ensure_inside_save_dir(Path::new(&path))?;
    std::fs::remove_file(valid).map_err(|e| e.to_string())?;
    Ok(state.list_files())
}

#[tauri::command]
pub fn open_recordings_folder(state: State<'_, Arc<ScreenRecorderState>>) -> Result<(), String> {
    std::fs::create_dir_all(&state.save_dir).map_err(|e| e.to_string())?;
    std::process::Command::new("/usr/bin/open")
        .arg(&state.save_dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_screen_recording_settings() -> Result<(), String> {
    std::process::Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_region_selector(app: AppHandle, display_index: Option<u32>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("region_selector") {
        let _ = existing.close();
    }

    let monitors = app.available_monitors().unwrap_or_default();
    let idx = display_index.unwrap_or(1).saturating_sub(1) as usize;
    let monitor = monitors
        .get(idx)
        .cloned()
        .or_else(|| {
            app.get_webview_window("main")
                .and_then(|w| w.current_monitor().ok().flatten())
        })
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| tr("无法获取屏幕信息", "Could not detect display bounds").to_string())?;

    let scale = monitor.scale_factor().max(1.0);
    let pos = monitor.position();
    let size = monitor.size();
    let origin_x = pos.x as f64 / scale;
    let origin_y = pos.y as f64 / scale;
    let width = size.width as f64 / scale;
    let height = size.height as f64 / scale;

    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }

    let url = format!(
        "index.html?window=region_selector&originX={}&originY={}",
        origin_x.round() as i32,
        origin_y.round() as i32
    );

    let win = WebviewWindowBuilder::new(&app, "region_selector", WebviewUrl::App(url.into()))
        .title("Select Recording Region")
        .position(origin_x, origin_y)
        .inner_size(width, height)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .visible(true)
        .build()
        .map_err(|e| format!("{}: {}", tr("无法打开框选窗口", "Failed to open region selector"), e))?;

    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
pub fn complete_region_selection(
    app: AppHandle,
    region: Option<RecordingRegion>,
) -> Result<(), String> {
    if let Some(sel_win) = app.get_webview_window("region_selector") {
        let _ = sel_win.close();
    }
    if region.is_none() {
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.show();
            let _ = main_win.unminimize();
            let _ = main_win.set_focus();
        }
    }
    let _ = app.emit("recorder://region-selected", &region);
    Ok(())
}

#[tauri::command]
pub fn open_video_player(
    app: AppHandle,
    state: State<'_, Arc<ScreenRecorderState>>,
    path: String,
) -> Result<(), String> {
    let valid = state.ensure_inside_save_dir(Path::new(&path))?;
    let file = file_to_recording_entry(&valid).ok_or_else(|| {
        tr("录屏文件不存在", "Recording file does not exist").to_string()
    })?;

    if let Some(win) = app.get_webview_window("video_player") {
        let _ = win.set_title(&file.name);
        let _ = win.emit("player://load", &file);
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return Ok(());
    }

    let payload = serde_json::to_string(&file).unwrap_or_default();
    let encoded: String = payload
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{:02X}", b),
        })
        .collect();
    let url = format!("index.html?window=video_player&file={}", encoded);

    let win = WebviewWindowBuilder::new(&app, "video_player", WebviewUrl::App(url.into()))
        .title(&file.name)
        .inner_size(760.0, 480.0)
        .min_inner_size(480.0, 320.0)
        .resizable(true)
        .center()
        .visible(true)
        .build()
        .map_err(|e| format!("{}: {}", tr("无法打开播放窗口", "Failed to open player window"), e))?;

    let _ = win.set_focus();
    Ok(())
}
