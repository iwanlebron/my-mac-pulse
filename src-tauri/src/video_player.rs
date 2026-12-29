use crate::env_path;
use crate::i18n::tr;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use uuid::Uuid;

pub struct VideoPlayerState {
    token: String,
    port: tokio::sync::Mutex<Option<u16>>,
    allowed_files: Arc<Mutex<HashMap<String, PathBuf>>>,
    allowed_streams: Arc<Mutex<HashMap<String, String>>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct LocalVideoInfo {
    pub id: String,
    pub path: String,
    pub name: String,
    pub ext: String,
    pub size_bytes: u64,
    pub stream_url: String,
    pub remux_url: Option<String>,
    pub native_supported: bool,
    pub has_ffmpeg: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct PreparedLiveStream {
    pub original_url: String,
    pub play_url: String,
    pub stream_type: String, // "hls" | "flv" | "mpegts" | "ffmpeg_flv" | "direct"
    pub requires_ffmpeg: bool,
    pub has_ffmpeg: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct VideoPlayerCapabilities {
    pub has_ffmpeg: bool,
}

impl VideoPlayerState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            token: Uuid::new_v4().to_string(),
            port: tokio::sync::Mutex::new(None),
            allowed_files: Arc::new(Mutex::new(HashMap::new())),
            allowed_streams: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    async fn ensure_server_port(&self) -> Result<u16, String> {
        let mut guard = self.port.lock().await;
        if let Some(p) = *guard {
            return Ok(p);
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("{}: {}", tr("无法启动本地流媒体服务", "Failed to start local media server"), e))?;
        let port = listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .port();

        let token = self.token.clone();
        let allowed_files = Arc::clone(&self.allowed_files);
        let allowed_streams = Arc::clone(&self.allowed_streams);

        tauri::async_runtime::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let token = token.clone();
                        let files = Arc::clone(&allowed_files);
                        let streams = Arc::clone(&allowed_streams);
                        tauri::async_runtime::spawn(async move {
                            let _ = handle_connection(stream, token, files, streams).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
            }
        });

        *guard = Some(port);
        Ok(port)
    }

    fn register_file(&self, path: PathBuf) -> String {
        let mut map = self.allowed_files.lock().unwrap();
        for (existing_id, existing_path) in map.iter() {
            if *existing_path == path {
                return existing_id.clone();
            }
        }
        if map.len() > 200 {
            map.clear();
        }
        let id = Uuid::new_v4().to_string();
        map.insert(id.clone(), path);
        id
    }

    fn register_stream(&self, url: String) -> String {
        let mut map = self.allowed_streams.lock().unwrap();
        for (existing_id, existing_url) in map.iter() {
            if *existing_url == url {
                return existing_id.clone();
            }
        }
        if map.len() > 200 {
            map.clear();
        }
        let id = Uuid::new_v4().to_string();
        map.insert(id.clone(), url);
        id
    }
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogg" | "ogv" => "video/ogg",
        "mkv" => "video/x-matroska",
        "flv" => "video/x-flv",
        "ts" | "m2ts" => "video/mp2t",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "m3u8" => "application/vnd.apple.mpegurl",
        _ => "application/octet-stream",
    }
}

fn is_native_supported_ext(ext: &str) -> bool {
    matches!(ext, "mp4" | "m4v" | "mov" | "webm" | "ogg" | "ogv")
}

fn parse_query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

fn parse_range_header(header: &str, file_size: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;

    if file_size == 0 {
        return None;
    }

    if start_str.is_empty() {
        let suffix: u64 = end_str.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = file_size.saturating_sub(suffix);
        return Some((start, file_size - 1));
    }

    let start: u64 = start_str.parse().ok()?;
    if start >= file_size {
        return None;
    }

    let end = if end_str.is_empty() {
        file_size - 1
    } else {
        end_str.parse::<u64>().ok()?.min(file_size - 1)
    };

    if start > end {
        return None;
    }
    Some((start, end))
}

async fn write_simple_response(
    stream: &mut TcpStream,
    status: &str,
    body: &str,
) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

async fn handle_connection(
    mut stream: TcpStream,
    expected_token: String,
    allowed_files: Arc<Mutex<HashMap<String, PathBuf>>>,
    allowed_streams: Arc<Mutex<HashMap<String, String>>>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).await?;
    if n == 0 {
        return Ok(());
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();

    let mut range_header: Option<String> = None;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await?;
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
            }
        }
    }

    let stream = reader.into_inner();

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range, Content-Type\r\nConnection: close\r\n\r\n";
        stream.write_all(resp.as_bytes()).await?;
        return stream.flush().await;
    }

    if method != "GET" && method != "HEAD" {
        return write_simple_response(stream, "405 Method Not Allowed", "Method Not Allowed").await;
    }

    let (path_part, query_part) = target.split_once('?').unwrap_or((target.as_str(), ""));
    let token = parse_query_param(query_part, "token").unwrap_or("");
    if token != expected_token {
        return write_simple_response(stream, "403 Forbidden", "Forbidden").await;
    }

    if let Some(id) = path_part.strip_prefix("/file/") {
        let file_path = {
            let map = allowed_files.lock().unwrap();
            map.get(id).cloned()
        };
        let Some(file_path) = file_path else {
            return write_simple_response(stream, "404 Not Found", "File Not Found").await;
        };
        return serve_local_file(stream, &file_path, method == "HEAD", range_header.as_deref()).await;
    }

    if let Some(id) = path_part.strip_prefix("/remux/") {
        let file_path = {
            let map = allowed_files.lock().unwrap();
            map.get(id).cloned()
        };
        let Some(file_path) = file_path else {
            return write_simple_response(stream, "404 Not Found", "File Not Found").await;
        };
        let transcode = parse_query_param(query_part, "transcode") == Some("1");
        return serve_ffmpeg_remux_file(stream, &file_path, transcode).await;
    }

    if let Some(id) = path_part.strip_prefix("/live/") {
        let upstream = {
            let map = allowed_streams.lock().unwrap();
            map.get(id).cloned()
        };
        let Some(upstream) = upstream else {
            return write_simple_response(stream, "404 Not Found", "Stream Not Found").await;
        };
        return serve_ffmpeg_live_flv(stream, &upstream).await;
    }

    write_simple_response(stream, "404 Not Found", "Not Found").await
}

async fn serve_local_file(
    stream: &mut TcpStream,
    path: &Path,
    head_only: bool,
    range_header: Option<&str>,
) -> std::io::Result<()> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return write_simple_response(stream, "404 Not Found", "File Not Found").await,
    };
    let meta = file.metadata().await?;
    let file_size = meta.len();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = mime_for_ext(&ext);

    let (status_line, start, end, extra_range_header) = if let Some(rh) = range_header {
        match parse_range_header(rh, file_size) {
            Some((s, e)) => (
                "HTTP/1.1 206 Partial Content",
                s,
                e,
                format!("Content-Range: bytes {s}-{e}/{file_size}\r\n"),
            ),
            None => {
                let resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{file_size}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(resp.as_bytes()).await?;
                return stream.flush().await;
            }
        }
    } else if file_size == 0 {
        ("HTTP/1.1 200 OK", 0, 0, String::new())
    } else {
        ("HTTP/1.1 200 OK", 0, file_size - 1, String::new())
    };

    let content_len = if file_size == 0 { 0 } else { end - start + 1 };
    let headers = format!(
        "{status_line}\r\nContent-Type: {mime}\r\nContent-Length: {content_len}\r\nAccept-Ranges: bytes\r\n{extra_range_header}Access-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(headers.as_bytes()).await?;

    if head_only || content_len == 0 {
        return stream.flush().await;
    }

    if start > 0 {
        file.seek(std::io::SeekFrom::Start(start)).await?;
    }

    let mut remaining = content_len;
    let mut buf = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = (buf.len() as u64).min(remaining) as usize;
        let n = file.read(&mut buf[..to_read]).await?;
        if n == 0 {
            break;
        }
        if stream.write_all(&buf[..n]).await.is_err() {
            break;
        }
        remaining -= n as u64;
    }
    let _ = stream.flush().await;
    Ok(())
}

async fn serve_ffmpeg_remux_file(
    stream: &mut TcpStream,
    path: &Path,
    transcode: bool,
) -> std::io::Result<()> {
    let Some(ffmpeg) = env_path::resolve_binary("ffmpeg", &[]) else {
        return write_simple_response(stream, "503 Service Unavailable", "ffmpeg not found").await;
    };

    let mut cmd = Command::new(&ffmpeg);
    cmd.arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(path);

    if transcode {
        cmd.args([
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", "128k",
        ]);
    } else {
        cmd.args(["-c:v", "copy", "-c:a", "aac", "-b:a", "128k"]);
    }

    cmd.args([
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
    ])
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::null())
    .kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            return write_simple_response(stream, "500 Internal Server Error", "ffmpeg spawn failed")
                .await;
        }
    };

    let headers = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    stream.write_all(headers.as_bytes()).await?;

    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if stream.write_all(&buf[..n]).await.is_err() {
                        let _ = child.kill().await;
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }
    let _ = child.kill().await;
    let _ = stream.flush().await;
    Ok(())
}

async fn serve_ffmpeg_live_flv(stream: &mut TcpStream, upstream_url: &str) -> std::io::Result<()> {
    let Some(ffmpeg) = env_path::resolve_binary("ffmpeg", &[]) else {
        return write_simple_response(stream, "503 Service Unavailable", "ffmpeg not found").await;
    };

    let mut cmd = Command::new(&ffmpeg);
    cmd.arg("-hide_banner").arg("-loglevel").arg("error");
    if upstream_url.starts_with("rtsp://") {
        cmd.args(["-rtsp_transport", "tcp"]);
    }
    cmd.arg("-i")
        .arg(upstream_url)
        .args([
            "-c:v", "copy",
            "-c:a", "aac",
            "-ar", "44100",
            "-f", "flv",
            "pipe:1",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            return write_simple_response(stream, "500 Internal Server Error", "ffmpeg spawn failed")
                .await;
        }
    };

    let headers = "HTTP/1.1 200 OK\r\nContent-Type: video/x-flv\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    stream.write_all(headers.as_bytes()).await?;

    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if stream.write_all(&buf[..n]).await.is_err() {
                        let _ = child.kill().await;
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }
    let _ = child.kill().await;
    let _ = stream.flush().await;
    Ok(())
}

async fn build_local_video_info(
    state: &VideoPlayerState,
    path: &Path,
) -> Result<LocalVideoInfo, String> {
    let canonical = std::fs::canonicalize(path)
        .map_err(|_| tr("视频文件不存在或无法访问", "Video file does not exist or cannot be accessed").to_string())?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|_| tr("无法读取视频文件信息", "Failed to read video file metadata").to_string())?;
    if !meta.is_file() {
        return Err(tr("请选择有效的视频文件", "Please choose a valid video file").to_string());
    }

    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "video".to_string());
    let ext = canonical
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let port = state.ensure_server_port().await?;
    let id = state.register_file(canonical.clone());
    let has_ffmpeg = env_path::resolve_binary("ffmpeg", &[]).is_some();
    let native_supported = is_native_supported_ext(&ext);

    let stream_url = format!("http://127.0.0.1:{port}/file/{id}?token={}", state.token);
    let remux_url = if has_ffmpeg {
        Some(format!("http://127.0.0.1:{port}/remux/{id}?token={}", state.token))
    } else {
        None
    };

    Ok(LocalVideoInfo {
        id,
        path: canonical.to_string_lossy().into_owned(),
        name,
        ext,
        size_bytes: meta.len(),
        stream_url,
        remux_url,
        native_supported,
        has_ffmpeg,
    })
}

#[tauri::command]
pub fn get_video_player_capabilities() -> VideoPlayerCapabilities {
    VideoPlayerCapabilities {
        has_ffmpeg: env_path::resolve_binary("ffmpeg", &[]).is_some(),
    }
}

#[tauri::command]
pub async fn pick_video_file(
    state: State<'_, Arc<VideoPlayerState>>,
) -> Result<Option<LocalVideoInfo>, String> {
    let prompt = tr("选择要播放的视频文件", "Choose a video file to play");
    let escaped = prompt.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        r#"set chosen to choose file with prompt "{escaped}"
return POSIX path of chosen"#
    );

    let output = Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("-128") || stderr.to_lowercase().contains("cancel") {
            return Ok(None);
        }
        return Err(stderr.trim().to_string());
    }

    let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if chosen.is_empty() {
        return Ok(None);
    }

    let info = build_local_video_info(&state, Path::new(&chosen)).await?;
    Ok(Some(info))
}

#[tauri::command]
pub async fn prepare_local_video(
    state: State<'_, Arc<VideoPlayerState>>,
    path: String,
) -> Result<LocalVideoInfo, String> {
    build_local_video_info(&state, Path::new(path.trim())).await
}

#[tauri::command]
pub async fn prepare_live_stream(
    state: State<'_, Arc<VideoPlayerState>>,
    url: String,
) -> Result<PreparedLiveStream, String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        return Err(tr("请输入直播流地址", "Please enter a live stream URL").to_string());
    }

    let lower = trimmed.to_ascii_lowercase();
    let is_http = lower.starts_with("http://") || lower.starts_with("https://");
    let is_rtmp_rtsp =
        lower.starts_with("rtmp://") || lower.starts_with("rtmps://") || lower.starts_with("rtsp://");

    if !is_http && !is_rtmp_rtsp {
        return Err(tr(
            "仅支持 http(s)://、rtmp(s):// 或 rtsp:// 流地址",
            "Only http(s)://, rtmp(s)://, or rtsp:// stream URLs are supported",
        )
        .to_string());
    }

    let has_ffmpeg = env_path::resolve_binary("ffmpeg", &[]).is_some();

    if is_rtmp_rtsp {
        if !has_ffmpeg {
            return Err(tr(
                "播放 RTMP / RTSP 直播流需要本机安装 ffmpeg（可通过 brew install ffmpeg 安装）",
                "Playing RTMP / RTSP streams requires ffmpeg (install via `brew install ffmpeg`)",
            )
            .to_string());
        }
        let port = state.ensure_server_port().await?;
        let id = state.register_stream(trimmed.clone());
        let play_url = format!("http://127.0.0.1:{port}/live/{id}?token={}", state.token);
        return Ok(PreparedLiveStream {
            original_url: trimmed,
            play_url,
            stream_type: "ffmpeg_flv".to_string(),
            requires_ffmpeg: true,
            has_ffmpeg,
        });
    }

    let path_without_query = lower.split('?').next().unwrap_or(&lower);
    let stream_type = if path_without_query.ends_with(".m3u8") || lower.contains(".m3u8?") {
        "hls"
    } else if path_without_query.ends_with(".flv") || lower.contains(".flv?") {
        "flv"
    } else if path_without_query.ends_with(".ts") || lower.contains(".ts?") {
        "mpegts"
    } else {
        "direct"
    };

    Ok(PreparedLiveStream {
        original_url: trimmed.clone(),
        play_url: trimmed,
        stream_type: stream_type.to_string(),
        requires_ffmpeg: false,
        has_ffmpeg,
    })
}

#[tauri::command]
pub fn open_video_external(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(tr("文件不存在", "File does not exist").to_string());
    }
    std::process::Command::new("/usr/bin/open")
        .arg(p)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}
