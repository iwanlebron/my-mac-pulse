use serde::Serialize;
use std::collections::HashMap;
use std::ffi::CStr;
use std::net::Ipv4Addr;
use std::path::Path;
use std::process::Command;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use sysinfo::Networks;

const MAX_RETURNED_PROCESSES: usize = 50;
const BASELINE_STALE_SECS: f64 = 15.0;
const MIN_DT_SECS: f64 = 0.05;
const CACHE_TTL_SECS: f64 = 0.35;
const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

#[cfg(target_os = "macos")]
extern "C" {
    fn proc_pidpath(pid: libc::c_int, buffer: *mut libc::c_void, buffersize: u32) -> libc::c_int;
}

#[derive(Debug, Clone, Serialize)]
pub struct NetworkMetrics {
    pub interface_name: String,
    pub local_ipv4: String,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetworkProcessItem {
    pub pid: u32,
    pub name: String,
    pub app_name: Option<String>,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetworkProcessesSnapshot {
    pub timestamp_ms: u64,
    pub warming_up: bool,
    pub active_count: usize,
    pub total_count: usize,
    pub processes: Vec<NetworkProcessItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RawNettopProcess {
    pid: u32,
    raw_name: String,
    bytes_in: u64,
    bytes_out: u64,
}

fn detect_primary_interface() -> (String, String) {
    let mut best: Option<(String, String)> = None;
    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) != 0 || ifap.is_null() {
            return ("en0".to_string(), "127.0.0.1".to_string());
        }
        let mut cur = ifap;
        while !cur.is_null() {
            let ifa = &*cur;
            if !ifa.ifa_addr.is_null() && (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET {
                let name = CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned();
                let addr_in = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                let ip = Ipv4Addr::from(u32::from_be(addr_in.sin_addr.s_addr));
                if !ip.is_loopback() && !ip.is_link_local() {
                    if name == "en0" {
                        best = Some((name, ip.to_string()));
                        break;
                    } else if best.is_none() || name.starts_with("en") {
                        best = Some((name, ip.to_string()));
                    }
                }
            }
            cur = ifa.ifa_next;
        }
        libc::freeifaddrs(ifap);
    }
    best.unwrap_or_else(|| ("en0".to_string(), "Offline".to_string()))
}

pub struct NetworkCollector {
    networks: Networks,
    last_ts: Instant,
    tick_count: u64,
    cached_iface: (String, String),
}

impl NetworkCollector {
    pub fn new() -> Self {
        let networks = Networks::new_with_refreshed_list();
        let cached_iface = detect_primary_interface();
        Self {
            networks,
            last_ts: Instant::now(),
            tick_count: 0,
            cached_iface,
        }
    }

    pub fn collect(&mut self) -> NetworkMetrics {
        self.networks.refresh(true);
        let now = Instant::now();
        let dt = now.duration_since(self.last_ts).as_secs_f64().max(0.05);
        self.last_ts = now;

        let mut delta_rx: u64 = 0;
        let mut delta_tx: u64 = 0;
        let mut total_rx: u64 = 0;
        let mut total_tx: u64 = 0;

        for (name, data) in &self.networks {
            if name.starts_with("lo") {
                continue;
            }
            delta_rx = delta_rx.saturating_add(data.received());
            delta_tx = delta_tx.saturating_add(data.transmitted());
            total_rx = total_rx.saturating_add(data.total_received());
            total_tx = total_tx.saturating_add(data.total_transmitted());
        }

        if self.tick_count % 5 == 0 {
            self.cached_iface = detect_primary_interface();
        }
        self.tick_count += 1;

        NetworkMetrics {
            interface_name: self.cached_iface.0.clone(),
            local_ipv4: self.cached_iface.1.clone(),
            rx_bytes_per_sec: delta_rx as f64 / dt,
            tx_bytes_per_sec: delta_tx as f64 / dt,
            total_rx_bytes: total_rx,
            total_tx_bytes: total_tx,
        }
    }
}

fn parse_nettop_csv(raw: &str) -> Vec<RawNettopProcess> {
    let mut by_pid: HashMap<u32, RawNettopProcess> = HashMap::new();

    for line in raw.lines() {
        let trimmed = line.trim().trim_end_matches(',');
        if trimmed.is_empty() {
            continue;
        }
        // Format: `<process_name>.<pid>,<bytes_in>,<bytes_out>`
        let mut parts = trimmed.rsplitn(3, ',');
        let Some(out_str) = parts.next() else {
            continue;
        };
        let Some(in_str) = parts.next() else {
            continue;
        };
        let Some(proc_col) = parts.next() else {
            continue;
        };

        let Ok(bytes_in) = in_str.trim().parse::<u64>() else {
            continue;
        };
        let Ok(bytes_out) = out_str.trim().parse::<u64>() else {
            continue;
        };

        let Some((name_part, pid_part)) = proc_col.trim().rsplit_once('.') else {
            continue;
        };
        let Ok(pid) = pid_part.parse::<u32>() else {
            continue;
        };
        let raw_name = name_part.trim();
        if raw_name.is_empty() {
            continue;
        }

        by_pid
            .entry(pid)
            .and_modify(|entry| {
                entry.bytes_in = entry.bytes_in.saturating_add(bytes_in);
                entry.bytes_out = entry.bytes_out.saturating_add(bytes_out);
            })
            .or_insert_with(|| RawNettopProcess {
                pid,
                raw_name: raw_name.to_string(),
                bytes_in,
                bytes_out,
            });
    }

    by_pid.into_values().collect()
}

fn extract_names_from_exec_path(exec_path: &str, fallback: &str) -> (String, Option<String>) {
    let path = Path::new(exec_path);
    let binary_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_string();

    // Find the outermost `.app` bundle name (e.g. `Google Chrome` for nested Helper apps).
    let app_name = path.components().find_map(|comp| {
        let s = comp.as_os_str().to_str()?;
        let stripped = s.strip_suffix(".app")?.trim();
        if stripped.is_empty() {
            None
        } else {
            Some(stripped.to_string())
        }
    });

    let app_name = app_name.filter(|app| !app.eq_ignore_ascii_case(&binary_name));
    (binary_name, app_name)
}

#[cfg(target_os = "macos")]
fn resolve_process_names(pid: u32, fallback: &str) -> (String, Option<String>) {
    if pid == 0 {
        return (fallback.to_string(), None);
    }
    let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
    let ret = unsafe {
        proc_pidpath(
            pid as libc::c_int,
            buf.as_mut_ptr() as *mut libc::c_void,
            buf.len() as u32,
        )
    };
    if ret <= 0 {
        return (fallback.to_string(), None);
    }
    let len = (ret as usize).min(buf.len());
    if let Ok(exec_path) = std::str::from_utf8(&buf[..len]) {
        let exec_path = exec_path.trim_end_matches('\0');
        if !exec_path.is_empty() {
            return extract_names_from_exec_path(exec_path, fallback);
        }
    }
    (fallback.to_string(), None)
}

#[cfg(not(target_os = "macos"))]
fn resolve_process_names(_pid: u32, fallback: &str) -> (String, Option<String>) {
    (fallback.to_string(), None)
}

fn fetch_nettop_snapshot() -> Result<Vec<RawNettopProcess>, String> {
    let output = Command::new("/usr/bin/nettop")
        .args(["-P", "-x", "-L", "1", "-J", "bytes_in,bytes_out", "-n"])
        .output()
        .map_err(|e| format!("Failed to execute nettop: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("nettop exited with {}: {}", output.status, stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_nettop_csv(&stdout))
}

struct ProcessCounterState {
    last_ts: Option<Instant>,
    last_counters: HashMap<u32, (u64, u64)>,
    last_snapshot: Option<NetworkProcessesSnapshot>,
}

pub struct NetworkProcessMonitor {
    state: Mutex<ProcessCounterState>,
}

impl NetworkProcessMonitor {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(ProcessCounterState {
                last_ts: None,
                last_counters: HashMap::new(),
                last_snapshot: None,
            }),
        }
    }

    pub fn sample(&self) -> Result<NetworkProcessesSnapshot, String> {
        {
            let guard = self.state.lock().map_err(|e| e.to_string())?;
            if let (Some(last_ts), Some(cached)) = (guard.last_ts, guard.last_snapshot.as_ref()) {
                if !cached.warming_up && last_ts.elapsed().as_secs_f64() < CACHE_TTL_SECS {
                    return Ok(cached.clone());
                }
            }
        }

        let raw_procs = fetch_nettop_snapshot()?;
        let now = Instant::now();
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let mut guard = self.state.lock().map_err(|e| e.to_string())?;
        let snap = Self::compute_snapshot(&mut guard, raw_procs, now, timestamp_ms);
        guard.last_snapshot = Some(snap.clone());
        Ok(snap)
    }

    fn compute_snapshot(
        state: &mut ProcessCounterState,
        raw_procs: Vec<RawNettopProcess>,
        now: Instant,
        timestamp_ms: u64,
    ) -> NetworkProcessesSnapshot {
        let dt = state
            .last_ts
            .map(|prev| now.duration_since(prev).as_secs_f64());
        let has_valid_baseline = dt.is_some_and(|d| d >= MIN_DT_SECS && d <= BASELINE_STALE_SECS);

        let mut next_counters = HashMap::with_capacity(raw_procs.len());
        let mut items: Vec<(RawNettopProcess, f64, f64)> = Vec::with_capacity(raw_procs.len());
        let mut active_count = 0usize;

        for proc in raw_procs {
            next_counters.insert(proc.pid, (proc.bytes_in, proc.bytes_out));

            let (rx_bps, tx_bps) = if has_valid_baseline {
                let elapsed = dt.unwrap().max(MIN_DT_SECS);
                if let Some(&(prev_in, prev_out)) = state.last_counters.get(&proc.pid) {
                    let delta_in = if proc.bytes_in >= prev_in {
                        proc.bytes_in - prev_in
                    } else {
                        0
                    };
                    let delta_out = if proc.bytes_out >= prev_out {
                        proc.bytes_out - prev_out
                    } else {
                        0
                    };
                    (delta_in as f64 / elapsed, delta_out as f64 / elapsed)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            };

            if rx_bps > 0.0 || tx_bps > 0.0 {
                active_count += 1;
            }
            if rx_bps > 0.0 || tx_bps > 0.0 || proc.bytes_in > 0 || proc.bytes_out > 0 {
                items.push((proc, rx_bps, tx_bps));
            }
        }

        state.last_ts = Some(now);
        state.last_counters = next_counters;

        let total_count = items.len();
        items.sort_unstable_by(|a, b| {
            let rate_a = a.1 + a.2;
            let rate_b = b.1 + b.2;
            rate_b
                .total_cmp(&rate_a)
                .then_with(|| (b.0.bytes_in + b.0.bytes_out).cmp(&(a.0.bytes_in + a.0.bytes_out)))
                .then_with(|| a.0.pid.cmp(&b.0.pid))
        });
        items.truncate(MAX_RETURNED_PROCESSES);

        let processes = items
            .into_iter()
            .map(|(proc, rx_bytes_per_sec, tx_bytes_per_sec)| {
                let (name, app_name) = resolve_process_names(proc.pid, &proc.raw_name);
                NetworkProcessItem {
                    pid: proc.pid,
                    name,
                    app_name,
                    rx_bytes_per_sec,
                    tx_bytes_per_sec,
                    total_rx_bytes: proc.bytes_in,
                    total_tx_bytes: proc.bytes_out,
                }
            })
            .collect();

        NetworkProcessesSnapshot {
            timestamp_ms,
            warming_up: !has_valid_baseline,
            active_count,
            total_count,
            processes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn parses_nettop_csv_including_dots_and_commas_in_names() {
        let csv = "\
,bytes_in,bytes_out,
kernel_task.0,4445904,1782156,
Google Chrome H.42374,351580543,1086483,
com.apple.WebKit.9012,1200,3400,
weird,name.777,500,600,
launchd.1,0,0,
";
        let mut parsed = parse_nettop_csv(csv);
        parsed.sort_by_key(|p| p.pid);
        assert_eq!(parsed.len(), 5);
        assert_eq!(parsed[0].pid, 0);
        assert_eq!(parsed[0].raw_name, "kernel_task");
        assert_eq!(parsed[0].bytes_in, 4_445_904);
        assert_eq!(parsed[0].bytes_out, 1_782_156);

        let weird = parsed.iter().find(|p| p.pid == 777).unwrap();
        assert_eq!(weird.raw_name, "weird,name");
        assert_eq!(weird.bytes_in, 500);
        assert_eq!(weird.bytes_out, 600);

        let webkit = parsed.iter().find(|p| p.pid == 9012).unwrap();
        assert_eq!(webkit.raw_name, "com.apple.WebKit");
    }

    #[test]
    fn extracts_binary_and_outermost_app_name() {
        let (name, app) = extract_names_from_exec_path(
            "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/131/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)",
            "Google Chrome H",
        );
        assert_eq!(name, "Google Chrome Helper (Renderer)");
        assert_eq!(app.as_deref(), Some("Google Chrome"));

        let (name, app) =
            extract_names_from_exec_path("/Applications/WeChat.app/Contents/MacOS/WeChat", "WeChat");
        assert_eq!(name, "WeChat");
        assert_eq!(app, None);

        let (name, app) =
            extract_names_from_exec_path("/opt/homebrew/bin/verge-mihomo", "verge-mihomo");
        assert_eq!(name, "verge-mihomo");
        assert_eq!(app, None);
    }

    #[test]
    fn computes_rate_deltas_and_handles_warmup_and_stale_baseline() {
        let mut state = ProcessCounterState {
            last_ts: None,
            last_counters: HashMap::new(),
            last_snapshot: None,
        };
        let t0 = Instant::now();
        let snap1 = NetworkProcessMonitor::compute_snapshot(
            &mut state,
            vec![
                RawNettopProcess {
                    pid: 100,
                    raw_name: "curl".into(),
                    bytes_in: 1000,
                    bytes_out: 200,
                },
                RawNettopProcess {
                    pid: 200,
                    raw_name: "idle".into(),
                    bytes_in: 0,
                    bytes_out: 0,
                },
            ],
            t0,
            1000,
        );
        assert!(snap1.warming_up);
        assert_eq!(snap1.active_count, 0);
        assert_eq!(snap1.processes.len(), 1);

        let snap2 = NetworkProcessMonitor::compute_snapshot(
            &mut state,
            vec![
                RawNettopProcess {
                    pid: 100,
                    raw_name: "curl".into(),
                    bytes_in: 3000,
                    bytes_out: 700,
                },
                RawNettopProcess {
                    pid: 200,
                    raw_name: "idle".into(),
                    bytes_in: 0,
                    bytes_out: 0,
                },
            ],
            t0 + Duration::from_secs(2),
            3000,
        );
        assert!(!snap2.warming_up);
        assert_eq!(snap2.active_count, 1);
        assert_eq!(snap2.processes.len(), 1);
        assert!((snap2.processes[0].rx_bytes_per_sec - 1000.0).abs() < 1e-6);
        assert!((snap2.processes[0].tx_bytes_per_sec - 250.0).abs() < 1e-6);

        // Stale baseline resets to warming_up instead of reporting stale averaged rates.
        let snap3 = NetworkProcessMonitor::compute_snapshot(
            &mut state,
            vec![RawNettopProcess {
                pid: 100,
                raw_name: "curl".into(),
                bytes_in: 9000,
                bytes_out: 1000,
            }],
            t0 + Duration::from_secs(30),
            31000,
        );
        assert!(snap3.warming_up);
        assert_eq!(snap3.active_count, 0);
    }
}
