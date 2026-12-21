import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderWithMantine, screen } from "../test/render-with-mantine";
import SchedulerConfig from "./SchedulerConfig";
import JobViewer from "./JobViewer";

vi.mock("../api", () => ({
  ApiError: class ApiError extends Error {},
  listSchedules: async () => [
    { type: "videofinalize", enabled: 1, frequency: "hourly", minute: 6, hour: 0, day_of_week: 0, last_run_at: null },
  ],
  getLogRetention: async () => ({ hours: 24 }),
  runJobNow: vi.fn(),
  updateSchedule: vi.fn(),
  setLogRetention: vi.fn(),
  openJobStream: (onJob: unknown, onSnapshot: (jobs: unknown[]) => void) => {
    void onJob;
    queueMicrotask(() =>
      onSnapshot([
        { id: 1, type: "videofinalize", trigger_source: "schedule", status: "done", output: "finalized 2 hours", created_at: "2026-10-23 10:00:00", started_at: null, finished_at: null },
      ]),
    );
    return { close() {} };
  },
}));

describe("videofinalize job type in the settings UI", () => {
  afterEach(cleanup);
  it("renders a videofinalize schedule card", async () => {
    renderWithMantine(<SchedulerConfig />);
    expect(await screen.findByRole("heading", { name: "videofinalize", level: 3 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Run now/ })).toBeInTheDocument();
  });
  it("renders the latest videofinalize job", async () => {
    renderWithMantine(<JobViewer />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(await screen.findByText("finalized 2 hours")).toBeInTheDocument();
  });
});
