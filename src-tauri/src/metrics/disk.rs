use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation_sys::base::{kCFAllocatorDefault, CFAllocatorRef};
use core_foundation_sys::dictionary::CFMutableDictionaryRef;
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System};

const MAX_RETURNED_DISK_PROCESSES: usize = 20;
const BASELINE_STALE_SECS: f64 = 15.0;
const MIN_DT_SECS: f64 = 0.05;
const CACHE_TTL_SECS: f64 = 0.35;

#[derive(Debug, Clone, Serialize)]
pub struct DiskVolume {
    pub name: String,
    pub mount_point: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub available_bytes: u64,
    pub usage_percent: f32,
    pub is_internal: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskMetrics {
    pub volumes: Vec<DiskVolume>,
    pub read_bytes_per_sec: f64,
    pub write_bytes_per_sec: f64,
    pub total_read_bytes: u64,
    pub total_write_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskProcessItem {
    pub pid: u32,
    pub name: String,
    pub read_bytes_per_sec: f64,
    pub write_bytes_per_sec: f64,
    pub total_read_bytes: u64,
    pub total_write_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskProcessesSnapshot {
    pub timestamp_ms: u64,
    pub warming_up: bool,
    pub active_count: usize,
    pub total_count: usize,
    pub processes: Vec<DiskProcessItem>,
}

#[derive(Debug, Clone)]
struct RawDiskProcess {
    pid: u32,
    name: String,
    total_read_bytes: u64,
    total_write_bytes: u64,
}

type IoObjectT = u32;
type IoIteratorT = u32;
type IoRegistryEntryT = u32;
type KernReturnT = i32;

const K_IO_MAIN_PORT_DEFAULT: u32 = 0;
const KERN_SUCCESS: i32 = 0;

extern "C" {
    fn IOServiceMatching(name: *const libc::c_char) -> CFMutableDictionaryRef;
    fn IOServiceGetMatchingServices(
        main_port: u32,
        matching: CFMutableDictionaryRef,
        existing: *mut IoIteratorT,
    ) -> KernReturnT;
    fn IOIteratorNext(iterator: IoIteratorT) -> IoObjectT;
    fn IORegistryEntryCreateCFProperties(
        entry: IoRegistryEntryT,
        properties: *mut CFMutableDictionaryRef,
        allocator: CFAllocatorRef,
        options: u32,
    ) -> KernReturnT;
    fn IOObjectRelease(object: IoObjectT) -> KernReturnT;
}

fn stat_volume(mount_point: &str, name: &str, is_internal: bool) -> Option<DiskVolume> {
    let cpath = CString::new(mount_point).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    let block_size = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    let total_bytes = (stat.f_blocks as u64).saturating_mul(block_size);
    if total_bytes == 0 {
        return None;
    }
    let available_bytes = (stat.f_bavail as u64).saturating_mul(block_size);
    let used_bytes = total_bytes.saturating_sub(available_bytes);
    let usage_percent = (used_bytes as f64 / total_bytes as f64 * 100.0) as f32;

    Some(DiskVolume {
        name: name.to_string(),
        mount_point: mount_point.to_string(),
        total_bytes,
        used_bytes,
        available_bytes,
        usage_percent,
        is_internal,
    })
}

fn dict_get_u64(dict: &CFDictionary<CFString, CFType>, key: &str) -> u64 {
    let cf_key = CFString::new(key);
    dict.find(&cf_key)
        .and_then(|v| v.downcast::<CFNumber>())
        .and_then(|n| n.to_i64())
        .map(|v| v.max(0) as u64)
        .unwrap_or(0)
}

fn read_io_totals() -> (u64, u64) {
    let mut total_read: u64 = 0;
    let mut total_write: u64 = 0;
    let Ok(class_name) = CString::new("IOBlockStorageDriver") else {
        return (0, 0);
    };

    unsafe {
        let matching = IOServiceMatching(class_name.as_ptr());
        if matching.is_null() {
            return (0, 0);
        }
        let mut iter: IoIteratorT = 0;
        if IOServiceGetMatchingServices(K_IO_MAIN_PORT_DEFAULT, matching, &mut iter) != KERN_SUCCESS
        {
            return (0, 0);
        }
        loop {
            let service = IOIteratorNext(iter);
            if service == 0 {
                break;
            }
            let mut props_ref: CFMutableDictionaryRef = std::ptr::null_mut();
            let kr = IORegistryEntryCreateCFProperties(
                service,
                &mut props_ref,
                kCFAllocatorDefault,
                0,
            );
            IOObjectRelease(service);

            if kr == KERN_SUCCESS && !props_ref.is_null() {
                let dict: CFDictionary<CFString, CFType> =
                    CFDictionary::wrap_under_create_rule(props_ref as _);
                let stats_key = CFString::new("Statistics");
                if let Some(stats_any) = dict.find(&stats_key) {
                    if let Some(untyped) = stats_any.downcast::<CFDictionary>() {
                        let stats_dict: CFDictionary<CFString, CFType> =
                            CFDictionary::wrap_under_get_rule(untyped.as_concrete_TypeRef());
                        total_read =
                            total_read.saturating_add(dict_get_u64(&stats_dict, "Bytes (Read)"));
                        total_write =
                            total_write.saturating_add(dict_get_u64(&stats_dict, "Bytes (Write)"));
                    }
                }
            }
        }
        IOObjectRelease(iter);
    }

    (total_read, total_write)
}

fn apfs_container_id(mount_point: &str) -> Option<String> {
    let cpath = CString::new(mount_point).ok()?;
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(cpath.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let mnt_from = unsafe { CStr::from_ptr(stat.f_mntfromname.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    let dev = mnt_from.strip_prefix("/dev/").unwrap_or(&mnt_from);
    if !dev.starts_with("disk") {
        return None;
    }
    // Extract base container id like "disk3" from "disk3s1s1" or "disk3s3"
    let base: String = dev
        .chars()
        .take_while(|c| c.is_ascii_digit() || matches!(c, 'd' | 'i' | 's' | 'k'))
        .collect();
    // Stop before the slice separator 's' after digits (e.g. disk3s1 -> disk3)
    if let Some(after_disk) = dev.strip_prefix("disk") {
        let digits: String = after_disk.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return Some(format!("disk{digits}"));
        }
    }
    if base.is_empty() { None } else { Some(base) }
}

fn is_internal_system_volume_name(name: &str) -> bool {
    matches!(
        name,
        "Recovery"
            | "Preboot"
            | "VM"
            | "Update"
            | "xarts"
            | "iSCPreboot"
            | "Hardware"
            | "Macintosh HD"
            | "Macintosh HD - Data"
    ) || name.starts_with('.')
        || name.starts_with("com.apple.")
}

pub struct DiskCollector {
    last_read: u64,
    last_write: u64,
    last_ts: Instant,
    tick_count: u64,
    cached_volumes: Vec<DiskVolume>,
}

impl DiskCollector {
    pub fn new() -> Self {
        let (r, w) = read_io_totals();
        Self {
            last_read: r,
            last_write: w,
            last_ts: Instant::now(),
            tick_count: 0,
            cached_volumes: Vec::new(),
        }
    }

    pub fn collect(&mut self) -> DiskMetrics {
        if self.tick_count % 5 == 0 || self.cached_volumes.is_empty() {
            let mut volumes = Vec::new();
            let root_container = apfs_container_id("/");
            if let Some(root) = stat_volume("/", "Macintosh HD", true) {
                volumes.push(root);
            }

            if let Ok(entries) = std::fs::read_dir("/Volumes") {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if let Ok(meta) = std::fs::symlink_metadata(&path) {
                        if meta.file_type().is_symlink() {
                            if let Ok(target) = std::fs::read_link(&path) {
                                if target == Path::new("/") {
                                    continue;
                                }
                            }
                        }
                    }
                    if path.is_dir() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if is_internal_system_volume_name(&name) {
                            continue;
                        }
                        let mount = path.to_string_lossy().into_owned();
                        if let (Some(ref root_c), Some(vol_c)) =
                            (&root_container, apfs_container_id(&mount))
                        {
                            if root_c == &vol_c {
                                continue;
                            }
                        }
                        if let Some(vol) = stat_volume(&mount, &name, false) {
                            volumes.push(vol);
                        }
                    }
                }
            }
            self.cached_volumes = volumes;
        }
        self.tick_count += 1;

        let (cur_read, cur_write) = read_io_totals();
        let now = Instant::now();
        let dt = now.duration_since(self.last_ts).as_secs_f64();
        let (read_bps, write_bps) = if dt > 0.05 {
            let dr = cur_read.saturating_sub(self.last_read) as f64 / dt;
            let dw = cur_write.saturating_sub(self.last_write) as f64 / dt;
            (dr, dw)
        } else {
            (0.0, 0.0)
        };
        self.last_read = cur_read;
        self.last_write = cur_write;
        self.last_ts = now;

        DiskMetrics {
            volumes: self.cached_volumes.clone(),
            read_bytes_per_sec: read_bps,
            write_bytes_per_sec: write_bps,
            total_read_bytes: cur_read,
            total_write_bytes: cur_write,
        }
    }
}

struct DiskProcessState {
    sys: System,
    last_ts: Option<Instant>,
    last_counters: HashMap<u32, (u64, u64)>,
    last_snapshot: Option<DiskProcessesSnapshot>,
}

pub struct DiskProcessMonitor {
    state: Mutex<DiskProcessState>,
}

impl DiskProcessMonitor {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DiskProcessState {
                sys: System::new_with_specifics(RefreshKind::nothing()),
                last_ts: None,
                last_counters: HashMap::new(),
                last_snapshot: None,
            }),
        }
    }

    pub fn sample(&self) -> Result<DiskProcessesSnapshot, String> {
        let mut guard = self.state.lock().map_err(|e| e.to_string())?;
        if let (Some(last_ts), Some(cached)) = (guard.last_ts, guard.last_snapshot.as_ref()) {
            if !cached.warming_up && last_ts.elapsed().as_secs_f64() < CACHE_TTL_SECS {
                return Ok(cached.clone());
            }
        }

        guard.sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_disk_usage(),
        );
        let now = Instant::now();
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let raw_procs: Vec<RawDiskProcess> = guard
            .sys
            .processes()
            .values()
            .map(|p| {
                let du = p.disk_usage();
                RawDiskProcess {
                    pid: p.pid().as_u32(),
                    name: p.name().to_string_lossy().into_owned(),
                    total_read_bytes: du.total_read_bytes,
                    total_write_bytes: du.total_written_bytes,
                }
            })
            .collect();

        let state = &mut *guard;
        let snap = Self::compute_snapshot(
            &mut state.last_ts,
            &mut state.last_counters,
            raw_procs,
            now,
            timestamp_ms,
        );
        state.last_snapshot = Some(snap.clone());
        Ok(snap)
    }

    fn compute_snapshot(
        last_ts: &mut Option<Instant>,
        last_counters: &mut HashMap<u32, (u64, u64)>,
        raw_procs: Vec<RawDiskProcess>,
        now: Instant,
        timestamp_ms: u64,
    ) -> DiskProcessesSnapshot {
        let dt = last_ts.map(|prev| now.duration_since(prev).as_secs_f64());
        let has_valid_baseline = dt.is_some_and(|d| d >= MIN_DT_SECS && d <= BASELINE_STALE_SECS);

        let mut next_counters = HashMap::with_capacity(raw_procs.len());
        let mut items: Vec<DiskProcessItem> = Vec::with_capacity(raw_procs.len());
        let mut active_count = 0usize;

        for proc in raw_procs {
            next_counters.insert(proc.pid, (proc.total_read_bytes, proc.total_write_bytes));

            let (read_bps, write_bps) = if has_valid_baseline {
                let elapsed = dt.unwrap().max(MIN_DT_SECS);
                if let Some(&(prev_r, prev_w)) = last_counters.get(&proc.pid) {
                    let dr = if proc.total_read_bytes >= prev_r {
                        proc.total_read_bytes - prev_r
                    } else {
                        0
                    };
                    let dw = if proc.total_write_bytes >= prev_w {
                        proc.total_write_bytes - prev_w
                    } else {
                        0
                    };
                    (dr as f64 / elapsed, dw as f64 / elapsed)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            };

            if read_bps > 0.0 || write_bps > 0.0 {
                active_count += 1;
            }
            if read_bps > 0.0
                || write_bps > 0.0
                || proc.total_read_bytes > 0
                || proc.total_write_bytes > 0
            {
                items.push(DiskProcessItem {
                    pid: proc.pid,
                    name: proc.name,
                    read_bytes_per_sec: read_bps,
                    write_bytes_per_sec: write_bps,
                    total_read_bytes: proc.total_read_bytes,
                    total_write_bytes: proc.total_write_bytes,
                });
            }
        }

        *last_ts = Some(now);
        *last_counters = next_counters;

        let total_count = items.len();
        items.sort_unstable_by(|a, b| {
            let rate_a = a.read_bytes_per_sec + a.write_bytes_per_sec;
            let rate_b = b.read_bytes_per_sec + b.write_bytes_per_sec;
            rate_b
                .total_cmp(&rate_a)
                .then_with(|| {
                    (b.total_read_bytes + b.total_write_bytes)
                        .cmp(&(a.total_read_bytes + a.total_write_bytes))
                })
                .then_with(|| a.pid.cmp(&b.pid))
        });
        items.truncate(MAX_RETURNED_DISK_PROCESSES);

        DiskProcessesSnapshot {
            timestamp_ms,
            warming_up: !has_valid_baseline,
            active_count,
            total_count,
            processes: items,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn computes_disk_process_deltas_and_ranks_top_consumers() {
        let mut last_ts = None;
        let mut last_counters = HashMap::new();
        let t0 = Instant::now();

        let snap1 = DiskProcessMonitor::compute_snapshot(
            &mut last_ts,
            &mut last_counters,
            vec![
                RawDiskProcess {
                    pid: 10,
                    name: "writer".into(),
                    total_read_bytes: 100,
                    total_write_bytes: 500,
                },
                RawDiskProcess {
                    pid: 20,
                    name: "reader".into(),
                    total_read_bytes: 1000,
                    total_write_bytes: 0,
                },
            ],
            t0,
            1000,
        );
        assert!(snap1.warming_up);
        assert_eq!(snap1.active_count, 0);

        let snap2 = DiskProcessMonitor::compute_snapshot(
            &mut last_ts,
            &mut last_counters,
            vec![
                RawDiskProcess {
                    pid: 10,
                    name: "writer".into(),
                    total_read_bytes: 100,
                    total_write_bytes: 4500,
                },
                RawDiskProcess {
                    pid: 20,
                    name: "reader".into(),
                    total_read_bytes: 3000,
                    total_write_bytes: 0,
                },
            ],
            t0 + Duration::from_secs(2),
            3000,
        );
        assert!(!snap2.warming_up);
        assert_eq!(snap2.active_count, 2);
        assert_eq!(snap2.processes[0].pid, 10);
        assert!((snap2.processes[0].write_bytes_per_sec - 2000.0).abs() < 1e-6);
        assert_eq!(snap2.processes[1].pid, 20);
        assert!((snap2.processes[1].read_bytes_per_sec - 1000.0).abs() < 1e-6);
    }
}
