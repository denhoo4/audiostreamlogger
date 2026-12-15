import App from "./App";
import SettingsPage from "./settings/SettingsPage";
import AppLayout from "./AppLayout";
import { useBrandTitle } from "./useAppTitle";
import { UserAuthProvider } from "./auth/UserAuthProvider";
import AuthGate from "./auth/AuthGate";
import UserMenu from "./auth/UserMenu";

// Lightweight view switch without a router dependency (design §2.6): the
// /settings path renders the admin view, everything else renders the player
// behind the (optional) frontend-user login wall. nginx try_files already
// serves index.html for /settings and /login, so a deep link works.
const isSettingsPath = () => window.location.pathname.startsWith("/settings");

/**
 * App root. main.tsx is a module (not a component), so the brand-title hook
 * cannot be called at module scope — Root hosts it. useBrandTitle() reads the
 * same getPublicConfig().title source as useAppTitle's document.title, and the
 * resolved title flows into the AppLayout header brand on both routes.
 */
export default function Root({ settings = isSettingsPath() }: { settings?: boolean }) {
  const brandTitle = useBrandTitle();
  if (settings) {
    // Admin view: deliberately NOT behind the frontend-user login wall; it has
    // its own admin login.
    return (
      <AppLayout size="xl" title={brandTitle}>
        <SettingsPage />
      </AppLayout>
    );
  }
  return (
    <UserAuthProvider>
      <AppLayout size="lg" title={brandTitle} headerRight={<UserMenu />}>
        <AuthGate>
          <App />
        </AuthGate>
      </AppLayout>
    </UserAuthProvider>
  );
}

