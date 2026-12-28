import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../i18n";
import { RecordingRegion } from "../types";

interface DragRect {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

export const RegionSelectorView: React.FC = () => {
  const { t } = useI18n();
  const [drag, setDrag] = useState<DragRect | null>(null);
  const completedRef = useRef(false);

  const { originX, originY } = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      originX: Number(params.get("originX") ?? "0") || 0,
      originY: Number(params.get("originY") ?? "0") || 0,
    };
  }, []);

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    document.body.style.overflow = "hidden";
    return () => {
      document.documentElement.style.background = "";
      document.body.style.background = "";
      document.body.style.overflow = "";
    };
  }, []);

  const finish = useCallback((region: RecordingRegion | null) => {
    if (completedRef.current) return;
    completedRef.current = true;
    invoke("complete_region_selection", { region }).catch(() => {});
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [finish]);

  const rect = useMemo(() => {
    if (!drag) return null;
    const x = Math.min(drag.startX, drag.curX);
    const y = Math.min(drag.startY, drag.curY);
    const w = Math.abs(drag.curX - drag.startX);
    const h = Math.abs(drag.curY - drag.startY);
    return { x, y, w, h };
  }, [drag]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      e.preventDefault();
      finish(null);
      return;
    }
    if (e.button !== 0) return;
    setDrag({
      startX: e.clientX,
      startY: e.clientY,
      curX: e.clientX,
      curY: e.clientY,
    });
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!drag) return;
    setDrag((prev) =>
      prev ? { ...prev, curX: e.clientX, curY: e.clientY } : null
    );
  };

  const handleMouseUp = () => {
    if (!drag || !rect) return;
    if (rect.w < 16 || rect.h < 16) {
      setDrag(null);
      return;
    }
    finish({
      x: Math.round(originX + rect.x),
      y: Math.round(originY + rect.y),
      width: Math.round(rect.w),
      height: Math.round(rect.h),
    });
  };

  return (
    <div
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onContextMenu={(e) => {
        e.preventDefault();
        finish(null);
      }}
      className="fixed inset-0 w-screen h-screen cursor-crosshair select-none overflow-hidden"
    >
      {/* Dimmed overlay with transparent cutout for selection */}
      <svg className="fixed inset-0 w-full h-full pointer-events-none">
        <defs>
          <mask id="region-cutout-mask">
            <rect width="100%" height="100%" fill="white" />
            {rect && rect.w > 0 && rect.h > 0 && (
              <rect
                x={rect.x}
                y={rect.y}
                width={rect.w}
                height={rect.h}
                fill="black"
              />
            )}
          </mask>
        </defs>
        <rect
          width="100%"
          height="100%"
          fill="rgba(0, 0, 0, 0.36)"
          mask="url(#region-cutout-mask)"
        />
        {rect && rect.w > 0 && rect.h > 0 && (
          <rect
            x={rect.x}
            y={rect.y}
            width={rect.w}
            height={rect.h}
            fill="none"
            style={{ stroke: "var(--mac-accent)" }}
            strokeWidth={2}
          />
        )}
      </svg>

      {/* Top instruction pill */}
      {!drag && (
        <div className="fixed top-8 left-1/2 -translate-x-1/2 px-4 py-2 rounded-full bg-black/75 border border-white/15 text-white text-[13px] font-medium shadow-lg backdrop-blur-md pointer-events-none">
          {t("拖动鼠标框选录制区域 · 按 Esc 或右键取消")}
        </div>
      )}

      {/* Live dimensions badge */}
      {rect && rect.w > 4 && rect.h > 4 && (
        <div
          className="fixed px-2.5 py-0.5 rounded-full bg-black/75 border border-white/15 backdrop-blur-md text-white text-[11.5px] font-mono tabular-nums pointer-events-none shadow-md"
          style={{
            left: Math.min(window.innerWidth - 110, Math.max(8, rect.x)),
            top: rect.y > 32 ? rect.y - 28 : rect.y + 8,
          }}
        >
          {Math.round(rect.w)} × {Math.round(rect.h)}
        </div>
      )}
    </div>
  );
};
