import { describe, expect, it } from "vitest";
import { describeVideoProbe, formatGb, gbPerDay, retentionEstimateText } from "./video-format";

describe("video-format", () => {
  it("describes a probe like 1080p25 h264 + aac", () => {
    expect(describeVideoProbe({ videoCodec: "h264", height: 1080, fps: 25, audioCodec: "aac" })).toBe(
      "1080p25 h264 + aac",
    );
  });
  it("handles partial and missing data", () => {
    expect(describeVideoProbe({ videoCodec: "h264", audioCodec: "aac" })).toBe("h264 + aac");
    expect(describeVideoProbe({ audioCodec: "aac" })).toBe("aac");
    expect(describeVideoProbe({ height: 720, fps: 29.97, videoCodec: "hevc" })).toBe("720p29.97 hevc");
    expect(describeVideoProbe(null)).toBeNull();
    expect(describeVideoProbe({})).toBeNull();
  });
  it("computes GB per day", () => {
    expect(gbPerDay(5000)).toBeCloseTo(54, 0);
    expect(formatGb(54)).toBe("54 GB");
    expect(formatGb(3.456)).toBe("3.5 GB");
  });
  it("builds the retention estimate sentence", () => {
    expect(retentionEstimateText(null, null)).toContain("(assumed)");
    expect(retentionEstimateText(null, null)).toContain("global retention");
    expect(retentionEstimateText(3093, 48)).toMatch(/for 48 h retention/);
  });
});
