import React, { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import {
  Columns2,
  CopyPlus,
  RefreshCw,
  Rows2,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { SshShellClosedEvent, SshShellDataEvent } from "../types";

interface SshTerminalProps {
  serverId: string;
  serverLabel: string;
  connected: boolean;
  paneNumber?: number;
  totalPanes?: number;
  splitDirection?: "horizontal" | "vertical";
  onDuplicate?: () => void;
  onToggleSplitDirection?: () => void;
  onClose?: () => void;
}

export const SshTerminal: React.FC<SshTerminalProps> = ({
  serverId,
  serverLabel,
  connected,
  paneNumber,
  totalPanes = 1,
  splitDirection = "horizontal",
  onDuplicate,
  onToggleSplitDirection,
  onClose,
}) => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [closed, setClosed] = useState(false);
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);

  useEffect(() => {
    if (!connected || !containerRef.current) return;

    let active = true;
    setClosed(false);
    setClosedReason(null);
    setError(null);

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.32,
      fontFamily:
        'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace',
      theme: {
        background: "#141416",
        foreground: "#e5e5ea",
        cursor: "#0a84ff",
        selectionBackground: "rgba(10, 132, 255, 0.35)",
        black: "#1c1c1e",
        red: "#ff453a",
        green: "#30d158",
        yellow: "#ffd60a",
        blue: "#0a84ff",
        magenta: "#bf5af2",
        cyan: "#64d2ff",
        white: "#f5f5f7",
        brightBlack: "#636366",
        brightRed: "#ff6961",
        brightGreen: "#4cd964",
        brightYellow: "#ffe620",
        brightBlue: "#409cff",
        brightMagenta: "#da8fff",
        brightCyan: "#70d7ff",
        brightWhite: "#ffffff",
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);

    termRef.current = term;
    fitRef.current = fitAddon;

    const safeFit = () => {
      try {
        fitAddon.fit();
      } catch {
        // ignore layout race
      }
    };
    safeFit();

    let activeShellId: number | null = null;
    const pendingChunks: Array<{ shellId: number; data: number[] }> = [];

    const dataDispose = term.onData((data) => {
      if (activeShellId === null) return;
      invoke("write_ssh_shell", { serverId, shellId: activeShellId, data }).catch(() => {});
    });

    const unlistenData = listen<SshShellDataEvent>("ssh://shell-data", (ev) => {
      if (!active || ev.payload.server_id !== serverId) return;
      if (activeShellId === null) {
        pendingChunks.push({ shellId: ev.payload.shell_id, data: ev.payload.data });
        return;
      }
      if (ev.payload.shell_id !== activeShellId) return;
      term.write(new Uint8Array(ev.payload.data));
    });

    const unlistenClosed = listen<SshShellClosedEvent>("ssh://shell-closed", (ev) => {
      if (!active || ev.payload.server_id !== serverId) return;
      if (activeShellId === null || ev.payload.shell_id !== activeShellId) return;
      setClosedReason(ev.payload.reason ?? null);
      setClosed(true);
    });

    const cols = Math.max(40, term.cols || 80);
    const rows = Math.max(12, term.rows || 24);

    invoke<number>("start_ssh_shell", { serverId, cols, rows })
      .then((id) => {
        if (!active) {
          invoke("close_ssh_shell", { serverId, shellId: id }).catch(() => {});
          return;
        }
        activeShellId = id;
        for (const chunk of pendingChunks) {
          if (chunk.shellId === id) {
            term.write(new Uint8Array(chunk.data));
          }
        }
        pendingChunks.length = 0;
        term.focus();
      })
      .catch((err) => {
        if (!active) return;
        setError(String(err));
      });

    let resizeTimer: number | null = null;
    const ro = new ResizeObserver(() => {
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!active) return;
        safeFit();
        if (term.cols > 0 && term.rows > 0 && activeShellId !== null) {
          invoke("resize_ssh_shell", {
            serverId,
            shellId: activeShellId,
            cols: term.cols,
            rows: term.rows,
          }).catch(() => {});
        }
      }, 80);
    });
    ro.observe(containerRef.current);

    return () => {
      active = false;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      ro.disconnect();
      dataDispose.dispose();
      unlistenData.then((off) => off()).catch(() => {});
      unlistenClosed.then((off) => off()).catch(() => {});
      if (activeShellId !== null) {
        invoke("close_ssh_shell", { serverId, shellId: activeShellId }).catch(() => {});
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [serverId, connected, sessionNonce]);

  return (
    <div
      className="flex flex-col h-full min-h-[220px] min-w-0 overflow-hidden"
      style={{
        background: "var(--mac-console-bg)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 border-b text-[11px] shrink-0"
        style={{
          background: "var(--mac-console-header)",
          borderColor: "var(--mac-console-border)",
          color: "var(--mac-console-muted)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <TerminalIcon className="w-3.5 h-3.5 text-[var(--mac-green-bar)] shrink-0" />
          <span className="font-mono truncate" style={{ color: "var(--mac-console-text)" }}>
            {serverLabel}
          </span>
          {totalPanes > 1 && paneNumber !== undefined && (
            <span className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-mono shrink-0" style={{ color: "var(--mac-console-text)" }}>
              #{paneNumber}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {totalPanes > 1 && onToggleSplitDirection && (
            <button
              type="button"
              title={splitDirection === "horizontal" ? t("上下分屏") : t("左右分屏")}
              onClick={onToggleSplitDirection}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/10 transition cursor-pointer"
              style={{ color: "var(--mac-console-text)" }}
            >
              {splitDirection === "horizontal" ? (
                <Rows2 className="w-3.5 h-3.5" />
              ) : (
                <Columns2 className="w-3.5 h-3.5" />
              )}
            </button>
          )}
          {onDuplicate && totalPanes < 6 && (
            <button
              type="button"
              title={t("复制窗口")}
              onClick={onDuplicate}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded hover:bg-white/10 transition cursor-pointer text-[11px]"
              style={{ color: "var(--mac-console-text)" }}
            >
              <CopyPlus className="w-3 h-3" />
              <span>{t("复制窗口")}</span>
            </button>
          )}
          {(closed || error) && (
            <button
              type="button"
              onClick={() => setSessionNonce((n) => n + 1)}
              className="mac-btn-primary py-0.5 px-2.5 text-[11px]"
            >
              <RefreshCw className="w-3 h-3" />
              <span>{t("重新打开终端")}</span>
            </button>
          )}
          {totalPanes > 1 && onClose && (
            <button
              type="button"
              title={t("关闭窗口")}
              onClick={onClose}
              className="p-0.5 rounded hover:bg-white/10 hover:text-[var(--mac-red-bar)] transition cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {error ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
          <p className="text-[12px] text-[var(--mac-red-bar)] max-w-md">{error}</p>
          <button
            onClick={() => setSessionNonce((n) => n + 1)}
            className="mac-btn-primary"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{t("重新打开终端")}</span>
          </button>
        </div>
      ) : (
        <div className="relative flex-1 min-h-0 p-2">
          <div ref={containerRef} className="w-full h-full" />
          {closed && (
            <div
              className="absolute inset-x-3 bottom-3 flex items-center justify-between px-3 py-2 rounded-lg border text-[12px] backdrop-blur-md"
              style={{
                background: "rgba(20, 20, 22, 0.86)",
                borderColor: "var(--mac-console-border)",
                color: "var(--mac-console-text)",
              }}
            >
              <span>
                {closedReason ? `${t("SSH 终端会话已结束")} (${closedReason})` : t("SSH 终端会话已结束")}
              </span>
              <button
                onClick={() => setSessionNonce((n) => n + 1)}
                className="mac-btn-primary text-[11px] py-1 px-2.5"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{t("重新打开终端")}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
