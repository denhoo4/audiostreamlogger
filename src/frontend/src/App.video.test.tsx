import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithMantine } from "./test/render-with-mantine";

// --- fake wavesurfer: records transport + carries a playback state ---------
const wsState = { time: 0, rate: 1, volume: 1, playing: false, muted: false };
const wsLoads: string[] = [];
const wsCalls: string[] = [];
vi.mock("wavesurfer.js", () => {
  class FakeWaveSurfer {
    static create() {
      return new FakeWaveSurfer();
    }
    registerPlugin<T>(p: T): T {
      return p;
    }
    on() {}
    load(url: string) {
      wsLoads.push(url);
      return Promise.resolve();
    }
    playPause() {
      return Promise.resolve();
    }
    play() {
      wsState.playing = true;
      wsCalls.push("play");
      return Promise.resolve();
    }
    pause() {
      wsState.playing = false;
      wsCalls.push("pause");
    }
    skip() {}
    seekTo() {}
    setTime(t: number) {
      wsState.time = t;
      wsCalls.push(`time:${t}`);
    }
    getCurrentTime() {
      return wsState.time;
    }
    getDuration() {
      return 3600;
    }
    getPlaybackRate() {
      return wsState.rate;
    }
    setPlaybackRate(r: number) {
      wsState.rate = r;
    }
    getVolume() {
      return wsState.volume;
    }
    setVolume(v: number) {
      wsState.volume = v;
    }
    isPlaying() {
      return wsState.playing;
    }
    setMuted(m: boolean) {
      wsState.muted = m;
      wsCalls.push(`mute:${m}`);
    }
    destroy() {}
  }
  return { default: FakeWaveSurfer };
});
vi.mock("wavesurfer.js/dist/plugins/regions.esm.js", () => ({
  default: { create: () => ({ clearRegions() {}, addRegion() {} }) },
}));

import App from "./App";

// --- fake <video> element ---------------------------------------------------
const vid = { time: 0, rate: 1, volume: 1, paused: true, plays: 0 };
function installMediaFakes() {
  const proto = HTMLMediaElement.prototype;
  Object.defineProperty(proto, "readyState", { configurable: true, get: () => 4 });
  Object.defineProperty(proto, "duration", { configurable: true, get: () => 3600 });
  Object.defineProperty(proto, "paused", { configurable: true, get: () => vid.paused });
  Object.defineProperty(proto, "playbackRate", {
    configurable: true,
    get: () => vid.rate,
    set: (v: number) => {
      vid.rate = v;
    },
  });
  Object.defineProperty(proto, "volume", {
    configurable: true,
    get: () => vid.volume,
    set: (v: number) => {
      vid.volume = v;
    },
  });
  Object.defineProperty(proto, "currentTime", {
    configurable: true,
    get: () => vid.time,
    set(this: HTMLMediaElement, v: number) {
      vid.time = v;
      queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
    },
  });
  proto.play = function () {
    vid.paused = false;
    vid.plays += 1;
    return Promise.resolve();
  };
  proto.pause = function () {
    vid.paused = true;
  };
}

const STREAMS = [
  { country: "nl", name: "3FM Video", folder: "3fm_video", url: "x", codec: "aac", kind: "video", audio_folder: "3fm_video-audio" },
];
const TREE = { "3FM Video": { "2026": { "10": { "23": ["09", "10"] } } } };
let videoInfo: Record<string, unknown>;
const videoCalls: string[] = [];

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const json = (b: unknown) =>
        Promise.resolve(new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (url.includes("/api/app-config/public")) return json({ title: "", default_stream_folder: "3fm_video" });
      if (url.includes("/api/settings2")) return json(TREE);
      if (url.includes("/api/settings")) return json(STREAMS);
      if (url.includes("/api/video/hour")) {
        videoCalls.push(url);
        return json(videoInfo);
      }
      return Promise.resolve(new Response("", { status: 404 }));
    }),
  );
}

async function pickOct23(): Promise<void> {
  const trigger = screen.getByLabelText("Date");
  await act(async () => {
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
  });
  for (let i = 0; i < 20 && !document.querySelector("table"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  const label = () =>
    (Array.from(document.querySelectorAll("button")).find(
      (b) => !b.hasAttribute("data-direction") && /^[A-Z][a-z]+ \d{4}$/.test(b.textContent ?? ""),
    )?.textContent ?? "").trim();
  for (let i = 0; i < 360 && label() !== "October 2026"; i++) {
    const [name, year] = label().split(" ");
    const idx = Number(year) * 12 + new Date(`${name} 1, ${year} UTC`).getUTCMonth();
    const target = 2026 * 12 + 9;
    const btn = document.querySelector(
      `button[data-direction="${idx > target ? "previous" : "next"}"]`,
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(btn);
    });
  }
  const day = Array.from(document.querySelectorAll("table button")).find(
    (b) => b.getAttribute("aria-label") === "23 October 2026",
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(day);
  });
}

async function loadHour(h: string) {
  const sel = document.getElementById("stringSelector") as HTMLSelectElement;
  await waitFor(() => expect(sel.value).toBe("3fm_video"));
  await waitFor(() => expect(screen.getByLabelText("Date")).toBeInTheDocument());
  if ((screen.getByLabelText("Date").textContent ?? "").trim() === "Pick a day") await pickOct23();
  fireEvent.change(document.getElementById("hourSelector") as HTMLSelectElement, { target: { value: h } });
  await act(async () => {
    fireEvent.click(document.getElementById("load") as HTMLButtonElement);
  });
}

const FINAL = {
  available: true,
  final: true,
  url: "/video/3fm_video/3fm_video-2026-10-23-09.mkv",
  file: "3fm_video-2026-10-23-09.mkv",
  av_offset_ms: 80,
  duration_seconds: 3600,
};

describe("App video streams", () => {
  beforeEach(() => {
    installMediaFakes();
    Object.assign(wsState, { time: 0, rate: 1, volume: 1, playing: false, muted: false });
    Object.assign(vid, { time: 0, rate: 1, volume: 1, paused: true, plays: 0 });
    wsLoads.length = 0;
    wsCalls.length = 0;
    videoCalls.length = 0;
    videoInfo = FINAL;
    stubFetch();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads audio from the derived audio folder and asks for the video hour by video folder", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(wsLoads.length).toBe(1));
    expect(wsLoads[0]).toContain("/audio/3fm_video-audio/3fm_video-audio-2026-10-23-09.aac");
    await waitFor(() => expect(videoCalls.length).toBe(1));
    expect(videoCalls[0]).toContain("folder=3fm_video");
    expect(videoCalls[0]).toContain("date=2026-10-23");
    expect(videoCalls[0]).toContain("hour=09");
    expect(await screen.findByRole("link", { name: /Download video/ })).toHaveAttribute(
      "href",
      expect.stringContaining("/video/3fm_video/3fm_video-2026-10-23-09.mkv"),
    );
  });

  it("lists only the video stream in the station picker (no separate audio companion entry)", async () => {
    renderWithMantine(<App />);
    const sel = document.getElementById("stringSelector") as HTMLSelectElement;
    await waitFor(() => expect(sel.value).toBe("3fm_video"));
    const labels = Array.from(sel.options).map((o) => o.textContent);
    expect(labels).toEqual(["3FM Video"]);
    expect(labels.join(" ")).not.toMatch(/\(audio\)/);
  });
  it("disables the Video option while the hour is not final", async () => {
    videoInfo = { available: true, final: false, url: "/video/3fm_video/x.ts" };
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(videoCalls.length).toBe(1));
    expect(screen.getByRole("radio", { name: "Video" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked();
  });

  it("enables the Video option by itself once the worker has finalised a loaded past hour", async () => {
    videoInfo = { available: true, final: false, url: "/video/3fm_video/x.ts" };
    // Capture the 30 s video poll so the test can fire it without waiting.
    const polls: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 30000) {
        polls.push(fn);
        return 0 as unknown as ReturnType<typeof setInterval>;
      }
      return realSetInterval(fn, ms);
    }) as typeof setInterval);
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(videoCalls.length).toBe(1));
    expect(screen.getByRole("radio", { name: "Video" })).toBeDisabled();
    await waitFor(() => expect(polls.length).toBeGreaterThan(0));
    videoInfo = FINAL;
    await act(async () => {
      polls.forEach((fn) => fn());
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeEnabled());
    expect(videoCalls.length).toBeGreaterThan(1);
  });
  it("opens in video by default after Load when the hour is final, without a click", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    expect(screen.getByTestId("video-player").getAttribute("src")).toContain("2026-10-23-09.mkv");
    expect(wsState.muted).toBe(true);
    expect(wsLoads.length).toBe(1); // the waveform audio is still loaded
    expect(vid.paused).toBe(true); // no autoplay
    expect(document.getElementById("createStartButton")).toBeNull();
  });
  it("stays in audio for a non-final (or live) hour and keeps the Video option disabled", async () => {
    videoInfo = { available: true, final: false, url: "/video/3fm_video/x.ts" };
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(videoCalls.length).toBe(1));
    expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Video" })).toBeDisabled();
    expect(wsState.muted).toBe(false);
  });
  it("does not auto-switch when the re-poll finalises a hour that is already loaded", async () => {
    videoInfo = { available: true, final: false, url: "/video/3fm_video/x.ts" };
    const polls: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 30000) {
        polls.push(fn);
        return 0 as unknown as ReturnType<typeof setInterval>;
      }
      return realSetInterval(fn, ms);
    }) as typeof setInterval);
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(polls.length).toBeGreaterThan(0));
    videoInfo = FINAL;
    await act(async () => {
      polls.forEach((fn) => fn());
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeEnabled());
    expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked();
  });
  it("switches Audio -> Video at the same position and carries play state, speed and volume", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Audio" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked());
    Object.assign(wsState, { time: 100, rate: 1.5, volume: 0.4, playing: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Video" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    expect(vid.time).toBeCloseTo(100.08);
    expect(vid.rate).toBe(1.5);
    expect(vid.volume).toBe(0.4);
    expect(vid.plays).toBe(1);
    expect(wsState.playing).toBe(false);
    expect(wsState.muted).toBe(true);
    expect(screen.getByTestId("video-player").getAttribute("src")).toContain("/video/3fm_video/");
    // selection tools are hidden in the video view
    expect(document.getElementById("createStartButton")).toBeNull();
  });
  it("defaults to video again on the next Load after the user chose Audio", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Audio" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked());
    await act(async () => {
      fireEvent.click(document.getElementById("load") as HTMLButtonElement);
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
  });
  it("does not switch on a stale final info of the previous hour while the new info is pending", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Audio" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked());
    videoInfo = { available: true, final: false, url: "/video/3fm_video/x.ts" };
    fireEvent.change(document.getElementById("hourSelector") as HTMLSelectElement, { target: { value: "10" } });
    await act(async () => {
      fireEvent.click(document.getElementById("load") as HTMLButtonElement);
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeDisabled());
    expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked();
  });
  it("switches Video -> Audio and carries the state back", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    Object.assign(vid, { time: 500.08, rate: 2, volume: 0.7, paused: false });
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Audio" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked());
    expect(wsState.time).toBeCloseTo(500);
    expect(wsState.rate).toBe(2);
    expect(wsState.volume).toBe(0.7);
    expect(wsState.playing).toBe(true);
    expect(wsState.muted).toBe(false);
    expect(vid.paused).toBe(true);
    expect(document.getElementById("createStartButton")).not.toBeNull();
  });

  it("keeps the video mode when another hour is loaded and points the video at the new file", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    videoInfo = { ...FINAL, url: "/video/3fm_video/3fm_video-2026-10-23-10.mkv", file: "3fm_video-2026-10-23-10.mkv" };
    fireEvent.change(document.getElementById("hourSelector") as HTMLSelectElement, { target: { value: "10" } });
    await act(async () => {
      fireEvent.click(document.getElementById("load") as HTMLButtonElement);
    });
    await waitFor(() =>
      expect(screen.getByTestId("video-player").getAttribute("src")).toContain("2026-10-23-10.mkv"),
    );
    expect(screen.getByRole("radio", { name: "Video" })).toBeChecked();
  });
});
