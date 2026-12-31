import { useState } from "react";
import {
  Accordion,
  Alert,
  Badge,
  Button,
  Group,
  List,
  PasswordInput,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import {
  ApiError,
  saveNotificationChannel,
  testNotificationChannel,
  type NotificationChannel,
  type NotificationChannelId,
  type NotificationSettings,
} from "../api";
import { Panel } from "../ui";

interface Field {
  label: string;
  description: string;
  placeholder: string;
}

export const CHANNELS: Record<
  NotificationChannelId,
  {
    name: string;
    about: string;
    switchLabel: string;
    testLabel: string;
    testDone: string;
    fields: Record<string, Field>;
    setup: string[];
    note?: string;
  }
> = {
  pushover: {
    name: "Pushover",
    about: "Push messages on your phone, through the Pushover app.",
    switchLabel: "Send to Pushover",
    testLabel: "Send test message",
    testDone: "Test message sent. Check your phone.",
    fields: {
      user_key: {
        label: "User key",
        description: "On your Pushover dashboard. A group key works too.",
        placeholder: "30 letters and digits",
      },
      api_token: {
        label: "API token",
        description: "Of the application you made for this logger.",
        placeholder: "30 letters and digits",
      },
    },
    setup: [
      "Sign in at pushover.net and copy your user key.",
      "Choose Create an Application/API Token, give it a name and copy the API token.",
      "Paste both above, press Send test message, then switch it on and save.",
    ],
  },
  telegram: {
    name: "Telegram",
    about: "Messages from your own Telegram bot.",
    switchLabel: "Send to Telegram",
    testLabel: "Send test message",
    testDone: "Test message sent. Check your Telegram chat.",
    fields: {
      token: {
        label: "Bot token",
        description: "From @BotFather when you create the bot.",
        placeholder: "123456789:AAH…",
      },
      chat_id: {
        label: "Chat id",
        description: "Your user id, or a group id (starts with a minus).",
        placeholder: "123456789",
      },
    },
    setup: [
      "Open @BotFather in Telegram, send /newbot and copy the token it gives you.",
      "Send any message to your new bot (or add it to a group).",
      "Find your chat id, for example by messaging @userinfobot. Group ids start with a minus.",
      "Paste both above, press Send test message, then switch it on and save.",
    ],
    note: "This app only sends messages. If you reuse a bot that another program also listens to, nothing here will interfere with it.",
  },
  healthchecks: {
    name: "Healthchecks.io",
    about:
      "Warns you when this server itself goes down, because then it cannot send a message. The logger calls the ping URL every 5 minutes; when that stops, Healthchecks.io tells you.",
    switchLabel: "Send pings",
    testLabel: "Send test ping",
    testDone: "Ping received by Healthchecks.",
    fields: {
      ping_url: {
        label: "Ping URL",
        description: "Of the check you made for this logger.",
        placeholder: "https://hc-ping.com/…",
      },
    },
    setup: [
      "Sign in at healthchecks.io and choose Add Check.",
      "Set Period to 5 minutes and Grace Time to 10 minutes.",
      "Under Integrations, choose how Healthchecks.io should warn you, for example by email or Pushover.",
      "Copy the ping URL, paste it above, press Send test ping, then switch it on and save.",
    ],
    note: "Your own Healthchecks server works too. If it has a private address, add its host name to ALLOW_PRIVATE_SOURCE_HOSTS.",
  },
};

function toError(err: unknown, fallback: string) {
  return err instanceof ApiError
    ? { message: err.message, field: err.field }
    : { message: fallback, field: undefined };
}

/**
 * One service: its keys, a switch, a test button and how to set it up. Secrets are
 * write-only: a saved one shows only its last 4 characters and is never prefilled.
 */
export default function NotificationChannelPanel({
  id,
  channel,
  onSaved,
  formatTime,
}: {
  id: NotificationChannelId;
  channel: NotificationChannel;
  onSaved: (settings: NotificationSettings) => void;
  formatTime: (iso: string) => string;
}) {
  const info = CHANNELS[id];
  // Only what the admin changed; everything else follows the server.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [enabledDraft, setEnabledDraft] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const enabled = enabledDraft ?? channel.enabled;
  const isSecret = (name: string) => channel.fields[name].value === undefined;
  const changed = Object.fromEntries(
    Object.entries(typed)
      .map(([name, value]) => [name, value.trim()] as const)
      .filter(([name, value]) =>
        // An empty secret means "keep the saved one".
        isSecret(name) ? value !== "" : value !== channel.fields[name].value,
      ),
  );
  const dirty = enabled !== channel.enabled || Object.keys(changed).length > 0;
  const complete = Object.keys(info.fields).every(
    (name) => (changed[name] ?? (channel.fields[name].set ? "set" : "")) !== "",
  );
  const anySet = Object.values(channel.fields).some((f) => f.set);

  async function run(kind: "save" | "test", work: () => Promise<string>, fallback: string) {
    setBusy(kind);
    setError(null);
    setDone(null);
    try {
      setDone(await work());
    } catch (err) {
      setError(toError(err, fallback));
    } finally {
      setBusy(null);
    }
  }

  const save = (input: Parameters<typeof saveNotificationChannel>[1], message: string) =>
    run(
      "save",
      async () => {
        onSaved(await saveNotificationChannel(id, input));
        setTyped({});
        setEnabledDraft(null);
        return message;
      },
      "Could not save the settings",
    );

  const badge = !channel.configured
    ? { color: "gray", label: "Not set up" }
    : !channel.enabled
      ? { color: "yellow", label: "Off" }
      : channel.last_ping && !channel.last_ping.ok
        ? { color: "red", label: "Failing" }
        : { color: "green", label: "Active" };
  const fieldError = error?.field && error.field in info.fields ? error.field : undefined;

  return (
    <div role="group" aria-label={info.name}>
      <Panel mt="md">
        <Stack gap="md">
          <Group justify="space-between" align="center">
            <Group gap="sm">
              <Title order={3}>{info.name}</Title>
              <Badge color={badge.color} variant="light">
                {badge.label}
              </Badge>
            </Group>
            <Switch
              label={info.switchLabel}
              checked={enabled}
              onChange={(e) => setEnabledDraft(e.currentTarget.checked)}
            />
          </Group>
          <Text size="sm" c="dimmed">
            {info.about}
          </Text>

          <SimpleGrid cols={{ base: 1, sm: Object.keys(info.fields).length }} spacing="md">
            {Object.entries(info.fields).map(([name, field]) => {
              const stored = channel.fields[name];
              const secret = isSecret(name);
              const Input = secret ? PasswordInput : TextInput;
              return (
                <Input
                  key={name}
                  label={field.label}
                  description={
                    secret && stored.set
                      ? `Saved, ending in ${stored.hint}. Type to replace it.`
                      : field.description
                  }
                  placeholder={secret && stored.set ? "••••••••••••••••" : field.placeholder}
                  autoComplete="off"
                  value={typed[name] ?? stored.value ?? ""}
                  onChange={(e) => {
                    const { value } = e.currentTarget;
                    setTyped((prev) => ({ ...prev, [name]: value }));
                  }}
                  error={fieldError === name ? error?.message : undefined}
                />
              );
            })}
          </SimpleGrid>
          {channel.enabled && channel.last_ping && (
            <Text size="sm" c={channel.last_ping.ok ? "dimmed" : "red"}>
              Last ping {formatTime(channel.last_ping.at)}
              {channel.last_ping.ok ? ", received." : `: ${channel.last_ping.error}`}
            </Text>
          )}

          <Group>
            <Button
              type="button"
              onClick={() =>
                save(
                  {
                    ...(enabled !== channel.enabled ? { enabled } : {}),
                    ...(Object.keys(changed).length ? { fields: changed } : {}),
                  },
                  "Settings saved",
                )
              }
              loading={busy === "save"}
              disabled={!dirty || busy !== null}
            >
              Save
            </Button>
            <Button
              type="button"
              variant="default"
              onClick={() =>
                run(
                  "test",
                  async () => {
                    await testNotificationChannel(id, changed);
                    return info.testDone;
                  },
                  "Could not send the test",
                )
              }
              loading={busy === "test"}
              disabled={!complete || busy !== null}
            >
              {info.testLabel}
            </Button>
            {anySet && (
              <Button
                type="button"
                variant="subtle"
                color="red"
                disabled={busy !== null}
                onClick={() =>
                  save(
                    {
                      enabled: false,
                      fields: Object.fromEntries(Object.keys(info.fields).map((n) => [n, ""])),
                    },
                    `${info.name} removed`,
                  )
                }
              >
                Remove
              </Button>
            )}
          </Group>
          {done && (
            <Alert color="green" role="status">
              {done}
            </Alert>
          )}
          {error && !fieldError && (
            <Alert color="red" role="alert">
              {error.message}
            </Alert>
          )}

          <Accordion variant="contained" radius="md">
            <Accordion.Item value="setup">
              <Accordion.Control>How to set up {info.name}</Accordion.Control>
              <Accordion.Panel>
                <List type="ordered" spacing="xs" size="sm">
                  {info.setup.map((step) => (
                    <List.Item key={step}>{step}</List.Item>
                  ))}
                </List>
                {info.note && (
                  <Text size="sm" c="dimmed" mt="sm">
                    {info.note}
                  </Text>
                )}
              </Accordion.Panel>
            </Accordion.Item>
          </Accordion>
        </Stack>
      </Panel>
    </div>
  );
}
