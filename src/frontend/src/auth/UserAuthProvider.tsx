import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getAppAuthConfig, getAppMe, postAppLogout } from "./auth-api";
import type { AppAuthConfig, AppUser } from "./auth-api";
import { onUnauthorized } from "./unauthorized";

export type AuthStatus = "loading" | "anonymous" | "authenticated" | "open" | "error";

export interface UserAuthValue {
  status: AuthStatus;
  config: AppAuthConfig | null;
  user: AppUser | null;
  /** Re-run the bootstrap (config + me). Used by Retry and after login. */
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<UserAuthValue | null>(null);

export function useUserAuth(): UserAuthValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUserAuth must be used inside UserAuthProvider");
  return v;
}

/** Same as useUserAuth but returns null outside the provider (e.g. /settings). */
export function useOptionalUserAuth(): UserAuthValue | null {
  return useContext(Ctx);
}

/**
 * Loads /auth/app/config and /auth/app/me once on mount and on explicit
 * refresh(). A failure of either call is an explicit `error` state: the gate
 * shows a retry screen and never falls through to the player (design §8.1a).
 */
export function UserAuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [config, setConfig] = useState<AppAuthConfig | null>(null);
  const [user, setUser] = useState<AppUser | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    setStatus("loading");
    try {
      const [cfg, me] = await Promise.all([getAppAuthConfig(), getAppMe()]);
      if (mine !== seq.current) return;
      setConfig(cfg);
      setUser(me.user ?? null);
      if (!cfg.loginRequired) setStatus("open");
      else setStatus(me.authenticated ? "authenticated" : "anonymous");
    } catch {
      if (mine !== seq.current) return;
      setStatus("error");
    }
  }, []);

  // A 401 from a player request: re-check /me once (no retry of the request).
  const recheck = useCallback(async () => {
    try {
      const me = await getAppMe();
      if (me.loginRequired && !me.authenticated) {
        setUser(null);
        setStatus("anonymous");
      }
    } catch {
      // Leave the current state: the next explicit action will retry.
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => onUnauthorized(() => void recheck()), [recheck]);

  const logout = useCallback(async () => {
    try {
      await postAppLogout();
    } finally {
      await refresh();
    }
  }, [refresh]);

  const value = useMemo(
    () => ({ status, config, user, refresh, logout }),
    [status, config, user, refresh, logout],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
