import type { ReactNode } from "react";
import { Alert, Button, Center, Loader, Stack, Text } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useUserAuth } from "./UserAuthProvider";
import LoginPage from "./LoginPage";
import classes from "./login.module.css";

export const RETURN_KEY = "als.returnTo";

/** Full-page error with an explicit Retry; never falls through to the player. */
export function BootstrapError({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  return (
    <div className={classes.center}>
      <Alert
        role="alert"
        color="red"
        variant="light"
        icon={<IconAlertTriangle size={18} />}
        title="Can't reach the server"
        maw={440}
      >
        <Stack gap="sm">
          <Text size="sm">Can't reach the server to check your sign-in. Try again.</Text>
          <div>
            <Button size="xs" color="red" variant="filled" onClick={onRetry} loading={busy}>
              Retry
            </Button>
          </div>
        </Stack>
      </Alert>
    </div>
  );
}

/**
 * Renders the player only when login is off (`open`) or the visitor is signed
 * in. While anonymous it shows the login page for any path and remembers the
 * requested path+search for the return after sign-in.
 */
export default function AuthGate({ children }: { children: ReactNode }) {
  const { status, refresh } = useUserAuth();

  if (status === "loading") {
    return (
      <Center className={classes.center}>
        <Loader aria-label="Checking your sign-in" />
      </Center>
    );
  }
  if (status === "error") {
    return <BootstrapError onRetry={() => void refresh()} busy={false} />;
  }
  if (status === "anonymous") {
    const here = window.location.pathname + window.location.search;
    if (window.location.pathname !== "/login") {
      try {
        sessionStorage.setItem(RETURN_KEY, here);
      } catch {
        // storage unavailable: fall back to "/" after sign-in
      }
    }
    return <LoginPage />;
  }
  return <>{children}</>;
}
