import { useEffect, useState } from "react";
import { Badge, Box, Group, List, Table, Text, Title } from "@mantine/core";
import { IconCheck, IconX } from "@tabler/icons-react";
import {
  ApiError,
  getAnalysisSummary,
  getPublicConfig,
  getStorageEstimate,
  getStreamHealth,
  getStreams,
  type StreamRecord,
  type AnalysisStreamSummary,
  type StorageEstimatePerStream,
  type StreamHealthEntry,
} from "../api";
import { AsyncState, Panel, StatusBadge } from "../ui";
import { countryName } from "./countries";
import { sortStreamsByCountryOrder } from "./country-order";
import classes from "./StreamTable.module.css";

/** Human-readable byte size (1024-based). Copied from StorageEstimate. */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const exp = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const value = bytes / Math.pow(1024, exp);
  const rounded = exp === 0 ? value : Math.round(value * 10) / 10;
  return `${rounded} ${units[exp]}`;
}

/** 'YYYY-MM-DD-HH' slot key as a readable range endpoint, or a dash when null. */
function formatSlot(slot: string | null | undefined): string {
  return slot ?? "—";
}

/** The two prominent summary lines; null until the storage estimate loads. */
interface Totals {
  totalProjectedBytes: number;
  retentionHours: number;
  actualBytes: number;
}

/**
 * One merged per-stream row, keyed by folder. Every source is optional so a
 * stream present in one endpoint but missing from another degrades gracefully
 * (the relevant cells show '—').
 */
interface MergedRow {
  folder: string;
  name: string;
  summary?: AnalysisStreamSummary;
  health?: StreamHealthEntry;
  estimate?: StorageEstimatePerStream;
  /** Set from the streams list: "video" for video streams. */
  kind?: "video";
}

/**
 * Merge the three analysis endpoints client-side keyed by stream FOLDER:
 * summary.per_stream[].stream_folder, streamHealth.streams[].folder and
 * storageEstimate.projection.perStream[].folder all identify the same stream.
 * The display name comes from the health or storage-estimate entry (both carry
 * `name`); the analysis summary carries only the folder, so it falls back to
 * the folder when neither name source has the stream.
 */
function mergeRows(
  summaries: AnalysisStreamSummary[],
  health: StreamHealthEntry[],
  estimates: StorageEstimatePerStream[],
): MergedRow[] {
  const rows = new Map<string, MergedRow>();

  const ensure = (folder: string): MergedRow => {
    let row = rows.get(folder);
    if (!row) {
      row = { folder, name: folder };
      rows.set(folder, row);
    }
    return row;
  };

  for (const s of summaries) {
    ensure(s.stream_folder).summary = s;
  }
  for (const h of health) {
    const row = ensure(h.folder);
    row.health = h;
    row.name = h.name;
  }
  for (const e of estimates) {
    const row = ensure(e.folder);
    row.estimate = e;
    // Health name wins when present; otherwise take the estimate's name.
    if (!row.health) row.name = e.name;
  }

  return Array.from(rows.values());
}

/** A country section: `country` null = no header (streams list unavailable). */
interface RowGroup {
  country: string | null;
  rows: MergedRow[];
}

/**
 * Order rows exactly like the Streams tab: countries by `country_order`
 * (alphabetical-by-name fallback), streams within a country by sort_order.
 * Folders without a stream (deleted stream, leftover recordings) go last in an
 * "Other" section sorted by folder. Without a streams list (load failed) the
 * rows stay in their original order under a single header-less group.
 */
function groupRows(
  rows: MergedRow[],
  streams: StreamRecord[] | null,
  countryOrder: string[],
): RowGroup[] {
  if (!streams) return [{ country: null, rows }];
  const byFolder = new Map(rows.map((r) => [r.folder, r]));
  const known = new Set(streams.map((s) => s.folder));
  // Fold each derived audio companion into its parent video row: storage and
  // projected bytes are summed, hours/gaps/recording-now stay the parent's.
  const folded = new Set<string>();
  for (const comp of streams) {
    if (comp.derived_from == null) continue;
    const parent = streams.find((p) => p.id === comp.derived_from);
    const c = byFolder.get(comp.folder);
    const p = parent ? byFolder.get(parent.folder) : undefined;
    if (!c || !p) continue;
    if (c.summary && p.summary) {
      p.summary = {
        ...p.summary,
        storage_bytes: p.summary.storage_bytes + c.summary.storage_bytes,
      };
    }
    if (c.estimate && p.estimate) {
      p.estimate = {
        ...p.estimate,
        bytesPerHour: p.estimate.bytesPerHour + c.estimate.bytesPerHour,
        projectedBytes: p.estimate.projectedBytes + c.estimate.projectedBytes,
      };
    }
    folded.add(comp.folder);
  }
  const ordered = sortStreamsByCountryOrder(
    [...streams].sort((a, b) => a.sort_order - b.sort_order),
    countryOrder,
  );
  const groups: RowGroup[] = [];
  for (const stream of ordered) {
    if (folded.has(stream.folder)) continue;
    const row = byFolder.get(stream.folder);
    if (!row) continue;
    if (stream.kind === "video") row.kind = "video";
    const last = groups[groups.length - 1];
    if (last && last.country === stream.country) last.rows.push(row);
    else groups.push({ country: stream.country, rows: [row] });
  }
  const orphans = rows
    .filter((r) => !known.has(r.folder))
    .sort((a, b) => a.folder.localeCompare(b.folder));
  if (orphans.length > 0) groups.push({ country: "", rows: orphans });
  return groups;
}

/**
 * Merged 'Recordings & health' admin section (FEAT-001). On mount it loads
 * GET /api/analysis/summary, /stream-health and /storage-estimate in parallel
 * and renders ONE per-stream table inside a single Panel, with two prominent
 * summary lines (projected total + currently on disk) above it. Replaces the
 * former RecordingsAnalysis + StreamHealth + StorageEstimate panels; the old
 * Gaps & coverage UI is intentionally dropped. Loading (Loader + dimmed Text)
 * and ApiError (<Alert color='red' role='alert'>) states mirror those panels.
 */
export default function RecordingsHealth() {
  const [rows, setRows] = useState<RowGroup[] | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        // Ordering inputs are best-effort: if they fail the panel still
        // renders, in the old order and without country headers.
        const ordering = Promise.all([getStreams(), getPublicConfig()]).catch(
          () => null,
        );
        const [summary, health, storage, order] = await Promise.all([
          getAnalysisSummary(),
          getStreamHealth(),
          getStorageEstimate(),
          ordering,
        ]);
        if (cancelled) return;
        setRows(
          groupRows(
            mergeRows(
              summary.per_stream,
              health.streams,
              storage.projection.perStream,
            ),
            order ? order[0] : null,
            order ? order[1].country_order : [],
          ),
        );
        setTotals({
          totalProjectedBytes: storage.projection.totalProjectedBytes,
          retentionHours: storage.retention_hours,
          actualBytes: storage.actual_bytes,
        });
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof ApiError
              ? err.message
              : "Could not load recordings & health",
          );
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section className="settings-section">
      <Title order={2}>Recordings &amp; health</Title>

      <Box mt="md">
        <AsyncState loading={!rows && !error} error={error}>
          {rows && totals ? (
            <>
              <List>
            <List.Item>
              Projected total:{" "}
              <Text span fw={700}>
                {formatBytes(totals.totalProjectedBytes)}
              </Text>{" "}
              over {totals.retentionHours}h retention
            </List.Item>
            <List.Item>
              Currently on disk:{" "}
              <Text span fw={700}>
                {formatBytes(totals.actualBytes)}
              </Text>
            </List.Item>
          </List>

              <Panel mt="md">
                <AsyncState
                  empty={rows.every((g) => g.rows.length === 0)}
                  emptyMessage="No recordings yet."
                >
                  <Table.ScrollContainer minWidth={720} type="native">
                <Table verticalSpacing="xs" horizontalSpacing="sm">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Stream</Table.Th>
                      <Table.Th>Total hours</Table.Th>
                      <Table.Th>Storage</Table.Th>
                                      <Table.Th>Range</Table.Th>
                      <Table.Th>Health</Table.Th>
                      <Table.Th>Bytes/hour</Table.Th>
                      <Table.Th>Projected size</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  {rows.map((group) => (
                    <Table.Tbody key={group.country ?? "all"}>
                      {group.country !== null ? (
                        <Table.Tr>
                          <Table.Th
                            colSpan={7}
                            scope="colgroup"
                            className={classes.countryHeaderCell}
                          >
                            {group.country === ""
                              ? "Other"
                              : countryName(group.country)}
                          </Table.Th>
                        </Table.Tr>
                      ) : null}
                      {group.rows.map((row) => (
                      <Table.Tr key={row.folder}>
                        <Table.Td>
                          {row.name}
                          {row.kind && (
                            <Badge
                              ml="xs"
                              size="xs"
                              variant="light"
                              data-testid="kind-badge"
                            >
                              Video
                            </Badge>
                          )}
                        </Table.Td>
                        <Table.Td>{row.summary?.total_hours ?? "—"}</Table.Td>
                        <Table.Td>
                          {row.summary
                            ? formatBytes(row.summary.storage_bytes)
                            : "—"}
                        </Table.Td>
                        <Table.Td>
                          {row.summary
                            ? `${formatSlot(row.summary.earliest)} – ${formatSlot(
                                row.summary.latest,
                              )}`
                            : "—"}
                        </Table.Td>
                        <Table.Td>
                          {row.health ? (
                            row.health.recordingNow ? (
                              <IconCheck
                                size={18}
                                color="var(--mantine-color-green-6)"
                                role="img"
                                aria-label="recording now"
                              />
                            ) : (
                              <IconX
                                size={18}
                                color="var(--mantine-color-red-6)"
                                role="img"
                                aria-label="not recording"
                              />
                            )
                          ) : (
                            "—"
                          )}
                        </Table.Td>
                        <Table.Td>
                          {row.estimate ? (
                            <Group gap="xs" wrap="nowrap">
                              <span>
                                {formatBytes(row.estimate.bytesPerHour)}/h
                              </span>
                              <StatusBadge
                                status={
                                  row.estimate.source === "measured"
                                    ? "ok"
                                    : "never"
                                }
                              >
                                {row.estimate.source}
                              </StatusBadge>
                            </Group>
                          ) : (
                            "—"
                          )}
                        </Table.Td>
                        <Table.Td>
                          {row.estimate
                            ? formatBytes(row.estimate.projectedBytes)
                            : "—"}
                        </Table.Td>
                      </Table.Tr>
                      ))}
                    </Table.Tbody>
                  ))}
                </Table>
                  </Table.ScrollContainer>
                </AsyncState>
              </Panel>
            </>
          ) : null}
        </AsyncState>
      </Box>
    </section>
  );
}
