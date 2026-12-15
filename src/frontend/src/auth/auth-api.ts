// Typed client for the frontend-user auth endpoints (/auth/app/*).

export interface AppAuthProvider {
  id: "google" | "microsoft";
  label: string;
}

export interface AppAuthConfig {
  loginRequired: boolean;
  title: string;
  localEnabled: boolean;
  providers: AppAuthProvider[];
}

export interface AppUser {
  email: string;
  name: string | null;
  hasPassword: boolean;
}

export interface AppMe {
  authenticated: boolean;
  loginRequired: boolean;
  user?: AppUser;
}

export type LoginResult =
  | { ok: true; next: string }
  | { ok: false; error: "invalid_credentials" | "account_disabled" | "too_many_attempts" | "error"; retryAfterSeconds?: number };

const TIMEOUT_MS = 10_000;

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${window.location.origin}${path}`, {
    credentials: "same-origin",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return (await res.json()) as T;
}

export const getAppAuthConfig = () => getJson<AppAuthConfig>("/auth/app/config");
export const getAppMe = () => getJson<AppMe>("/auth/app/me");

export async function postAppLogin(email: string, password: string, next: string): Promise<LoginResult> {
  let res: Response;
  try {
    res = await fetch(`${window.location.origin}/auth/app/login`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, next }),
    });
  } catch {
    return { ok: false, error: "error" };
  }
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    next?: string;
    error?: string;
    retryAfterSeconds?: number;
  };
  if (res.ok && body.ok) return { ok: true, next: body.next || "/" };
  if (res.status === 401) return { ok: false, error: "invalid_credentials" };
  if (res.status === 403 && body.error === "account_disabled") return { ok: false, error: "account_disabled" };
  if (res.status === 429) {
    return { ok: false, error: "too_many_attempts", retryAfterSeconds: body.retryAfterSeconds };
  }
  return { ok: false, error: "error" };
}

export async function postAppLogout(): Promise<void> {
  await fetch(`${window.location.origin}/auth/app/logout`, {
    method: "POST",
    credentials: "same-origin",
  });
}

/** Own password change. Resolves to null on success, else an error code. */
export async function postAppChangePassword(current: string, next: string): Promise<string | null> {
  const res = await fetch(`${window.location.origin}/auth/app/change-password`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ current, new: next }),
  });
  if (res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error || "error";
}

/** URL that starts the OIDC flow for a provider. */
export function oidcStartUrl(provider: string, next: string): string {
  return `/auth/app/oidc/${encodeURIComponent(provider)}/start?next=${encodeURIComponent(next)}`;
}
