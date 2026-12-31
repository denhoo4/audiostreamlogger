import { useCallback, useEffect, useState } from "react";
import { Alert, Badge, Button, Group, Stack, Text, Title } from "@mantine/core";
import {
  ApiError,
  getNotifications,
  type NotificationCenter,
  type NotificationChannelId,
  type NotificationSettings as Settings,
} from "../api";
import { AsyncState, Panel } from "../ui";
import NotificationChannelPanel, { CHANNELS } from "./NotificationChannelPanel";
import NotificationRulesPanel from "./NotificationRulesPanel";
import classes from "./NotificationSettings.module.css";

const REFRESH_MS = 60_000;
const SHOWN = 10;
const CHANNEL_IDS = Object.keys(CHANNELS) as NotificationChannelId[];

const time = new Intl.DateTimeFormat("nl-NL", {
  timeZone: "Europe/Amsterdam",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const formatTime = (iso: string) => time.format(new Date(iso));

const STATUS = {
  sent: { color: "green", label: "sent" },
  pending: { color: "yellow", label: "waiting" },
  failed: { color: "red", label: "failed" },
} as const;

/**
 * The notification center: what is wrong now, what was sent, which services get
 * the messages and which events count. Everything is evaluated by the api, also
 * without a service; then the messages are only listed here.
 */
export default function NotificationSettings() {
  const [center, setCenter] = useState<NotificationCenter | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setCenter(await getNotifications());
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof ApiError ? err.message : "Could not load the notifications",
      );
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const onSaved = (settings: Settings) =>
    setCenter((prev) => (prev ? { ...prev, ...settings } : prev));

  const messages = center?.recent ?? [];

  return (
    <section className="settings-section">
      <Title order={2}>Notifications</Title>
      <AsyncState loading={!center && !loadError} error={center ? null : loadError}>
        {center && (
          <>
            <Panel mt="md">
              <Stack gap="md">
                <Title order={3}>Now</Title>
                {center.open.length === 0 ? (
                  <Alert color="green" variant="light" role="status">
                    No open problems.
                  </Alert>
                ) : (
                  center.open.map((p) => (
                    <Alert key={p.key} color="red" variant="light">
                      <Text size="sm" className={classes.messageText}>
                        {p.text ?? p.kind}
                      </Text>
                      <Text size="xs" c="dimmed">
                        Since {formatTime(p.opened_at)}
                      </Text>
                    </Alert>
                  ))
                )}
                <Title order={3}>Recent messages</Title>
                {messages.length === 0 && (
                  <Text size="sm" c="dimmed">
                    Nothing has happened yet. Messages are kept for 30 days.
                  </Text>
                )}
                <div>
                  {messages.slice(0, showAll ? undefined : SHOWN).map((m) => (
                    <div key={m.id} className={classes.message}>
                      <Text size="sm" c="dimmed">
                        {formatTime(m.created_at)}
                      </Text>
                      <Text size="sm" component="div" className={classes.messageText}>
                        {m.text}
                        {m.deliveries
                          .filter((d) => d.error && d.status !== "sent")
                          .map((d) => (
                            <Text key={d.channel} size="xs" c="red">
                              {d.error}
                            </Text>
                          ))}
                      </Text>
                      <Group gap="xs">
                        {m.deliveries.length === 0 && (
                          <Badge color="gray" variant="light">
                            Only shown here
                          </Badge>
                        )}
                        {m.deliveries.map((d) => (
                          <Badge
                            key={d.channel}
                            color={STATUS[d.status].color}
                            variant="light"
                          >
                            {CHANNELS[d.channel].name} {STATUS[d.status].label}
                          </Badge>
                        ))}
                      </Group>
                    </div>
                  ))}
                </div>
                {messages.length > SHOWN && (
                  <Group>
                    <Button
                      type="button"
                      variant="subtle"
                      onClick={() => setShowAll((v) => !v)}
                    >
                      {showAll ? "Show less" : `Show all ${messages.length}`}
                    </Button>
                  </Group>
                )}
              </Stack>
            </Panel>
            {CHANNEL_IDS.map((id) => (
              <NotificationChannelPanel
                key={id}
                id={id}
                channel={center.channels[id]}
                onSaved={onSaved}
                formatTime={formatTime}
              />
            ))}
            <NotificationRulesPanel rules={center.rules} onSaved={onSaved} />
          </>
        )}
      </AsyncState>
    </section>
  );
}
