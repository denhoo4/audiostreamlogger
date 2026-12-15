import { useState } from "react";
import type { FormEvent } from "react";
import { Alert, Button, Menu, Modal, PasswordInput, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconChevronDown, IconKey, IconLogout, IconUserCircle } from "@tabler/icons-react";
import { useOptionalUserAuth } from "./UserAuthProvider";
import { postAppChangePassword } from "./auth-api";

const CHANGE_ERRORS: Record<string, string> = {
  invalid_credentials: "Your current password is incorrect.",
  password_too_short: "The new password needs at least 8 characters.",
  password_too_long: "The new password can have at most 128 characters.",
  too_many_attempts: "Too many attempts. Try again later.",
  no_password: "This account signs in with Google or Microsoft and has no password.",
};

function ChangePasswordModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const close = () => {
    setCurrent("");
    setNext("");
    setRepeat("");
    setError(null);
    setDone(false);
    onClose();
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next !== repeat) {
      setError("The new passwords don't match.");
      return;
    }
    setBusy(true);
    const err = await postAppChangePassword(current, next).catch(() => "error");
    setBusy(false);
    if (err) {
      setError(CHANGE_ERRORS[err] ?? "Changing the password didn't work. Try again.");
      return;
    }
    setDone(true);
    setError(null);
  }

  return (
    <Modal opened={opened} onClose={close} title="Change password" centered>
      {done ? (
        <Stack>
          <Alert color="green" role="status">
            Password changed. Other devices have been signed out.
          </Alert>
          <Button onClick={close}>Close</Button>
        </Stack>
      ) : (
        <form onSubmit={submit}>
          <Stack gap="sm">
            {error && (
              <Alert color="red" role="alert">
                {error}
              </Alert>
            )}
            <PasswordInput label="Current password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.currentTarget.value)} required />
            <PasswordInput label="New password" description="At least 8 characters" autoComplete="new-password" value={next} onChange={(e) => setNext(e.currentTarget.value)} required />
            <PasswordInput label="Repeat new password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.currentTarget.value)} required />
            <Button type="submit" loading={busy}>
              Change password
            </Button>
          </Stack>
        </form>
      )}
    </Modal>
  );
}

/** Header menu for a signed-in frontend user; renders nothing otherwise. */
export default function UserMenu() {
  const auth = useOptionalUserAuth();
  const [pwOpen, setPwOpen] = useState(false);
  if (!auth || auth.status !== "authenticated" || !auth.user) return null;
  const { user, logout } = auth;
  return (
    <>
      <Menu position="bottom-end" withinPortal>
        <Menu.Target>
          <UnstyledButton aria-label={`Account menu for ${user.email}`} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <IconUserCircle size={20} />
            <Text size="sm" visibleFrom="xs">
              {user.name || user.email}
            </Text>
            <IconChevronDown size={14} />
          </UnstyledButton>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>{user.email}</Menu.Label>
          {user.hasPassword && (
            <Menu.Item leftSection={<IconKey size={16} />} onClick={() => setPwOpen(true)}>
              Change password
            </Menu.Item>
          )}
          <Menu.Item leftSection={<IconLogout size={16} />} onClick={() => void logout()}>
            Sign out
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      <ChangePasswordModal opened={pwOpen} onClose={() => setPwOpen(false)} />
    </>
  );
}
