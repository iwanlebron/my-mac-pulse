import { useI18n } from "../i18n";
import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Terminal, Trash2, X } from "lucide-react";

type LogLine = { id: number; text: string; stream?: string };

export interface TerminalHandle {
  append: (text: string, stream?: string) => void;
  reset: (message: string) => void;
}

interface TerminalDrawerProps {
  ref: React.Ref<TerminalHandle>;
  title: string;
  open: boolean;
  onClose: () => void;
}

export const TerminalDrawer: React.FC<TerminalDrawerProps> = ({ ref, title, open, onClose }) => {
  const { t, count } = useI18n();
  const bottomRef = useRef<HTMLDivElement>(null);
  const buffer = useRef<LogLine[]>([]);
  const nextId = useRef(0);
  const frame = useRef<number | null>(null);
  const [lines, setLines] = useState<LogLine[]>([]);

  // Keep buffering while collapsed, and publish at most one snapshot per frame.
  useImperativeHandle(ref, () => ({
    append(text, stream) {
      buffer.current.push({ id: nextId.current++, text, stream });
      if (buffer.current.length > 401) buffer.current.shift();
      if (open && frame.current === null) {
        frame.current = window.requestAnimationFrame(() => {
          frame.current = null;
          setLines(buffer.current.slice());
        });
      }
    },
    reset(message) {
      buffer.current = [{ id: nextId.current++, text: message, stream: "meta" }];
      if (open) setLines(buffer.current.slice());
    },
  }), [open]);

  useLayoutEffect(() => {
    if (open) setLines(buffer.current.slice());
    return () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (open) bottomRef.current?.scrollIntoView({ block: "nearest" });
  }, [lines, open]);

  const onClear = () => {
    buffer.current = [];
    setLines([]);
  };

  if (!open) return null;

  return (
    <div
      className="fixed bottom-4 inset-x-4 sm:left-[240px] sm:right-5 z-40 rounded-xl flex flex-col max-h-64 overflow-hidden border"
      style={{
        background: "var(--mac-console-bg)",
        borderColor: "var(--mac-console-border)",
        boxShadow: "var(--mac-sheet-shadow)",
      }}
    >
      <div
        className="flex items-center justify-between px-3.5 py-2 border-b"
        style={{
          background: "var(--mac-console-header)",
          borderColor: "var(--mac-console-border)",
        }}
      >
        <div
          className="flex items-center gap-2 text-xs font-medium"
          style={{ color: "var(--mac-console-text)" }}
        >
          <Terminal className="w-3.5 h-3.5 text-[var(--mac-accent)]" />
          <span>{title}</span>
          <span className="tabular-nums" style={{ color: "var(--mac-console-muted)" }}>
            ({count(lines.length, "行")})
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={onClear}
            className="p-1 rounded-[6px] hover:bg-white/10 transition cursor-pointer"
            style={{ color: "var(--mac-console-muted)" }}
            title={t("清空日志")}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={onClose}
            className="p-1 rounded-[6px] hover:bg-white/10 transition cursor-pointer"
            style={{ color: "var(--mac-console-muted)" }}
            title={t("收起控制台")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto p-3 font-mono text-[11px] leading-relaxed select-text">
        {lines.length === 0 ? (
          <div style={{ color: "var(--mac-console-muted)" }}>{t("等待输出...")}</div>
        ) : (
          lines.map((l) => (
            <div
              key={l.id}
              className={`whitespace-pre-wrap ${l.stream === "meta" ? "font-semibold" : "break-all"}`}
              style={{
                color:
                  l.stream === "stderr"
                    ? "var(--mac-console-warn)"
                    : l.stream === "meta"
                      ? "var(--mac-console-info)"
                      : "var(--mac-console-text)",
              }}
            >
              {l.text}
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
};
