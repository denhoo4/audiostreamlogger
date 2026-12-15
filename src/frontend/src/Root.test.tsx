import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderWithMantine, screen } from "./test/render-with-mantine";

vi.mock("./App", () => ({ default: () => <div>PLAYER</div> }));
vi.mock("./settings/SettingsPage", () => ({ default: () => <div>ADMIN SETTINGS</div> }));

import Root from "./Root";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Root", () => {
  it("/settings renders without the login gate (no /auth/app calls)", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: "T" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderWithMantine(<Root settings />);
    expect(await screen.findByText("ADMIN SETTINGS")).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(urls.some((u) => u.includes("/auth/app/"))).toBe(false);
  });

  it("the player route goes through the gate", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("/auth/app/config")) return new Response(JSON.stringify({ loginRequired: true, title: "T", localEnabled: true, providers: [] }));
        if (u.endsWith("/auth/app/me")) return new Response(JSON.stringify({ authenticated: false, loginRequired: true }));
        return new Response(JSON.stringify({ title: "T" }));
      }),
    );
    renderWithMantine(<Root settings={false} />);
    expect(await screen.findByLabelText(/Email address/)).toBeInTheDocument();
    expect(screen.queryByText("PLAYER")).toBeNull();
  });
});
