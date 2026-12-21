import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRef } from "react";

const calls: string[] = [];
const inst = {
  t: 12.5,
  getCurrentTime() {
    return this.t;
  },
  getPlaybackRate: () => 1.5,
  getVolume: () => 0.4,
  isPlaying: () => true,
  setPlaybackRate: (r: number) => calls.push(`rate:${r}`),
  setVolume: (v: number) => calls.push(`vol:${v}`),
  setTime: (t: number) => calls.push(`time:${t}`),
  play: () => {
    calls.push("play");
    return Promise.resolve();
  },
  pause: () => calls.push("pause"),
  setMuted: (m: boolean) => calls.push(`mute:${m}`),
  registerPlugin: (p: unknown) => p,
  on: () => {},
  getWrapper: () => document.createElement("div"),
  destroy: () => {},
};
vi.mock("wavesurfer.js", () => ({ default: { create: () => inst } }));
vi.mock("wavesurfer.js/dist/plugins/regions.esm.js", () => ({
  default: { create: () => ({ clearRegions: () => {} }) },
}));

import { useWavesurfer } from "./useWavesurfer";

function mountHook() {
  return renderHook(() => {
    const h = useWavesurfer();
    // Attach a container during render so the mount effect creates the instance.
    const holder = useRef(document.createElement("div"));
    if (!h.containerRef.current) {
      (h.containerRef as { current: HTMLDivElement | null }).current = holder.current;
    }
    return h;
  });
}

describe("playback state helpers", () => {
  it("reads position, speed, volume and play state", () => {
    const { result } = mountHook();
    expect(result.current.getPlaybackState()).toEqual({ time: 12.5, rate: 1.5, volume: 0.4, playing: true });
  });
  it("applies a state (rate, volume, time clamped at 0, then play)", () => {
    calls.length = 0;
    const { result } = mountHook();
    result.current.setPlaybackState({ time: -3, rate: 2, volume: 0.7, playing: true });
    expect(calls).toEqual(["rate:2", "vol:0.7", "time:0", "play"]);
    calls.length = 0;
    result.current.setPlaybackState({ playing: false });
    expect(calls).toEqual(["pause"]);
  });
  it("mutes and unmutes", () => {
    calls.length = 0;
    const { result } = mountHook();
    result.current.setMuted(true);
    result.current.setMuted(false);
    expect(calls).toEqual(["mute:true", "mute:false"]);
  });
});
