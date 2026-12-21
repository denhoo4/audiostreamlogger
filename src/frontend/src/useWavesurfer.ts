import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import WaveSurfer from "wavesurfer.js";
import RegionsPlugin, {
  type Region,
} from "wavesurfer.js/dist/plugins/regions.esm.js";
import { notifyUnauthorized } from "./auth/unauthorized";

// Recovered visual config from the old minified bundle (frontend/web/main.js):
//   WaveSurfer.create({ container: "#waveform", waveColor: "violet",
//     progressColor: "purple", normalize: true }).registerPlugin(RegionsPlugin.create())
// No barWidth/barGap/barHeight/cursorColor/height were set by the old app, so
// wavesurfer defaults apply (continuous waveform, default height 128). Do NOT
// add bar styling: matching the old look means leaving these at default. These
// option names (waveColor/progressColor/normalize) are unchanged in v8.
export const WAVE_COLOR = "violet";
export const PROGRESS_COLOR = "purple";
export const NORMALIZE = true;

// Recovered scroll-to-zoom mapping from the old minified bundle
// (frontend/web/main.js): the wheel handler read only the SIGN of deltaY and
// stepped minPxPerSec by a fixed 5 px/sec per event, clamped at a lower bound of
// 0 (fit-to-container), with NO upper clamp:
//   e.deltaY < 0 ? (zoom += 5) : (zoom = Math.max(0, zoom - 5))
export const ZOOM_STEP = 5;
export const ZOOM_MIN = 0;

/**
 * Pure zoom-step helper replicating the old app's wheel mapping. Given the
 * current minPxPerSec and a wheel `deltaY`, return the next minPxPerSec:
 * wheel up (`deltaY < 0`) zooms in (+step); otherwise zoom out (-step) clamped
 * at ZOOM_MIN. Only the sign of `deltaY` matters (magnitude is ignored), exactly
 * like the old bundle.
 */
export function nextZoom(current: number, deltaY: number): number {
  return deltaY < 0
    ? current + ZOOM_STEP
    : Math.max(ZOOM_MIN, current - ZOOM_STEP);
}

/** M:SS formatter matching the old app (rounded seconds). */
export function formatTime(seconds: number): string {
  const s = Math.round(seconds);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

/** Transport state carried between the audio player and the video view. */
export interface PlaybackState {
  /** Position in seconds. */
  time: number;
  /** Playback speed (1 = normal). */
  rate: number;
  /** Volume 0..1. */
  volume: number;
  playing: boolean;
}
export interface UseWavesurfer {
  containerRef: RefObject<HTMLDivElement | null>;
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  hasRegion: boolean;
  /** True from the start of load() until WaveSurfer fires 'ready' (or 'error'). */
  isLoading: boolean;
  /** True when the last load() failed (WaveSurfer 'error'); cleared on the next load(). */
  loadError: boolean;
  /**
   * Load a recording. `peaks` supplies precomputed waveform data (past hours).
   * `duration` supplies an EXPLICIT track length in seconds — used for the
   * live/current hour, whose growing headerless mp3 has no reliable media
   * duration; passing it gives WaveSurfer a finite timeline so
   * getDuration()/seekTo()/skip() work. When `duration` is given WITHOUT peaks
   * WaveSurfer still fetches + decodes the audio to draw the real waveform.
   */
  load: (audioUrl: string, peaks?: number[][], duration?: number) => void;
  playPause: () => void;
  skip: (seconds: number) => void;
  seekTo: (progress: number) => void;
  pause: () => void;
  /** Reset routine (old "st()"): clear region, seek 0, pause. */
  reset: () => void;
  /** Create/extend the selection region from the current playhead (Start button). */
  selectionStart: () => void;
  /** Create/extend the selection region from the current playhead (End button). */
  selectionEnd: () => void;
  /** Remove the selection region (Delete button). */
  deleteRegion: () => void;
  /** Play only the current selection region (Play Selection button). */
  playRegion: () => void;
  /** Current selection region bounds in seconds, or null if none. */
  getRegion: () => { start: number; end: number } | null;
  /** Snapshot of position, speed, volume and play state (for the Audio/Video switch). */
  getPlaybackState: () => PlaybackState;
  /** Apply a (partial) state; `playing` true/false plays/pauses. Position is clamped to >= 0. */
  setPlaybackState: (state: Partial<PlaybackState>) => void;
  /** Mute/unmute the audio element (audio stays loaded while the video shows). */
  setMuted: (muted: boolean) => void;
}

/**
 * Creates and manages a single WaveSurfer v8 instance with the Regions plugin,
 * reproducing the behaviors recovered from the legacy bundle. A single region
 * exists at a time (the old "rt" variable). The public API this hook uses is
 * unchanged from v7 (create/registerPlugin/load/zoom/skip/seekTo/setTime/
 * getDuration/getCurrentTime/getWrapper/getScroll + the regions addRegion/
 * clearRegions/setOptions/start/end); v8 only widened some return types to
 * promises (load/play/playPause) — all called fire-and-forget here.
 */
const PROBE_INTERVAL_MS = 10_000;
let lastProbe = 0;

/**
 * After an audio load error, check (at most once per 10 s) whether the
 * frontend-user session ended; if so raise the unauthorized event. Otherwise
 * the existing "Failed to load the recording" path is all that happens.
 */
export async function probeSession(now: number = Date.now()): Promise<void> {
  if (now - lastProbe < PROBE_INTERVAL_MS) return;
  lastProbe = now;
  try {
    const res = await fetch(`${window.location.origin}/auth/app/me`, { credentials: "same-origin" });
    if (!res.ok) return;
    const me = (await res.json()) as { authenticated?: boolean; loginRequired?: boolean };
    if (me.loginRequired && !me.authenticated) notifyUnauthorized();
  } catch {
    // network trouble: leave the normal error message in place
  }
}

/** Test hook. */
export function resetProbeForTests(): void {
  lastProbe = 0;
}

export function useWavesurfer(): UseWavesurfer {
  const containerRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const regionsRef = useRef<ReturnType<typeof RegionsPlugin.create> | null>(
    null,
  );
  const regionRef = useRef<Region | null>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [hasRegion, setHasRegion] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);

  // When a selection is being played, the region's end (seconds). The
  // timeupdate guard pauses playback once currentTime reaches it, then clears
  // this back to null. null means "normal playback" (never auto-paused).
  const playingRegionEndRef = useRef<number | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    const regions = RegionsPlugin.create();
    const ws = WaveSurfer.create({
      container: containerRef.current,
      waveColor: WAVE_COLOR,
      progressColor: PROGRESS_COLOR,
      normalize: NORMALIZE,
    });
    ws.registerPlugin(regions);

    wsRef.current = ws;
    regionsRef.current = regions;

    const onTimeupdate = (t: number) => {
      setCurrentTime(t);
      // Play-selection guard: once the playhead reaches the region end, pause
      // and stop guarding so normal playback afterwards is never truncated.
      const end = playingRegionEndRef.current;
      if (end != null && t >= end) {
        playingRegionEndRef.current = null;
        ws.pause();
      }
    };
    const onReady = (d: number) => {
      setDuration(d);
      setCurrentTime(ws.getCurrentTime());
      setIsLoading(false);
      setLoadError(false);
    };
    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    const onFinish = () => {
      ws.setTime(0);
      setCurrentTime(0);
      setIsPlaying(false);
      playingRegionEndRef.current = null;
    };
    // v8 passes the error as [error: Error]; we intentionally ignore the arg.
    // A load() superseded by a newer load() (the live-hour poll) does NOT emit
    // 'error' in v8 (it only rejects the returned promise with AbortError), so
    // this handler never fires spuriously on a poll tick.
    const onError = () => {
      setIsLoading(false);
      setLoadError(true);
      // The audio element cannot see an HTTP status: ask the server whether
      // the session is gone (rate-limited) so the login wall can take over.
      void probeSession();
    };

    ws.on("timeupdate", onTimeupdate);
    ws.on("audioprocess", onTimeupdate);
    ws.on("ready", onReady);
    ws.on("play", onPlay);
    ws.on("pause", onPause);
    ws.on("finish", onFinish);
    ws.on("error", onError);

    // Mouse interactions scoped to the waveform element only (not the page):
    //   double-click  -> play
    //   right-click    -> pause (and suppress the browser context menu)
    const container = containerRef.current;
    const onDblClick = () => ws.play();
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      ws.pause();
    };
    // Mouse-wheel scroll-to-zoom, replicating the old bundle's feel (sign-only
    // deltaY, fixed 5 px/sec step, lower clamp at 0) plus the user's explicit
    // ask to anchor the zoom at the point under the cursor. zoom() throws if no
    // audio is loaded (v7 and v8 alike), so guard on getDuration() first.
    const onWheel = (e: WheelEvent) => {
      const duration = ws.getDuration();
      if (!duration) return; // nothing decoded: let the page scroll
      e.preventDefault();

      const scrollEl = ws.getWrapper().parentElement;
      if (!scrollEl) {
        ws.zoom(nextZoom(ws.options.minPxPerSec ?? 0, e.deltaY));
        return;
      }

      // Effective px/sec before zoom (minPxPerSec===0 means fit-to-container,
      // so derive it from the rendered width).
      const oldPx =
        ws.options.minPxPerSec || ws.getWrapper().scrollWidth / duration;
      const newPx = nextZoom(ws.options.minPxPerSec ?? 0, e.deltaY);

      const width = scrollEl.clientWidth;
      const x = e.clientX - scrollEl.getBoundingClientRect().left;
      const pointerTime = (ws.getScroll() + x) / oldPx;
      const newLeftSec = (width / newPx) * (x / width);

      if (newPx * duration < width) {
        // New zoom is narrower than the container: nothing to anchor.
        ws.zoom(width / duration);
        scrollEl.scrollLeft = 0;
      } else {
        ws.zoom(newPx);
        scrollEl.scrollLeft = (pointerTime - newLeftSec) * newPx;
      }
    };
    container.addEventListener("dblclick", onDblClick);
    container.addEventListener("contextmenu", onContextMenu);
    container.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      container.removeEventListener("dblclick", onDblClick);
      container.removeEventListener("contextmenu", onContextMenu);
      container.removeEventListener("wheel", onWheel);
      ws.destroy();
      wsRef.current = null;
      regionsRef.current = null;
      regionRef.current = null;
    };
  }, []);

  const load = useCallback(
    (audioUrl: string, peaks?: number[][], duration?: number) => {
      const ws = wsRef.current;
      if (!ws) return;
      // Enter the loading state AFTER any preceding reset()/clear so the overlay
      // shows until 'ready' (or 'error') fires for this load.
      setIsLoading(true);
      setLoadError(false);
      // WaveSurfer's load() positional signature is unchanged in v8:
      // load(url, channelData?, duration?). Pass only the arguments we have so
      // the live hour (explicit duration, no peaks: url + undefined + duration)
      // still fetches + decodes the growing mp3 for the waveform while getting a
      // finite timeline, past hours keep their precomputed peaks, and the
      // no-extra-info fallback stays load(url).
      //
      // v8 contract: load() returns a Promise<void> that REJECTS with a
      // DOMException AbortError when a newer load() supersedes it before it
      // completes — which the live-hour LIVE_POLL_MS reload does on every tick.
      // This is normal control flow (no 'error' event is emitted for it). Keep
      // these calls FIRE-AND-FORGET: do NOT await or .catch() them. v8 attaches
      // its own no-op rejection handler to the same returned promise, so an
      // unawaited superseded load produces no unhandled-rejection noise;
      // awaiting would surface AbortError on every poll.
      if (peaks && duration !== undefined) {
        ws.load(audioUrl, peaks, duration);
      } else if (peaks) {
        ws.load(audioUrl, peaks);
      } else if (duration !== undefined) {
        ws.load(audioUrl, undefined, duration);
      } else {
        ws.load(audioUrl);
      }
    },
    [],
  );

  const playPause = useCallback(() => {
    // A manual transport cancels any pending play-selection auto-pause.
    playingRegionEndRef.current = null;
    wsRef.current?.playPause();
  }, []);

  const skip = useCallback((seconds: number) => {
    playingRegionEndRef.current = null;
    wsRef.current?.skip(seconds);
  }, []);

  const seekTo = useCallback((progress: number) => {
    playingRegionEndRef.current = null;
    wsRef.current?.seekTo(progress);
  }, []);

  const pause = useCallback(() => {
    playingRegionEndRef.current = null;
    wsRef.current?.pause();
  }, []);

  const clearRegions = useCallback(() => {
    regionsRef.current?.clearRegions();
    regionRef.current = null;
    setHasRegion(false);
  }, []);

  const reset = useCallback(() => {
    playingRegionEndRef.current = null;
    clearRegions();
    wsRef.current?.seekTo(0);
    wsRef.current?.pause();
    setCurrentTime(0);
  }, [clearRegions]);

  const createRegion = useCallback((start: number, end: number) => {
    const regions = regionsRef.current;
    if (!regions) return;
    const region = regions.addRegion({
      start,
      end,
      drag: true,
      resize: true,
    });
    regionRef.current = region;
    setHasRegion(true);
  }, []);

  // Selection Start (#createStartButton): t = currentTime.
  // If a region exists: if t < region.end set start = t, else set start = t, end = t+10.
  // If no region: create { start: t, end: t+10 }.
  const selectionStart = useCallback(() => {
    const ws = wsRef.current;
    if (!ws) return;
    const t = ws.getCurrentTime();
    const region = regionRef.current;
    if (region) {
      if (t < region.end) {
        region.setOptions({ start: t, end: region.end });
      } else {
        region.setOptions({ start: t, end: t + 10 });
      }
    } else {
      createRegion(t, t + 10);
    }
  }, [createRegion]);

  // Selection End (#createEndButton): t = currentTime.
  // If a region exists: if region.start < t set end = t, else set start = t-10, end = t.
  // If no region: create { start: t-10, end: t }.
  const selectionEnd = useCallback(() => {
    const ws = wsRef.current;
    if (!ws) return;
    const t = ws.getCurrentTime();
    const region = regionRef.current;
    if (region) {
      if (region.start < t) {
        region.setOptions({ start: region.start, end: t });
      } else {
        region.setOptions({ start: t - 10, end: t });
      }
    } else {
      createRegion(t - 10, t);
    }
  }, [createRegion]);

  const deleteRegion = useCallback(() => {
    clearRegions();
  }, [clearRegions]);

  // Play ONLY the current selection: seek to its start and play. The auto-pause
  // at the region end is guaranteed by the timeupdate guard above
  // (playingRegionEndRef), which is version-independent and does not rely on
  // the regions plugin's region.play() stopping at the region end on its own
  // (v7's region.play() vs v8's region.play(stopAtEnd?) differ — the guard
  // sidesteps that difference entirely).
  const playRegion = useCallback(() => {
    const ws = wsRef.current;
    const region = regionRef.current;
    if (!ws || !region) return;
    playingRegionEndRef.current = region.end;
    ws.setTime(region.start);
    ws.play();
  }, []);

  const getRegion = useCallback(() => {
    const region = regionRef.current;
    if (!region) return null;
    return { start: region.start, end: region.end };
  }, []);

  const getPlaybackState = useCallback((): PlaybackState => {
    const ws = wsRef.current;
    if (!ws) return { time: 0, rate: 1, volume: 1, playing: false };
    return {
      time: ws.getCurrentTime(),
      rate: typeof ws.getPlaybackRate === "function" ? ws.getPlaybackRate() : 1,
      volume: typeof ws.getVolume === "function" ? ws.getVolume() : 1,
      playing: typeof ws.isPlaying === "function" ? ws.isPlaying() : false,
    };
  }, []);
  const setPlaybackState = useCallback((state: Partial<PlaybackState>) => {
    const ws = wsRef.current;
    if (!ws) return;
    playingRegionEndRef.current = null;
    if (state.rate !== undefined && typeof ws.setPlaybackRate === "function") {
      ws.setPlaybackRate(state.rate);
    }
    if (state.volume !== undefined && typeof ws.setVolume === "function") {
      ws.setVolume(state.volume);
    }
    if (state.time !== undefined) ws.setTime(Math.max(0, state.time));
    if (state.playing === true) void ws.play();
    else if (state.playing === false) ws.pause();
  }, []);
  const setMuted = useCallback((muted: boolean) => {
    const ws = wsRef.current;
    if (ws && typeof ws.setMuted === "function") ws.setMuted(muted);
  }, []);
  return {
    containerRef,
    currentTime,
    duration,
    isPlaying,
    hasRegion,
    isLoading,
    loadError,
    load,
    playPause,
    skip,
    seekTo,
    pause,
    reset,
    selectionStart,
    selectionEnd,
    deleteRegion,
    playRegion,
    getRegion,
    getPlaybackState,
    setPlaybackState,
    setMuted,
  };
}
