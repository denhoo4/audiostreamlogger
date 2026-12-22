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

  it("creates a video stream with source type NPO, runs Test and shows the detected codecs", async () => {
    testStreamUrl.mockResolvedValue({
      reachable: true,
      detail: "ok",
      video: { videoCodec: "h264", height: 1080, fps: 25, audioCodec: "aac", bitrate_kbps: 3093 },
    });
    createStream.mockResolvedValue(VIDEO_ROW);
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    fireEvent.click(screen.getByRole("button", { name: "New stream" }));
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "video" } });
    // codec/bitrate fields disappear for video
    expect(screen.queryByLabelText("Codec")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Bitrate (kbps)")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Stream URL")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Source type"), { target: { value: "npo" } });
    expect(screen.getByLabelText("Page URL")).toBeInTheDocument();
    expect(screen.getByLabelText("Profile name")).toBeInTheDocument();
    expect(screen.getByLabelText("DRM type")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "3FM Video" } });
    fireEvent.change(screen.getByLabelText("Country"), { target: { value: "NL" } });
    fireEvent.change(screen.getByLabelText("Page URL"), { target: { value: "https://www.npo3fm.nl/live" } });
    fireEvent.change(screen.getByLabelText("Profile name"), { target: { value: "hls" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(testStreamUrl).toHaveBeenCalledWith("https://www.npo3fm.nl/live", {
        kind: "video",
        source_type: "npo",
        resolver_config: { profileName: "hls" },
      }),
    );
    expect((await screen.findAllByText(/1080p25 h264 \+ aac/)).length).toBeGreaterThan(0);
    // estimate text uses the measured bitrate
    expect(screen.getByText(/Estimated .* per day at 3093 kbps/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save new stream" }));
    await waitFor(() => expect(createStream).toHaveBeenCalledTimes(1));
    const body = createStream.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: "video",
      source_type: "npo",
      name: "3FM Video",
      url: "https://www.npo3fm.nl/live",
      resolver_config: { profileName: "hls" },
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
    expect(screen.queryByLabelText("Kind")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Page URL")).toHaveValue("https://www.npo3fm.nl/live");
    fireEvent.change(screen.getByLabelText("Retention (hours)"), { target: { value: "48" } });
    fireEvent.click(screen.getByRole("button", { name: "Save 3FM Video" }));
    await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(1));
    const [id, body] = updateStream.mock.calls[0] as [number, Record<string, unknown>];
    expect(id).toBe(10);
    expect(body).toMatchObject({ folder: "3fm_video", kind: "video", source_type: "npo", retention_hours: 48 });
    expect(body).not.toHaveProperty("codec");
  });
});
