import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  renderWithMantine,
  screen,
  waitFor,
} from "../test/render-with-mantine";
import StreamTable from "./StreamTable";
import type { StreamInput, StreamRecord } from "../api";

const getStreams = vi.fn<() => Promise<StreamRecord[]>>();
const createStream = vi.fn<(body: StreamInput) => Promise<StreamRecord>>();
const updateStream = vi.fn();
const testStreamUrl = vi.fn();
const getPublicConfig = vi.fn();
vi.mock("../api", () => ({
  ApiError: class ApiError extends Error {},
  getStreams: () => getStreams(),
  createStream: (body: StreamInput) => createStream(body),
  updateStream: (id: number, body: StreamInput) => updateStream(id, body),
  deleteStream: vi.fn(),
  getDeletionImpact: vi.fn(),
  testStreamUrl: (url: string, opts?: unknown) => testStreamUrl(url, opts),
  reorderStreams: vi.fn(),
  setDefaultStream: vi.fn(),
  setCountryOrder: vi.fn(),
  getPublicConfig: () => getPublicConfig(),
}));

const base = {
  country: "NL",
  bit_depth: null,
  retention_hours: null,
  created_at: "",
  updated_at: "",
};
const VIDEO_ROW: StreamRecord = {
  ...base,
  id: 10,
  name: "3FM Video",
  folder: "3fm_video",
  url: "https://www.npo3fm.nl/live",
  codec: "aac",
  bitrate_kbps: null,
  kind: "video",
  source_type: "npo",
  resolver_config: { profileName: "hls" },
  derived_from: null,
  video_container: "mkv",
  probe_json: { container: "mkv", videoCodec: "h264", height: 1080, fps: 25, audioCodec: "aac", bitrate_kbps: 3093 },
  sort_order: 0,
};
const DERIVED_ROW: StreamRecord = {
  ...base,
  id: 11,
  name: "3FM Video (audio)",
  folder: "3fm_video-audio",
  url: "https://www.npo3fm.nl/live",
  codec: "aac",
  bitrate_kbps: null,
  kind: "audio",
  derived_from: 10,
  sort_order: 1,
};

describe("StreamTable video streams", () => {
  beforeEach(() => {
    getPublicConfig.mockResolvedValue({ title: "", default_stream_folder: "", country_order: [] });
    getStreams.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("creates a video stream with one URL field, runs Test and shows the resolution and detected codecs", async () => {
    testStreamUrl.mockResolvedValue({
      reachable: true,
      detail: "ok",
      video: { videoCodec: "h264", height: 1080, fps: 25, audioCodec: "aac", bitrate_kbps: 3093 },
      resolution: {
        strategy: "npo",
        mode: "dynamic",
        tokenised: true,
        tokenless: { works: false, tried: [{ label: "without query string", ok: false, reason: "playlist HTTP 403" }] },
        streamUrl: "ft.example.nl/.../live/index.m3u8",
        candidates: [{ label: "cdn.example.test/ssai/x.m3u8", source: "regex", accepted: false, reason: "ad/preroll playlist ignored" }],
        notes: [],
      },
    });
    createStream.mockResolvedValue(VIDEO_ROW);
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    fireEvent.click(screen.getByRole("button", { name: "New stream" }));
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "video" } });
    // codec/bitrate fields disappear for video; there is no source type dropdown any more
    expect(screen.queryByLabelText("Codec")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Bitrate (kbps)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Source type")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Page URL")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Profile name")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("DRM type")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "3FM Video" } });
    fireEvent.change(screen.getByLabelText("Country"), { target: { value: "NL" } });
    fireEvent.change(screen.getByLabelText("URL"), { target: { value: "https://www.npo3fm.nl/live" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(testStreamUrl).toHaveBeenCalledWith("https://www.npo3fm.nl/live", {
        kind: "video",
        source_type: "hls",
        resolver_config: null,
      }),
    );
    expect((await screen.findAllByText(/1080p25 h264 \+ aac/)).length).toBeGreaterThan(0);
    const details = screen.getByTestId("resolution-details");
    expect(details).toHaveTextContent("Strategy: NPO page · ft.example.nl/.../live/index.m3u8");
    expect(details).toHaveTextContent("Token: yes · works without token: no · mode: dynamic");
    expect(details).toHaveTextContent("without query string (playlist HTTP 403)");
    expect(details).toHaveTextContent("1 rejected candidate");
    expect(details).toHaveTextContent("ad/preroll playlist ignored");
    // estimate text uses the measured bitrate
    expect(screen.getByText(/Estimated .* per day at 3093 kbps/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save new stream" }));
    await waitFor(() => expect(createStream).toHaveBeenCalledTimes(1));
    const body = createStream.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: "video",
      source_type: "hls",
      name: "3FM Video",
      url: "https://www.npo3fm.nl/live",
      resolver_config: null,
    });
    expect(body).not.toHaveProperty("codec");
    expect(body).not.toHaveProperty("bitrate_kbps");
    expect(body).not.toHaveProperty("bit_depth");
  });
  it("switching a new row back to audio restores the audio defaults", async () => {
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    fireEvent.click(screen.getByRole("button", { name: "New stream" }));
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "video" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "audio" } });
    expect(screen.getByLabelText("Codec")).toHaveValue("mp3");
    expect(screen.getByLabelText("URL")).toBeInTheDocument();
    expect(screen.queryByLabelText("Source type")).not.toBeInTheDocument();
  });

  it("shows the mp4 container of a new video stream", async () => {
    getStreams.mockResolvedValue([
      { ...VIDEO_ROW, video_container: "mp4", probe_json: { ...(VIDEO_ROW.probe_json as object), container: "mp4" } },
      DERIVED_ROW,
    ]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("3FM Video");
    expect(screen.getByTestId("detected-video")).toHaveTextContent("mp4 · 1080p25 h264 + aac");
  });
  it("shows detected probe info and a Type column; the derived audio row is not listed", async () => {
    getStreams.mockResolvedValue([VIDEO_ROW, DERIVED_ROW]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("3FM Video");
    expect(screen.getByTestId("detected-video")).toHaveTextContent("mkv · 1080p25 h264 + aac");
    expect(screen.queryByTestId("derived-row")).not.toBeInTheDocument();
    expect(screen.queryByText(/Audio version of/)).not.toBeInTheDocument();
    expect(screen.queryByText(/read-only/)).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Type" })).toBeInTheDocument();
    expect(screen.getByTestId("stream-type")).toHaveTextContent("Video + Audio");
    expect(screen.queryByRole("button", { name: "Edit 3FM Video (audio)" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit 3FM Video" })).toBeInTheDocument();
  });
  it("updates a video stream without codec fields and keeps the stored folder", async () => {
    getStreams.mockResolvedValue([VIDEO_ROW, DERIVED_ROW]);
    updateStream.mockResolvedValue(VIDEO_ROW);
    renderWithMantine(<StreamTable />);
    await screen.findByText("3FM Video");
    fireEvent.click(screen.getByRole("button", { name: "Edit 3FM Video" }));
    expect(screen.getByLabelText("Kind")).toHaveValue("video");
    expect(screen.queryByTestId("conversion-note")).not.toBeInTheDocument();
    expect(screen.getByLabelText("URL")).toHaveValue("https://www.npo3fm.nl/live");
    expect(screen.queryByLabelText("Source type")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Retention (hours)"), { target: { value: "48" } });
    fireEvent.click(screen.getByRole("button", { name: "Save 3FM Video" }));
    await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(1));
    const [id, body] = updateStream.mock.calls[0] as [number, Record<string, unknown>];
    expect(id).toBe(10);
    expect(body).toMatchObject({ folder: "3fm_video", kind: "video", source_type: "npo", retention_hours: 48 });
    expect(body).not.toHaveProperty("codec");
  });
  describe("converting an existing stream", () => {
    const AUDIO_ROW: StreamRecord = {
      ...base,
      id: 20,
      name: "Radio 538",
      folder: "radio_538",
      url: "https://radio538.example/index.m3u8",
      codec: "mp3",
      bitrate_kbps: 160,
      kind: "audio",
      derived_from: null,
      sort_order: 2,
    };
    it("audio -> video: shows the note, hides quality selectors and saves kind video without codec fields", async () => {
      getStreams.mockResolvedValue([AUDIO_ROW]);
      updateStream.mockResolvedValue({
        ...AUDIO_ROW,
        kind: "video",
        conversion: { from: "audio", to: "video", effective: "next_hour" },
      });
      renderWithMantine(<StreamTable />);
      await screen.findByText("Radio 538");
      fireEvent.click(screen.getByRole("button", { name: "Edit Radio 538" }));
      expect(screen.getByLabelText("Kind")).toHaveValue("audio");
      expect(screen.queryByTestId("conversion-note")).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "video" } });
      expect(screen.getByTestId("conversion-note")).toHaveTextContent(/Checks that the source has video when you save/);
      expect(screen.getByTestId("conversion-note")).toHaveTextContent(/Past recordings are kept/);
      expect(screen.queryByLabelText("Codec")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Save Radio 538" }));
      await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(1));
      const [id, body] = updateStream.mock.calls[0] as [number, Record<string, unknown>];
      expect(id).toBe(20);
      expect(body).toMatchObject({ folder: "radio_538", kind: "video", source_type: "hls", url: AUDIO_ROW.url });
      expect(body).not.toHaveProperty("codec");
      expect(body).not.toHaveProperty("bitrate_kbps");
      expect(await screen.findByText(/Saved\. Recording as Video \+ Audio from the next hour/)).toBeInTheDocument();
    });
    it("audio -> video refused: the API message is shown and the editor stays open", async () => {
      getStreams.mockResolvedValue([AUDIO_ROW]);
      const { ApiError } = await import("../api");
      updateStream.mockRejectedValue(new ApiError("source has no video stream: reachable audio stream", 422, "kind"));
      renderWithMantine(<StreamTable />);
      await screen.findByText("Radio 538");
      fireEvent.click(screen.getByRole("button", { name: "Edit Radio 538" }));
      fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "video" } });
      fireEvent.click(screen.getByRole("button", { name: "Save Radio 538" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("source has no video stream: reachable audio stream");
      expect(screen.getByLabelText("Kind")).toHaveValue("video");
    });
    it("video -> audio: codec selectors come back with mp3 @ 160 and the payload carries kind audio", async () => {
      getStreams.mockResolvedValue([{ ...VIDEO_ROW, source_type: "hls", resolver_config: null }, DERIVED_ROW]);
      updateStream.mockResolvedValue({
        ...AUDIO_ROW,
        id: 10,
        conversion: { from: "video", to: "audio", effective: "next_hour" },
      });
      renderWithMantine(<StreamTable />);
      await screen.findByText("3FM Video");
      fireEvent.click(screen.getByRole("button", { name: "Edit 3FM Video" }));
      fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "audio" } });
      expect(screen.getByTestId("conversion-note")).toHaveTextContent(/only audio is recorded/);
      expect(screen.getByLabelText("Codec")).toHaveValue("mp3");
      expect(screen.getByLabelText("Bitrate (kbps)")).toHaveValue("160");
      expect(screen.queryByLabelText("Source type")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Save 3FM Video" }));
      await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(1));
      const [id, body] = updateStream.mock.calls[0] as [number, Record<string, unknown>];
      expect(id).toBe(10);
      expect(body).toMatchObject({ folder: "3fm_video", kind: "audio", codec: "mp3", bitrate_kbps: 160 });
      expect(await screen.findByText(/Saved\. Recording as Audio from the next hour/)).toBeInTheDocument();
    });
    it("switching the type back restores the stored values and removes the conversion note", async () => {
      getStreams.mockResolvedValue([AUDIO_ROW]);
      updateStream.mockResolvedValue(AUDIO_ROW);
      renderWithMantine(<StreamTable />);
      await screen.findByText("Radio 538");
      fireEvent.click(screen.getByRole("button", { name: "Edit Radio 538" }));
      fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "video" } });
      fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "audio" } });
      expect(screen.queryByTestId("conversion-note")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Codec")).toHaveValue("mp3");
      fireEvent.click(screen.getByRole("button", { name: "Save Radio 538" }));
      await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(1));
      const body = updateStream.mock.calls[0][1] as Record<string, unknown>;
      expect(body.kind).toBeUndefined();
      expect(body).toMatchObject({ codec: "mp3", bitrate_kbps: 160 });
      expect(screen.queryByText(/Saved\. Recording as/)).not.toBeInTheDocument();
    });
  });
});
