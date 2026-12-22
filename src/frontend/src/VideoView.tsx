import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { videoUrl, type VideoHourInfo } from "./api";
import { audioToVideoPosition, canSwitchToVideo, clampPosition, videoToAudioPosition } from "./media-switch";
import type { PlaybackState } from "./useWavesurfer";

export type MediaMode = "audio" | "video";

/** The slice of the wavesurfer hook the switch needs. */
export interface SwitchableAudio {
  getPlaybackState: () => PlaybackState;
  setPlaybackState: (state: Partial<PlaybackState>) => void;
  setMuted: (muted: boolean) => void;
}

// Safety net so a media element that never fires its event cannot hang the switch.
const EVENT_TIMEOUT_MS = 4000;

function once(el: HTMLMediaElement, event: string): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      el.removeEventListener(event, done);
      resolve();
    };
    const timer = setTimeout(done, EVENT_TIMEOUT_MS);
    el.addEventListener(event, done);
  });
}

/**
 * Audio <-> Video switch at the same position. The audio companion is the video
 * file's audio track, so only av_offset_ms separates the two timelines.
 * switchTo() must be called straight from a click handler: every step runs in
 * that gesture's async chain (play() after the awaits relies on sticky user
 * activation).
 */
export function useMediaSwitch(
  audio: SwitchableAudio,
  info: VideoHourInfo | null,
  enabled: boolean,
  loadSeq = 0,
) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [mode, setMode] = useState<MediaMode>("audio");
  const [busy, setBusy] = useState(false);
  const modeRef = useRef<MediaMode>("audio");
  // True from a Load click until the video info of THAT load has arrived.
  const pendingAutoRef = useRef(false);
  const infoRef = useRef(info);
  infoRef.current = info;
  const audioRef = useRef(audio);
  audioRef.current = audio;

  const applyMode = useCallback((m: MediaMode) => {
    modeRef.current = m;
    setMode(m);
  }, []);

  const toVideo = useCallback(async () => {
    const v = videoRef.current;
    const cur = infoRef.current;
    if (!v || !cur || !canSwitchToVideo(cur)) return;
    const a = audioRef.current;
    const st = a.getPlaybackState();
    a.setPlaybackState({ playing: false });
    a.setMuted(true);
    const url = videoUrl(cur.url as string);
    if (v.getAttribute("src") !== url) v.src = url;
    if (v.readyState < 1) await once(v, "loadedmetadata");
    v.playbackRate = st.rate;
    v.volume = st.volume;
    v.currentTime = audioToVideoPosition(st.time, cur.av_offset_ms, v.duration || cur.duration_seconds);
    await once(v, "seeked");
    applyMode("video");
    if (st.playing) {
      try {
        await v.play();
      } catch {
        // autoplay refused: stay paused at the right position
      }
    }
  }, [applyMode]);

  const toAudio = useCallback(() => {
    const v = videoRef.current;
    const a = audioRef.current;
    if (!v) {
      a.setMuted(false);
      applyMode("audio");
      return;
    }
    const playing = !v.paused;
    const state: PlaybackState = {
      time: videoToAudioPosition(v.currentTime, infoRef.current?.av_offset_ms),
      rate: v.playbackRate,
      volume: v.volume,
      playing,
    };
    v.pause();
    a.setMuted(false);
    a.setPlaybackState(state);
    applyMode("audio");
  }, [applyMode]);

  const switchTo = useCallback(
    async (target: MediaMode) => {
      if (target === modeRef.current || busy) return;
      setBusy(true);
      try {
        if (target === "video") await toVideo();
        else toAudio();
      } finally {
        setBusy(false);
      }
    },
    [busy, toVideo, toAudio],
  );

  // Not a video stream, or the new hour has no finished video: fall back to audio.
  const canVideo = enabled && canSwitchToVideo(info);
  // Each Load click re-arms the default: show the video as soon as the info of
  // this load says the hour is final. Later info changes (the 30 s re-poll that
  // enables the Video button, live polls) never switch by themselves.
  useEffect(() => {
    pendingAutoRef.current = true;
  }, [loadSeq]);
  useEffect(() => {
    if (!pendingAutoRef.current || info === null) return;
    pendingAutoRef.current = false;
    if (canVideo && modeRef.current === "audio") {
      setBusy(true);
      void toVideo().finally(() => setBusy(false));
    }
  }, [info, canVideo, loadSeq, toVideo]);
  useEffect(() => {
    if (!canVideo && modeRef.current === "video") {
      videoRef.current?.pause();
      audioRef.current.setMuted(false);
      applyMode("audio");
    }
  }, [canVideo, applyMode]);

  // Hour/day changed while the video shows: keep the mode, point the video at the new file.
  const url = canVideo ? (info?.url as string) : null;
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !url || modeRef.current !== "video") return;
    const next = videoUrl(url);
    if (v.getAttribute("src") !== next) v.src = next;
  }, [url]);

  // Play state of the <video> (drives the shared play/pause button).
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const sync = () => setPlaying(!v.paused);
    v.addEventListener("play", sync);
    v.addEventListener("pause", sync);
    v.addEventListener("ended", sync);
    sync();
    return () => {
      v.removeEventListener("play", sync);
      v.removeEventListener("pause", sync);
      v.removeEventListener("ended", sync);
    };
  }, [enabled]);
  // Same behaviour as the audio skip buttons: relative jump clamped to the
  // file (no hour change), play state and rate untouched.
  const skip = useCallback((seconds: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = clampPosition(v.currentTime + seconds, v.duration);
  }, []);
  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
  }, []);

  return { videoRef, mode, switchTo, busy, canVideo, togglePlay, skip, playing };
}

/**
 * The <video> element. It stays mounted (hidden) while the audio shows so the
 * switch can load and seek it inside the click gesture.
 */
export default function VideoView({
  videoRef,
  hidden,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  hidden: boolean;
}) {
  return (
    <video
      id="videoPlayer"
      ref={videoRef}
      controls
      playsInline
      preload="metadata"
      data-testid="video-player"
      style={{ display: hidden ? "none" : "block", width: "100%", maxHeight: "70vh", background: "#000" }}
    />
  );
}
