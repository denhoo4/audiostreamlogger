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
let streamList: unknown[] = STREAMS;
let defaultFolder = "3fm_video";
let tree: Record<string, unknown> = { "3FM Video": { "2026": { "10": { "23": ["09", "10"] } } } };
let videoInfo: Record<string, unknown>;
const videoCalls: string[] = [];

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const json = (b: unknown) =>
        Promise.resolve(new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (url.includes("/api/app-config/public")) return json({ title: "", default_stream_folder: defaultFolder });
      if (url.includes("/api/settings2")) return json(tree);
      if (url.includes("/api/settings")) return json(streamList);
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
  await waitFor(() => expect(sel.value).toBe(defaultFolder));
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
    streamList = STREAMS;
    defaultFolder = "3fm_video";
    tree = { "3FM Video": { "2026": { "10": { "23": ["09", "10"] } } } };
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
    expect(document.getElementById("createStartButton")).toBeDisabled();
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
    // selection tools stay visible but disabled in the video view
    expect(document.getElementById("createStartButton")).toBeDisabled();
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
  it("skip buttons seek the video by the same amount, clamped to the file, keeping play state and rate", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    const btn = (label: string) => screen.getByRole("button", { name: label });
    for (const label of ["-1m", "-10s", "-1s", "+1s", "+10s", "+1m"]) expect(btn(label)).toBeEnabled();
    Object.assign(vid, { time: 1000, rate: 1.5, paused: false });
    fireEvent.click(btn("+1m"));
    expect(vid.time).toBe(1060);
    fireEvent.click(btn("-10s"));
    expect(vid.time).toBe(1050);
    fireEvent.click(btn("+1s"));
    fireEvent.click(btn("-1s"));
    expect(vid.time).toBe(1050);
    vid.time = 5;
    fireEvent.click(btn("-1m"));
    expect(vid.time).toBe(0);
    vid.time = 3595;
    fireEvent.click(btn("+10s"));
    expect(vid.time).toBe(3600);
    expect(vid.rate).toBe(1.5);
    expect(vid.paused).toBe(false);
    // the wavesurfer audio is not touched
    expect(wsState.time).not.toBe(3600);
  });
  it("an .mp4 hour: the player src and the download name follow the API file, skip buttons keep working", async () => {
    videoInfo = {
      ...FINAL,
      url: "/video/3fm_video/3fm_video-2026-10-23-09.mp4",
      file: "3fm_video-2026-10-23-09.mp4",
      ext: "mp4",
      container: "mp4",
    };
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    expect(screen.getByTestId("video-player").getAttribute("src")).toContain("3fm_video-2026-10-23-09.mp4");
    const link = screen.getByRole("link", { name: /Download video/ });
    expect(link).toHaveAttribute("href", expect.stringContaining("/video/3fm_video/3fm_video-2026-10-23-09.mp4"));
    expect(link).toHaveAttribute("download", "3fm_video-2026-10-23-09.mp4");
    const btn = (label: string) => screen.getByRole("button", { name: label });
    for (const label of ["-1m", "-10s", "-1s", "+1s", "+10s", "+1m"]) expect(btn(label)).toBeEnabled();
    vid.time = 1000;
    fireEvent.click(btn("+1m"));
    expect(vid.time).toBe(1060);
    fireEvent.click(btn("-10s"));
    expect(vid.time).toBe(1050);
    // switching to audio and back keeps the position with the mp4 file
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Audio" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked());
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Video" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    expect(screen.getByTestId("video-player").getAttribute("src")).toContain(".mp4");
  });
  it("play/pause button drives the video in video mode", async () => {
    renderWithMantine(<App />);
    await loadHour("09");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
    });
    expect(vid.paused).toBe(false);
    expect(wsState.playing).toBe(false);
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
    expect(document.getElementById("createStartButton")).toBeEnabled();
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
  describe("mixed history of a converted stream", () => {
    it("a video stream's old audio-only hour loads from the plain audio folder and keeps the Video option disabled", async () => {
      videoInfo = { available: false, final: false, audio: { folder: "3fm_video", ext: "mp3" } };
      renderWithMantine(<App />);
      await loadHour("09");
      await waitFor(() => expect(wsLoads.length).toBe(1));
      expect(wsLoads[0]).toContain("/audio/3fm_video/3fm_video-2026-10-23-09.mp3");
      expect(videoCalls.length).toBe(1);
      expect(videoCalls[0]).toContain("folder=3fm_video");
      expect(screen.getByRole("radio", { name: "Video" })).toBeDisabled();
      expect(screen.getByRole("radio", { name: "Audio" })).toBeChecked();
      expect(await screen.findByRole("link", { name: /Download hour/ })).toHaveAttribute(
        "href",
        expect.stringContaining("/audio/3fm_video/3fm_video-2026-10-23-09.mp3"),
      );
    });
    it("a video stream's new hour still loads the companion audio and opens the video", async () => {
      videoInfo = { ...FINAL, audio: { folder: "3fm_video-audio", ext: "aac" } };
      renderWithMantine(<App />);
      await loadHour("09");
      await waitFor(() => expect(wsLoads.length).toBe(1));
      expect(wsLoads[0]).toContain("/audio/3fm_video-audio/3fm_video-audio-2026-10-23-09.aac");
      await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeChecked());
      expect(videoCalls.length).toBe(1);
    });
    it("an audio stream with video history offers the Video option for an old video hour (audio from the dormant companion)", async () => {
      streamList = [
        { country: "nl", name: "Radio", folder: "radio", url: "x", codec: "mp3", kind: "audio", audio_folder: "radio", has_video_history: true },
      ];
      defaultFolder = "radio";
      tree = { Radio: { "2026": { "10": { "23": ["09", "10"] } } } };
      videoInfo = {
        available: true,
        final: true,
        url: "/video/radio/radio-2026-10-23-09.mkv",
        file: "radio-2026-10-23-09.mkv",
        av_offset_ms: 0,
        audio: { folder: "radio-audio", ext: "aac" },
      };
      renderWithMantine(<App />);
      await loadHour("09");
      await waitFor(() => expect(wsLoads.length).toBe(1));
      expect(wsLoads[0]).toContain("/audio/radio-audio/radio-audio-2026-10-23-09.aac");
      await waitFor(() => expect(screen.getByRole("radio", { name: "Video" })).toBeEnabled());
      expect(videoCalls[0]).toContain("folder=radio");
    });
    it("an audio stream with video history plays an audio-only hour from its own folder, Video disabled", async () => {
      streamList = [
        { country: "nl", name: "Radio", folder: "radio", url: "x", codec: "mp3", kind: "audio", audio_folder: "radio", has_video_history: true },
      ];
      defaultFolder = "radio";
      tree = { Radio: { "2026": { "10": { "23": ["09", "10"] } } } };
      videoInfo = { available: false, final: false, audio: { folder: "radio", ext: "mp3" } };
      renderWithMantine(<App />);
      await loadHour("09");
      await waitFor(() => expect(wsLoads.length).toBe(1));
      expect(wsLoads[0]).toContain("/audio/radio/radio-2026-10-23-09.mp3");
      expect(screen.getByRole("radio", { name: "Video" })).toBeDisabled();
    });
    it("a plain audio stream makes no /api/video/hour request and shows no Video switch", async () => {
      streamList = [{ country: "nl", name: "Radio", folder: "radio", url: "x", codec: "mp3", kind: "audio", audio_folder: "radio", has_video_history: false }];
      defaultFolder = "radio";
      tree = { Radio: { "2026": { "10": { "23": ["09", "10"] } } } };
      renderWithMantine(<App />);
      await loadHour("09");
      await waitFor(() => expect(wsLoads.length).toBe(1));
      expect(wsLoads[0]).toContain("/audio/radio/radio-2026-10-23-09.mp3");
      expect(videoCalls.length).toBe(0);
      expect(screen.queryByRole("radio", { name: "Video" })).not.toBeInTheDocument();
    });
  });
});
