use russh::client;
use russh::keys::{self, agent::client::AgentClient, PrivateKeyWithHashAlg};
use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::FileType;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

use crate::i18n::tr;

mod credentials;

const DEFAULT_GROUP_ID: &str = "default";
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
const TRANSFER_CHUNK_SIZE: usize = 64 * 1024;
static NEXT_SHELL_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub order: i32,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct RemoteServer {
    pub id: String,
    pub name: String,
    pub group_id: String,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    #[serde(default = "default_auth_type")]
    pub auth_type: String, // "password" | "key" | "agent"
    #[serde(default, skip_serializing)]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default, skip_serializing)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub default_remote_path: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub last_connected_at_ms: Option<i64>,
}

fn default_ssh_port() -> u16 {
    22
}

fn default_auth_type() -> String {
    "password".to_string()
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredConfig {
    groups: Vec<ServerGroup>,
    servers: Vec<RemoteServer>,
}

#[derive(Clone, Serialize)]
pub struct RemoteServersSnapshot {
    pub groups: Vec<ServerGroup>,
    pub servers: Vec<RemoteServer>,
    pub connected_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConnectionInfo {
    pub server_id: String,
    pub home_path: String,
    pub initial_path: String,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub permissions: String,
    pub modified_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SftpDirListing {
    pub path: String,
    pub entries: Vec<SftpEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SftpFilePreview {
    pub path: String,
    pub content: String,
    pub size_bytes: u64,
    pub truncated: bool,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SshShellDataEvent {
    pub server_id: String,
    pub shell_id: u64,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SshShellClosedEvent {
    pub server_id: String,
    pub shell_id: u64,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SftpTransferProgressEvent {
    pub transfer_id: String,
    pub server_id: String,
    pub direction: String, // "upload" | "download"
    pub file_name: String,
    pub remote_path: String,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub done: bool,
    pub error: Option<String>,
}

enum ShellCmd {
    Input(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

struct ActiveConnection {
    handle: AsyncMutex<Arc<client::Handle<SshClientHandler>>>,
    sftp: AsyncMutex<Arc<SftpSession>>,
    home_path: String,
    shells: AsyncMutex<HashMap<u64, mpsc::Sender<ShellCmd>>>,
}

impl ActiveConnection {
    async fn current_handle(&self) -> Arc<client::Handle<SshClientHandler>> {
        Arc::clone(&*self.handle.lock().await)
    }

    async fn current_sftp(&self) -> Arc<SftpSession> {
        Arc::clone(&*self.sftp.lock().await)
    }
}

struct SshClientHandler {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    confirmed: Option<String>,
    rejection: Arc<Mutex<Option<String>>>,
}

impl client::Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        let system = keys::check_known_hosts(&self.host, self.port, key);
        let local = keys::check_known_hosts_path(&self.host, self.port, key, &self.known_hosts);
        let reason = match (system, local) {
            (Err(_), _) | (_, Err(_)) => tr(
                "主机密钥已变化或无法校验，已中止连接",
                "Host key changed or could not be verified. Connection stopped.",
            ).to_string(),
            (Ok(true), _) | (_, Ok(true)) => return Ok(true),
            _ if self.confirmed.as_deref() == Some(&fingerprint) => {
                match keys::known_hosts::learn_known_hosts_path(&self.host, self.port, key, &self.known_hosts) {
                    Ok(()) => return Ok(true),
                    Err(_) => tr("无法保存主机密钥", "Unable to save the host key").to_string(),
                }
            }
            _ => format!("SSH_UNKNOWN_HOST {fingerprint}"),
        };
        if let Ok(mut error) = self.rejection.lock() {
            *error = Some(reason);
        }
        Ok(false)
    }
}

pub struct RemoteServersState {
    config: Mutex<StoredConfig>,
    storage_path: Option<PathBuf>,
    connections: AsyncMutex<HashMap<String, Arc<ActiveConnection>>>,
}

impl RemoteServersState {
    pub fn new(app_data_dir: Option<PathBuf>) -> Self {
        let storage_path = app_data_dir.map(|dir| dir.join("remote_servers.json"));
        let mut initial = storage_path
            .as_ref()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<StoredConfig>(&raw).ok())
            .unwrap_or_else(|| StoredConfig {
                groups: Vec::new(),
                servers: Vec::new(),
            });

        if initial.groups.is_empty() {
            initial.groups.push(ServerGroup {
                id: DEFAULT_GROUP_ID.to_string(),
                name: tr("默认分组", "Default").to_string(),
                color: Some("blue".to_string()),
                order: 0,
            });
        }

        // Upgrade existing plaintext profiles without losing the old file if Keychain is locked.
        if let Some(path) = storage_path.as_deref() {
            if initial.servers.iter().any(|s| s.password.is_some() || s.passphrase.is_some()) {
                let next = initial.clone();
                if let Err(err) = credentials::commit(path, &mut initial, next) {
                    eprintln!("SSH Keychain migration: {err}");
                }
            }
        }

        Self {
            config: Mutex::new(initial),
            storage_path,
            connections: AsyncMutex::new(HashMap::new()),
        }
    }

    fn persist_locked(&self, current: &mut StoredConfig, next: StoredConfig) -> Result<(), String> {
        let path = self.storage_path.as_deref().ok_or_else(|| {
            tr("无法定位服务器配置文件", "Server configuration path unavailable").to_string()
        })?;
        credentials::commit(path, current, next)
    }

    pub fn shutdown_sync(&self) {
        if let Ok(mut map) = self.connections.try_lock() {
            for (_, conn) in map.drain() {
                if let Ok(mut shells) = conn.shells.try_lock() {
                    for (_, tx) in shells.drain() {
                        let _ = tx.try_send(ShellCmd::Close);
                    }
                }
            }
        }
    }

    async fn get_connection(&self, server_id: &str) -> Result<Arc<ActiveConnection>, String> {
        let map = self.connections.lock().await;
        map.get(server_id).cloned().ok_or_else(|| {
            tr("服务器尚未连接，请先建立 SSH 连接", "Server is not connected. Connect via SSH first.").to_string()
        })
    }

    async fn refresh_sftp(
        &self,
        server_id: &str,
        conn: &Arc<ActiveConnection>,
    ) -> Result<Arc<SftpSession>, String> {
        // First try reopening SFTP on the existing SSH handle
        let existing_handle = conn.current_handle().await;
        if let Ok(sftp) = open_sftp_on_handle(&existing_handle).await {
            let arc = Arc::new(sftp);
            *conn.sftp.lock().await = Arc::clone(&arc);
            return Ok(arc);
        }

        // Otherwise re-establish the SSH handle and open SFTP
        let server = {
            let cfg = self.config.lock().map_err(|e| e.to_string())?;
            cfg.servers
                .iter()
                .find(|s| s.id == server_id)
                .cloned()
                .ok_or_else(|| tr("未找到该服务器配置", "Server configuration not found").to_string())?
        };
        let known_hosts = self
            .storage_path
            .as_deref()
            .ok_or_else(|| {
                tr("无法定位服务器配置文件", "Server configuration path unavailable").to_string()
            })?
            .with_file_name("ssh_known_hosts");

        let fresh_handle = Arc::new(establish_ssh_handle(&server, known_hosts, None).await?);
        let sftp = Arc::new(open_sftp_on_handle(&fresh_handle).await?);
        *conn.handle.lock().await = fresh_handle;
        *conn.sftp.lock().await = Arc::clone(&sftp);
        Ok(sftp)
    }
}

fn is_sftp_transport_error(err: &impl std::fmt::Display) -> bool {
    let msg = err.to_string().to_lowercase();
    msg.contains("session closed")
        || msg.contains("closed")
        || msg.contains("channel")
        || msg.contains("eof")
        || msg.contains("broken pipe")
        || msg.contains("timeout")
        || msg.contains("io error")
}

async fn open_sftp_on_handle(
    handle: &client::Handle<SshClientHandler>,
) -> Result<SftpSession, String> {
    let sftp_channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("{}: {e}", tr("无法打开 SFTP 通道", "Failed to open SFTP channel")))?;
    sftp_channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("{}: {e}", tr("服务器不支持 SFTP 子系统", "Server does not support SFTP subsystem")))?;
    let sftp = SftpSession::new(sftp_channel.into_stream())
        .await
        .map_err(|e| format!("{}: {e}", tr("SFTP 会话初始化失败", "Failed to initialize SFTP session")))?;
    sftp.set_timeout(30);
    Ok(sftp)
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn expand_tilde(path: &str) -> PathBuf {
    let trimmed = path.trim();
    if trimmed == "~" {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn format_unix_permissions(file_type: FileType, mode: Option<u32>) -> String {
    let prefix = match file_type {
        FileType::Dir => 'd',
        FileType::Symlink => 'l',
        FileType::File => '-',
        _ => '?',
    };
    let Some(m) = mode else {
        return format!("{prefix}---------");
    };
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut s = String::with_capacity(10);
    s.push(prefix);
    for (mask, ch) in bits {
        s.push(if (m & mask) != 0 { ch } else { '-' });
    }
    s
}

fn join_remote_path(dir: &str, name: &str) -> String {
    let clean_dir = dir.trim_end_matches('/');
    let clean_name = name.trim_start_matches('/');
    if clean_dir.is_empty() {
        format!("/{clean_name}")
    } else {
        format!("{clean_dir}/{clean_name}")
    }
}

fn next_available_download_path(downloads_dir: &Path, file_name: &str) -> PathBuf {
    let base = downloads_dir.join(file_name);
    if !base.exists() {
        return base;
    }
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let ext = Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str());
    for i in 1..1000 {
        let candidate = match ext {
            Some(e) => downloads_dir.join(format!("{stem} ({i}).{e}")),
            None => downloads_dir.join(format!("{stem} ({i})")),
        };
        if !candidate.exists() {
            return candidate;
        }
    }
    base
}

fn shell_escape_single(input: &str) -> String {
    format!("'{}'", input.replace('\'', "'\\''"))
}

#[tauri::command]
pub async fn get_remote_servers_state(
    state: State<'_, Arc<RemoteServersState>>,
) -> Result<RemoteServersSnapshot, String> {
    let (groups, servers) = {
        let cfg = state.config.lock().map_err(|e| e.to_string())?;
        (cfg.groups.clone(), cfg.servers.clone())
    };
    let connected_ids = {
        let conns = state.connections.lock().await;
        conns.keys().cloned().collect()
    };
    Ok(RemoteServersSnapshot {
        groups,
        servers,
        connected_ids,
    })
}

#[tauri::command]
pub async fn save_server_group(
    state: State<'_, Arc<RemoteServersState>>,
    group: ServerGroup,
) -> Result<RemoteServersSnapshot, String> {
    let name = group.name.trim().to_string();
    if name.is_empty() {
        return Err(tr("分组名称不能为空", "Group name cannot be empty").to_string());
    }
    {
        let mut current = state.config.lock().map_err(|e| e.to_string())?;
        let mut cfg = current.clone();
        if let Some(existing) = cfg.groups.iter_mut().find(|g| g.id == group.id) {
            existing.name = name;
            existing.color = group.color;
            existing.order = group.order;
        } else {
            let next_order = cfg.groups.iter().map(|g| g.order).max().unwrap_or(0) + 1;
            let id = if group.id.trim().is_empty() {
                format!("grp-{}", now_epoch_ms())
            } else {
                group.id
            };
            cfg.groups.push(ServerGroup {
                id,
                name,
                color: group.color,
                order: if group.order > 0 { group.order } else { next_order },
            });
        }
        state.persist_locked(&mut current, cfg)?;
    }
    get_remote_servers_state(state).await
}

#[tauri::command]
pub async fn delete_server_group(
    state: State<'_, Arc<RemoteServersState>>,
    group_id: String,
) -> Result<RemoteServersSnapshot, String> {
    {
        let mut current = state.config.lock().map_err(|e| e.to_string())?;
        let mut cfg = current.clone();
        if cfg.groups.len() <= 1 {
            return Err(tr("至少保留一个分组", "At least one group must remain").to_string());
        }
        cfg.groups.retain(|g| g.id != group_id);
        let fallback_id = cfg
            .groups
            .first()
            .map(|g| g.id.clone())
            .unwrap_or_else(|| DEFAULT_GROUP_ID.to_string());
        for s in &mut cfg.servers {
            if s.group_id == group_id {
                s.group_id = fallback_id.clone();
            }
        }
        state.persist_locked(&mut current, cfg)?;
    }
    get_remote_servers_state(state).await
}

#[tauri::command]
pub async fn save_remote_server(
    state: State<'_, Arc<RemoteServersState>>,
    mut server: RemoteServer,
) -> Result<RemoteServersSnapshot, String> {
    server.name = server.name.trim().to_string();
    server.host = server.host.trim().to_string();
    server.username = server.username.trim().to_string();
    if server.name.is_empty() {
        server.name = server.host.clone();
    }
    if server.host.is_empty() {
        return Err(tr("主机地址不能为空", "Host address cannot be empty").to_string());
    }
    if server.username.is_empty() {
        return Err(tr("用户名不能为空", "Username cannot be empty").to_string());
    }
    if server.port == 0 {
        server.port = 22;
    }

    {
        let mut current = state.config.lock().map_err(|e| e.to_string())?;
        let mut cfg = current.clone();
        if !cfg.groups.iter().any(|g| g.id == server.group_id) {
            server.group_id = cfg
                .groups
                .first()
                .map(|g| g.id.clone())
                .unwrap_or_else(|| DEFAULT_GROUP_ID.to_string());
        }

        let previous = cfg.servers.iter_mut().find(|s| s.id == server.id);
        server.prepare_edit(previous.as_deref());
        if let Some(existing) = previous {
            let last_conn = existing.last_connected_at_ms;
            *existing = server;
            if existing.last_connected_at_ms.is_none() {
                existing.last_connected_at_ms = last_conn;
            }
        } else {
            if server.id.trim().is_empty() {
                server.id = format!("srv-{}", now_epoch_ms());
            }
            cfg.servers.push(server);
        }
        state.persist_locked(&mut current, cfg)?;
    }
    get_remote_servers_state(state).await
}

#[tauri::command]
pub async fn delete_remote_server(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
) -> Result<RemoteServersSnapshot, String> {
    // Disconnect first if active
    let _ = disconnect_remote_server_inner(&state, &server_id).await;
    {
        let mut current = state.config.lock().map_err(|e| e.to_string())?;
        let mut cfg = current.clone();
        cfg.servers.retain(|s| s.id != server_id);
        state.persist_locked(&mut current, cfg)?;
    }
    get_remote_servers_state(state).await
}

#[tauri::command]
pub async fn import_ssh_config(
    state: State<'_, Arc<RemoteServersState>>,
) -> Result<usize, String> {
    let config_path = expand_tilde("~/.ssh/config");
    let raw = fs::read_to_string(&config_path).map_err(|_| {
        tr("未找到 ~/.ssh/config 文件", "~/.ssh/config file not found").to_string()
    })?;

    struct ParsedHost {
        alias: String,
        hostname: Option<String>,
        user: Option<String>,
        port: Option<u16>,
        identity_file: Option<String>,
    }

    let mut parsed: Vec<ParsedHost> = Vec::new();
    let mut current: Option<ParsedHost> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let key = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let val = parts
            .next()
            .unwrap_or("")
            .trim()
            .trim_start_matches('=')
            .trim()
            .trim_matches('"')
            .to_string();

        if key == "host" {
            if let Some(prev) = current.take() {
                parsed.push(prev);
            }
            let alias = val.split_whitespace().next().unwrap_or("").to_string();
            if !alias.is_empty() && !alias.contains('*') && !alias.contains('?') {
                current = Some(ParsedHost {
                    alias,
                    hostname: None,
                    user: None,
                    port: None,
                    identity_file: None,
                });
            }
        } else if let Some(h) = current.as_mut() {
            match key.as_str() {
                "hostname" => h.hostname = Some(val),
                "user" => h.user = Some(val),
                "port" => h.port = val.parse::<u16>().ok(),
                "identityfile" => h.identity_file = Some(val),
                _ => {}
            }
        }
    }
    if let Some(prev) = current.take() {
        parsed.push(prev);
    }

    let default_user = std::env::var("USER").unwrap_or_else(|_| "root".to_string());
    let mut imported = 0usize;

    {
        let mut current = state.config.lock().map_err(|e| e.to_string())?;
        let mut cfg = current.clone();
        let group_id = cfg
            .groups
            .first()
            .map(|g| g.id.clone())
            .unwrap_or_else(|| DEFAULT_GROUP_ID.to_string());

        let base_ts = now_epoch_ms();
        for (idx, h) in parsed.into_iter().enumerate() {
            let host = h.hostname.unwrap_or_else(|| h.alias.clone());
            let port = h.port.unwrap_or(22);
            let username = h.user.unwrap_or_else(|| default_user.clone());

            let exists = cfg
                .servers
                .iter()
                .any(|s| s.host == host && s.port == port && s.username == username);
            if exists {
                continue;
            }

            let auth_type = if h.identity_file.is_some() {
                "key".to_string()
            } else {
                "agent".to_string()
            };

            cfg.servers.push(RemoteServer {
                id: format!("srv-{base_ts}-{idx}"),
                name: h.alias,
                group_id: group_id.clone(),
                host,
                port,
                username,
                auth_type,
                password: None,
                credential_id: None,
                private_key_path: h.identity_file,
                passphrase: None,
                default_remote_path: Some("~".to_string()),
                note: Some("~/.ssh/config".to_string()),
                last_connected_at_ms: None,
            });
            imported += 1;
        }
        if imported > 0 {
            state.persist_locked(&mut current, cfg)?;
        }
    }

    Ok(imported)
}

#[tauri::command]
pub async fn pick_local_files(multiple: bool, prompt: Option<String>) -> Result<Vec<String>, String> {
    let prompt_text = prompt.unwrap_or_else(|| {
        if multiple {
            tr("选择要通过 SFTP 上传的文件", "Choose files to upload via SFTP").to_string()
        } else {
            tr("选择文件", "Choose a file").to_string()
        }
    });
    let escaped_prompt = prompt_text.replace('\\', "\\\\").replace('"', "\\\"");

    let script = if multiple {
        format!(
            r#"set chosen to choose file with prompt "{escaped_prompt}" with multiple selections allowed
set out to ""
repeat with f in chosen
    set out to out & (POSIX path of f) & linefeed
end repeat
return out"#
        )
    } else {
        format!(
            r#"set chosen to choose file with prompt "{escaped_prompt}"
return POSIX path of chosen"#
        )
    };

    let output = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("-128") || stderr.to_lowercase().contains("cancel") {
            return Ok(Vec::new());
        }
        return Err(stderr.trim().to_string());
    }

    let paths: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    Ok(paths)
}

async fn authenticate_session(
    handle: &mut client::Handle<SshClientHandler>,
    server: &RemoteServer,
) -> Result<(), String> {
    let secret = server.load_secret()?;
    let secret = secret.as_ref().map(|s| s.as_str());
    match server.auth_type.as_str() {
        "password" => {
            let password = secret.or(server.password.as_deref()).filter(|s| !s.is_empty())
                .ok_or_else(|| tr("请先编辑服务器并保存密码", "Edit this server and save a password first").to_string())?;
            let res = handle
                .authenticate_password(&server.username, password)
                .await
                .map_err(|e| format!("{}: {e}", tr("SSH 密码认证失败", "SSH password auth failed")))?;
            if res.success() {
                return Ok(());
            }
            // Fallback to keyboard-interactive (common on modern Linux/macOS sshd configs)
            let mut ki = handle
                .authenticate_keyboard_interactive_start(&server.username, None)
                .await
                .map_err(|e| format!("{}: {e}", tr("SSH 认证失败", "SSH auth failed")))?;
            for _ in 0..4 {
                match ki {
                    client::KeyboardInteractiveAuthResponse::Success => return Ok(()),
                    client::KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                        let responses = prompts.iter().map(|_| password.to_string()).collect();
                        ki = handle
                            .authenticate_keyboard_interactive_respond(responses)
                            .await
                            .map_err(|e| format!("{}: {e}", tr("SSH 认证失败", "SSH auth failed")))?;
                    }
                    client::KeyboardInteractiveAuthResponse::Failure { .. } => break,
                }
            }
            Err(tr("用户名或密码不正确，认证被服务器拒绝", "Authentication rejected: invalid username or password").to_string())
        }
        "key" => {
            let key_path_str = server
                .private_key_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("~/.ssh/id_ed25519");
            let key_path = expand_tilde(key_path_str);
            let passphrase = secret.or(server.passphrase.as_deref())
                .filter(|s| !s.is_empty());
            let key_pair = keys::load_secret_key(&key_path, passphrase).map_err(|e| {
                format!(
                    "{} ({}): {e}",
                    tr("无法加载私钥文件", "Failed to load private key"),
                    key_path.display()
                )
            })?;
            let hash_alg = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let res = handle
                .authenticate_publickey(
                    &server.username,
                    PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash_alg),
                )
                .await
                .map_err(|e| format!("{}: {e}", tr("SSH 私钥认证失败", "SSH key auth failed")))?;
            if res.success() {
                Ok(())
            } else {
                Err(tr("服务器拒绝了该私钥认证", "Server rejected public key authentication").to_string())
            }
        }
        "agent" => {
            let hash_alg = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();

            if let Ok(mut agent) = AgentClient::connect_env().await {
                if let Ok(identities) = agent.request_identities().await {
                    for pubkey in identities {
                        if let Ok(res) = handle
                            .authenticate_publickey_with(&server.username, pubkey, hash_alg, &mut agent)
                            .await
                        {
                            if res.success() {
                                return Ok(());
                            }
                        }
                    }
                }
            }

            // Fallback to common default keys in ~/.ssh/
            for candidate in ["~/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/id_ecdsa"] {
                let p = expand_tilde(candidate);
                if p.exists() {
                    if let Ok(key_pair) = keys::load_secret_key(&p, None) {
                        if let Ok(res) = handle
                            .authenticate_publickey(
                                &server.username,
                                PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash_alg),
                            )
                            .await
                        {
                            if res.success() {
                                return Ok(());
                            }
                        }
                    }
                }
            }

            Err(tr(
                "SSH Agent 认证失败，请确认 ssh-agent 已加载密钥或改用私钥/密码认证",
                "SSH Agent auth failed. Ensure keys are loaded in ssh-agent or use Key/Password auth.",
            )
            .to_string())
        }
        other => Err(format!("Unsupported auth type: {other}")),
    }
}

async fn disconnect_remote_server_inner(
    state: &Arc<RemoteServersState>,
    server_id: &str,
) -> Result<(), String> {
    let conn = {
        let mut map = state.connections.lock().await;
        map.remove(server_id)
    };
    if let Some(conn) = conn {
        let senders: Vec<_> = {
            let mut shells = conn.shells.lock().await;
            shells.drain().map(|(_, tx)| tx).collect()
        };
        for tx in senders {
            let _ = tx.send(ShellCmd::Close).await;
        }
        let sftp = conn.current_sftp().await;
        let _ = sftp.close().await;
        let handle = conn.current_handle().await;
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
    Ok(())
}

async fn establish_ssh_handle(
    server: &RemoteServer,
    known_hosts: PathBuf,
    confirmed_fingerprint: Option<String>,
) -> Result<client::Handle<SshClientHandler>, String> {
    let ssh_config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 6,
        ..Default::default()
    });

    let addr = (server.host.as_str(), server.port);
    let rejection = Arc::new(Mutex::new(None));
    let verifier = SshClientHandler {
        host: server.host.clone(),
        port: server.port,
        known_hosts,
        confirmed: confirmed_fingerprint,
        rejection: Arc::clone(&rejection),
    };
    let mut handle = tokio::time::timeout(
        Duration::from_secs(15),
        client::connect(ssh_config, addr, verifier),
    )
    .await
    .map_err(|_| {
        tr(
            "连接超时（15秒），请检查主机地址、端口和网络",
            "Connection timed out (15s). Check host, port, and network.",
        )
        .to_string()
    })?
    .map_err(|e| {
        rejection
            .lock()
            .ok()
            .and_then(|mut error| error.take())
            .unwrap_or_else(|| format!("{}: {e}", tr("无法连接到服务器", "Failed to connect to server")))
    })?;

    authenticate_session(&mut handle, server).await?;
    Ok(handle)
}

#[tauri::command]
pub async fn connect_remote_server(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    confirmed_fingerprint: Option<String>,
) -> Result<ConnectionInfo, String> {
    let server = {
        let cfg = state.config.lock().map_err(|e| e.to_string())?;
        cfg.servers
            .iter()
            .find(|s| s.id == server_id)
            .cloned()
            .ok_or_else(|| tr("未找到该服务器配置", "Server configuration not found").to_string())?
    };

    // Close any stale connection for this server
    let _ = disconnect_remote_server_inner(&state, &server_id).await;

    let started = Instant::now();
    let known_hosts = state
        .storage_path
        .as_deref()
        .ok_or_else(|| tr("无法定位服务器配置文件", "Server configuration path unavailable").to_string())?
        .with_file_name("ssh_known_hosts");

    let handle = establish_ssh_handle(&server, known_hosts, confirmed_fingerprint).await?;

    // Open SFTP subsystem on the same SSH connection
    let sftp = open_sftp_on_handle(&handle).await?;

    let home_path = sftp
        .canonicalize(".")
        .await
        .unwrap_or_else(|_| "/".to_string());

    let initial_path = match server.default_remote_path.as_deref().map(str::trim) {
        Some("") | Some("~") | None => home_path.clone(),
        Some(p) if p.starts_with("~/") => join_remote_path(&home_path, &p[2..]),
        Some(p) => sftp.canonicalize(p).await.unwrap_or_else(|_| home_path.clone()),
    };

    let latency_ms = started.elapsed().as_millis() as u64;

    let active = Arc::new(ActiveConnection {
        handle: AsyncMutex::new(Arc::new(handle)),
        sftp: AsyncMutex::new(Arc::new(sftp)),
        home_path: home_path.clone(),
        shells: AsyncMutex::new(HashMap::new()),
    });

    {
        let mut map = state.connections.lock().await;
        map.insert(server_id.clone(), active);
    }

    // Update last_connected_at_ms
    {
        if let Ok(mut current) = state.config.lock() {
            let mut cfg = current.clone();
            if let Some(s) = cfg.servers.iter_mut().find(|s| s.id == server_id) {
                s.last_connected_at_ms = Some(now_epoch_ms());
            }
            let _ = state.persist_locked(&mut current, cfg);
        }
    }

    Ok(ConnectionInfo {
        server_id,
        home_path,
        initial_path,
        latency_ms,
    })
}

#[tauri::command]
pub async fn disconnect_remote_server(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
) -> Result<(), String> {
    disconnect_remote_server_inner(&state, &server_id).await
}

#[tauri::command]
pub async fn open_ssh_in_terminal(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
) -> Result<(), String> {
    let server = {
        let cfg = state.config.lock().map_err(|e| e.to_string())?;
        cfg.servers
            .iter()
            .find(|s| s.id == server_id)
            .cloned()
            .ok_or_else(|| tr("未找到该服务器配置", "Server configuration not found").to_string())?
    };

    let mut ssh_cmd = format!("ssh -p {}", server.port);
    if server.auth_type == "key" {
        if let Some(kp) = server.private_key_path.as_deref().filter(|s| !s.trim().is_empty()) {
            let expanded = expand_tilde(kp);
            ssh_cmd.push_str(&format!(" -i {}", shell_escape_single(&expanded.to_string_lossy())));
        }
    }
    ssh_cmd.push_str(&format!(
        " {}",
        shell_escape_single(&format!("{}@{}", server.username, server.host))
    ));

    let escaped = ssh_cmd.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        r#"tell application "Terminal"
            activate
            do script "{escaped}"
        end tell"#
    );

    let out = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

async fn wait_channel_request_reply(
    channel: &mut russh::Channel<client::Msg>,
    early_output: &mut Vec<Vec<u8>>,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(tr("等待远程终端响应超时", "Timed out waiting for remote terminal response").to_string());
        }
        let msg = tokio::time::timeout(deadline - now, channel.wait())
            .await
            .map_err(|_| tr("等待远程终端响应超时", "Timed out waiting for remote terminal response").to_string())?;
        match msg {
            Some(ChannelMsg::Success) => return Ok(()),
            Some(ChannelMsg::Failure) => {
                return Err(tr("服务器拒绝了终端请求", "Server rejected terminal request").to_string())
            }
            Some(ChannelMsg::OpenFailure(reason)) => {
                return Err(format!("{}: {reason:?}", tr("服务器拒绝打开终端通道", "Server rejected terminal channel")))
            }
            Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                early_output.push(data.to_vec());
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => {
                return Err(format!(
                    "{} (exit {exit_status})",
                    tr("远程终端立即退出", "Remote terminal exited immediately")
                ));
            }
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                return Err(tr("服务器关闭了终端通道", "Server closed the terminal channel").to_string());
            }
            _ => {}
        }
    }
}

async fn open_pty_shell_on_handle(
    handle: &client::Handle<SshClientHandler>,
    cols: u32,
    rows: u32,
) -> Result<(russh::Channel<client::Msg>, Vec<Vec<u8>>), String> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("{}: {e}", tr("无法打开终端会话", "Failed to open terminal session")))?;

    let mut early_output = Vec::new();
    channel
        .request_pty(true, "xterm-256color", cols.max(20), rows.max(5), 0, 0, &[])
        .await
        .map_err(|e| format!("{}: {e}", tr("无法申请 PTY 终端", "Failed to request PTY")))?;

    if wait_channel_request_reply(&mut channel, &mut early_output).await.is_err() {
        // Retry with basic "xterm" on a fresh channel if xterm-256color was rejected
        let _ = channel.close().await;
        channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("{}: {e}", tr("无法打开终端会话", "Failed to open terminal session")))?;
        early_output.clear();
        channel
            .request_pty(true, "xterm", cols.max(20), rows.max(5), 0, 0, &[])
            .await
            .map_err(|e| format!("{}: {e}", tr("无法申请 PTY 终端", "Failed to request PTY")))?;
        wait_channel_request_reply(&mut channel, &mut early_output).await?;
    }

    channel
        .request_shell(true)
        .await
        .map_err(|e| format!("{}: {e}", tr("无法启动远程 Shell", "Failed to start remote shell")))?;
    wait_channel_request_reply(&mut channel, &mut early_output).await?;

    Ok((channel, early_output))
}

#[tauri::command]
pub async fn start_ssh_shell(
    app: AppHandle,
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    cols: u32,
    rows: u32,
) -> Result<u64, String> {
    let conn = state.get_connection(&server_id).await?;

    // Try multiplexing on the existing SSH session first. If the session dropped,
    // or the server rejects a 2nd session channel / PTY on the SFTP connection,
    // transparently open a dedicated SSH handle for this PTY shell.
    let mut dedicated_handle: Option<client::Handle<SshClientHandler>> = None;
    let existing_handle = conn.current_handle().await;
    let (mut channel, early_output) = match open_pty_shell_on_handle(&existing_handle, cols, rows).await {
        Ok(res) => res,
        Err(_) => {
            let server = {
                let cfg = state.config.lock().map_err(|e| e.to_string())?;
                cfg.servers
                    .iter()
                    .find(|s| s.id == server_id)
                    .cloned()
                    .ok_or_else(|| tr("未找到该服务器配置", "Server configuration not found").to_string())?
            };
            let known_hosts = state
                .storage_path
                .as_deref()
                .ok_or_else(|| {
                    tr("无法定位服务器配置文件", "Server configuration path unavailable").to_string()
                })?
                .with_file_name("ssh_known_hosts");
            let fresh_handle = establish_ssh_handle(&server, known_hosts, None).await?;
            let res = open_pty_shell_on_handle(&fresh_handle, cols, rows).await?;
            dedicated_handle = Some(fresh_handle);
            res
        }
    };

    let shell_id = NEXT_SHELL_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = mpsc::channel::<ShellCmd>(128);
    conn.shells.lock().await.insert(shell_id, tx);

    let sid = server_id.clone();
    let conn_ref = Arc::clone(&conn);
    tokio::spawn(async move {
        // Keep the dedicated SSH handle alive for the lifetime of this shell.
        let _keep_handle = dedicated_handle;
        for chunk in early_output {
            let _ = app.emit(
                "ssh://shell-data",
                SshShellDataEvent {
                    server_id: sid.clone(),
                    shell_id,
                    data: chunk,
                },
            );
        }

        let mut closed_by_client = false;
        let mut exit_reason: Option<String> = None;
        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    match cmd {
                        Some(ShellCmd::Input(bytes)) => {
                            if channel.data(&bytes[..]).await.is_err() {
                                break;
                            }
                        }
                        Some(ShellCmd::Resize { cols, rows }) => {
                            let _ = channel.window_change(cols.max(20), rows.max(5), 0, 0).await;
                        }
                        Some(ShellCmd::Close) | None => {
                            closed_by_client = true;
                            let _ = channel.eof().await;
                            let _ = channel.close().await;
                            break;
                        }
                    }
                }
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let _ = app.emit("ssh://shell-data", SshShellDataEvent {
                                server_id: sid.clone(),
                                shell_id,
                                data: data.to_vec(),
                            });
                        }
                        Some(ChannelMsg::ExtendedData { data, .. }) => {
                            let _ = app.emit("ssh://shell-data", SshShellDataEvent {
                                server_id: sid.clone(),
                                shell_id,
                                data: data.to_vec(),
                            });
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            if exit_status != 0 {
                                exit_reason = Some(format!("exit {exit_status}"));
                            }
                        }
                        Some(ChannelMsg::ExitSignal { signal_name, error_message, .. }) => {
                            exit_reason = Some(if error_message.is_empty() {
                                format!("signal {signal_name:?}")
                            } else {
                                format!("signal {signal_name:?}: {error_message}")
                            });
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }
        conn_ref.shells.lock().await.remove(&shell_id);
        if !closed_by_client {
            let _ = app.emit(
                "ssh://shell-closed",
                SshShellClosedEvent {
                    server_id: sid,
                    shell_id,
                    reason: exit_reason,
                },
            );
        }
    });

    Ok(shell_id)
}

#[tauri::command]
pub async fn write_ssh_shell(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    shell_id: u64,
    data: String,
) -> Result<(), String> {
    let conn = state.get_connection(&server_id).await?;
    let tx = conn.shells.lock().await.get(&shell_id).cloned();
    if let Some(sender) = tx {
        sender
            .send(ShellCmd::Input(data.into_bytes()))
            .await
            .map_err(|_| tr("SSH 终端会话已关闭", "SSH terminal session is closed").to_string())?;
        Ok(())
    } else {
        Err(tr("SSH 终端尚未启动", "SSH terminal is not running").to_string())
    }
}

#[tauri::command]
pub async fn resize_ssh_shell(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    shell_id: u64,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let conn = state.get_connection(&server_id).await?;
    let tx = conn.shells.lock().await.get(&shell_id).cloned();
    if let Some(sender) = tx {
        let _ = sender.send(ShellCmd::Resize { cols, rows }).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn close_ssh_shell(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    shell_id: Option<u64>,
) -> Result<(), String> {
    if let Ok(conn) = state.get_connection(&server_id).await {
        let mut shells = conn.shells.lock().await;
        if let Some(target) = shell_id {
            if let Some(tx) = shells.remove(&target) {
                let _ = tx.send(ShellCmd::Close).await;
            }
        } else {
            let senders: Vec<_> = shells.drain().map(|(_, tx)| tx).collect();
            drop(shells);
            for tx in senders {
                let _ = tx.send(ShellCmd::Close).await;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_list_dir(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    path: String,
) -> Result<SftpDirListing, String> {
    let conn = state.get_connection(&server_id).await?;
    let target = match path.trim() {
        "" | "~" => conn.home_path.clone(),
        p if p.starts_with("~/") => join_remote_path(&conn.home_path, &p[2..]),
        p => p.to_string(),
    };

    let mut sftp = conn.current_sftp().await;
    let mut resolved = sftp
        .canonicalize(&target)
        .await
        .unwrap_or_else(|_| target.clone());

    let read_dir = match sftp.read_dir(&resolved).await {
        Ok(rd) => rd,
        Err(err) if is_sftp_transport_error(&err) => {
            sftp = state.refresh_sftp(&server_id, &conn).await?;
            resolved = sftp
                .canonicalize(&target)
                .await
                .unwrap_or_else(|_| target.clone());
            sftp.read_dir(&resolved)
                .await
                .map_err(|e| format!("{} ({resolved}): {e}", tr("无法读取远程目录", "Failed to read remote directory")))?
        }
        Err(e) => {
            return Err(format!("{} ({resolved}): {e}", tr("无法读取远程目录", "Failed to read remote directory")));
        }
    };

    let mut entries: Vec<SftpEntry> = Vec::new();
    for entry in read_dir {
        let name = entry.file_name();
        let meta = entry.metadata();
        let ftype = entry.file_type();
        let is_symlink = ftype == FileType::Symlink;
        let full_path = join_remote_path(&resolved, &name);

        let is_dir = if ftype == FileType::Dir {
            true
        } else if is_symlink {
            sftp.metadata(&full_path)
                .await
                .map(|m| m.is_dir())
                .unwrap_or(false)
        } else {
            false
        };

        entries.push(SftpEntry {
            name,
            path: full_path,
            is_dir,
            is_symlink,
            size: meta.size.unwrap_or(0),
            permissions: format_unix_permissions(ftype, meta.permissions),
            modified_ms: meta.mtime.map(|t| (t as i64) * 1000),
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(SftpDirListing {
        path: resolved,
        entries,
    })
}

#[tauri::command]
pub async fn sftp_read_file_preview(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    path: String,
    max_bytes: Option<usize>,
) -> Result<SftpFilePreview, String> {
    let conn = state.get_connection(&server_id).await?;
    let limit = max_bytes.unwrap_or(MAX_PREVIEW_BYTES).min(MAX_PREVIEW_BYTES);

    let mut sftp = conn.current_sftp().await;
    let meta = match sftp.metadata(&path).await {
        Ok(m) => m,
        Err(err) if is_sftp_transport_error(&err) => {
            sftp = state.refresh_sftp(&server_id, &conn).await?;
            sftp.metadata(&path)
                .await
                .map_err(|e| format!("{}: {e}", tr("无法获取文件信息", "Failed to read file metadata")))?
        }
        Err(e) => return Err(format!("{}: {e}", tr("无法获取文件信息", "Failed to read file metadata"))),
    };
    let size_bytes = meta.size.unwrap_or(0);

    let mut file = sftp
        .open(&path)
        .await
        .map_err(|e| format!("{}: {e}", tr("无法打开远程文件", "Failed to open remote file")))?;

    let mut buf = Vec::with_capacity(limit.min(size_bytes as usize));
    let mut chunk = [0u8; 16 * 1024];
    while buf.len() < limit {
        let to_read = (limit - buf.len()).min(chunk.len());
        let n = file
            .read(&mut chunk[..to_read])
            .await
            .map_err(|e| format!("{}: {e}", tr("读取文件失败", "Failed to read file")))?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }

    let check_len = buf.len().min(8192);
    let is_binary = buf[..check_len].contains(&0u8);
    let truncated = (size_bytes as usize) > buf.len();

    let content = if is_binary {
        String::new()
    } else {
        String::from_utf8_lossy(&buf).into_owned()
    };

    Ok(SftpFilePreview {
        path,
        content,
        size_bytes,
        truncated,
        is_binary,
    })
}

#[tauri::command]
pub async fn sftp_upload_files(
    app: AppHandle,
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    local_paths: Vec<String>,
    remote_dir: String,
) -> Result<usize, String> {
    let conn = state.get_connection(&server_id).await?;
    let mut uploaded = 0usize;

    for (idx, local_str) in local_paths.iter().enumerate() {
        let local_path = PathBuf::from(local_str);
        if !local_path.is_file() {
            continue;
        }
        let file_name = local_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| tr("无效的本地文件名", "Invalid local file name").to_string())?
            .to_string();
        let remote_path = join_remote_path(&remote_dir, &file_name);
        let transfer_id = format!("up-{}-{idx}", now_epoch_ms());

        let meta = tokio::fs::metadata(&local_path)
            .await
            .map_err(|e| format!("{}: {e}", tr("无法读取本地文件", "Failed to read local file")))?;
        let total_bytes = meta.len();

        let mut local_file = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| format!("{}: {e}", tr("无法打开本地文件", "Failed to open local file")))?;

        let mut sftp = conn.current_sftp().await;
        let create_res = match sftp.create(&remote_path).await {
            Ok(f) => Ok(f),
            Err(err) if is_sftp_transport_error(&err) => {
                sftp = state.refresh_sftp(&server_id, &conn).await?;
                sftp.create(&remote_path).await
            }
            Err(e) => Err(e),
        };
        let mut remote_file = match create_res {
            Ok(f) => f,
            Err(e) => {
                let err_msg = format!("{}: {e}", tr("无法创建远程文件", "Failed to create remote file"));
                let _ = app.emit(
                    "ssh://transfer-progress",
                    SftpTransferProgressEvent {
                        transfer_id,
                        server_id: server_id.clone(),
                        direction: "upload".to_string(),
                        file_name,
                        remote_path,
                        transferred_bytes: 0,
                        total_bytes,
                        done: true,
                        error: Some(err_msg.clone()),
                    },
                );
                return Err(err_msg);
            }
        };

        let _ = app.emit(
            "ssh://transfer-progress",
            SftpTransferProgressEvent {
                transfer_id: transfer_id.clone(),
                server_id: server_id.clone(),
                direction: "upload".to_string(),
                file_name: file_name.clone(),
                remote_path: remote_path.clone(),
                transferred_bytes: 0,
                total_bytes,
                done: false,
                error: None,
            },
        );

        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];
        let mut transferred: u64 = 0;
        let mut last_emit = Instant::now();

        loop {
            let n = local_file
                .read(&mut buf)
                .await
                .map_err(|e| format!("{}: {e}", tr("读取本地文件失败", "Failed to read local file")))?;
            if n == 0 {
                break;
            }
            if let Err(e) = remote_file.write_all(&buf[..n]).await {
                let err_msg = format!("{}: {e}", tr("SFTP 上传写入失败", "SFTP upload write failed"));
                let _ = app.emit(
                    "ssh://transfer-progress",
                    SftpTransferProgressEvent {
                        transfer_id,
                        server_id: server_id.clone(),
                        direction: "upload".to_string(),
                        file_name,
                        remote_path,
                        transferred_bytes: transferred,
                        total_bytes,
                        done: true,
                        error: Some(err_msg.clone()),
                    },
                );
                return Err(err_msg);
            }
            transferred += n as u64;
            if last_emit.elapsed() >= Duration::from_millis(80) {
                last_emit = Instant::now();
                let _ = app.emit(
                    "ssh://transfer-progress",
                    SftpTransferProgressEvent {
                        transfer_id: transfer_id.clone(),
                        server_id: server_id.clone(),
                        direction: "upload".to_string(),
                        file_name: file_name.clone(),
                        remote_path: remote_path.clone(),
                        transferred_bytes: transferred,
                        total_bytes,
                        done: false,
                        error: None,
                    },
                );
            }
        }

        let _ = remote_file.shutdown().await;
        let _ = app.emit(
            "ssh://transfer-progress",
            SftpTransferProgressEvent {
                transfer_id,
                server_id: server_id.clone(),
                direction: "upload".to_string(),
                file_name,
                remote_path,
                transferred_bytes: total_bytes,
                total_bytes,
                done: true,
                error: None,
            },
        );
        uploaded += 1;
    }

    Ok(uploaded)
}

#[tauri::command]
pub async fn sftp_download_file(
    app: AppHandle,
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    remote_path: String,
) -> Result<String, String> {
    let conn = state.get_connection(&server_id).await?;
    let file_name = Path::new(&remote_path)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| tr("无效的远程文件路径", "Invalid remote file path").to_string())?
        .to_string();

    let downloads_dir = expand_tilde("~/Downloads");
    let _ = fs::create_dir_all(&downloads_dir);
    let local_path = next_available_download_path(&downloads_dir, &file_name);

    let mut sftp = conn.current_sftp().await;
    let meta = match sftp.metadata(&remote_path).await {
        Ok(m) => m,
        Err(err) if is_sftp_transport_error(&err) => {
            sftp = state.refresh_sftp(&server_id, &conn).await?;
            sftp.metadata(&remote_path)
                .await
                .map_err(|e| format!("{}: {e}", tr("无法获取远程文件信息", "Failed to read remote file metadata")))?
        }
        Err(e) => return Err(format!("{}: {e}", tr("无法获取远程文件信息", "Failed to read remote file metadata"))),
    };
    let total_bytes = meta.size.unwrap_or(0);

    let mut remote_file = sftp
        .open(&remote_path)
        .await
        .map_err(|e| format!("{}: {e}", tr("无法打开远程文件", "Failed to open remote file")))?;

    let mut local_file = tokio::fs::File::create(&local_path)
        .await
        .map_err(|e| format!("{}: {e}", tr("无法创建本地下载文件", "Failed to create local download file")))?;

    let transfer_id = format!("dl-{}", now_epoch_ms());
    let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];
    let mut transferred: u64 = 0;
    let mut last_emit = Instant::now();

    loop {
        let n = remote_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("{}: {e}", tr("SFTP 下载读取失败", "SFTP download read failed")))?;
        if n == 0 {
            break;
        }
        local_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("{}: {e}", tr("写入本地文件失败", "Failed to write local file")))?;
        transferred += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(80) {
            last_emit = Instant::now();
            let _ = app.emit(
                "ssh://transfer-progress",
                SftpTransferProgressEvent {
                    transfer_id: transfer_id.clone(),
                    server_id: server_id.clone(),
                    direction: "download".to_string(),
                    file_name: file_name.clone(),
                    remote_path: remote_path.clone(),
                    transferred_bytes: transferred,
                    total_bytes,
                    done: false,
                    error: None,
                },
            );
        }
    }

    let _ = local_file.flush().await;
    let _ = app.emit(
        "ssh://transfer-progress",
        SftpTransferProgressEvent {
            transfer_id,
            server_id,
            direction: "download".to_string(),
            file_name,
            remote_path,
            transferred_bytes: transferred,
            total_bytes: total_bytes.max(transferred),
            done: true,
            error: None,
        },
    );

    Ok(local_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn sftp_create_dir(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    path: String,
) -> Result<(), String> {
    let conn = state.get_connection(&server_id).await?;
    let mut sftp = conn.current_sftp().await;
    match sftp.create_dir(&path).await {
        Ok(()) => Ok(()),
        Err(err) if is_sftp_transport_error(&err) => {
            sftp = state.refresh_sftp(&server_id, &conn).await?;
            sftp.create_dir(&path)
                .await
                .map_err(|e| format!("{}: {e}", tr("创建远程目录失败", "Failed to create remote directory")))
        }
        Err(e) => Err(format!("{}: {e}", tr("创建远程目录失败", "Failed to create remote directory"))),
    }
}

#[tauri::command]
pub async fn sftp_delete_entry(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let conn = state.get_connection(&server_id).await?;
    let mut sftp = conn.current_sftp().await;
    if is_dir {
        match sftp.remove_dir(&path).await {
            Ok(()) => Ok(()),
            Err(err) if is_sftp_transport_error(&err) => {
                sftp = state.refresh_sftp(&server_id, &conn).await?;
                sftp.remove_dir(&path).await.map_err(|e| {
                    format!("{}: {e}", tr("删除远程目录失败（目录需为空）", "Failed to remove remote directory (must be empty)"))
                })
            }
            Err(e) => Err(format!("{}: {e}", tr("删除远程目录失败（目录需为空）", "Failed to remove remote directory (must be empty)"))),
        }
    } else {
        match sftp.remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(err) if is_sftp_transport_error(&err) => {
                sftp = state.refresh_sftp(&server_id, &conn).await?;
                sftp.remove_file(&path)
                    .await
                    .map_err(|e| format!("{}: {e}", tr("删除远程文件失败", "Failed to remove remote file")))
            }
            Err(e) => Err(format!("{}: {e}", tr("删除远程文件失败", "Failed to remove remote file"))),
        }
    }
}

#[tauri::command]
pub async fn sftp_rename_entry(
    state: State<'_, Arc<RemoteServersState>>,
    server_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let conn = state.get_connection(&server_id).await?;
    let mut sftp = conn.current_sftp().await;
    match sftp.rename(&old_path, &new_path).await {
        Ok(()) => Ok(()),
        Err(err) if is_sftp_transport_error(&err) => {
            sftp = state.refresh_sftp(&server_id, &conn).await?;
            sftp.rename(&old_path, &new_path)
                .await
                .map_err(|e| format!("{}: {e}", tr("重命名失败", "Rename failed")))
        }
        Err(e) => Err(format!("{}: {e}", tr("重命名失败", "Rename failed"))),
    }
}
