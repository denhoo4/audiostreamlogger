import { useEffect, useState } from "react";
import {
  Accordion,
  Alert,
  Badge,
  Button,
  Divider,
  Group,
  List,
  PasswordInput,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
  VisuallyHidden,
} from "@mantine/core";
import {
  ApiError,
  TELEGRAM_EVENT_KEYS,
  getTelegramSettings,
  saveTelegramSettings,
  sendTelegramTest,
  type TelegramEventKey,
  type TelegramSettings as TelegramConfig,
} from "../api";
import { AsyncState, Panel } from "../ui";
import classes from "./TelegramSettings.module.css";

/** UI copy is English like the rest of the app; the previews are the real Dutch alerts. */
const EVENTS: Record<
  TelegramEventKey,
  { label: string; description: string; preview: string }
> = {
  stream_down: {
    label: "Stream stopped recording",
    description:
      "A stream has not written audio for more than 10 minutes. You get a second message when it records again.",
    preview: "🔴 Stream NPO Radio 1 ligt al 10+ minuten uit",
  },
  source_failing: {
    label: "Source failing",
    description:
      "The recorder could not start a stream's source 3 times in a row. One alert, plus a message when it works again.",
    preview: "🔴 Bron van NPO 3FM mislukt (3x achter elkaar): no stream found on page",
  },
  hour_missing: {
    label: "Hour missing",
    description:
      "A stream has no recording at all for the previous hour. Checked a quarter past every hour.",
    preview: "⚠️ Uur ontbreekt (2026-10-23 13:00):\n• NPO Radio 1",
  },
  disk_high: {
    label: "Disk almost full",
    description:
      "The audio volume is more than 85% full. You get a second message when it drops below 80%.",
    preview: "💾 Schijf is voor 87% vol",
  },
  job_failed: {
    label: "Worker job failed",
    description: "The cleaner, waveform or reconcile job ended with an error.",
    preview: "❌ Worker-job cleaner mislukt",
  },
  recorder_stale: {
    label: "Recorder not responding",
    description:
      "The recorder has not reported in for 5 minutes. You get a second message when it is back.",
    preview: "🫀 Recorder reageert niet meer sinds 14:05",
  },
};

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/**
 * Notifications admin section: a Telegram bot that messages you when something
 * needs attention. The bot token is write-only: the server only reports whether
 * one is stored (plus its last 4 characters) and the field is never prefilled.
 * The app only sends messages; it never reads from the bot.
 */
export default function TelegramSettings() {
  const [saved, setSaved] = useState<TelegramConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [chatId, setChatId] = useState("");
  const [token, setToken] = useState("");
  const [events, setEvents] = useState<Record<TelegramEventKey, boolean>>(
    () =>
      Object.fromEntries(TELEGRAM_EVENT_KEYS.map((k) => [k, true])) as Record<
        TelegramEventKey,
        boolean
      >,
  );

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{
    message: string;
    field?: string;
  } | null>(null);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  function applySaved(cfg: TelegramConfig) {
    setSaved(cfg);
    setEnabled(cfg.enabled);
    setChatId(cfg.chat_id);
    setEvents(cfg.events);
    setToken("");
  }

  useEffect(() => {
    let cancelled = false;
    getTelegramSettings()
      .then((cfg) => {
        if (!cancelled) applySaved(cfg);
      })
      .catch((err) => {
        if (!cancelled)
          setLoadError(errorMessage(err, "Could not load notification settings"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const tokenSet = saved?.token_set ?? false;
  const dirty =
    saved !== null &&
    (enabled !== saved.enabled ||
      chatId.trim() !== saved.chat_id ||
      token !== "" ||
      TELEGRAM_EVENT_KEYS.some((k) => events[k] !== saved.events[k]));

  async function handleSave() {
    setSaving(true);
    setSaveError(null);
    setSaveStatus(null);
    try {
      const cfg = await saveTelegramSettings({
        enabled,
        chat_id: chatId.trim(),
        events,
        // Only sent when the admin typed a new token; omitted keeps the stored one.
        ...(token !== "" ? { token: token.trim() } : {}),
      });
      applySaved(cfg);
      setSaveStatus("Settings saved");
    } catch (err) {
      setSaveError({
        message: errorMessage(err, "Could not save settings"),
        field: err instanceof ApiError ? err.field : undefined,
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleRemoveToken() {
    setSaving(true);
    setSaveError(null);
    setSaveStatus(null);
    try {
      applySaved(await saveTelegramSettings({ token: "", enabled: false }));
      setSaveStatus("Token removed and notifications turned off");
    } catch (err) {
      setSaveError({ message: errorMessage(err, "Could not remove token") });
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      await sendTelegramTest({
        ...(token !== "" ? { token: token.trim() } : {}),
        ...(chatId.trim() !== "" ? { chat_id: chatId.trim() } : {}),
      });
      setTestResult({
        ok: true,
        message: "Test message sent. Check your Telegram chat.",
      });
    } catch (err) {
      setTestResult({
        ok: false,
        message: errorMessage(err, "Could not send the test message"),
      });
    } finally {
      setTesting(false);
    }
  }

  const configured = tokenSet && (saved?.chat_id ?? "") !== "";
  const badge = !configured
    ? { color: "gray", label: "Not set up" }
    : saved?.enabled
      ? { color: "green", label: "Active" }
      : { color: "yellow", label: "Paused" };

  return (
    <section className="settings-section">
      <Title order={2}>Notifications</Title>
      <Panel mt="md">
        <AsyncState loading={loading} error={loadError}>
          <Stack gap="lg">
            <Group justify="space-between" align="center" wrap="nowrap">
              <Group gap="sm">
                <Title order={3}>Telegram</Title>
                <Badge color={badge.color} variant="light">
                  {badge.label}
                </Badge>
              </Group>
              <Switch
                label="Send notifications"
                checked={enabled}
                onChange={(e) => setEnabled(e.currentTarget.checked)}
              />
            </Group>

            <Stack gap="xs">
              <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
                <PasswordInput
                  label="Bot token"
                  description={
                    tokenSet
                      ? `A token ending in ${saved?.token_hint} is saved. Type to replace it.`
                      : "From @BotFather when you create the bot."
                  }
                  placeholder={tokenSet ? "••••••••••••••••" : "123456789:AAH…"}
                  autoComplete="off"
                  value={token}
                  onChange={(e) => setToken(e.currentTarget.value)}
                  error={saveError?.field === "token" ? saveError.message : undefined}
                />
                <TextInput
                  label="Chat id"
                  description="Your user id, or a group id (starts with a minus)."
                  placeholder="123456789"
                  inputMode="numeric"
                  autoComplete="off"
                  value={chatId}
                  onChange={(e) => setChatId(e.currentTarget.value)}
                  error={saveError?.field === "chat_id" ? saveError.message : undefined}
                />
              </SimpleGrid>
              <Text size="xs" c="dimmed">
                The token is stored in the database and is left out of both
                backup downloads.
              </Text>
            </Stack>

            <Stack gap="xs">
              <Group>
                <Button
                  type="button"
                  variant="default"
                  onClick={handleTest}
                  loading={testing}
                  disabled={!tokenSet && token === ""}
                >
                  Send test message
                </Button>
                {tokenSet && (
                  <Button
                    type="button"
                    variant="subtle"
                    color="red"
                    onClick={handleRemoveToken}
                    disabled={saving}
                  >
                    Remove token
                  </Button>
                )}
              </Group>
              {testResult && (
                <Alert
                  color={testResult.ok ? "green" : "red"}
                  role={testResult.ok ? "status" : "alert"}
                >
                  {testResult.message}
                </Alert>
              )}
            </Stack>

            <Divider />

            <Stack gap={0}>
              <Title order={4}>Tell me when</Title>
              <Text size="sm" c="dimmed">
                Messages are sent once per problem, so a stream that stays down
                does not repeat itself.
              </Text>
              {TELEGRAM_EVENT_KEYS.map((key) => (
                <div key={key} className={classes.event}>
                  <Switch
                    label={EVENTS[key].label}
                    description={EVENTS[key].description}
                    checked={events[key]}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setEvents((prev) => ({ ...prev, [key]: checked }));
                    }}
                  />
                  <p className={classes.bubble}>
                    <VisuallyHidden>Example message: </VisuallyHidden>
                    {EVENTS[key].preview.split("\n").map((line, i) => (
                      <span key={i}>
                        {i > 0 && <br />}
                        {line}
                      </span>
                    ))}
                  </p>
                </div>
              ))}
            </Stack>

            <Group>
              <Button
                type="button"
                onClick={handleSave}
                loading={saving}
                disabled={!dirty}
              >
                Save changes
              </Button>
              {saveStatus && !dirty && (
                <Text role="status" size="sm" c="dimmed">
                  {saveStatus}
                </Text>
              )}
            </Group>
            {saveError && !saveError.field && (
              <Alert color="red" role="alert">
                {saveError.message}
              </Alert>
            )}
            {saveError?.field &&
              !["token", "chat_id"].includes(saveError.field) && (
                <Alert color="red" role="alert">
                  {saveError.message}
                </Alert>
              )}

            <Accordion variant="contained" radius="md">
              <Accordion.Item value="setup">
                <Accordion.Control>How to set this up</Accordion.Control>
                <Accordion.Panel>
                  <List type="ordered" spacing="xs" size="sm">
                    <List.Item>
                      Open @BotFather in Telegram, send /newbot and copy the
                      token it gives you.
                    </List.Item>
                    <List.Item>
                      Send any message to your new bot (or add it to a group).
                    </List.Item>
                    <List.Item>
                      Find your chat id, for example by messaging @userinfobot.
                      Group ids start with a minus.
                    </List.Item>
                    <List.Item>
                      Paste both above, press Send test message, then save.
                    </List.Item>
                  </List>
                  <Text size="sm" c="dimmed" mt="sm">
                    This app only sends messages. If you reuse a bot that
                    another program also listens to, nothing here will interfere
                    with it.
                  </Text>
                </Accordion.Panel>
              </Accordion.Item>
            </Accordion>
          </Stack>
        </AsyncState>
      </Panel>
    </section>
  );
}
