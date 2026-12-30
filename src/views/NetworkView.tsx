import { useI18n } from "../i18n";
import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Gauge,
  History,
  Pause,
  Play,
  Square,
  Wifi,
} from "lucide-react";
import {
  Locale,
  NetworkProcessesSnapshot,
  SpeedTestProgress,
  SpeedTestResult,
  SystemSnapshot,
} from "../types";
import { AreaSparkline } from "../components/AreaSparkline";
import { SpeedGauge } from "../components/SpeedGauge";
import { formatBytes, formatSpeed } from "../utils/format";

type ProcessSortKey = "rate" | "rx" | "tx" | "total";
type NetworkTab = "processes" | "speedtest";

function formatHistoryTime(timestampMs: number, locale: Locale): string {
  const date = new Date(timestampMs);
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (isToday) {
    return date.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface NetworkViewProps {
  history: SystemSnapshot[];
}

export const NetworkView: React.FC<NetworkViewProps> = ({ history }) => {
  const { t, locale } = useI18n();
  const latest = history[history.length - 1];
  const [progress, setProgress] = useState<SpeedTestProgress | null>(null);
  const running = progress?.phase === "running";
  const result = progress?.phase === "done" ? progress.result : null;
  const rates = running ? progress : result;
  const [testHistory, setTestHistory] = useState<SpeedTestResult[]>([]);

  const [activeTab, setActiveTab] = useState<NetworkTab>("processes");
  const [procSnapshot, setProcSnapshot] = useState<NetworkProcessesSnapshot | null>(null);
  const [procError, setProcError] = useState<string | null>(null);
  const [activeOnly, setActiveOnly] = useState(true);
  const [paused, setPaused] = useState(false);
  const [sortBy, setSortBy] = useState<ProcessSortKey>("rate");

  const loadHistory = async () => {
    try {
      const list = await invoke<SpeedTestResult[]>("get_speed_test_history");
      setTestHistory(list);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadHistory();
    const unlistenPromise = listen<SpeedTestProgress>("speedtest://progress", (event) => {
      const p = event.payload;
      setProgress(p);
      if (p.phase === "done") loadHistory();
    });
    return () => {
      unlistenPromise.then((u) => u());
    };
  }, []);

  useEffect(() => {
    if (paused || activeTab !== "processes") return;

    let cancelled = false;
    let timerId: number | undefined;

    const poll = async () => {
      try {
        const snap = await invoke<NetworkProcessesSnapshot>("get_network_processes");
        if (cancelled) return;
        setProcSnapshot(snap);
        setProcError(null);
        const delayMs = snap.warming_up ? 650 : 1500;
        timerId = window.setTimeout(poll, delayMs);
      } catch (err) {
        if (cancelled) return;
        setProcError(String(err));
        timerId = window.setTimeout(poll, 3000);
      }
    };

    poll();

    return () => {
      cancelled = true;
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    };
  }, [paused, activeTab]);

  const visibleProcesses = useMemo(() => {
    const raw = procSnapshot?.processes ?? [];
    const filtered = activeOnly
      ? raw.filter((p) => p.rx_bytes_per_sec > 0 || p.tx_bytes_per_sec > 0)
      : raw;

    return [...filtered].sort((a, b) => {
      switch (sortBy) {
        case "rx":
          return (
            b.rx_bytes_per_sec - a.rx_bytes_per_sec ||
            b.tx_bytes_per_sec - a.tx_bytes_per_sec ||
            b.total_rx_bytes - a.total_rx_bytes
          );
        case "tx":
          return (
            b.tx_bytes_per_sec - a.tx_bytes_per_sec ||
            b.rx_bytes_per_sec - a.rx_bytes_per_sec ||
            b.total_tx_bytes - a.total_tx_bytes
          );
        case "total":
          return (
            b.total_rx_bytes +
              b.total_tx_bytes -
              (a.total_rx_bytes + a.total_tx_bytes) ||
            b.rx_bytes_per_sec +
              b.tx_bytes_per_sec -
              (a.rx_bytes_per_sec + a.tx_bytes_per_sec)
          );
        case "rate":
        default:
          return (
            b.rx_bytes_per_sec +
              b.tx_bytes_per_sec -
              (a.rx_bytes_per_sec + a.tx_bytes_per_sec) ||
            b.total_rx_bytes +
              b.total_tx_bytes -
              (a.total_rx_bytes + a.total_tx_bytes)
          );
      }
    });
  }, [procSnapshot, activeOnly, sortBy]);

  const maxVisibleRate = useMemo(() => {
    let maxVal = 0;
    for (const p of visibleProcesses) {
      const rate = p.rx_bytes_per_sec + p.tx_bytes_per_sec;
      if (rate > maxVal) maxVal = rate;
    }
    return maxVal;
  }, [visibleProcesses]);

  const handleStart = async () => {
    setProgress({ phase: "running", download_mbps: null, upload_mbps: null });
    try {
      await invoke("start_speed_test");
    } catch (err) {
      setProgress({ phase: "error", error: String(err) });
    }
  };

  const handleStop = async () => {
    await invoke("cancel_speed_test");
  };

  const rxSeries = history.map((s) => s.network.rx_bytes_per_sec / 1024);
  const txSeries = history.map((s) => s.network.tx_bytes_per_sec / 1024);

  return (
    <div className="space-y-4 pb-6">
      {/* Live traffic card */}
      <div className="mac-card p-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2.5">
            <div
              className="p-1.5 rounded-lg"
              style={{ background: "var(--mac-accent-soft)", color: "var(--mac-accent)" }}
            >
              <Wifi className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-[13px] font-semibold text-[var(--mac-text)]">{t("实时网络吞吐")}</h2>
              <p className="text-[11px] text-[var(--mac-text-secondary)] tabular-nums">
                {t("接口")} {latest?.network.interface_name ?? "en0"} · IPv4 {latest?.network.local_ipv4 ?? "-"}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-5 text-xs tabular-nums">
            <div className="flex items-center gap-1.5">
              <ArrowDown className="w-3.5 h-3.5" style={{ color: "var(--mac-green)" }} />
              <span className="text-[var(--mac-text-secondary)]">{t("下行")}</span>
              <span className="font-semibold text-sm" style={{ color: "var(--mac-green)" }}>
                {formatSpeed(latest?.network.rx_bytes_per_sec ?? 0)}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <ArrowUp className="w-3.5 h-3.5" style={{ color: "var(--mac-purple)" }} />
              <span className="text-[var(--mac-text-secondary)]">{t("上行")}</span>
              <span className="font-semibold text-sm" style={{ color: "var(--mac-purple)" }}>
                {formatSpeed(latest?.network.tx_bytes_per_sec ?? 0)}
              </span>
            </div>
            <div className="text-[11px] text-[var(--mac-text-tertiary)] border-l border-[var(--mac-divider)] pl-4">
              {t("累计 ↓")} {formatBytes(latest?.network.total_rx_bytes ?? 0)} · ↑{" "}
              {formatBytes(latest?.network.total_tx_bytes ?? 0)}
            </div>
          </div>
        </div>
        <AreaSparkline
          series={[
            { data: rxSeries, color: "var(--mac-green-bar)", fillOpacity: 0.25 },
            { data: txSeries, color: "var(--mac-purple-bar)", fillOpacity: 0.22 },
          ]}
          height={82}
        />
      </div>

      {/* Sub tabs */}
      <div className="flex items-center justify-between">
        <div className="mac-segmented">
          <button
            type="button"
            onClick={() => setActiveTab("processes")}
            className={`mac-segment-btn inline-flex items-center gap-1.5 ${
              activeTab === "processes" ? "mac-segment-btn-active" : ""
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>{t("进程带宽")}</span>
            {procSnapshot && !procSnapshot.warming_up && (
              <span className="text-[10px] opacity-70 tabular-nums">
                ({procSnapshot.active_count})
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("speedtest")}
            className={`mac-segment-btn inline-flex items-center gap-1.5 ${
              activeTab === "speedtest" ? "mac-segment-btn-active" : ""
            }`}
          >
            <Gauge className="w-3.5 h-3.5" />
            <span>{t("网络测速")}</span>
            {running && (
              <span
                className="w-1.5 h-1.5 rounded-full animate-pulse"
                style={{ background: "var(--mac-green-bar)" }}
              />
            )}
          </button>
        </div>
      </div>

      {/* Per-process bandwidth card */}
      {activeTab === "processes" && (
      <div className="mac-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2.5">
            <div
              className="p-1.5 rounded-lg"
              style={{ background: "var(--mac-green-soft)", color: "var(--mac-green)" }}
            >
              <Activity className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--mac-text)]">
                  {t("进程带宽占用")}
                </h3>
                {procSnapshot && !procSnapshot.warming_up && (
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-md font-medium tabular-nums"
                    style={{ background: "var(--mac-accent-soft)", color: "var(--mac-accent)" }}
                  >
                    {procSnapshot.active_count} {t("个活跃进程")}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[var(--mac-text-secondary)] tabular-nums">
                {paused
                  ? t("已暂停刷新")
                  : !procSnapshot || procSnapshot.warming_up
                    ? t("正在采样实时速率…")
                    : `${procSnapshot.total_count} ${t("条流量记录")}`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="mac-segmented">
              <button
                type="button"
                onClick={() => setActiveOnly(true)}
                className={`mac-segment-btn !py-1 !px-2.5 !text-[11px] ${
                  activeOnly ? "mac-segment-btn-active" : ""
                }`}
              >
                {t("仅看活跃")}
              </button>
              <button
                type="button"
                onClick={() => setActiveOnly(false)}
                className={`mac-segment-btn !py-1 !px-2.5 !text-[11px] ${
                  !activeOnly ? "mac-segment-btn-active" : ""
                }`}
              >
                {t("全部进程")}
              </button>
            </div>
            <button
              type="button"
              onClick={() => setPaused((v) => !v)}
              className="mac-btn-secondary !py-1 !px-2.5 !text-[11px]"
              title={paused ? t("继续") : t("暂停")}
            >
              {paused ? (
                <>
                  <Play className="w-3 h-3 fill-current" />
                  {t("继续")}
                </>
              ) : (
                <>
                  <Pause className="w-3 h-3" />
                  {t("暂停")}
                </>
              )}
            </button>
          </div>
        </div>

        {procError && (
          <div className="mb-3 mac-banner mac-banner-error">
            {t("获取进程带宽列表失败:")} {procError}
          </div>
        )}

        {visibleProcesses.length === 0 ? (
          <div className="mac-subcard py-7 px-4 text-center">
            <p className="text-xs text-[var(--mac-text-tertiary)]">
              {!procSnapshot || procSnapshot.warming_up
                ? t("正在采样实时速率…")
                : activeOnly
                  ? t("当前暂无正在占用带宽的进程")
                  : t("暂无进程网络流量记录")}
            </p>
            {activeOnly && procSnapshot && !procSnapshot.warming_up && procSnapshot.total_count > 0 && (
              <button
                type="button"
                onClick={() => setActiveOnly(false)}
                className="mt-2.5 mac-btn-secondary !text-[11px] !py-1 !px-2.5"
              >
                {t("查看全部累计进程")} ({procSnapshot.total_count})
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-y-auto max-h-[420px] pr-1">
            <div className="grid grid-cols-[minmax(0,1fr)_96px_96px_150px] gap-2 px-2.5 pb-1.5 text-[10px] font-medium text-[var(--mac-text-tertiary)] border-b border-[var(--mac-divider)] sticky top-0 bg-[var(--mac-card)] z-10">
              <button
                type="button"
                onClick={() => setSortBy("rate")}
                className={`text-left flex items-center gap-1 cursor-pointer hover:text-[var(--mac-text)] transition-colors ${
                  sortBy === "rate" ? "text-[var(--mac-text)]" : ""
                }`}
              >
                <span>{t("进程")}</span>
                {sortBy === "rate" && (
                  <span className="text-[9px] text-[var(--mac-accent)]">({t("总速率")} ↓)</span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setSortBy("rx")}
                className={`text-right flex items-center justify-end gap-0.5 cursor-pointer hover:text-[var(--mac-text)] transition-colors ${
                  sortBy === "rx" ? "text-[var(--mac-green)]" : ""
                }`}
              >
                <span>{t("下行速率")}</span>
                {sortBy === "rx" && <span>↓</span>}
              </button>
              <button
                type="button"
                onClick={() => setSortBy("tx")}
                className={`text-right flex items-center justify-end gap-0.5 cursor-pointer hover:text-[var(--mac-text)] transition-colors ${
                  sortBy === "tx" ? "text-[var(--mac-purple)]" : ""
                }`}
              >
                <span>{t("上行速率")}</span>
                {sortBy === "tx" && <span>↓</span>}
              </button>
              <button
                type="button"
                onClick={() => setSortBy("total")}
                className={`text-right flex items-center justify-end gap-0.5 cursor-pointer hover:text-[var(--mac-text)] transition-colors ${
                  sortBy === "total" ? "text-[var(--mac-accent)]" : ""
                }`}
              >
                <span>{t("累计流量")}</span>
                {sortBy === "total" && <span>↓</span>}
              </button>
            </div>

            <div className="divide-y divide-[var(--mac-divider)]">
              {visibleProcesses.map((proc) => {
                const totalRate = proc.rx_bytes_per_sec + proc.tx_bytes_per_sec;
                const rxPct = maxVisibleRate > 0 ? (proc.rx_bytes_per_sec / maxVisibleRate) * 100 : 0;
                const txPct = maxVisibleRate > 0 ? (proc.tx_bytes_per_sec / maxVisibleRate) * 100 : 0;

                return (
                  <div
                    key={proc.pid}
                    className="grid grid-cols-[minmax(0,1fr)_96px_96px_150px] gap-2 items-center px-2.5 py-2 text-xs hover:bg-[var(--mac-hover)] rounded-md transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="font-medium text-[var(--mac-text)] truncate"
                          title={`${proc.name} (PID ${proc.pid})`}
                        >
                          {proc.name}
                        </span>
                        {proc.app_name && (
                          <span className="shrink-0 text-[10px] px-1.5 py-0.25 rounded bg-[var(--mac-grouped)] text-[var(--mac-text-secondary)] truncate max-w-[120px]">
                            {proc.app_name}
                          </span>
                        )}
                        <span className="shrink-0 text-[10px] text-[var(--mac-text-tertiary)] tabular-nums">
                          #{proc.pid}
                        </span>
                      </div>
                      {totalRate > 0 && (
                        <div
                          className="mt-1 h-1 w-full rounded-full overflow-hidden flex"
                          style={{ background: "var(--mac-track)" }}
                        >
                          {rxPct > 0 && (
                            <div
                              className="h-full transition-all duration-300"
                              style={{
                                width: `${Math.min(100, rxPct)}%`,
                                background: "var(--mac-green-bar)",
                              }}
                            />
                          )}
                          {txPct > 0 && (
                            <div
                              className="h-full transition-all duration-300"
                              style={{
                                width: `${Math.min(100 - Math.min(100, rxPct), txPct)}%`,
                                background: "var(--mac-purple-bar)",
                              }}
                            />
                          )}
                        </div>
                      )}
                    </div>

                    <div
                      className="text-right tabular-nums font-medium whitespace-nowrap"
                      style={{
                        color:
                          proc.rx_bytes_per_sec > 0
                            ? "var(--mac-green)"
                            : "var(--mac-text-tertiary)",
                      }}
                    >
                      {formatSpeed(proc.rx_bytes_per_sec)}
                    </div>

                    <div
                      className="text-right tabular-nums font-medium whitespace-nowrap"
                      style={{
                        color:
                          proc.tx_bytes_per_sec > 0
                            ? "var(--mac-purple)"
                            : "var(--mac-text-tertiary)",
                      }}
                    >
                      {formatSpeed(proc.tx_bytes_per_sec)}
                    </div>

                    <div className="text-right text-[11px] text-[var(--mac-text-secondary)] tabular-nums whitespace-nowrap">
                      ↓ {formatBytes(proc.total_rx_bytes)} · ↑ {formatBytes(proc.total_tx_bytes)}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      )}

      {/* Speed test */}
      {activeTab === "speedtest" && (
      <div className="grid grid-cols-12 gap-4">
        <div className="col-span-7 mac-card p-4">
          <div className="flex items-center gap-2 mb-4">
            <Gauge className="w-4 h-4" style={{ color: "var(--mac-accent)" }} />
            <h3 className="text-[13px] font-semibold text-[var(--mac-text)]">{t("网络测速")}</h3>
          </div>

          <div className="flex flex-col items-center py-2">
            <SpeedGauge mbps={rates?.download_mbps ?? null} phase={progress?.phase ?? "idle"} />

            {progress?.phase === "error" && (
              <div className="mt-2 mac-banner mac-banner-error">
                {progress.error}
              </div>
            )}

            <div className="mt-4">
              {!running ? (
                <button onClick={handleStart} className="mac-btn-primary px-5 py-2">
                  <Play className="w-3.5 h-3.5 fill-current" />
                  {t("开始测速")}
                </button>
              ) : (
                <button
                  onClick={handleStop}
                  className="mac-btn-destructive-soft px-5 py-2"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  {t("停止测速")}
                </button>
              )}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-4 gap-2 pt-3 border-t border-[var(--mac-divider)] text-center">
            <div className="mac-subcard p-2">
              <div className="text-[10px] text-[var(--mac-text-secondary)]">{t("下载带宽")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums" style={{ color: "var(--mac-green)" }}>
                {rates?.download_mbps != null ? `${rates.download_mbps.toFixed(1)} Mbps` : "-"}
              </div>
            </div>
            <div className="mac-subcard p-2">
              <div className="text-[10px] text-[var(--mac-text-secondary)]">{t("上传带宽")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums" style={{ color: "var(--mac-purple)" }}>
                {rates?.upload_mbps != null ? `${rates.upload_mbps.toFixed(1)} Mbps` : "-"}
              </div>
            </div>
            <div className="mac-subcard p-2">
              <div className="text-[10px] text-[var(--mac-text-secondary)]">{t("空闲延迟")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums" style={{ color: "var(--mac-accent)" }}>
                {result?.ping_ms != null ? `${result.ping_ms.toFixed(0)} ms` : "-"}
              </div>
            </div>
            <div className="mac-subcard p-2">
              <div className="text-[10px] text-[var(--mac-text-secondary)]" title={t("响应度")}>
                {t("响应度 (RPM)")}
              </div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--mac-text)]">
                {result?.responsiveness_rpm != null ? Math.round(result.responsiveness_rpm) : "-"}
              </div>
            </div>
          </div>
        </div>

        {/* History card */}
        <div className="col-span-5 mac-card p-4 flex flex-col">
          <div className="flex items-center gap-2 mb-3">
            <History className="w-4 h-4 text-[var(--mac-text-secondary)]" />
            <h3 className="text-[13px] font-semibold text-[var(--mac-text)]">{t("测速历史记录")}</h3>
          </div>
          {testHistory.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[var(--mac-text-tertiary)]">
              {t("暂无测速记录，点击左侧「开始测速」")}
            </div>
          ) : (
            <div className="space-y-2.5 overflow-y-auto max-h-[360px] pr-1">
              {testHistory.map((item) => (
                <div key={item.id} className="mac-subcard px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <div className="flex items-center gap-1.5 text-[11px] tabular-nums">
                      <span className="font-medium text-[var(--mac-text-secondary)]">
                        {formatHistoryTime(item.timestamp_ms, locale)}
                      </span>
                      {item.interface_name && (
                        <span className="text-[10px] text-[var(--mac-text-tertiary)]">
                          · {item.interface_name}
                        </span>
                      )}
                    </div>
                    {item.responsiveness_rpm != null && (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-md font-medium tabular-nums"
                        style={{ background: "var(--mac-accent-soft)", color: "var(--mac-accent)" }}
                        title={t("响应度")}
                      >
                        RPM {Math.round(item.responsiveness_rpm)}
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-[1fr_1fr_auto] gap-2 pt-2 border-t border-[var(--mac-divider)] tabular-nums">
                    <div>
                      <div className="flex items-center gap-0.5 text-[10px] text-[var(--mac-text-tertiary)] mb-0.5">
                        <ArrowDown className="w-2.5 h-2.5" style={{ color: "var(--mac-green)" }} />
                        <span>{t("下行")}</span>
                      </div>
                      <div
                        className="text-[13px] font-semibold leading-tight whitespace-nowrap"
                        style={{ color: "var(--mac-green)" }}
                      >
                        {item.download_mbps.toFixed(1)}
                        <span className="text-[10px] font-normal opacity-75 ml-0.5">Mbps</span>
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-0.5 text-[10px] text-[var(--mac-text-tertiary)] mb-0.5">
                        <ArrowUp className="w-2.5 h-2.5" style={{ color: "var(--mac-purple)" }} />
                        <span>{t("上行")}</span>
                      </div>
                      <div
                        className="text-[13px] font-semibold leading-tight whitespace-nowrap"
                        style={{ color: "var(--mac-purple)" }}
                      >
                        {item.upload_mbps.toFixed(1)}
                        <span className="text-[10px] font-normal opacity-75 ml-0.5">Mbps</span>
                      </div>
                    </div>
                    <div className="text-right min-w-[56px]">
                      <div className="text-[10px] text-[var(--mac-text-tertiary)] mb-0.5">
                        {t("延迟")}
                      </div>
                      <div
                        className="text-[13px] font-semibold leading-tight whitespace-nowrap"
                        style={{ color: "var(--mac-accent)" }}
                      >
                        {item.ping_ms != null ? (
                          <>
                            {item.ping_ms.toFixed(0)}
                            <span className="text-[10px] font-normal opacity-75 ml-0.5">ms</span>
                          </>
                        ) : (
                          "-"
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      )}
    </div>
  );
};
