import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, renderWithMantine, screen, waitFor, within } from "../test/render-with-mantine";
import UsersLoginSettings, { generatePassword } from "./UsersLoginSettings";
import type { AdminAppUser, AuthSettings } from "../api";

const SECRET = "SUPER-SECRET-VALUE-123";

function settingsFixture(over: Partial<AuthSettings> = {}): AuthSettings {
  return {
    requireLogin: false,
    publicBaseUrl: "https://logger.dennisflix.nl",
    allowedDomains: [],
    sessionDays: 30,
    google: {
      enabled: false,
      clientId: "id.apps.googleusercontent.com",
      secretConfigured: true,
      redirectUri: "https://logger.dennisflix.nl/auth/app/oidc/google/callback",
    },
    microsoft: {
      enabled: false,
      clientId: "",
      secretConfigured: false,
      redirectUri: "https://logger.dennisflix.nl/auth/app/oidc/microsoft/callback",
      tenant: "common",
      allowedTenantIds: [],
    },
    discoveryOverrideAllowed: false,
    counts: { active: 1, pending: 1, blocked: 0, pendingCap: 200, pendingFull: false },
    ...over,
  };
}

const user = (over: Partial<AdminAppUser>): AdminAppUser => ({
  id: 1,
  email: "a@example.org",
  name: null,
  status: "active",
  source: "admin",
  methods: [],
  identities: [],
  hasPassword: false,
  created_at: "2026-10-23 10:00:00",
  last_login_at: null,
  ...over,
});

let users: AdminAppUser[];
let calls: { url: string; method: string; body?: Record<string, unknown> }[];
let settings: AuthSettings;
let onSettings: (s: AuthSettings) => void;

const json = (data: unknown, status = 200) =>
  Promise.resolve(new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(window.location.origin, "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url === "/api/admin/auth/users" && method === "GET") return json(users);
      if (url === "/api/admin/auth/users" && method === "POST") {
        if (body.email === "dupe@example.org") return json({ error: "duplicate", field: "email" }, 409);
        const u = user({ id: 99, email: body.email, hasPassword: !!body.password, methods: body.password ? ["local"] : [] });
        users = [...users, u];
        return json(u, 201);
      }
      const m = url.match(/^\/api\/admin\/auth\/users\/(\d+)\/(approve|block)$/);
      if (m) {
        users = users.map((u) => (u.id === Number(m[1]) ? { ...u, status: m[2] === "approve" ? "active" : "blocked" } : u));
        return json(users.find((u) => u.id === Number(m[1])));
      }
      if (/\/password$/.test(url)) return json(undefined, 204);
      if (url === "/api/admin/auth/settings" && method === "PUT") {
        settings = { ...settings, ...(body as Partial<AuthSettings>) } as AuthSettings;
        if (body.google) settings = { ...settings, google: { ...settings.google, ...(body.google as object), secretConfigured: true } };
        return json(settings);
      }
      return json({ error: "no route" }, 404);
    }),
  );
}

function renderTab() {
  return renderWithMantine(
    <UsersLoginSettings settings={settings} loading={false} error={null} onSettings={onSettings} onRefresh={() => {}} />,
  );
}

beforeEach(() => {
  calls = [];
  settings = settingsFixture();
  onSettings = vi.fn() as unknown as (s: AuthSettings) => void;
  users = [
    user({ id: 1, email: "pending@example.com", status: "pending", source: "self", methods: ["google"], identities: [{ id: 7, provider: "google", tid: "", created_at: "x" }] }),
    user({ id: 2, email: "pre@example.org", name: "Pre Added" }),
  ];
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UsersLoginSettings", () => {
  it("lists users with status, methods and 'Never signed in'", async () => {
    renderTab();
    expect(await screen.findByText("pending@example.com")).toBeInTheDocument();
    expect(screen.getByText("Waiting for approval")).toBeInTheDocument();
    expect(screen.getByText("Pre Added")).toBeInTheDocument();
    expect(screen.getAllByText("Never signed in").length).toBe(2);
    const row = screen.getByText("pending@example.com").closest("tr") as HTMLElement;
    expect(within(row).getByText("Google")).toBeInTheDocument();
  });

  it("approves a pending user", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/admin/auth/users/1/approve" && c.method === "POST")).toBe(true));
    await waitFor(() => expect(screen.queryByText("Waiting for approval")).toBeNull());
  });

  it("blocks a user from the row menu", async () => {
    renderTab();
    fireEvent.click(await screen.findByLabelText("Actions for pre@example.org"));
    fireEvent.click(await screen.findByText("Block"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/admin/auth/users/2/block")).toBe(true));
    expect(await screen.findByText("Blocked")).toBeInTheDocument();
  });

  it("adds a user (email + generated password) and shows duplicate errors on the field", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/Email address/), { target: { value: "dupe@example.org" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add user" }));
    expect(await within(dialog).findByText("That email address is already on the list.")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/Email address/), { target: { value: "new@example.org" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Generate" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add user" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const post = calls.filter((c) => c.method === "POST" && c.url === "/api/admin/auth/users").pop();
    expect(post?.body?.email).toBe("new@example.org");
    expect(String(post?.body?.password)).toHaveLength(20);
    expect(await screen.findByText("new@example.org")).toBeInTheDocument();
  });

  it("sets a password for a user", async () => {
    renderTab();
    fireEvent.click(await screen.findByLabelText("Actions for pre@example.org"));
    fireEvent.click(await screen.findByText("Set password"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/New password/), { target: { value: "a-long-password" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save password" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url === "/api/admin/auth/users/2/password" && c.body?.password === "a-long-password")).toBe(true));
  });

  it("never renders a provider secret: shows only the saved placeholder, sends a new one write-only", async () => {
    const { container } = renderTab();
    await screen.findByText("pending@example.com");
    expect(container.innerHTML).not.toContain(SECRET);
    const secretInputs = screen.getAllByLabelText(/Client secret/) as HTMLInputElement[];
    expect(secretInputs[0].value).toBe("");
    expect(secretInputs[0].placeholder).toBe("••••••• (saved)");
    fireEvent.change(secretInputs[0], { target: { value: SECRET } });
    fireEvent.click(screen.getByRole("button", { name: "Save Google" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT");
    expect((put?.body?.google as Record<string, unknown>).clientSecret).toBe(SECRET);
  });

  it("shows the exact redirect URIs with copy buttons", async () => {
    renderTab();
    expect(await screen.findByText("https://logger.dennisflix.nl/auth/app/oidc/google/callback")).toBeInTheDocument();
    expect(screen.getByText("https://logger.dennisflix.nl/auth/app/oidc/microsoft/callback")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Copy redirect URI")).toHaveLength(2);
    expect(screen.getAllByText(/docs\/AUTH-SETUP\.md/).length).toBe(2);
  });

  it("asks for confirmation before turning the wall on with no active users", async () => {
    settings = settingsFixture({ counts: { active: 0, pending: 0, blocked: 0, pendingCap: 200, pendingFull: false } });
    renderTab();
    fireEvent.click(await screen.findByLabelText("Require login for the player"));
    expect(await screen.findByText(/Nobody will be able to open the player/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Turn on anyway" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ requireLogin: true }));
  });

  it("turns the wall on directly when there are active users", async () => {
    renderTab();
    fireEvent.click(await screen.findByLabelText("Require login for the player"));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ requireLogin: true }));
    await waitFor(() => expect(vi.mocked(onSettings)).toHaveBeenCalled());
  });

  it("shows the empty state", async () => {
    users = [];
    renderTab();
    expect(await screen.findByText("No users yet. Add an email address to let someone in.")).toBeInTheDocument();
  });

  it("generatePassword gives 20 characters", () => {
    expect(generatePassword()).toMatch(/^[A-Za-z2-9]{20}$/);
  });
});
