import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { renderWithMantine } from "../test/render-with-mantine";
import RecordingsHealth from "./RecordingsHealth";

const MiB = 1024 * 1024;
vi.mock("../api", () => ({
  ApiError: class ApiError extends Error {},
  getAnalysisSummary: async () => ({
    per_stream: [
      { stream_folder: "v", total_hours: 1, storage_bytes: 10 * MiB, recording_count: 1, avg_duration_seconds: 3600, silence_hours: 0, gap_seconds_total: 0, earliest: "2026-10-22-00", latest: "2026-10-22-00" },
      { stream_folder: "v-audio", total_hours: 1, storage_bytes: 2 * MiB, recording_count: 1, avg_duration_seconds: 3600, silence_hours: 0, gap_seconds_total: 0, earliest: "2026-10-22-00", latest: "2026-10-22-00" },
    ],
    overall: { total_hours: 1, storage_bytes: MiB, recording_count: 1, avg_duration_seconds: 3600, silence_hours: 0, gap_seconds_total: 0, earliest: null, latest: null, stream_count: 1 },
  }),
  getStreamHealth: async () => ({
    window_hours: 24,
    generated_slot: { date: "2026-10-23", hour: "12" },
    counts: { total: 2, recordingNow: 2, notRecording: 0 },
    streams: [
      { folder: "v", name: "Vid", recordingNow: true, last24h: { complete: true, gapCount: 0, gaps: [] }, lastSlotStatus: null },
      { folder: "v-audio", name: "Vid (audio)", recordingNow: true, last24h: { complete: true, gapCount: 0, gaps: [] }, lastSlotStatus: null },
      { folder: "a", name: "Plain", recordingNow: true, last24h: { complete: true, gapCount: 0, gaps: [] }, lastSlotStatus: null },
    ],
  }),
  getStorageEstimate: async () => ({
    retention_hours: 24,
    actual_bytes: MiB,
    projection: { retentionHours: 24, totalProjectedBytes: MiB, perStream: [
      { folder: "v", name: "Vid", bytesPerHour: 4 * MiB, source: "measured", projectedBytes: 96 * MiB },
      { folder: "v-audio", name: "Vid (audio)", bytesPerHour: MiB, source: "measured", projectedBytes: 24 * MiB },
    ] },
  }),
  getStreams: async () => {
    const b = { country: "NL", codec: "aac", bitrate_kbps: null, bit_depth: null, retention_hours: null, created_at: "", updated_at: "", url: "u" };
    return [
      { ...b, id: 1, name: "Vid", folder: "v", kind: "video", derived_from: null, sort_order: 0 },
      { ...b, id: 2, name: "Vid (audio)", folder: "v-audio", kind: "audio", derived_from: 1, sort_order: 1 },
      { ...b, id: 3, name: "Plain", folder: "a", kind: "audio", derived_from: null, sort_order: 2 },
    ];
  },
  getPublicConfig: async () => ({ title: "", default_stream_folder: "", country_order: [] }),
}));

describe("RecordingsHealth video rows", () => {
  afterEach(cleanup);
  it("badges video rows, not plain audio rows", async () => {
    renderWithMantine(<RecordingsHealth />);
    await screen.findByText("Plain");
    const badges = screen.getAllByTestId("kind-badge").map((b) => b.textContent);
    expect(badges).toEqual(["Video"]);
  });
  it("folds the audio companion into the video row (one row, summed storage)", async () => {
    renderWithMantine(<RecordingsHealth />);
    await screen.findByText("Plain");
    expect(screen.queryByText("Vid (audio)")).not.toBeInTheDocument();
    expect(screen.queryByText(/Audio from video/)).not.toBeInTheDocument();
    const row = screen.getByText("Vid").closest("tr") as HTMLElement;
    expect(within(row).getByText("12 MB")).toBeInTheDocument();
    expect(within(row).getByText("5 MB/h")).toBeInTheDocument();
    expect(within(row).getByText("120 MB")).toBeInTheDocument();
  });
});
