import { useState } from "react";
import {
  Alert,
  Button,
  Group,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
  VisuallyHidden,
} from "@mantine/core";
import {
  ApiError,
  NOTIFICATION_EVENT_KEYS,
  saveNotificationRules,
  type NotificationEventKey,
  type NotificationRules,
  type NotificationSettings,
} from "../api";
import { Panel } from "../ui";
import classes from "./NotificationSettings.module.css";

/** UI copy is English like the rest of the app; the previews are the real Dutch alerts. */
const EVENTS: Record<
  NotificationEventKey,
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
      "A stream has no recording at all for the previous hour, and you were not told about that stream yet. Checked a quarter past every hour.",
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
    description: "The cleaner, waveform, video or reconcile job ended with an error.",
    preview: "❌ Worker-job cleaner mislukt",
  },
  recorder_stale: {
    label: "Recorder not responding",
    description:
      "The recorder has not reported in for 5 minutes. You get a second message when it is back.",
    preview: "🫀 Recorder reageert niet meer sinds 14:05",
  },
};

/** What to report, when to stay silent, and the daily reminder. For all services. */
export default function NotificationRulesPanel({
  rules,
  onSaved,
}: {
  rules: NotificationRules;
  onSaved: (settings: NotificationSettings) => void;
}) {
  // null = nothing changed here, follow the server.
  const [edited, setEdited] = useState<NotificationRules | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const draft = edited ?? rules;
  const dirty = JSON.stringify(draft) !== JSON.stringify(rules);
  const setQuiet = (quiet: Partial<NotificationRules["quiet"]>) =>
    setEdited({ ...draft, quiet: { ...draft.quiet, ...quiet } });

  async function handleSave() {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      onSaved(await saveNotificationRules(draft));
      setEdited(null);
      setSaved(true);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? { message: err.message, field: err.field }
          : { message: "Could not save the settings" },
      );
    } finally {
      setSaving(false);
    }
  }

  const timeError = (field: string) =>
    error?.field === field ? error.message : undefined;

  return (
    <Panel mt="md">
      <Stack gap="lg">
        <Stack gap={0}>
          <Title order={3}>Tell me when</Title>
          <Text size="sm" c="dimmed">
            You get one message per problem, and one when it is solved.
          </Text>
          {NOTIFICATION_EVENT_KEYS.map((key) => (
            <div key={key} className={classes.event}>
              <Switch
                label={EVENTS[key].label}
                description={EVENTS[key].description}
                checked={draft.events[key]}
                onChange={(e) =>
                  setEdited({
                    ...draft,
                    events: { ...draft.events, [key]: e.currentTarget.checked },
                  })
                }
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

        <Switch
          label="Daily reminder"
          description="A problem that is still there after a day is mentioned again, once a day."
          checked={draft.reminders}
          onChange={(e) => setEdited({ ...draft, reminders: e.currentTarget.checked })}
        />

        <Stack gap="sm">
          <Switch
            label="Quiet hours"
            description="Messages still arrive, but without sound. Reminders wait until the quiet hours are over."
            checked={draft.quiet.enabled}
            onChange={(e) => setQuiet({ enabled: e.currentTarget.checked })}
          />
          <Group align="flex-start">
            <TextInput
              type="time"
              label="From"
              value={draft.quiet.start}
              disabled={!draft.quiet.enabled}
              onChange={(e) => setQuiet({ start: e.currentTarget.value })}
              error={timeError("quiet_start")}
            />
            <TextInput
              type="time"
              label="Until"
              value={draft.quiet.end}
              disabled={!draft.quiet.enabled}
              onChange={(e) => setQuiet({ end: e.currentTarget.value })}
              error={timeError("quiet_end")}
            />
          </Group>
        </Stack>

        <Group>
          <Button type="button" onClick={handleSave} loading={saving} disabled={!dirty}>
            Save changes
          </Button>
          {saved && !dirty && (
            <Text role="status" size="sm" c="dimmed">
              Settings saved
            </Text>
          )}
        </Group>
        {error && !["quiet_start", "quiet_end"].includes(error.field ?? "") && (
          <Alert color="red" role="alert">
            {error.message}
          </Alert>
        )}
      </Stack>
    </Panel>
  );
}
