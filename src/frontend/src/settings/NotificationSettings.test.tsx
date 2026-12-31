import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  renderWithMantine,
  screen,
  waitFor,
} from "../test/render-with-mantine";
import { within } from "@testing-library/react";
import NotificationSettings from "./NotificationSettings";

const KEY = "u".repeat(30);

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}
let calls: Call[];
let stored: Record<string, unknown>;
let answer: { status: number; body: unknown } | null;

function center(over: Record<string, unknown> = {}) {
  const none = { set: false, hint: "" };
  return {
    channels: {
      pushover: {
        enabled: false,
        configured: false,
        fields: { user_key: none, api_token: none },
      },
      telegram: {
        enabled: true,
        configured: true,
        fields: {
          token: { set: true, hint: "6789" },
          chat_id: { set: true, value: "42" },
        },
      },
      healthchecks: {
        enabled: true,
        configured: true,
        fields: { ping_url: { set: true, hint: "abcd" } },
        last_ping: { at: "2026-10-23T12:00:00.000Z", ok: true },
      },
    },
    rules: {
      events: {
        stream_down: true,
        source_failing: true,
        hour_missing: true,
        disk_high: true,
        job_failed: true,
        recorder_stale: true,
      },
      quiet: { enabled: true, start: "23:00", end: "08:00" },
      reminders: true,
    },
    open: [],
    recent: [],
    ...over,
  };
}

const panel = async (name: string) =>
  within(await screen.findByRole("group", { name }));
const sent = (method: string) => calls.find((c) => c.method === method);

describe("NotificationSettings", () => {
  beforeEach(() => {
    calls = [];
    stored = center();
    answer = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({
          url: String(input),
          method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        const res = method !== "GET" && answer ? answer : { status: 200, body: stored };
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows for a saved secret only its last 4 characters", async () => {
    renderWithMantine(<NotificationSettings />);
    const telegram = await panel("Telegram");
    expect(telegram.getByText(/ending in 6789/)).toBeInTheDocument();
    expect(telegram.getByLabelText("Bot token")).toHaveValue("");
    expect(telegram.getByLabelText("Chat id")).toHaveValue("42");
    expect(telegram.getByText("Active")).toBeInTheDocument();
    expect((await panel("Pushover")).getByText("Not set up")).toBeInTheDocument();
  });

  it("saves only what changed and clears the typed secret", async () => {
    renderWithMantine(<NotificationSettings />);
    const pushover = await panel("Pushover");
    expect(pushover.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(pushover.getByRole("button", { name: "Send test message" })).toBeDisabled();
    fireEvent.change(pushover.getByLabelText("User key"), { target: { value: ` ${KEY} ` } });
    fireEvent.change(pushover.getByLabelText("API token"), { target: { value: KEY } });
    fireEvent.click(pushover.getByRole("switch"));
    fireEvent.click(pushover.getByRole("button", { name: "Save" }));
    expect(await pushover.findByText("Settings saved")).toBeInTheDocument();
    expect(sent("PUT")?.url).toMatch(/\/api\/notifications\/channels\/pushover$/);
    expect(sent("PUT")?.body).toEqual({
      enabled: true,
      fields: { user_key: KEY, api_token: KEY },
    });
    expect(pushover.getByLabelText("User key")).toHaveValue("");
  });

  it("puts the error of the server at its field", async () => {
    answer = { status: 400, body: { error: "chat id must be a number", field: "chat_id" } };
    renderWithMantine(<NotificationSettings />);
    const telegram = await panel("Telegram");
    fireEvent.change(telegram.getByLabelText("Chat id"), { target: { value: "x" } });
    fireEvent.click(telegram.getByRole("button", { name: "Save" }));
    expect(await telegram.findByText("chat id must be a number")).toBeInTheDocument();
    expect(telegram.getByLabelText("Chat id")).toHaveValue("x");
  });

  it("tests with the typed values and shows why it failed", async () => {
    answer = { status: 502, body: { error: "Telegram: chat not found" } };
    renderWithMantine(<NotificationSettings />);
    const telegram = await panel("Telegram");
    fireEvent.change(telegram.getByLabelText("Chat id"), { target: { value: "7" } });
    fireEvent.click(telegram.getByRole("button", { name: "Send test message" }));
    expect(await telegram.findByRole("alert")).toHaveTextContent("chat not found");
    expect(sent("POST")?.url).toMatch(/\/channels\/telegram\/test$/);
    expect(sent("POST")?.body).toEqual({ fields: { chat_id: "7" } });
  });

  it("removes a service: switched off and its keys cleared", async () => {
    renderWithMantine(<NotificationSettings />);
    const hc = await panel("Healthchecks.io");
    expect(hc.getByText(/Last ping .*received/)).toBeInTheDocument();
    fireEvent.click(hc.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(sent("PUT")?.body).toEqual({ enabled: false, fields: { ping_url: "" } }),
    );
  });

  it("saves the events and the quiet hours", async () => {
    renderWithMantine(<NotificationSettings />);
    fireEvent.click(await screen.findByRole("switch", { name: /Disk almost full/ }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "22:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sent("PUT")?.url).toMatch(/\/rules$/));
    expect(sent("PUT")?.body).toMatchObject({
      events: { disk_high: false, stream_down: true },
      quiet: { enabled: true, start: "22:30", end: "08:00" },
      reminders: true,
    });
  });

  it("lists open problems and what became of every message", async () => {
    const text = "🔴 Stream A ligt al 10+ minuten uit";
    stored = center({
      open: [{ key: "stream_down:a", kind: "stream_down", opened_at: "2026-10-23T12:00:00Z", text }],
      recent: [
        {
          id: 2,
          created_at: "2026-10-23T12:00:00Z",
          kind: "stream_down",
          op: "open",
          text: "message two",
          deliveries: [
            { channel: "pushover", status: "failed", error: "Pushover: token invalid", sent_at: null },
            { channel: "telegram", status: "sent", error: null, sent_at: "2026-10-23T12:00:01Z" },
          ],
        },
        { id: 1, created_at: "2026-10-23T11:00:00Z", kind: "disk_high", op: "open", text: "message one", deliveries: [] },
      ],
    });
    renderWithMantine(<NotificationSettings />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText("No open problems.")).toBeNull();
    expect(screen.getByText("Pushover failed")).toBeInTheDocument();
    expect(screen.getByText("Pushover: token invalid")).toBeInTheDocument();
    expect(screen.getByText("Telegram sent")).toBeInTheDocument();
    expect(screen.getByText("Only shown here")).toBeInTheDocument();
  });
});
