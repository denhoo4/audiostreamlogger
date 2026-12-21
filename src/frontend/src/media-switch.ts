// Pure position math for the Audio <-> Video switch. The audio companion is
// the video file's audio track, so both files share one timeline except for
// av_offset_ms: the start_time of the audio stream in the final video file
// (>= 0). video_pos = audio_pos + offset, audio_pos = max(0, video_pos - offset).
import type { VideoHourInfo } from "./api";

function offsetSeconds(offsetMs: number | null | undefined): number {
  return Number.isFinite(offsetMs) ? Math.max(0, offsetMs as number) / 1000 : 0;
}

/** Clamp a position to [0, duration]; a missing/zero duration only clamps at 0. */
export function clampPosition(sec: number, duration?: number | null): number {
  const t = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  return duration && duration > 0 ? Math.min(t, duration) : t;
}

export function audioToVideoPosition(
  audioSec: number,
  offsetMs: number | null | undefined,
  videoDuration?: number | null,
): number {
  return clampPosition(audioSec + offsetSeconds(offsetMs), videoDuration);
}

export function videoToAudioPosition(
  videoSec: number,
  offsetMs: number | null | undefined,
  audioDuration?: number | null,
): number {
  return clampPosition(videoSec - offsetSeconds(offsetMs), audioDuration);
}

/** The toggle is enabled only for a finished, single-file video of the hour. */
export function canSwitchToVideo(info: VideoHourInfo | null | undefined): boolean {
  return !!info && info.available === true && info.final === true && !!info.url;
}
