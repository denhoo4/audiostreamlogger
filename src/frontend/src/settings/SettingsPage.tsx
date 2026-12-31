import { useCallback, useEffect, useState } from "react";
import { Alert, Badge, Tabs, Transition } from "@mantine/core";
import { useReducedMotion } from "@mantine/hooks";
import { getAuthMe, getAuthSettings, postLogout, type AuthSettings } from "../api";
import LoginForm from "./LoginForm";
import StreamTable from "./StreamTable";
import SchedulerConfig from "./SchedulerConfig";
import JobViewer from "./JobViewer";
import ChangePasswordForm from "./ChangePasswordForm";
import BrandingSettings from "./BrandingSettings";
import WorkerStatus from "./WorkerStatus";
import RecordingsHealth from "./RecordingsHealth";
import BackupSettings from "./BackupSettings";
import NotificationSettings from "./NotificationSettings";
import UsersLoginSettings from "./UsersLoginSettings";
import { useAppTitle } from "../useAppTitle";

/** The admin tabs. 'streams' is the default landing tab. */
type TabId = "streams" | "recordings" | "jobs" | "users" | "notifications" | "system";

const TABS: { id: TabId; label: string }[] = [
  { id: "streams", label: "Streams" },
  { id: "recordings", label: "Recordings & health" },
  { id: "jobs", label: "Jobs" },
  { id: "users", label: "Users & login" },
  { id: "notifications", label: "Notifications" },
  { id: "system", label: "System" },
];

/**
 * Admin /settings view. On mount it checks GET /auth/me: logged out -> login
 * form; logged in -> the management UI, which groups the existing panels into
 * six tabs (Streams, Recordings & health, Jobs, Users & login, Notifications,
 * System) plus a logout button. The login settings are loaded here too, because the page-wide
 * "Login is off" banner and the pending badge on the tab need them.
 * The anonymous player route is served by <App/> instead (see main.tsx).
 *
 * Only the active tab's panels are mounted. Panels that fetch on mount do so
 * when their tab is first opened; the JobViewer SSE stream opens when the Jobs
 * tab is shown and closes (via its own unmount cleanup) when another tab is
 * selected. No panel needs to stay mounted across tabs to keep a live
 * connection, so conditional rendering is safe here.
 */
export default function SettingsPage() {
  const [checking, setChecking] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [username, setUsername] = useState<string | undefined>(undefined);
  const [activeTab, setActiveTab] = useState<TabId>("streams");

  // Set the page title from the configured app_title, same source as the player
  // route. Called unconditionally before the early returns to respect hook rules.
  useAppTitle();

  // Gentle mount fade for the authenticated tab content; skipped under the OS
  // reduced-motion preference. Called before the early returns to respect the
  // rules of hooks.
  const reduceMotion = useReducedMotion();
  const [authSettings, setAuthSettings] = useState<AuthSettings | null>(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const loadAuthSettings = useCallback(async () => {
    setAuthLoading((v) => v || authSettings === null);
    try {
      setAuthSettings(await getAuthSettings());
      setAuthError(null);
    } catch {
      setAuthError("Could not load the login settings");
    } finally {
      setAuthLoading(false);
    }
  }, [authSettings]);

  const checkAuth = useCallback(async () => {
    setChecking(true);
    try {
      const me = await getAuthMe();
      setAuthenticated(me.authenticated);
      setMustChangePassword(me.mustChangePassword === true);
      setUsername(me.username);
    } catch (err) {
      console.error("Could not check auth state:", err);
      setAuthenticated(false);
      setUsername(undefined);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);
  useEffect(() => {
    if (authenticated && !mustChangePassword) void loadAuthSettings();
    // Only (re)load when the admin session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticated, mustChangePassword]);

  const handleLogout = useCallback(async () => {
    try {
      await postLogout();
    } catch (err) {
      console.error("Logout failed:", err);
    } finally {
      await checkAuth();
    }
  }, [checkAuth]);

  if (checking) {
    return (
      <main className="settings-page">
        <p>Loading…</p>
      </main>
    );
  }

  if (!authenticated) {
    return (
      <main className="settings-page">
        <h1>Settings</h1>
        <LoginForm onLoggedIn={checkAuth} />
      </main>
    );
  }

  if (mustChangePassword) {
    return (
      <main className="settings-page">
        <h1>Settings</h1>
        <Alert color="yellow" variant="light" mb="md" role="status">
          You signed in with the default password, which anyone can look up. Choose your
          own password to continue.
        </Alert>
        <ChangePasswordForm onChanged={checkAuth} />
      </main>
    );
  }

  return (
    <main className="settings-page">
      <div className="settings-header">
        <h1>Settings</h1>
        <div className="settings-user">
          {username && <span>Signed in as {username}</span>}
          <button type="button" onClick={handleLogout}>
            Log out
          </button>
        </div>
      </div>
      {authSettings && !authSettings.requireLogin && (
        <Alert color="yellow" variant="light" mb="md" role="status">
          Login is off. Anyone with the link can listen. Turn on 'Require login for the
          player' in Users &amp; login.
        </Alert>
      )}
      {authSettings?.counts?.pendingFull && (
        <Alert color="yellow" variant="light" mb="md" role="status">
          Approval list is full ({authSettings.counts.pendingCap}). New sign-ins are being
          rejected. Clear pending requests or add users manually.
        </Alert>
      )}
      <Transition
        mounted
        transition="fade"
        duration={reduceMotion ? 0 : 200}
        timingFunction="ease"
      >
        {(styles) => (
          <div style={styles}>
      <Tabs
        value={activeTab}
        onChange={(value) => setActiveTab(value as TabId)}
        keepMounted={false}
      >
        <Tabs.List aria-label="Settings sections">
          {TABS.map((tab) => (
            <Tabs.Tab
              key={tab.id}
              value={tab.id}
              rightSection={
                tab.id === "users" && authSettings?.counts && authSettings.counts.pending > 0 ? (
                  <Badge
                    size="sm"
                    circle={authSettings.counts.pending < 10}
                    color="yellow"
                    aria-label={`${authSettings.counts.pending} waiting for approval`}
                  >
                    {authSettings.counts.pending >= authSettings.counts.pendingCap * 0.8
                      ? `${authSettings.counts.pending}/${authSettings.counts.pendingCap}`
                      : authSettings.counts.pending}
                  </Badge>
                ) : undefined
              }
            >
              {tab.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>

        <Tabs.Panel value="streams">
          <StreamTable />
        </Tabs.Panel>

        <Tabs.Panel value="recordings">
          <RecordingsHealth />
        </Tabs.Panel>

        <Tabs.Panel value="jobs">
          <SchedulerConfig />
          <JobViewer />
          <WorkerStatus />
        </Tabs.Panel>

        <Tabs.Panel value="users">
          <UsersLoginSettings
            settings={authSettings}
            loading={authLoading}
            error={authError}
            onSettings={setAuthSettings}
            onRefresh={() => void loadAuthSettings()}
          />
        </Tabs.Panel>
        <Tabs.Panel value="notifications">
          <NotificationSettings />
        </Tabs.Panel>
        <Tabs.Panel value="system">
          <BrandingSettings />
          <BackupSettings />
          <ChangePasswordForm />
        </Tabs.Panel>
      </Tabs>
          </div>
        )}
      </Transition>
    </main>
  );
}
