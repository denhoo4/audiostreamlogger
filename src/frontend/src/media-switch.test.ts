import { describe, expect, it } from "vitest";
import {
  audioToVideoPosition,
  canSwitchToVideo,
  clampPosition,
  videoToAudioPosition,
} from "./media-switch";

describe("media-switch", () => {
  it("shifts by the av offset in both directions", () => {
    expect(audioToVideoPosition(100, 80)).toBeCloseTo(100.08);
    expect(videoToAudioPosition(100.08, 80)).toBeCloseTo(100);
  });
  it("round-trips within the offset", () => {
    expect(videoToAudioPosition(audioToVideoPosition(1234.5, 250), 250)).toBeCloseTo(1234.5);
  });
  it("treats missing/negative offsets as 0", () => {
    expect(audioToVideoPosition(10, null)).toBe(10);
    expect(audioToVideoPosition(10, undefined)).toBe(10);
    expect(audioToVideoPosition(10, -500)).toBe(10);
  });
  it("never returns a negative audio position", () => {
    expect(videoToAudioPosition(0.02, 80)).toBe(0);
  });
  it("clamps to the duration", () => {
    expect(clampPosition(5000, 3600)).toBe(3600);
    expect(clampPosition(-1, 3600)).toBe(0);
    expect(clampPosition(NaN)).toBe(0);
    expect(audioToVideoPosition(3599.99, 80, 3600)).toBe(3600);
  });
  it("canSwitchToVideo requires available + final + url", () => {
    expect(canSwitchToVideo(null)).toBe(false);
    expect(canSwitchToVideo({ available: false, final: false })).toBe(false);
    expect(canSwitchToVideo({ available: true, final: false, url: "/video/a/b.ts" })).toBe(false);
    expect(canSwitchToVideo({ available: true, final: true, url: "/video/a/b.mkv" })).toBe(true);
    expect(canSwitchToVideo({ available: true, final: true, url: "/video/a/b.mp4" })).toBe(true);
  });
});
