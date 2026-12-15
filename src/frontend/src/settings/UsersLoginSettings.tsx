import { useEffect, useState } from "react";
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  CopyButton,
  Group,
  Menu,
  Modal,
  NumberInput,
  PasswordInput,
  Select,
  Stack,
  Switch,
  Table,
  TagsInput,
  Text,
  TextInput,
  Title,
  Tooltip,
  VisuallyHidden,
} from "@mantine/core";
import { IconCheck, IconCopy, IconDots } from "@tabler/icons-react";
import {
  ApiError,
  addAppUser,
  approveAppUser,
  blockAppUser,
  deleteAppUser,
  listAppUsers,
  removeAppUserPassword,
  saveAuthSettings,
  setAppUserPassword,
  unlinkAppUserIdentity,
  updateAppUser,
  type AdminAppUser,
  type AuthProviderUpdate,
  type AuthSettings,
} from "../api";
import { AsyncState, Panel } from "../ui";
import classes from "./UsersLoginSettings.module.css";

const DOCS_HINT = "How to set this up: docs/AUTH-SETUP.md";

// Server error codes -> plain sentences.
const ERRORS: Record<string, string> = {
  invalid_email: "Enter a valid email address.",
  duplicate: "That email address is already on the list.",
  password_too_short: "Passwords need at least 8 characters.",
  password_too_long: "Passwords can have at most 128 characters.",
  password_invalid: "Enter a password.",
  not_found: "This user no longer exists. Refresh the list.",
};

function errorText(err: unknown, fallback: string): { message: string; field?: string } {
  if (err instanceof ApiError) return { message: ERRORS[err.message] ?? err.message, field: err.field };
  return { message: fallback };
}

/** 20 random characters from an unambiguous alphabet. */
export function generatePassword(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint32Array(20);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function CopyLine({ value }: { value: string }) {
  return (
    <div className={classes.uri}>
      <code>{value}</code>
      <CopyButton value={value} timeout={1500}>
        {({ copied, copy }) => (
          <Tooltip label={copied ? "Copied" : "Copy"} withArrow>
            <ActionIcon variant="subtle" color={copied ? "green" : "gray"} onClick={copy} aria-label="Copy redirect URI">
              {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
            </ActionIcon>
          </Tooltip>
        )}
      </CopyButton>
    </div>
  );
}

// ---------------------------------------------------------------- General

function GeneralPanel({
  settings,
  onSaved,
}: {
  settings: AuthSettings;
  onSaved: (s: AuthSettings) => void;
}) {
  const [baseUrl, setBaseUrl] = useState(settings.publicBaseUrl);
  const [domains, setDomains] = useState<string[]>(settings.allowedDomains);
  const [days, setDays] = useState<number | string>(settings.sessionDays);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [confirmOn, setConfirmOn] = useState(false);

  useEffect(() => {
    setBaseUrl(settings.publicBaseUrl);
    setDomains(settings.allowedDomains);
    setDays(settings.sessionDays);
  }, [settings]);

  const dirty =
    baseUrl.trim() !== settings.publicBaseUrl ||
    domains.join(",") !== settings.allowedDomains.join(",") ||
    Number(days) !== settings.sessionDays;

  async function save(patch: Parameters<typeof saveAuthSettings>[0], done: string) {
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      onSaved(await saveAuthSettings(patch));
      setStatus(done);
    } catch (err) {
      setError(errorText(err, "Could not save the login settings"));
    } finally {
      setSaving(false);
    }
  }

  function toggleSwitch(next: boolean) {
    if (next && settings.counts.active === 0) {
      setConfirmOn(true);
      return;
    }
    void save({ requireLogin: next }, next ? "Login is now required" : "Login is now off");
  }

  return (
    <Panel mt="md">
      <Stack gap="md">
        <Group justify="space-between" align="flex-start" wrap="nowrap">
          <Stack gap={2}>
            <Title order={3}>General</Title>
            <Text size="sm" c="dimmed">
              When this is on, only people on the list below can open the player and listen.
            </Text>
          </Stack>
          <Switch
            label="Require login for the player"
            checked={settings.requireLogin}
            disabled={saving}
            onChange={(e) => toggleSwitch(e.currentTarget.checked)}
          />
        </Group>
        <TextInput
          label="Public base URL"
          description="Used for sign-in redirects. Production: https://logger.dennisflix.nl, local: http://localhost:9703"
          placeholder="https://logger.dennisflix.nl"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.currentTarget.value)}
          error={error?.field === "publicBaseUrl" ? error.message : undefined}
        />
        <TagsInput
          label="Allowed email domains"
          description="Anyone who signs in with Google or Microsoft using a verified address on these domains gets in without approval."
          placeholder="example.org"
          value={domains}
          onChange={setDomains}
          error={error?.field === "allowedDomains" ? error.message : undefined}
          splitChars={[",", " "]}
        />
        <NumberInput
          label="Stay signed in for (days)"
          description="Each visit extends the session, up to 90 days in total."
          min={1}
          max={90}
          w={220}
          value={days}
          onChange={setDays}
          error={error?.field === "sessionDays" ? error.message : undefined}
        />
        <Group>
          <Button
            onClick={() =>
              void save(
                { publicBaseUrl: baseUrl.trim() || null, allowedDomains: domains, sessionDays: Number(days) },
                "Settings saved",
              )
            }
            loading={saving}
            disabled={!dirty}
          >
            Save changes
          </Button>
          {status && !dirty && (
            <Text role="status" size="sm" c="dimmed">
              {status}
            </Text>
          )}
        </Group>
        {error && !["publicBaseUrl", "allowedDomains", "sessionDays"].includes(error.field ?? "") && (
          <Alert color="red" role="alert">
            {error.message}
          </Alert>
        )}
      </Stack>
      <Modal opened={confirmOn} onClose={() => setConfirmOn(false)} title="Turn on the login wall?" centered>
        <Stack>
          <Text size="sm">No active users yet. Nobody will be able to open the player.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirmOn(false)}>
              Cancel
            </Button>
            <Button
              color="red"
              onClick={() => {
                setConfirmOn(false);
                void save({ requireLogin: true }, "Login is now required");
              }}
            >
              Turn on anyway
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Panel>
  );
}

// ---------------------------------------------------------------- Providers

function ProviderCard({
  id,
  label,
  settings,
  onSaved,
}: {
  id: "google" | "microsoft";
  label: string;
  settings: AuthSettings;
  onSaved: (s: AuthSettings) => void;
}) {
  const p = settings[id];
  const ms = id === "microsoft" ? settings.microsoft : null;
  const [clientId, setClientId] = useState(p.clientId);
  const [secret, setSecret] = useState("");
  const [tenantMode, setTenantMode] = useState(
    ms ? (["common", "organizations", "consumers"].includes(ms.tenant) ? ms.tenant : "custom") : "common",
  );
  const [tenantGuid, setTenantGuid] = useState(ms && !["common", "organizations", "consumers"].includes(ms.tenant) ? ms.tenant : "");
  const [tenants, setTenants] = useState<string[]>(ms?.allowedTenantIds ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setClientId(p.clientId);
    setSecret("");
    if (ms) setTenants(ms.allowedTenantIds);
  }, [p.clientId, p.secretConfigured, ms?.allowedTenantIds.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const tenant = tenantMode === "custom" ? tenantGuid.trim() : tenantMode;
  const dirty =
    clientId.trim() !== p.clientId ||
    secret !== "" ||
    (ms !== null && (tenant !== ms.tenant || tenants.join(",") !== ms.allowedTenantIds.join(",")));

  async function save(patch: AuthProviderUpdate, done: string) {
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      onSaved(await saveAuthSettings({ [id]: patch }));
      setStatus(done);
    } catch (err) {
      setError(errorText(err, `Could not save the ${label} settings`));
    } finally {
      setSaving(false);
    }
  }

  const fieldErr = (f: string) => (error?.field === `${id}.${f}` ? error.message : undefined);
  const badge = p.enabled
    ? { color: "green", label: "On" }
    : p.clientId && p.secretConfigured
      ? { color: "yellow", label: "Ready, off" }
      : { color: "gray", label: "Not set up" };

  return (
    <div className={classes.provider}>
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <Group gap="sm">
            <Title order={4}>{label}</Title>
            <Badge color={badge.color} variant="light">
              {badge.label}
            </Badge>
          </Group>
          <Switch
            aria-label={`Allow sign-in with ${label}`}
            checked={p.enabled}
            disabled={saving}
            onChange={(e) =>
              void save({ enabled: e.currentTarget.checked }, e.currentTarget.checked ? `${label} sign-in is on` : `${label} sign-in is off`)
            }
          />
        </Group>
        <TextInput
          label="Client ID"
          autoComplete="off"
          value={clientId}
          onChange={(e) => setClientId(e.currentTarget.value)}
          error={fieldErr("clientId")}
        />
        <PasswordInput
          label="Client secret"
          description={p.secretConfigured ? "A secret is saved. Type a new one to replace it." : "Only stored on the server; it is never shown again."}
          placeholder={p.secretConfigured ? "••••••• (saved)" : ""}
          autoComplete="off"
          value={secret}
          onChange={(e) => setSecret(e.currentTarget.value)}
          error={fieldErr("clientSecret")}
        />
        {ms && (
          <>
            <Select
              label="Accounts"
              data={[
                { value: "common", label: "Personal and allowed work/school accounts" },
                { value: "consumers", label: "Personal Microsoft accounts only" },
                { value: "organizations", label: "Allowed work/school accounts only" },
                { value: "custom", label: "One specific tenant (GUID)" },
              ]}
              value={tenantMode}
              onChange={(v) => setTenantMode(v ?? "common")}
              allowDeselect={false}
              error={fieldErr("tenant")}
            />
            {tenantMode === "custom" && (
              <TextInput label="Tenant ID" placeholder="00000000-0000-0000-0000-000000000000" value={tenantGuid} onChange={(e) => setTenantGuid(e.currentTarget.value)} />
            )}
            <TagsInput
              label="Allowed work/school tenant IDs"
              description="Work or school accounts only get in when their tenant is listed here. Personal Outlook/Hotmail accounts need no entry."
              value={tenants}
              onChange={setTenants}
              error={fieldErr("allowedTenantIds")}
            />
          </>
        )}
        <Stack gap={4}>
          <Text size="sm" fw={500}>
            Redirect URI
          </Text>
          {p.redirectUri ? (
            <CopyLine value={p.redirectUri} />
          ) : (
            <Text size="sm" c="dimmed">
              Set the public base URL first.
            </Text>
          )}
          <Text size="xs" c="dimmed">
            {DOCS_HINT}
          </Text>
        </Stack>
        <Group>
          <Button
            size="sm"
            onClick={() =>
              void save(
                {
                  clientId: clientId.trim(),
                  ...(secret !== "" ? { clientSecret: secret.trim() } : {}),
                  ...(ms ? { tenant, allowedTenantIds: tenants } : {}),
                },
                "Saved",
              )
            }
            loading={saving}
            disabled={!dirty}
          >
            Save {label}
          </Button>
          {p.secretConfigured && (
            <Button size="sm" variant="subtle" color="red" disabled={saving} onClick={() => void save({ clearClientSecret: true, enabled: false }, "Secret removed")}>
              Remove secret
            </Button>
          )}
          {status && !dirty && (
            <Text role="status" size="sm" c="dimmed">
              {status}
            </Text>
          )}
        </Group>
        {error && !error.field?.startsWith(`${id}.`) && (
          <Alert color="red" role="alert">
            {error.message}
          </Alert>
        )}
      </Stack>
    </div>
  );
}

// ---------------------------------------------------------------- Users

const STATUS_COLOR: Record<AdminAppUser["status"], string> = { active: "green", pending: "yellow", blocked: "red" };
const STATUS_LABEL: Record<AdminAppUser["status"], string> = { active: "Active", pending: "Waiting for approval", blocked: "Blocked" };
const METHOD_LABEL = { local: "Password", google: "Google", microsoft: "Microsoft" } as const;

function formatWhen(v: string | null): string {
  if (!v) return "Never signed in";
  const d = new Date(v.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString();
}

type UserDialog =
  | { kind: "add" }
  | { kind: "edit"; user: AdminAppUser }
  | { kind: "password"; user: AdminAppUser }
  | { kind: "delete"; user: AdminAppUser }
  | null;

function UsersPanel({ onChanged }: { onChanged: () => void }) {
  const [users, setUsers] = useState<AdminAppUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<UserDialog>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function reload() {
    try {
      setUsers(await listAppUsers());
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err, "Could not load users").message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void reload();
  }, []);

  async function act(fn: () => Promise<unknown>) {
    setActionError(null);
    try {
      await fn();
      await reload();
      onChanged();
    } catch (err) {
      setActionError(errorText(err, "That didn't work. Try again.").message);
    }
  }

  return (
    <Panel mt="md">
      <Stack gap="md">
        <Group justify="space-between">
          <Stack gap={2}>
            <Title order={3}>Users</Title>
            <Text size="sm" c="dimmed">
              Add someone's email address before they first sign in, or approve people who are waiting.
            </Text>
          </Stack>
          <Button onClick={() => setDialog({ kind: "add" })}>Add user</Button>
        </Group>
        {actionError && (
          <Alert color="red" role="alert">
            {actionError}
          </Alert>
        )}
        <AsyncState loading={loading} error={loadError}>
          {users.length === 0 ? (
            <Text c="dimmed" size="sm">
              No users yet. Add an email address to let someone in.
            </Text>
          ) : (
            <div className={classes.tableWrap}>
              <Table verticalSpacing="sm" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>User</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Signs in with</Table.Th>
                    <Table.Th>Last sign-in</Table.Th>
                    <Table.Th>
                      <VisuallyHidden>Actions</VisuallyHidden>
                    </Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {users.map((u) => (
                    <Table.Tr key={u.id}>
                      <Table.Td>
                        <Text size="sm">{u.email}</Text>
                        {u.name && (
                          <Text size="xs" c="dimmed">
                            {u.name}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Badge color={STATUS_COLOR[u.status]} variant="light">
                          {STATUS_LABEL[u.status]}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          {u.methods.length === 0 ? (
                            <Text size="xs" c="dimmed">
                              Google or Microsoft (first sign-in)
                            </Text>
                          ) : (
                            u.methods.map((m) => (
                              <Badge key={m} variant="outline" color="gray" size="sm">
                                {METHOD_LABEL[m]}
                              </Badge>
                            ))
                          )}
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm">{formatWhen(u.last_login_at)}</Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap="xs" justify="flex-end" wrap="nowrap">
                          {u.status === "pending" && (
                            <Button size="xs" onClick={() => void act(() => approveAppUser(u.id))}>
                              Approve
                            </Button>
                          )}
                          <Menu position="bottom-end" withinPortal>
                            <Menu.Target>
                              <ActionIcon variant="subtle" color="gray" aria-label={`Actions for ${u.email}`}>
                                <IconDots size={18} />
                              </ActionIcon>
                            </Menu.Target>
                            <Menu.Dropdown>
                              <Menu.Item onClick={() => setDialog({ kind: "edit", user: u })}>Edit</Menu.Item>
                              {u.status === "blocked" && (
                                <Menu.Item onClick={() => void act(() => approveAppUser(u.id))}>Unblock</Menu.Item>
                              )}
                              {u.status !== "blocked" && (
                                <Menu.Item color="red" onClick={() => void act(() => blockAppUser(u.id))}>
                                  {u.status === "pending" ? "Deny" : "Block"}
                                </Menu.Item>
                              )}
                              <Menu.Divider />
                              <Menu.Item onClick={() => setDialog({ kind: "password", user: u })}>
                                {u.hasPassword ? "Reset password" : "Set password"}
                              </Menu.Item>
                              {u.hasPassword && (
                                <Menu.Item onClick={() => void act(() => removeAppUserPassword(u.id))}>Remove password</Menu.Item>
                              )}
                              {u.identities.map((i) => (
                                <Menu.Item key={i.id} onClick={() => void act(() => unlinkAppUserIdentity(u.id, i.id))}>
                                  Unlink {METHOD_LABEL[i.provider]}
                                </Menu.Item>
                              ))}
                              <Menu.Divider />
                              <Menu.Item color="red" onClick={() => setDialog({ kind: "delete", user: u })}>
                                Delete
                              </Menu.Item>
                            </Menu.Dropdown>
                          </Menu>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </div>
          )}
        </AsyncState>
      </Stack>
      <UserDialogs
        dialog={dialog}
        onClose={() => setDialog(null)}
        onDone={async () => {
          setDialog(null);
          await reload();
          onChanged();
        }}
      />
    </Panel>
  );
}

function UserDialogs({
  dialog,
  onClose,
  onDone,
}: {
  dialog: UserDialog;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);

  useEffect(() => {
    setError(null);
    setPassword("");
    if (dialog?.kind === "edit") {
      setEmail(dialog.user.email);
      setName(dialog.user.name ?? "");
    } else {
      setEmail("");
      setName("");
    }
  }, [dialog]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onDone();
    } catch (err) {
      setError(errorText(err, "That didn't work. Try again."));
    } finally {
      setBusy(false);
    }
  }

  const passwordField = (label: string, description: string) => (
    <Group align="flex-end" gap="xs" wrap="nowrap">
      <PasswordInput
        style={{ flex: 1 }}
        label={label}
        description={description}
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.currentTarget.value)}
        error={error?.field === "password" ? error.message : undefined}
      />
      <Button variant="default" onClick={() => setPassword(generatePassword())}>
        Generate
      </Button>
    </Group>
  );
  const generalError = error && !["email", "password"].includes(error.field ?? "") && (
    <Alert color="red" role="alert">
      {error.message}
    </Alert>
  );

  if (!dialog) return null;
  if (dialog.kind === "delete") {
    return (
      <Modal opened onClose={onClose} title="Delete user?" centered>
        <Stack>
          <Text size="sm">
            {dialog.user.email} loses access straight away. Linked Google/Microsoft accounts are removed too.
          </Text>
          {generalError}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button color="red" loading={busy} onClick={() => void run(() => deleteAppUser(dialog.user.id))}>
              Delete user
            </Button>
          </Group>
        </Stack>
      </Modal>
    );
  }
  if (dialog.kind === "password") {
    return (
      <Modal opened onClose={onClose} title={dialog.user.hasPassword ? "Reset password" : "Set password"} centered>
        <Stack>
          <Text size="sm">
            For {dialog.user.email}. Share it with them yourself; they can change it after signing in. Their current sessions end.
          </Text>
          {passwordField("New password", "At least 8 characters")}
          {generalError}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button loading={busy} disabled={password === ""} onClick={() => void run(() => setAppUserPassword(dialog.user.id, password))}>
              Save password
            </Button>
          </Group>
        </Stack>
      </Modal>
    );
  }
  const isAdd = dialog.kind === "add";
  return (
    <Modal opened onClose={onClose} title={isAdd ? "Add user" : "Edit user"} centered>
      <Stack>
        <TextInput
          label="Email address"
          type="email"
          autoComplete="off"
          value={email}
          onChange={(e) => setEmail(e.currentTarget.value)}
          error={error?.field === "email" ? error.message : undefined}
          data-autofocus
        />
        <TextInput label="Name (optional)" value={name} onChange={(e) => setName(e.currentTarget.value)} />
        {isAdd && passwordField("Password (optional)", "Leave empty if they will sign in with Google or Microsoft.")}
        {generalError}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={busy}
            onClick={() =>
              void run(() =>
                isAdd
                  ? addAppUser({ email: email.trim(), ...(name.trim() ? { name: name.trim() } : {}), ...(password ? { password } : {}) })
                  : updateAppUser(dialog.user.id, { email: email.trim(), name: name.trim() }),
              )
            }
          >
            {isAdd ? "Add user" : "Save changes"}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// ---------------------------------------------------------------- Tab

/**
 * "Users & login" admin tab: who may open the player and how they sign in.
 * Settings are loaded by SettingsPage (it also needs them for the page banner
 * and the tab badge) and passed in; every save hands the fresh view back.
 */
export default function UsersLoginSettings({
  settings,
  loading,
  error,
  onSettings,
  onRefresh,
}: {
  settings: AuthSettings | null;
  loading: boolean;
  error: string | null;
  onSettings: (s: AuthSettings) => void;
  onRefresh: () => void;
}) {
  return (
    <section className="settings-section">
      <Title order={2}>Users &amp; login</Title>
      <AsyncState loading={loading} error={error}>
        {settings && (
          <>
            <GeneralPanel settings={settings} onSaved={onSettings} />
            <Panel mt="md">
              <Stack gap="md">
                <Stack gap={2}>
                  <Title order={3}>Sign-in providers</Title>
                  <Text size="sm" c="dimmed">
                    Email and password always work for users you gave a password. Google and Microsoft are optional.
                  </Text>
                </Stack>
                <div className={classes.providerGrid}>
                  <ProviderCard id="google" label="Google" settings={settings} onSaved={onSettings} />
                  <ProviderCard id="microsoft" label="Microsoft" settings={settings} onSaved={onSettings} />
                </div>
              </Stack>
            </Panel>
            <UsersPanel onChanged={onRefresh} />
          </>
        )}
      </AsyncState>
    </section>
  );
}
