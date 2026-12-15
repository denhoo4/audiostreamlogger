import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Alert, Button, Divider, PasswordInput, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconBrandGoogle, IconBrandWindows } from "@tabler/icons-react";
import { oidcStartUrl, postAppLogin } from "./auth-api";
import { useUserAuth } from "./UserAuthProvider";
import { RETURN_KEY } from "./AuthGate";
import classes from "./login.module.css";

// Messages for ?status= set by the OIDC callback.
const STATUS_TEXT: Record<string, { color: string; text: string }> = {
  pending: {
    color: "yellow",
    text: "Your account is waiting for approval. You will be able to sign in once the admin approves it.",
  },
  blocked: { color: "red", text: "This account has been blocked. Contact the admin." },
  not_allowed: {
    color: "red",
    text: "This account can't be used here. Ask the admin to add your email address.",
  },
  error: { color: "red", text: "Sign-in didn't work. Try again." },
};

// Static bar heights of the decorative waveform (no animation).
const BARS = [6, 12, 20, 14, 24, 10, 18, 26, 16, 8, 22, 12, 6, 16, 24, 14, 20, 10, 6];

function readReturnPath(): string {
  try {
    const v = sessionStorage.getItem(RETURN_KEY);
    if (v && v.startsWith("/") && !v.startsWith("//")) return v;
  } catch {
    // ignore
  }
  return "/";
}

export default function LoginPage() {
  const { config, refresh } = useUserAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ color: string; text: string } | null>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);

  // Read and clear ?status= once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get("status");
    if (status && STATUS_TEXT[status]) {
      setMessage(STATUS_TEXT[status]);
      window.history.replaceState(null, "", window.location.pathname);
      queueMicrotask(() => alertRef.current?.focus());
    } else {
      firstField.current?.focus();
    }
  }, []);

  const next = readReturnPath();
  const providers = config?.providers ?? [];

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!email || !password) {
      setMessage({ color: "red", text: "Enter your email address and password." });
      return;
    }
    setBusy(true);
    setMessage(null);
    const r = await postAppLogin(email.trim(), password, next);
    if (r.ok) {
      try {
        sessionStorage.removeItem(RETURN_KEY);
      } catch {
        // ignore
      }
      window.history.replaceState(null, "", r.next);
      setBusy(false);
      await refresh();
      return;
    }
    setBusy(false);
    setPassword("");
    if (r.error === "invalid_credentials") {
      setMessage({ color: "red", text: "Email or password is incorrect." });
    } else if (r.error === "account_disabled") {
      setMessage({ color: "red", text: "This account can't sign in right now." });
    } else if (r.error === "too_many_attempts") {
      const minutes = Math.max(1, Math.ceil((r.retryAfterSeconds ?? 60) / 60));
      setMessage({
        color: "red",
        text: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      });
    } else {
      setMessage(STATUS_TEXT.error);
    }
  }

  return (
    <div className={classes.page}>
      <main className={classes.card} aria-labelledby="login-title">
        <div className={classes.wave} aria-hidden="true">
          {BARS.map((h, i) => (
            <span key={i} style={{ height: h }} />
          ))}
        </div>
        <Title order={2} id="login-title" size="h3">
          {config?.title ?? "Sign in"}
        </Title>
        <Text c="dimmed" size="sm" mt={4} mb="lg">
          Sign in to listen to the recordings.
        </Text>

        {message && (
          <Alert
            ref={alertRef}
            tabIndex={-1}
            role="status"
            aria-live="polite"
            color={message.color}
            variant="light"
            mb="md"
          >
            {message.text}
          </Alert>
        )}

        {providers.length > 0 && (
          <Stack gap="xs">
            {providers.map((p) => (
              <Button
                key={p.id}
                fullWidth
                variant="default"
                leftSection={p.id === "google" ? <IconBrandGoogle size={18} /> : <IconBrandWindows size={18} />}
                onClick={() => window.location.assign(oidcStartUrl(p.id, next))}
              >
                Continue with {p.label}
              </Button>
            ))}
            <Divider label="or use your email" labelPosition="center" my="sm" />
          </Stack>
        )}

        <form onSubmit={onSubmit} noValidate>
          <Stack gap="sm">
            <TextInput
              ref={firstField}
              label="Email address"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.currentTarget.value)}
              required
            />
            <PasswordInput
              label="Password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.currentTarget.value)}
              required
            />
            <Button type="submit" loading={busy} fullWidth mt="xs">
              Sign in
            </Button>
          </Stack>
        </form>
      </main>
    </div>
  );
}
