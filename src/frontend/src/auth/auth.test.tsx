import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, renderWithMantine, screen, waitFor } from "../test/render-with-mantine";
import { UserAuthProvider } from "./UserAuthProvider";
import AuthGate from "./AuthGate";
import UserMenu from "./UserMenu";
import {
  LoginRequiredError,
  notifyUnauthorized,
  onUnauthorized,
  resetUnauthorizedForTests,
  userFetch,
} from "./unauthorized";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
let routes: Record<string, Handler>;
let calls: { url: string; method: string; body?: unknown }[];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(window.location.origin, "");
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const path = url.split("?")[0];
      const h = routes[`${method} ${path}`];
      if (!h) return json({ error: "no route" }, 404);
      return h(url, init);
    }),
  );
}

const CONFIG = { loginRequired: true, title: "Dé radiologger", localEnabled: true, providers: [] as { id: string; label: string }[] };

function Player() {
  return <div>PLAYER</div>;
}

function renderGate() {
  return renderWithMantine(
    <UserAuthProvider>
      <UserMenu />
      <AuthGate>
        <Player />
      </AuthGate>
    </UserAuthProvider>,
  );
}

beforeEach(() => {
  calls = [];
  routes = {
    "GET /auth/app/config": () => json(CONFIG),
    "GET /auth/app/me": () => json({ authenticated: false, loginRequired: true }),
  };
  stubFetch();
  resetUnauthorizedForTests();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("bootstrap", () => {
  it("shows the player when login is off (open)", async () => {
    routes["GET /auth/app/config"] = () => json({ ...CONFIG, loginRequired: false });
    routes["GET /auth/app/me"] = () => json({ authenticated: false, loginRequired: false });
    renderGate();
    expect(await screen.findByText("PLAYER")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Account menu/)).toBeNull();
  });

  it("shows the login page when required and anonymous, remembering the path", async () => {
    window.history.replaceState(null, "", "/?stream=stubru");
    renderGate();
    expect(await screen.findByRole("heading", { name: "Dé radiologger" })).toBeInTheDocument();
    expect(screen.queryByText("PLAYER")).toBeNull();
    expect(sessionStorage.getItem("als.returnTo")).toBe("/?stream=stubru");
  });

  it("shows the player and user menu when authenticated", async () => {
    routes["GET /auth/app/me"] = () =>
      json({ authenticated: true, loginRequired: true, user: { email: "a@b.nl", name: null, hasPassword: true } });
    renderGate();
    expect(await screen.findByText("PLAYER")).toBeInTheDocument();
    expect(screen.getByLabelText("Account menu for a@b.nl")).toBeInTheDocument();
  });

  it("config 500 -> error screen with Retry, never the player; Retry recovers", async () => {
    routes["GET /auth/app/config"] = () => json({ error: "boom" }, 500);
    renderGate();
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the server");
    expect(screen.queryByText("PLAYER")).toBeNull();
    routes["GET /auth/app/config"] = () => json({ ...CONFIG, loginRequired: false });
    routes["GET /auth/app/me"] = () => json({ authenticated: false, loginRequired: false });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("PLAYER")).toBeInTheDocument();
  });

  it("me network failure -> error screen; Retry can land on the login page", async () => {
    routes["GET /auth/app/me"] = () => {
      throw new TypeError("network");
    };
    renderGate();
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText("PLAYER")).toBeNull();
    routes["GET /auth/app/me"] = () => json({ authenticated: false, loginRequired: true });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText(/Email address/)).toBeInTheDocument();
  });

  it("invalid JSON from config is an error, not open", async () => {
    routes["GET /auth/app/config"] = () => new Response("<html>", { status: 200 });
    renderGate();
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText("PLAYER")).toBeNull();
  });
});

describe("login page", () => {
  it("shows provider buttons only for configured providers", async () => {
    routes["GET /auth/app/config"] = () => json({ ...CONFIG, providers: [{ id: "google", label: "Google" }] });
    renderGate();
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Microsoft/ })).toBeNull();
    expect(screen.getByText("or use your email")).toBeInTheDocument();
  });

  it("no providers: only the email form", async () => {
    renderGate();
    await screen.findByLabelText(/Email address/);
    expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
  });

  it.each([
    ["pending", /waiting for approval/],
    ["blocked", /has been blocked/],
    ["not_allowed", /can't be used here/],
    ["error", /didn't work/],
  ])("status=%s shows its message and cleans the URL", async (status, text) => {
    window.history.replaceState(null, "", `/login?status=${status}`);
    renderGate();
    expect(await screen.findByRole("status")).toHaveTextContent(text);
    expect(window.location.search).toBe("");
  });

  it("successful local login posts next and swaps to the player", async () => {
    window.history.replaceState(null, "", "/?stream=x");
    let authed = false;
    routes["GET /auth/app/me"] = () =>
      json(authed ? { authenticated: true, loginRequired: true, user: { email: "a@b.nl", name: "A", hasPassword: true } } : { authenticated: false, loginRequired: true });
    routes["POST /auth/app/login"] = () => {
      authed = true;
      return json({ ok: true, next: "/?stream=x" });
    };
    renderGate();
    fireEvent.change(await screen.findByLabelText(/Email address/), { target: { value: "a@b.nl" } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: "secret-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("PLAYER")).toBeInTheDocument();
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ email: "a@b.nl", password: "secret-pass", next: "/?stream=x" });
    expect(window.location.pathname + window.location.search).toBe("/?stream=x");
  });

  it.each([
    [401, { error: "invalid_credentials" }, /Email or password is incorrect/],
    [403, { error: "account_disabled" }, /can't sign in right now/],
    [429, { error: "too_many_attempts", retryAfterSeconds: 600 }, /Try again in 10 minutes/],
    [500, { error: "internal error" }, /didn't work/],
  ])("login %s shows a clear message", async (status, body, text) => {
    routes["POST /auth/app/login"] = () => json(body, status as number);
    renderGate();
    fireEvent.change(await screen.findByLabelText(/Email address/), { target: { value: "a@b.nl" } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("status")).toHaveTextContent(text);
    expect(screen.queryByText("PLAYER")).toBeNull();
  });
});

describe("401 handling", () => {
  it("userFetch: 401 raises one debounced event and throws LoginRequiredError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "login_required" }, 401)));
    const seen = vi.fn();
    onUnauthorized(seen);
    for (let i = 0; i < 5; i++) {
      await expect(userFetch("/api/settings")).rejects.toBeInstanceOf(LoginRequiredError);
    }
    await Promise.resolve();
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("userFetch passes other responses through", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json([], 200)));
    const r = await userFetch("/api/settings");
    expect(r.status).toBe(200);
  });

  it("an unauthorized event re-checks /me once and shows the login page; repeated events do not loop", async () => {
    let authed = true;
    routes["GET /auth/app/me"] = () =>
      json(authed ? { authenticated: true, loginRequired: true, user: { email: "a@b.nl", name: null, hasPassword: false } } : { authenticated: false, loginRequired: true });
    renderGate();
    await screen.findByText("PLAYER");
    authed = false;
    const before = calls.filter((c) => c.url === "/auth/app/me").length;
    await act(async () => {
      notifyUnauthorized(10_000_000);
      notifyUnauthorized(10_000_001);
      notifyUnauthorized(10_000_002);
    });
    expect(await screen.findByLabelText(/Email address/)).toBeInTheDocument();
    await waitFor(() => expect(calls.filter((c) => c.url === "/auth/app/me").length).toBe(before + 1));
  });
});

describe("user menu", () => {
  it("offers change password only with a local password, and signs out", async () => {
    let authed = true;
    routes["GET /auth/app/me"] = () =>
      json(authed ? { authenticated: true, loginRequired: true, user: { email: "a@b.nl", name: "Ann", hasPassword: true } } : { authenticated: false, loginRequired: true });
    routes["POST /auth/app/logout"] = () => {
      authed = false;
      return json({ ok: true });
    };
    renderGate();
    fireEvent.click(await screen.findByLabelText("Account menu for a@b.nl"));
    expect(await screen.findByRole("menuitem", { name: "Change password" })).toBeInTheDocument();
    // Mantine's menu transition can briefly mark later items as hidden in jsdom.
    fireEvent.click(await screen.findByText("Sign out"));
    expect(await screen.findByLabelText(/Email address/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === "POST" && c.url === "/auth/app/logout")).toBe(true);
  });

  it("hides change password for provider-only accounts", async () => {
    routes["GET /auth/app/me"] = () =>
      json({ authenticated: true, loginRequired: true, user: { email: "g@b.nl", name: null, hasPassword: false } });
    renderGate();
    fireEvent.click(await screen.findByLabelText("Account menu for g@b.nl"));
    expect(await screen.findByRole("menuitem", { name: "Sign out" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Change password" })).toBeNull();
  });

  it("change password modal submits and reports success", async () => {
    routes["GET /auth/app/me"] = () =>
      json({ authenticated: true, loginRequired: true, user: { email: "a@b.nl", name: null, hasPassword: true } });
    routes["POST /auth/app/change-password"] = () => json({ ok: true });
    renderGate();
    fireEvent.click(await screen.findByLabelText("Account menu for a@b.nl"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change password" }));
    fireEvent.change(await screen.findByLabelText(/^Current password/), { target: { value: "old-password" } });
    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: "new-password-1" } });
    fireEvent.change(screen.getByLabelText(/^Repeat new password/), { target: { value: "new-password-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/Password changed/)).toBeInTheDocument();
    expect(calls.find((c) => c.url === "/auth/app/change-password")?.body).toEqual({ current: "old-password", new: "new-password-1" });
  });
});
