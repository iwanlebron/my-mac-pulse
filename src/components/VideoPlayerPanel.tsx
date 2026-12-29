import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import Hls from "hls.js";
import mpegts from "mpegts.js";
import {
  AlertCircle,
  Bookmark,
  Check,
  Copy,
  ExternalLink,
  Film,
  FolderOpen,
  Gauge,
  History,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useI18n } from "../i18n";
import type {
  LocalVideoInfo,
  PreparedLiveStream,
  VideoPlayerCapabilities,
} from "../types";
import { formatBytes } from "../utils/format";

type PlayerMode = "file" | "live";

interface RecentVideoItem {
  path: string;
  name: string;
  ext: string;
  size_bytes: number;
  played_at_ms: number;
}

interface SavedLiveSource {
  id: string;
  name: string;
  url: string;
  added_at_ms: number;
}

const RECENT_FILES_KEY = "mymacpulse.videoPlayer.recentFiles";
const LIVE_SOURCES_KEY = "mymacpulse.videoPlayer.liveSources";
const PLAYBACK_RATE_KEY = "mymacpulse.videoPlayer.playbackRate";
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function loadRecentFiles(): RecentVideoItem[] {
  try {
    const raw = localStorage.getItem(RECENT_FILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveRecentFiles(items: RecentVideoItem[]) {
  try {
    localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(items.slice(0, 15)));
  } catch {
    // ignore storage errors
  }
}

function loadLiveSources(): SavedLiveSource[] {
  try {
    const raw = localStorage.getItem(LIVE_SOURCES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLiveSources(items: SavedLiveSource[]) {
  try {
    localStorage.setItem(LIVE_SOURCES_KEY, JSON.stringify(items));
  } catch {
    // ignore storage errors
  }
}

function loadSavedRate(): number {
  try {
    const raw = Number(localStorage.getItem(PLAYBACK_RATE_KEY));
    if (PLAYBACK_RATES.includes(raw)) return raw;
  } catch {
    // ignore
  }
  return 1;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function detectStreamBadge(url: string): string {
  const lower = url.trim().toLowerCase();
  if (lower.startsWith("rtmp://") || lower.startsWith("rtmps://")) return "RTMP";
  if (lower.startsWith("rtsp://")) return "RTSP";
  const path = lower.split("?")[0];
  if (path.endsWith(".m3u8")) return "HLS";
  if (path.endsWith(".flv")) return "FLV";
  if (path.endsWith(".ts")) return "TS";
  return "LIVE";
}

function formatRateLabel(rate: number): string {
  return Number.isInteger(rate) ? `${rate}.0x` : `${rate}x`;
}

export const VideoPlayerPanel: React.FC = () => {
  const { t } = useI18n();

  const [mode, setMode] = useState<PlayerMode>("file");
  const [hasFfmpeg, setHasFfmpeg] = useState(false);

  // Active media state
  const [localFile, setLocalFile] = useState<LocalVideoInfo | null>(null);
  const [localPlayMode, setLocalPlayMode] = useState<"native" | "remux" | "transcode">("native");
  const [liveInputUrl, setLiveInputUrl] = useState("");
  const [liveInputName, setLiveInputName] = useState("");
  const [activeLive, setActiveLive] = useState<PreparedLiveStream | null>(null);
  const [activeLiveName, setActiveLiveName] = useState<string>("");
  const [reloadNonce, setReloadNonce] = useState(0);

  // Lists
  const [recentFiles, setRecentFiles] = useState<RecentVideoItem[]>(() => loadRecentFiles());
  const [liveSources, setLiveSources] = useState<SavedLiveSource[]>(() => loadLiveSources());

  // Playback UI state
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(() => loadSavedRate());
  const [rateMenuOpen, setRateMenuOpen] = useState(false);
  const [objectFit, setObjectFit] = useState<"contain" | "cover">("contain");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showBookmarkForm, setShowBookmarkForm] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const mpegtsRef = useRef<mpegts.Player | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const seekingRef = useRef(false);

  const hasActiveMedia = mode === "file" ? Boolean(localFile) : Boolean(activeLive);
  const effectiveRate = mode === "file" ? playbackRate : 1;

  useEffect(() => {
    invoke<VideoPlayerCapabilities>("get_video_player_capabilities")
      .then((cap) => setHasFfmpeg(cap.has_ffmpeg))
      .catch(() => {});
  }, []);

  const destroyEngines = useCallback(() => {
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        // ignore
      }
      hlsRef.current = null;
    }
    if (mpegtsRef.current) {
      try {
        mpegtsRef.current.pause();
        mpegtsRef.current.unload();
        mpegtsRef.current.detachMediaElement();
        mpegtsRef.current.destroy();
      } catch {
        // ignore
      }
      mpegtsRef.current = null;
    }
  }, []);

  const openLocalPath = useCallback(
    async (path: string) => {
      setErrorMsg(null);
      setIsLoading(true);
      try {
        const info = await invoke<LocalVideoInfo>("prepare_local_video", { path });
        setMode("file");
        setLocalFile(info);
        setLocalPlayMode(info.native_supported ? "native" : info.has_ffmpeg ? "remux" : "native");
        setReloadNonce((n) => n + 1);
        setRecentFiles((prev) => {
          const filtered = prev.filter((item) => item.path !== info.path);
          const next: RecentVideoItem[] = [
            {
              path: info.path,
              name: info.name,
              ext: info.ext,
              size_bytes: info.size_bytes,
              played_at_ms: Date.now(),
            },
            ...filtered,
          ].slice(0, 15);
          saveRecentFiles(next);
          return next;
        });
      } catch (err) {
        setIsLoading(false);
        setErrorMsg(String(err));
      }
    },
    []
  );

  const handlePickFile = async () => {
    setErrorMsg(null);
    try {
      const picked = await invoke<LocalVideoInfo | null>("pick_video_file");
      if (!picked) return;
      setMode("file");
      setLocalFile(picked);
      setLocalPlayMode(picked.native_supported ? "native" : picked.has_ffmpeg ? "remux" : "native");
      setReloadNonce((n) => n + 1);
      setRecentFiles((prev) => {
        const filtered = prev.filter((item) => item.path !== picked.path);
        const next: RecentVideoItem[] = [
          {
            path: picked.path,
            name: picked.name,
            ext: picked.ext,
            size_bytes: picked.size_bytes,
            played_at_ms: Date.now(),
          },
          ...filtered,
        ].slice(0, 15);
        saveRecentFiles(next);
        return next;
      });
    } catch (err) {
      setErrorMsg(String(err));
    }
  };

  const playLiveUrl = useCallback(async (rawUrl: string, displayName?: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setIsLoading(true);
    try {
      const prepared = await invoke<PreparedLiveStream>("prepare_live_stream", { url: trimmed });
      setMode("live");
      setLiveInputUrl(trimmed);
      setActiveLive(prepared);
      setActiveLiveName(displayName?.trim() || "");
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setIsLoading(false);
      setErrorMsg(String(err));
    }
  }, []);

  // Listen to native macOS file drag & drop
  useEffect(() => {
    let active = true;
    const unlistenPromise = getCurrentWebview().onDragDropEvent((event) => {
      if (!active) return;
      if (event.payload.type === "enter" || event.payload.type === "over") {
        setIsDraggingFile(true);
      } else if (event.payload.type === "leave") {
        setIsDraggingFile(false);
      } else if (event.payload.type === "drop") {
        setIsDraggingFile(false);
        const firstPath = event.payload.paths?.[0];
        if (firstPath) {
          openLocalPath(firstPath);
        }
      }
    });
    return () => {
      active = false;
      unlistenPromise.then((off) => off()).catch(() => {});
    };
  }, [openLocalPath]);

  // Attach media source to <video>
  useEffect(() => {
    const video = videoRef.current;
    destroyEngines();
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    setIsPlaying(false);

    if (!video) return;

    if (mode === "file") {
      if (!localFile) {
        video.removeAttribute("src");
        video.load();
        setIsLoading(false);
        return;
      }

      let srcUrl = localFile.stream_url;
      if (localPlayMode === "remux" && localFile.remux_url) {
        srcUrl = localFile.remux_url;
      } else if (localPlayMode === "transcode" && localFile.remux_url) {
        srcUrl = `${localFile.remux_url}&transcode=1`;
      }

      setIsLoading(true);
      setErrorMsg(null);
      video.src = srcUrl;
      video.playbackRate = playbackRate;
      video.load();
      video.play().catch(() => {
        // autoplay may be blocked; user can click play
      });
      return () => {
        destroyEngines();
      };
    }

    // Live mode
    if (!activeLive) {
      video.removeAttribute("src");
      video.load();
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    video.playbackRate = 1;

    const { play_url, stream_type } = activeLive;

    if (stream_type === "hls") {
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = play_url;
        video.load();
        video.play().catch(() => {});
      } else if (Hls.isSupported()) {
        const hls = new Hls({
          lowLatencyMode: true,
          enableWorker: true,
        });
        hlsRef.current = hls;
        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (data.fatal) {
            setIsLoading(false);
            setErrorMsg(`${t("直播流加载失败")}: ${data.details}`);
          }
        });
        hls.loadSource(play_url);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          video.play().catch(() => {});
        });
      } else {
        setIsLoading(false);
        setErrorMsg(t("当前环境不支持播放 HLS 直播流"));
      }
    } else if (stream_type === "flv" || stream_type === "ffmpeg_flv" || stream_type === "mpegts") {
      if (mpegts.isSupported()) {
        const player = mpegts.createPlayer(
          {
            type: stream_type === "mpegts" ? "mpegts" : "flv",
            isLive: true,
            url: play_url,
          },
          {
            enableWorker: false,
            liveBufferLatencyChasing: true,
            liveBufferLatencyMaxLatency: 3.0,
            liveBufferLatencyMinRemain: 0.5,
          }
        );
        mpegtsRef.current = player;
        player.on(mpegts.Events.ERROR, (_type, detail) => {
          setIsLoading(false);
          setErrorMsg(`${t("直播流加载失败")}: ${String(detail || "")}`);
        });
        player.attachMediaElement(video);
        player.load();
        const p = player.play();
        if (p && typeof (p as Promise<void>).catch === "function") {
          (p as Promise<void>).catch(() => {});
        }
      } else {
        setIsLoading(false);
        setErrorMsg(t("当前环境不支持播放 FLV / TS 直播流"));
      }
    } else {
      video.src = play_url;
      video.load();
      video.play().catch(() => {});
    }

    return () => {
      destroyEngines();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, localFile, localPlayMode, activeLive, reloadNonce, destroyEngines]);

  // Sync playbackRate without reloading media
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = effectiveRate;
  }, [effectiveRate]);

  // Sync volume & mute
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted;
  }, [volume, muted]);

  // Track fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as unknown as { webkitFullscreenElement?: Element }).webkitFullscreenElement;
      setIsFullscreen(Boolean(fsEl));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, []);

  const bumpControlsVisibility = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
    }
    hideControlsTimerRef.current = window.setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && !rateMenuOpen) {
        setControlsVisible(false);
      }
    }, 2600);
  }, [rateMenuOpen]);

  useEffect(() => {
    if (!isPlaying) {
      setControlsVisible(true);
    }
  }, [isPlaying]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || !hasActiveMedia) return;
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
    bumpControlsVisibility();
  }, [hasActiveMedia, bumpControlsVisibility]);

  const seekBy = useCallback(
    (deltaSec: number) => {
      const video = videoRef.current;
      if (!video || mode !== "file" || !Number.isFinite(video.duration)) return;
      const next = Math.max(0, Math.min(video.duration, video.currentTime + deltaSec));
      video.currentTime = next;
      setCurrentTime(next);
      bumpControlsVisibility();
    },
    [mode, bumpControlsVisibility]
  );

  const changeRate = useCallback((rate: number) => {
    setPlaybackRate(rate);
    try {
      localStorage.setItem(PLAYBACK_RATE_KEY, String(rate));
    } catch {
      // ignore
    }
    setRateMenuOpen(false);
  }, []);

  const stepRate = useCallback(
    (direction: -1 | 1) => {
      if (mode !== "file") return;
      const idx = PLAYBACK_RATES.indexOf(playbackRate);
      const safeIdx = idx === -1 ? PLAYBACK_RATES.indexOf(1) : idx;
      const nextIdx = Math.max(0, Math.min(PLAYBACK_RATES.length - 1, safeIdx + direction));
      changeRate(PLAYBACK_RATES[nextIdx]);
      bumpControlsVisibility();
    },
    [mode, playbackRate, changeRate, bumpControlsVisibility]
  );

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const doc = document as unknown as {
      webkitFullscreenElement?: Element;
      webkitExitFullscreen?: () => void;
    };
    if (document.fullscreenElement || doc.webkitFullscreenElement) {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      } else if (doc.webkitExitFullscreen) {
        doc.webkitExitFullscreen();
      }
    } else {
      const target = el as unknown as {
        requestFullscreen?: () => Promise<void>;
        webkitRequestFullscreen?: () => void;
      };
      if (target.requestFullscreen) {
        target.requestFullscreen().catch(() => {});
      } else if (target.webkitRequestFullscreen) {
        target.webkitRequestFullscreen();
      }
    }
  }, []);

  const togglePiP = useCallback(async () => {
    const video = videoRef.current as
      | (HTMLVideoElement & {
          webkitSetPresentationMode?: (mode: string) => void;
          webkitPresentationMode?: string;
        })
      | null;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (video.requestPictureInPicture) {
        await video.requestPictureInPicture();
      } else if (video.webkitSetPresentationMode) {
        video.webkitSetPresentationMode(
          video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture"
        );
      }
    } catch {
      // ignore unsupported PiP
    }
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      if (!hasActiveMedia) return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "ArrowLeft" && mode === "file") {
        e.preventDefault();
        seekBy(-5);
      } else if (e.key === "ArrowRight" && mode === "file") {
        e.preventDefault();
        seekBy(5);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setMuted(false);
        setVolume((v) => Math.min(1, Number((v + 0.1).toFixed(2))));
        bumpControlsVisibility();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setVolume((v) => Math.max(0, Number((v - 0.1).toFixed(2))));
        bumpControlsVisibility();
      } else if (e.key === "[" && mode === "file") {
        e.preventDefault();
        stepRate(-1);
      } else if (e.key === "]" && mode === "file") {
        e.preventDefault();
        stepRate(1);
      } else if (e.key === "\\" && mode === "file") {
        e.preventDefault();
        changeRate(1);
        bumpControlsVisibility();
      } else if (e.key.toLowerCase() === "m") {
        e.preventDefault();
        setMuted((m) => !m);
        bumpControlsVisibility();
      } else if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    hasActiveMedia,
    mode,
    togglePlay,
    seekBy,
    stepRate,
    changeRate,
    toggleFullscreen,
    bumpControlsVisibility,
  ]);

  const handleVideoError = () => {
    setIsLoading(false);
    if (mode === "file" && localFile) {
      if (localPlayMode === "native" && localFile.remux_url) {
        setLocalPlayMode("remux");
        setReloadNonce((n) => n + 1);
        return;
      }
      if (localPlayMode === "remux" && localFile.remux_url) {
        setLocalPlayMode("transcode");
        setReloadNonce((n) => n + 1);
        return;
      }
      if (!localFile.has_ffmpeg && !localFile.native_supported) {
        setErrorMsg(t("当前视频格式不受原生支持，安装 ffmpeg 后可自动转封装播放，或点击外部打开"));
        return;
      }
      setErrorMsg(t("无法解码该视频文件，可尝试用外部播放器打开"));
      return;
    }

    if (mode === "live" && activeLive) {
      // If native HLS failed, try hls.js fallback once
      if (
        activeLive.stream_type === "hls" &&
        !hlsRef.current &&
        Hls.isSupported() &&
        videoRef.current
      ) {
        const hls = new Hls({ lowLatencyMode: true, enableWorker: true });
        hlsRef.current = hls;
        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (data.fatal) {
            setIsLoading(false);
            setErrorMsg(`${t("直播流加载失败")}: ${data.details}`);
          }
        });
        hls.loadSource(activeLive.play_url);
        hls.attachMedia(videoRef.current);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          videoRef.current?.play().catch(() => {});
        });
        return;
      }
      setErrorMsg(t("直播流连接失败，请检查流地址是否有效或网络是否可达"));
    }
  };

  const handleSaveBookmark = () => {
    const trimmedUrl = liveInputUrl.trim();
    if (!trimmedUrl) return;
    const trimmedName =
      liveInputName.trim() ||
      (() => {
        try {
          const u = new URL(trimmedUrl);
          return u.hostname || trimmedUrl;
        } catch {
          return trimmedUrl.slice(0, 32);
        }
      })();

    setLiveSources((prev) => {
      const exists = prev.find((item) => item.url === trimmedUrl);
      const next = exists
        ? prev.map((item) => (item.url === trimmedUrl ? { ...item, name: trimmedName } : item))
        : [
            {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name: trimmedName,
              url: trimmedUrl,
              added_at_ms: Date.now(),
            },
            ...prev,
          ];
      saveLiveSources(next);
      return next;
    });
    setLiveInputName("");
    setShowBookmarkForm(false);
  };

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1400);
    } catch {
      // ignore
    }
  };

  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPercent = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;

  return (
    <div className="space-y-4">
      {/* Top Source & Mode Bar */}
      <div className="mac-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="mac-segmented">
              <button
                onClick={() => {
                  setMode("file");
                  setErrorMsg(null);
                }}
                className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                  mode === "file" ? "mac-segment-btn-active" : ""
                }`}
              >
                <Film className="w-3.5 h-3.5" />
                <span>{t("本地视频")}</span>
              </button>
              <button
                onClick={() => {
                  setMode("live");
                  setErrorMsg(null);
                }}
                className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                  mode === "live" ? "mac-segment-btn-active" : ""
                }`}
              >
                <Radio className="w-3.5 h-3.5" />
                <span>{t("直播流")}</span>
              </button>
            </div>

            {hasFfmpeg && (
              <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--mac-green-soft)] text-[var(--mac-green)]">
                {t("ffmpeg 已就绪 · 支持 MKV/FLV/RTMP/RTSP")}
              </span>
            )}
          </div>

          {mode === "file" ? (
            <div className="flex flex-wrap items-center gap-2">
              {localFile && (
                <>
                  <button
                    onClick={() =>
                      invoke("reveal_in_finder", { path: localFile.path }).catch(() => {})
                    }
                    className="mac-btn-secondary inline-flex items-center gap-1.5 text-[12px]"
                    title={t("在 Finder 中显示")}
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Finder</span>
                  </button>
                  <button
                    onClick={() =>
                      invoke("open_video_external", { path: localFile.path }).catch(() => {})
                    }
                    className="mac-btn-secondary inline-flex items-center gap-1.5 text-[12px]"
                    title={t("用外部应用打开")}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{t("外部打开")}</span>
                  </button>
                </>
              )}
              <button
                onClick={handlePickFile}
                className="mac-btn-primary inline-flex items-center gap-1.5 text-[12px]"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>{t("选择视频文件")}</span>
              </button>
            </div>
          ) : (
            <button
              onClick={() => setShowBookmarkForm((v) => !v)}
              className={`mac-btn-toggle text-[12px] ${
                showBookmarkForm ? "mac-btn-toggle-active" : ""
              }`}
            >
              <Bookmark className="w-3.5 h-3.5" />
              <span>{t("收藏当前流")}</span>
            </button>
          )}
        </div>

        {/* Live Stream Input Bar */}
        {mode === "live" && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={liveInputUrl}
                onChange={(e) => setLiveInputUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    playLiveUrl(liveInputUrl, liveInputName);
                  }
                }}
                placeholder={t("输入直播流地址（支持 .m3u8 / .flv / .ts / rtmp:// / rtsp://）")}
                className="flex-1 px-3 py-1.5 rounded-[7px] bg-[var(--mac-input-bg)] border border-[var(--mac-border)] text-[12px] font-mono text-[var(--mac-text)] placeholder:text-[var(--mac-text-tertiary)] focus:outline-none focus:border-[var(--mac-accent)] select-text"
              />
              <button
                onClick={() => playLiveUrl(liveInputUrl, liveInputName)}
                disabled={!liveInputUrl.trim()}
                className="mac-btn-primary inline-flex items-center gap-1.5 text-[12px] shrink-0 disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{t("开始播放")}</span>
              </button>
            </div>

            {showBookmarkForm && (
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={liveInputName}
                  onChange={(e) => setLiveInputName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleSaveBookmark();
                  }}
                  placeholder={t("频道名称（可选，如 CCTV-1 / 测试流）")}
                  className="flex-1 px-3 py-1.5 rounded-[7px] bg-[var(--mac-input-bg)] border border-[var(--mac-border)] text-[12px] text-[var(--mac-text)] placeholder:text-[var(--mac-text-tertiary)] focus:outline-none focus:border-[var(--mac-accent)] select-text"
                />
                <button
                  onClick={handleSaveBookmark}
                  disabled={!liveInputUrl.trim()}
                  className="mac-btn-secondary inline-flex items-center gap-1.5 text-[12px] shrink-0 disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t("保存到直播源")}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Active file info strip */}
        {mode === "file" && localFile && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--mac-divider)] text-[11px] text-[var(--mac-text-secondary)]">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase bg-[var(--mac-accent-soft)] text-[var(--mac-accent)] shrink-0">
                {localFile.ext || "VIDEO"}
              </span>
              <span className="font-medium text-[var(--mac-text)] truncate" title={localFile.path}>
                {localFile.name}
              </span>
              <span className="tabular-nums shrink-0">{formatBytes(localFile.size_bytes)}</span>
              {localPlayMode !== "native" && (
                <span className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--mac-orange-soft)] text-[var(--mac-orange)] shrink-0">
                  {localPlayMode === "remux" ? t("ffmpeg 转封装") : t("ffmpeg 实时转码")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--mac-text-tertiary)] shrink-0">
              <span>{t("倍速快捷键：[ 减速 · ] 加速 · \\ 恢复 1.0x")}</span>
            </div>
          </div>
        )}
      </div>

      {/* Main Video Stage */}
      <div
        ref={containerRef}
        onMouseMove={bumpControlsVisibility}
        onMouseLeave={() => {
          if (isPlaying && !rateMenuOpen) setControlsVisible(false);
        }}
        className={`relative rounded-[12px] overflow-hidden bg-black border transition-colors ${
          isDraggingFile
            ? "border-[var(--mac-accent)] ring-2 ring-[var(--mac-accent)]/40"
            : "border-[var(--mac-border)]"
        } ${isFullscreen ? "w-screen h-screen rounded-none border-none" : "aspect-video max-h-[540px] w-full"}`}
      >
        <video
          ref={videoRef}
          playsInline
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onLoadStart={() => setIsLoading(true)}
          onCanPlay={() => {
            setIsLoading(false);
            if (videoRef.current) {
              videoRef.current.playbackRate = effectiveRate;
            }
          }}
          onWaiting={() => setIsLoading(true)}
          onPlaying={() => {
            setIsLoading(false);
            setIsPlaying(true);
            setErrorMsg(null);
          }}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onEnded={() => setIsPlaying(false)}
          onLoadedMetadata={() => {
            if (!videoRef.current) return;
            const d = videoRef.current.duration;
            setDuration(Number.isFinite(d) ? d : 0);
            videoRef.current.playbackRate = effectiveRate;
          }}
          onTimeUpdate={() => {
            if (!videoRef.current || seekingRef.current) return;
            setCurrentTime(videoRef.current.currentTime);
            const buf = videoRef.current.buffered;
            if (buf.length > 0) {
              setBufferedEnd(buf.end(buf.length - 1));
            }
          }}
          onError={handleVideoError}
          className={`w-full h-full ${
            objectFit === "cover" ? "object-cover" : "object-contain"
          } ${hasActiveMedia ? "cursor-pointer" : "hidden"}`}
        />

        {/* Empty State */}
        {!hasActiveMedia && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-gradient-to-b from-[#161618] to-[#0e0e10]">
            <div className="w-14 h-14 rounded-2xl bg-white/[0.06] border border-white/10 flex items-center justify-center mb-3.5 text-white/75">
              {mode === "file" ? <Film className="w-7 h-7" /> : <Radio className="w-7 h-7" />}
            </div>
            <div className="text-[14px] font-medium text-white/90">
              {mode === "file" ? t("选择或拖放视频文件到此处") : t("输入直播流地址开始观看")}
            </div>
            <p className="mt-1.5 text-[12px] text-white/50 max-w-md">
              {mode === "file"
                ? t("支持 MP4 / MOV / WebM 原生倍速播放（0.5x ~ 3.0x），安装 ffmpeg 后支持 MKV / FLV / AVI / TS")
                : t("支持 HLS (.m3u8)、HTTP-FLV (.flv)、MPEG-TS (.ts) 以及基于 ffmpeg 的 RTMP / RTSP 直播流")}
            </p>
            {mode === "file" && (
              <button
                onClick={handlePickFile}
                className="mt-4 mac-btn-primary inline-flex items-center gap-1.5 text-[12px]"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{t("选择视频文件")}</span>
              </button>
            )}
          </div>
        )}

        {/* Drag Drop Overlay */}
        {isDraggingFile && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-black/75 backdrop-blur-sm border-2 border-dashed border-[var(--mac-accent)] m-2 rounded-xl pointer-events-none">
            <Upload className="w-9 h-9 text-[var(--mac-accent)] mb-2" />
            <div className="text-[14px] font-semibold text-white">{t("松开以播放视频文件")}</div>
          </div>
        )}

        {/* Loading Spinner */}
        {hasActiveMedia && isLoading && !errorMsg && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <div className="px-3.5 py-2 rounded-full bg-black/70 backdrop-blur-md border border-white/10 flex items-center gap-2 text-white/90 text-[12px]">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>{mode === "live" ? t("正在连接直播流…") : t("正在缓冲视频…")}</span>
            </div>
          </div>
        )}

        {/* Error Overlay */}
        {errorMsg && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center p-6 text-center bg-black/80 backdrop-blur-sm">
            <AlertCircle className="w-8 h-8 text-[var(--mac-red-bar)] mb-2.5" />
            <div className="text-[13px] font-medium text-white max-w-md">{errorMsg}</div>
            <div className="mt-3 flex items-center gap-2">
              {mode === "live" && activeLive && (
                <button
                  onClick={() => {
                    setErrorMsg(null);
                    setReloadNonce((n) => n + 1);
                  }}
                  className="mac-btn-primary inline-flex items-center gap-1.5 text-[12px]"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{t("重新连接")}</span>
                </button>
              )}
              {mode === "file" && localFile && (
                <button
                  onClick={() =>
                    invoke("open_video_external", { path: localFile.path }).catch(() => {})
                  }
                  className="mac-btn-secondary inline-flex items-center gap-1.5 text-[12px]"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{t("外部打开")}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Top Live Badge Overlay */}
        {hasActiveMedia && mode === "live" && activeLive && (
          <div
            className={`absolute top-3 left-3 right-3 z-10 flex items-center justify-between pointer-events-none transition-opacity duration-200 ${
              controlsVisible ? "opacity-100" : "opacity-0"
            }`}
          >
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-black/65 backdrop-blur-md border border-white/10 text-[11px] text-white">
              <span className="w-2 h-2 rounded-full bg-[var(--mac-red-bar)] animate-pulse" />
              <span className="font-semibold tracking-wide">LIVE</span>
              <span className="px-1.5 py-0.2 rounded bg-white/15 text-[10px] font-mono">
                {detectStreamBadge(activeLive.original_url)}
              </span>
              {activeLiveName && (
                <span className="text-white/80 max-w-[240px] truncate">{activeLiveName}</span>
              )}
            </div>
          </div>
        )}

        {/* Custom Bottom Control Bar */}
        {hasActiveMedia && (
          <div
            className={`absolute inset-x-0 bottom-0 z-20 px-3.5 pt-8 pb-3 bg-gradient-to-t from-black/90 via-black/55 to-transparent transition-opacity duration-200 ${
              controlsVisible ? "opacity-100" : "opacity-0 pointer-events-none"
            }`}
          >
            {/* Progress Bar (File Mode) */}
            {mode === "file" && (
              <div className="relative h-4 flex items-center group mb-1.5">
                <div className="w-full h-1 group-hover:h-1.5 transition-all rounded-full bg-white/20 overflow-hidden relative">
                  <div
                    className="absolute inset-y-0 left-0 bg-white/30 rounded-full"
                    style={{ width: `${bufferedPercent}%` }}
                  />
                  <div
                    className="absolute inset-y-0 left-0 bg-[var(--mac-accent)] rounded-full"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <input
                  type="range"
                  min={0}
                  max={duration || 0}
                  step={0.1}
                  value={Math.min(currentTime, duration || 0)}
                  onMouseDown={() => {
                    seekingRef.current = true;
                  }}
                  onMouseUp={() => {
                    seekingRef.current = false;
                  }}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setCurrentTime(next);
                    if (videoRef.current) {
                      videoRef.current.currentTime = next;
                    }
                  }}
                  aria-label={t("播放进度")}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                />
              </div>
            )}

            {/* Controls Row */}
            <div className="flex items-center justify-between gap-2 text-white">
              {/* Left controls */}
              <div className="flex items-center gap-1.5">
                <button
                  onClick={togglePlay}
                  className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                  title={isPlaying ? t("暂停") : t("播放")}
                >
                  {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                </button>

                {mode === "file" ? (
                  <>
                    <button
                      onClick={() => seekBy(-10)}
                      className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                      title={t("快退 10 秒")}
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => seekBy(10)}
                      className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                      title={t("快进 10 秒")}
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() => {
                      setErrorMsg(null);
                      setReloadNonce((n) => n + 1);
                    }}
                    className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                    title={t("刷新重连")}
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                )}

                {/* Volume */}
                <div className="flex items-center gap-1.5 ml-1">
                  <button
                    onClick={() => setMuted((m) => !m)}
                    className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                    title={muted ? t("取消静音") : t("静音")}
                  >
                    {muted || volume === 0 ? (
                      <VolumeX className="w-4 h-4" />
                    ) : (
                      <Volume2 className="w-4 h-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      setVolume(v);
                      if (v > 0 && muted) setMuted(false);
                    }}
                    aria-label={t("音量")}
                    className="w-16 h-1 accent-[var(--mac-accent)] cursor-pointer"
                  />
                </div>

                {/* Time / Live indicator */}
                <div className="ml-2 text-[11px] tabular-nums text-white/85">
                  {mode === "file" ? (
                    <span>
                      {formatClock(currentTime)} / {formatClock(duration)}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--mac-red-bar)]" />
                      <span>LIVE · {formatClock(currentTime)}</span>
                    </span>
                  )}
                </div>
              </div>

              {/* Right controls */}
              <div className="flex items-center gap-1.5">
                {/* Playback Rate Selector (File mode only) */}
                {mode === "file" && (
                  <div className="relative">
                    <button
                      onClick={() => setRateMenuOpen((v) => !v)}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold tabular-nums transition cursor-pointer ${
                        playbackRate !== 1
                          ? "bg-[var(--mac-accent)] text-white"
                          : "bg-white/12 text-white/90 hover:bg-white/20"
                      }`}
                      title={t("倍速播放")}
                    >
                      <Gauge className="w-3.5 h-3.5" />
                      <span>{formatRateLabel(playbackRate)}</span>
                    </button>

                    {rateMenuOpen && (
                      <div className="absolute right-0 bottom-full mb-2 py-1.5 w-24 rounded-xl bg-[#1e1e20]/95 backdrop-blur-xl border border-white/15 shadow-2xl z-30">
                        <div className="px-2.5 pb-1 mb-1 border-b border-white/10 text-[10px] font-medium text-white/50">
                          {t("播放倍速")}
                        </div>
                        <div className="max-h-52 overflow-y-auto">
                          {[...PLAYBACK_RATES].reverse().map((r) => (
                            <button
                              key={r}
                              onClick={() => changeRate(r)}
                              className={`w-full px-2.5 py-1 text-left text-[11px] tabular-nums flex items-center justify-between transition cursor-pointer ${
                                playbackRate === r
                                  ? "bg-[var(--mac-accent)] text-white font-semibold"
                                  : "text-white/85 hover:bg-white/10"
                              }`}
                            >
                              <span>{formatRateLabel(r)}</span>
                              {playbackRate === r && <Check className="w-3 h-3" />}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <button
                  onClick={() => setObjectFit((f) => (f === "contain" ? "cover" : "contain"))}
                  className="px-2 py-1 rounded-lg text-[11px] text-white/85 hover:bg-white/15 transition cursor-pointer"
                  title={t("切换画面填充")}
                >
                  {objectFit === "contain" ? t("适应") : t("铺满")}
                </button>

                <button
                  onClick={togglePiP}
                  className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                  title={t("画中画")}
                >
                  <PictureInPicture2 className="w-4 h-4" />
                </button>

                <button
                  onClick={toggleFullscreen}
                  className="p-1.5 rounded-lg hover:bg-white/15 transition cursor-pointer"
                  title={isFullscreen ? t("退出全屏") : t("全屏")}
                >
                  {isFullscreen ? (
                    <Minimize className="w-4 h-4" />
                  ) : (
                    <Maximize className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Quick Speed Pill Bar for File Mode (Always reachable even when controls fade) */}
      {mode === "file" && localFile && (
        <div className="mac-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[12px] text-[var(--mac-text-secondary)]">
            <Gauge className="w-3.5 h-3.5 text-[var(--mac-accent)]" />
            <span className="font-medium text-[var(--mac-text)]">{t("倍速播放")}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {PLAYBACK_RATES.map((r) => (
              <button
                key={r}
                onClick={() => changeRate(r)}
                className={`px-2 py-0.5 rounded-[6px] text-[11px] font-medium tabular-nums transition cursor-pointer ${
                  playbackRate === r
                    ? "bg-[var(--mac-accent)] text-white shadow-xs"
                    : "bg-[var(--mac-grouped)] text-[var(--mac-text-secondary)] hover:text-[var(--mac-text)] hover:bg-[var(--mac-hover)]"
                }`}
              >
                {formatRateLabel(r)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Bottom History / Bookmarks Card */}
      {mode === "file" ? (
        <div className="mac-card p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--mac-text)]">
              <History className="w-4 h-4 text-[var(--mac-accent)]" />
              <span>{t("最近播放")}</span>
              <span className="text-[11px] font-normal text-[var(--mac-text-tertiary)] tabular-nums">
                ({recentFiles.length})
              </span>
            </div>
            {recentFiles.length > 0 && (
              <button
                onClick={() => {
                  setRecentFiles([]);
                  saveRecentFiles([]);
                }}
                className="text-[11px] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-red)] transition cursor-pointer"
              >
                {t("清空记录")}
              </button>
            )}
          </div>

          {recentFiles.length === 0 ? (
            <div className="py-5 text-center text-[12px] text-[var(--mac-text-tertiary)]">
              {t("暂无最近播放的视频文件")}
            </div>
          ) : (
            <div className="divide-y divide-[var(--mac-divider)]">
              {recentFiles.map((item) => {
                const isCurrent = localFile?.path === item.path;
                return (
                  <div
                    key={item.path}
                    className="py-2 flex items-center justify-between gap-3 group"
                  >
                    <button
                      onClick={() => openLocalPath(item.path)}
                      className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase shrink-0 ${
                          isCurrent
                            ? "bg-[var(--mac-accent)] text-white"
                            : "bg-[var(--mac-grouped)] text-[var(--mac-text-secondary)]"
                        }`}
                      >
                        {item.ext || "VID"}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-[12px] font-medium truncate ${
                            isCurrent
                              ? "text-[var(--mac-accent)]"
                              : "text-[var(--mac-text)] group-hover:text-[var(--mac-accent)]"
                          }`}
                          title={item.path}
                        >
                          {item.name}
                        </div>
                        <div className="text-[11px] text-[var(--mac-text-tertiary)] tabular-nums truncate">
                          {formatBytes(item.size_bytes)} · {item.path}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => openLocalPath(item.path)}
                        className="mac-btn-secondary px-2 py-1 text-[11px] inline-flex items-center gap-1"
                      >
                        <Play className="w-3 h-3" />
                        <span>{t("播放")}</span>
                      </button>
                      <button
                        onClick={() =>
                          invoke("reveal_in_finder", { path: item.path }).catch(() => {})
                        }
                        className="p-1.5 rounded-[7px] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-text)] hover:bg-[var(--mac-hover)] transition cursor-pointer"
                        title={t("在 Finder 中显示")}
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => {
                          setRecentFiles((prev) => {
                            const next = prev.filter((r) => r.path !== item.path);
                            saveRecentFiles(next);
                            return next;
                          });
                        }}
                        className="p-1.5 rounded-[7px] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-red)] hover:bg-[var(--mac-red-soft)] transition cursor-pointer"
                        title={t("移除")}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="mac-card p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--mac-text)]">
              <Bookmark className="w-4 h-4 text-[var(--mac-accent)]" />
              <span>{t("收藏的直播源")}</span>
              <span className="text-[11px] font-normal text-[var(--mac-text-tertiary)] tabular-nums">
                ({liveSources.length})
              </span>
            </div>
          </div>

          {liveSources.length === 0 ? (
            <div className="py-5 text-center text-[12px] text-[var(--mac-text-tertiary)]">
              {t("暂无收藏的直播源，输入地址后点击「收藏当前流」即可保存")}
            </div>
          ) : (
            <div className="divide-y divide-[var(--mac-divider)]">
              {liveSources.map((src) => {
                const isCurrent = activeLive?.original_url === src.url;
                return (
                  <div
                    key={src.id}
                    className="py-2 flex items-center justify-between gap-3 group"
                  >
                    <button
                      onClick={() => playLiveUrl(src.url, src.name)}
                      className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase shrink-0 ${
                          isCurrent
                            ? "bg-[var(--mac-red-bar)] text-white"
                            : "bg-[var(--mac-grouped)] text-[var(--mac-text-secondary)]"
                        }`}
                      >
                        {detectStreamBadge(src.url)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-[12px] font-medium truncate ${
                            isCurrent
                              ? "text-[var(--mac-accent)]"
                              : "text-[var(--mac-text)] group-hover:text-[var(--mac-accent)]"
                          }`}
                        >
                          {src.name}
                        </div>
                        <div className="text-[11px] text-[var(--mac-text-tertiary)] font-mono truncate">
                          {src.url}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => playLiveUrl(src.url, src.name)}
                        className="mac-btn-secondary px-2 py-1 text-[11px] inline-flex items-center gap-1"
                      >
                        <Play className="w-3 h-3" />
                        <span>{t("播放")}</span>
                      </button>
                      <button
                        onClick={() => copyText(src.id, src.url)}
                        className="p-1.5 rounded-[7px] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-text)] hover:bg-[var(--mac-hover)] transition cursor-pointer"
                        title={t("复制地址")}
                      >
                        {copiedId === src.id ? (
                          <Check className="w-3.5 h-3.5 text-[var(--mac-green)]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <button
                        onClick={() => {
                          setLiveSources((prev) => {
                            const next = prev.filter((item) => item.id !== src.id);
                            saveLiveSources(next);
                            return next;
                          });
                        }}
                        className="p-1.5 rounded-[7px] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-red)] hover:bg-[var(--mac-red-soft)] transition cursor-pointer"
                        title={t("删除")}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
