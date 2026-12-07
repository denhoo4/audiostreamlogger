import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  renderWithMantine,
  screen,
  waitFor,
} from "../test/render-with-mantine";
import TelegramSettings from "./TelegramSettings";

const TOKEN = "123456789:AAFakeTokenForTestsOnly_0123456789abc";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

let calls: Call[];
let stored: Record<string, unknown>;
let testResponse: { status: number; body: Record<string, unknown> };

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      const json = (data: unknown, status = 200) =>
        Promise.resolve(
          new Response(JSON.stringify(data), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        );
      if (url.endsWith("/api/telegram/test"))
        return json(testResponse.body, testResponse.status);
      if (method === "PUT") {
        stored = {
          ...stored,
          ...body,
          token_set: body?.token === "" ? false : true,
          token_hint: body?.token === "" ? "" : "6789",
        };
        delete stored.token;
        return json(stored);
      }
      return json(stored);
    }),
  );
}

function configured(over: Record<string, unknown> = {}) {
  return {
    enabled: true,
    chat_id: "42",
    token_set: true,
    token_hint: "6789",
    events: {
      stream_down: true,
      hour_missing: true,
      disk_high: true,
      job_failed: true,
      recorder_stale: true,
    },
    ...over,
  };
}

describe("TelegramSettings", () => {
  beforeEach(() => {
    calls = [];
    stored = configured();
    testResponse = { status: 200, body: { ok: true } };
    stubFetch();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("never renders or prefills the token, only the last 4 characters", async () => {
    const { container } = renderWithMantine(<TelegramSettings />);
    expect(await screen.findByText(/ending in 6789/)).toBeInTheDocument();
    const field = screen.getByLabelText("Bot token") as HTMLInputElement;
    expect(field.value).toBe("");
    expect(container.innerHTML).not.toContain(TOKEN);
  });

  it("saves without a token field when the token was not touched", async () => {
    renderWithMantine(<TelegramSettings />);
    const chat = (await screen.findByLabelText("Chat id")) as HTMLInputElement;
    fireEvent.change(chat, { target: { value: "-1001" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "PUT")).toBe(true),
    );
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.body).not.toHaveProperty("token");
    expect(put.body?.chat_id).toBe("-1001");
    expect(await screen.findByText("Settings saved")).toBeInTheDocument();
  });

  it("sends a typed token once and clears the field afterwards", async () => {
    renderWithMantine(<TelegramSettings />);
    const field = (await screen.findByLabelText("Bot token")) as HTMLInputElement;
    fireEvent.change(field, { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body?.token).toBe(TOKEN),
    );
    await waitFor(() =>
      expect((screen.getByLabelText("Bot token") as HTMLInputElement).value).toBe(""),
    );
  });

  it("saves the per-event toggles", async () => {
    renderWithMantine(<TelegramSettings />);
    const sw = await screen.findByRole("switch", { name: /Disk almost full/ });
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")).toBeTruthy(),
    );
    const events = calls.find((c) => c.method === "PUT")!.body
      ?.events as Record<string, boolean>;
    expect(events.disk_high).toBe(false);
    expect(events.stream_down).toBe(true);
  });

  it("shows success after a test message", async () => {
    renderWithMantine(<TelegramSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Send test message" }));
    expect(await screen.findByText(/Test message sent/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith("/api/telegram/test") && c.method === "POST")).toBe(true);
  });

  it("shows the server error when the test message fails", async () => {
    testResponse = {
      status: 502,
      body: { error: "Telegram: Bad Request: chat not found" },
    };
    renderWithMantine(<TelegramSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Send test message" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("chat not found");
  });

  it("removing the token turns notifications off", async () => {
    renderWithMantine(<TelegramSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove token" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
        token: "",
        enabled: false,
      }),
    );
    expect(await screen.findByText("Not set up")).toBeInTheDocument();
  });

  it("disables the test button when no token exists yet", async () => {
    stored = configured({ token_set: false, token_hint: "", enabled: false });
    renderWithMantine(<TelegramSettings />);
    const btn = await screen.findByRole("button", { name: "Send test message" });
    expect(btn).toBeDisabled();
  });
});
