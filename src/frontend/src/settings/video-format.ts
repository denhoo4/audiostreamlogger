// Formatting helpers for video streams in the settings UI.

/** Default assumed video bitrate (kbit/s) until a Test or recording measured one. */
export const DEFAULT_VIDEO_KBPS = 5000;

interface VideoLike {
  videoCodec?: unknown;
  width?: unknown;
  height?: unknown;
  fps?: unknown;
  audioCodec?: unknown;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;

/** e.g. "1080p25 h264 + aac"; null when nothing usable is known. */
export function describeVideoProbe(v: VideoLike | null | undefined): string | null {
  if (!v) return null;
  const height = num(v.height);
  const fps = num(v.fps);
  const res = height
    ? `${height}p${fps ? String(Math.round(fps * 100) / 100) : ""}`
    : null;
  const parts = [res, str(v.videoCodec)].filter((p): p is string => p !== null);
  const video = parts.join(" ");
  const audio = str(v.audioCodec);
  if (video && audio) return `${video} + ${audio}`;
  return video || audio;
}

/** Storage per day in GB for a bitrate in kbit/s. */
export function gbPerDay(kbps: number): number {
  return (kbps * 1000 * 86400) / 8 / 1e9;
}

/** "54 GB" / "3.4 GB" style number. */
export function formatGb(gb: number): string {
  return gb >= 10 ? `${Math.round(gb)} GB` : `${Math.round(gb * 10) / 10} GB`;
}

/** Estimate sentence for the retention field of a video stream. */
export function retentionEstimateText(kbps: number | null, retentionHours: number | null): string {
  const rate = kbps && kbps > 0 ? kbps : DEFAULT_VIDEO_KBPS;
  const day = gbPerDay(rate);
  const base = `Estimated ${formatGb(day)} per day at ${rate} kbps${kbps ? "" : " (assumed)"}`;
  if (retentionHours == null) return `${base}; global retention applies.`;
  return `${base}; about ${formatGb((day * retentionHours) / 24)} for ${retentionHours} h retention.`;
}
