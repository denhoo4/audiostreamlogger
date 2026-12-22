import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  renderWithMantine,
  screen,
  waitFor,
  within,
} from "../test/render-with-mantine";
import StreamTable from "./StreamTable";
import type { StreamInput, StreamRecord } from "../api";

/**
 * StreamTable lists getStreams() and drives create/update/delete through the
 * api.ts clients, now with INLINE row editing (no bottom form). We mock those
 * clients so the table renders against fixed data and assert BEHAVIOUR: the
 * right api call + payload for create (via '+ New stream' with a DERIVED
 * folder), update (via the pencil, keeping the ORIGINAL folder), the typed-
 * confirm delete Modal, reorder, and the set-default star toggle. Assertions
 * target accessible names + api payloads, never class names.
 */
const getStreams = vi.fn<() => Promise<StreamRecord[]>>();
const createStream = vi.fn<(body: StreamInput) => Promise<StreamRecord>>();
const updateStream = vi.fn();
const deleteStream = vi.fn();
const getDeletionImpact = vi.fn();
const testStreamUrl = vi.fn();
const reorderStreams = vi.fn();
const setDefaultStream = vi.fn();
const setCountryOrder =
  vi.fn<(codes: string[]) => Promise<{ country_order: string[] }>>();
const getPublicConfig =
  vi.fn<
    () => Promise<{
      title: string;
      default_stream_folder: string;
      country_order: string[];
    }>
  >();

// A minimal ApiError stand-in so the component's `err instanceof ApiError`
// branch (which surfaces the backend message, e.g. a 409) is exercised.
const { MockApiError } = vi.hoisted(() => ({
  MockApiError: class MockApiError extends Error {
    status: number;
    field?: string;
    constructor(message: string, status = 400, field?: string) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.field = field;
    }
  },
}));

vi.mock("../api", () => ({
  ApiError: MockApiError,
  getStreams: () => getStreams(),
  createStream: (body: StreamInput) => createStream(body),
  updateStream: (id: number, body: StreamInput) => updateStream(id, body),
  deleteStream: (id: number) => deleteStream(id),
  getDeletionImpact: (id: number) => getDeletionImpact(id),
  testStreamUrl: (url: string) => testStreamUrl(url),
  reorderStreams: (order: number[]) => reorderStreams(order),
  setDefaultStream: (folder: string) => setDefaultStream(folder),
  setCountryOrder: (codes: string[]) => setCountryOrder(codes),
  getPublicConfig: () => getPublicConfig(),
}));

const ROWS: StreamRecord[] = [
  {
    id: 1,
    country: "NL",
    name: "Radio One",
    folder: "radio_one",
    url: "https://example.com/one",
    codec: "mp3",
    bitrate_kbps: 160,
    bit_depth: null,
    retention_hours: null,
    sort_order: 0,
    created_at: "2026-10-23 10:00:00",
    updated_at: "2026-10-23 10:00:00",
  },
  {
    id: 2,
    country: "BE",
    name: "Radio Two",
    folder: "radio_two",
    url: "https://example.com/two",
    codec: "mp3",
    bitrate_kbps: 160,
    bit_depth: null,
    retention_hours: null,
    sort_order: 1,
    created_at: "2026-10-23 10:00:00",
    updated_at: "2026-10-23 10:00:00",
  },
];

/** Open the blank new-stream editor row via the '+ New stream' button. */
function openNewRow() {
  fireEvent.click(screen.getByRole("button", { name: "New stream" }));
}

describe("StreamTable", () => {
  beforeEach(() => {
    // Default: no configured default stream. Individual tests override.
    getPublicConfig.mockResolvedValue({
      title: "",
      default_stream_folder: "",
      country_order: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders one data row per stream from getStreams()", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);

    expect(await screen.findByText("Radio One")).toBeInTheDocument();
    expect(screen.getByText("Radio Two")).toBeInTheDocument();
    // The URL is shown in the read view.
    expect(screen.getByText("https://example.com/one")).toBeInTheDocument();
    // The Folder column is gone, so the folder string is NOT rendered.
    expect(screen.queryByText("radio_one")).not.toBeInTheDocument();
    expect(screen.queryByText("radio_two")).not.toBeInTheDocument();
  });

  it("renders a country-group header for each distinct country, ordered by country_order (alphabetical-by-name fallback)", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    // Each country group header carries a "Move {country} up" control; use those
    // to locate (and order-check) the two group headers unambiguously.
    const beHeader = screen.getByRole("button", { name: "Move Belgium up" });
    const nlHeader = screen.getByRole("button", {
      name: "Move Netherlands up",
    });
    expect(beHeader).toBeInTheDocument();
    expect(nlHeader).toBeInTheDocument();
    // With country_order [] the groups fall back to alphabetical by NAME, so
    // Belgium precedes Netherlands.
    expect(
      beHeader.compareDocumentPosition(nlHeader) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("disables up on the first country group and down on the last", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    // Alphabetical fallback order: Belgium (first) then Netherlands (last).
    expect(
      screen.getByRole("button", { name: "Move Belgium up" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Move Netherlands down" }),
    ).toBeDisabled();
  });

  it("renders the Default star as the FIRST cell of a data row", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);

    const nameCell = await screen.findByText("Radio One");
    // Walk up to the enclosing row and assert its first cell holds the star.
    const row = nameCell.closest("tr") as HTMLTableRowElement;
    const firstCell = row.cells[0];
    const star = within(firstCell).getByRole("button", {
      name: "Set as default",
    });
    expect(star).toBeInTheDocument();
  });

  it("clicking a country group-header down control calls setCountryOrder with the swapped code order", async () => {
    getStreams.mockResolvedValue(ROWS);
    setCountryOrder.mockResolvedValue({ country_order: ["NL", "BE"] });
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    // With country_order [] the display order is alphabetical by NAME:
    // Belgium then Netherlands. Moving Belgium down swaps to [NL, BE].
    fireEvent.click(
      screen.getByRole("button", { name: "Move Belgium down" }),
    );

    await waitFor(() => {
      expect(setCountryOrder).toHaveBeenCalledWith(["NL", "BE"]);
    });
  });

  // Radio One (NL, id 1), Radio Two (BE, id 2), Radio Three (NL, id 3):
  // global order is interleaved so NL rows are NOT adjacent in the flat list.
  const THREE: StreamRecord[] = [
    ROWS[0],
    ROWS[1],
    { ...ROWS[0], id: 3, name: "Radio Three", folder: "radio_three", sort_order: 2 },
  ];

  it("a row's down arrow swaps with the next stream of the SAME country only", async () => {
    getStreams.mockResolvedValue(THREE);
    reorderStreams.mockResolvedValue({ ok: true });
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    fireEvent.click(screen.getByRole("button", { name: "Move Radio One down" }));

    // Skips the BE row: ids 1 and 3 swap, BE stays in place.
    await waitFor(() => {
      expect(reorderStreams).toHaveBeenCalledWith([3, 2, 1]);
    });
  });

  it("disables up on the first and down on the last row of EACH country group", async () => {
    getStreams.mockResolvedValue(THREE);
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    expect(
      screen.getByRole("button", { name: "Move Radio One up" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Move Radio One down" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Move Radio Three up" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Move Radio Three down" }),
    ).toBeDisabled();
    // Lone BE station: neither direction works.
    expect(
      screen.getByRole("button", { name: "Move Radio Two up" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Move Radio Two down" }),
    ).toBeDisabled();
  });

  it("clicking the star toggle calls setDefaultStream with that row's folder", async () => {
    getStreams.mockResolvedValue(ROWS);
    setDefaultStream.mockResolvedValue({ default_stream_folder: "radio_one" });
    renderWithMantine(<StreamTable />);

    // Both rows start unfilled ("Set as default"). Target Radio One's row
    // specifically (display order is country-grouped, not insertion order).
    const nameCell = await screen.findByText("Radio One");
    const row = nameCell.closest("tr") as HTMLTableRowElement;
    fireEvent.click(
      within(row).getByRole("button", { name: "Set as default" }),
    );

    await waitFor(() => {
      expect(setDefaultStream).toHaveBeenCalledWith("radio_one");
    });
    // The marked row now shows the filled-star "Default stream" control.
    expect(
      await screen.findByRole("button", { name: "Default stream" }),
    ).toBeInTheDocument();
  });

  it("marks the row whose folder matches default_stream_folder with a filled star", async () => {
    getStreams.mockResolvedValue(ROWS);
    getPublicConfig.mockResolvedValue({
      title: "",
      default_stream_folder: "radio_two",
      country_order: [],
    });
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    // Exactly one filled "Default stream" star; one unfilled "Set as default".
    expect(
      screen.getByRole("button", { name: "Default stream" }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "Set as default" }).length,
    ).toBe(1);
  });

  it("clicking a filled star clears the default via setDefaultStream('')", async () => {
    getStreams.mockResolvedValue(ROWS);
    getPublicConfig.mockResolvedValue({
      title: "",
      default_stream_folder: "radio_one",
      country_order: [],
    });
    setDefaultStream.mockResolvedValue({ default_stream_folder: "" });
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    fireEvent.click(screen.getByRole("button", { name: "Default stream" }));

    await waitFor(() => {
      expect(setDefaultStream).toHaveBeenCalledWith("");
    });
  });

  it("shows a Type column with 'Audio' for audio rows", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);
    await screen.findByText(ROWS[0].name);
    expect(screen.getByRole("columnheader", { name: "Type" })).toBeInTheDocument();
    for (const cell of screen.getAllByTestId("stream-type")) {
      expect(cell).toHaveTextContent("Audio");
      expect(cell).not.toHaveTextContent("Video");
    }
  });
  // --- CREATE via the inline '+ New stream' row ---------------------------

  it("'+ New stream' -> fill the inline row -> Save calls createStream with a DERIVED folder", async () => {
    getStreams.mockResolvedValue([]);
    createStream.mockResolvedValue(ROWS[0]);
    renderWithMantine(<StreamTable />);

    await screen.findByText("No streams yet.");
    openNewRow();

    // The blank editable row renders inside a "New stream" group.
    const newRowHeader = await screen.findByRole("columnheader", {
      name: "New stream",
    });
    expect(newRowHeader).toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: "Country" }), {
      target: { value: "NL" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Radio One" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/one" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save new stream" }));

    await waitFor(() => {
      expect(createStream).toHaveBeenCalledTimes(1);
    });
    // Folder is DERIVED from the name ('Radio One' -> 'radio_one').
    expect(createStream).toHaveBeenCalledWith({
      country: "NL",
      name: "Radio One",
      folder: "radio_one",
      url: "https://example.com/one",
      codec: "mp3",
      bitrate_kbps: 160,
      bit_depth: null,
      retention_hours: null,
    });
  });

  it("a create whose derived folder collides is suffixed and a notice is shown", async () => {
    getStreams.mockResolvedValue(ROWS); // existing folder radio_one
    createStream.mockResolvedValue(ROWS[0]);
    renderWithMantine(<StreamTable />);

    await screen.findByText("Radio One");
    openNewRow();

    fireEvent.change(screen.getByRole("combobox", { name: "Country" }), {
      target: { value: "NL" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Radio One" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/dup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save new stream" }));

    await waitFor(() => {
      expect(createStream).toHaveBeenCalledTimes(1);
    });
    expect(createStream).toHaveBeenCalledWith(
      expect.objectContaining({ folder: "radio_one_2" }),
    );
    expect(await screen.findByText(/radio_one_2/)).toBeInTheDocument();
  });

  it("selecting flac in the new row shows bit-depth and hides bitrate; opus restores bitrate", async () => {
    getStreams.mockResolvedValue([]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    // Default codec mp3: Bitrate shown, no Bit depth.
    expect(
      screen.getByRole("combobox", { name: "Bitrate (kbps)" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Bit depth" }),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: "Codec" }), {
      target: { value: "flac" },
    });
    expect(
      screen.getByRole("combobox", { name: "Bit depth" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Bitrate (kbps)" }),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: "Codec" }), {
      target: { value: "opus" },
    });
    expect(
      screen.getByRole("combobox", { name: "Bitrate (kbps)" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Bit depth" }),
    ).not.toBeInTheDocument();
  });

  it("creating a flac stream sends a valid lossless combo (bit_depth set, bitrate null)", async () => {
    getStreams.mockResolvedValue([]);
    createStream.mockResolvedValue(ROWS[0]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("combobox", { name: "Country" }), {
      target: { value: "NL" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Radio Flac" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/flac" },
    });

    fireEvent.change(screen.getByRole("combobox", { name: "Codec" }), {
      target: { value: "flac" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Bit depth" }), {
      target: { value: "24" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save new stream" }));

    await waitFor(() => {
      expect(createStream).toHaveBeenCalledTimes(1);
    });
    expect(createStream).toHaveBeenCalledWith({
      country: "NL",
      name: "Radio Flac",
      folder: "radio_flac",
      url: "https://example.com/flac",
      codec: "flac",
      bitrate_kbps: null,
      bit_depth: 24,
      retention_hours: null,
    });
  });

  it("Cancel discards the new row without calling createStream", async () => {
    getStreams.mockResolvedValue([]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Throwaway" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("textbox", { name: "Name" }),
      ).not.toBeInTheDocument();
    });
    expect(createStream).not.toHaveBeenCalled();
  });

  // --- EDIT an existing row inline ----------------------------------------

  it("editing an existing stream's name calls updateStream with the ORIGINAL folder", async () => {
    getStreams.mockResolvedValue(ROWS);
    updateStream.mockResolvedValue(ROWS[0]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Edit Radio One" }));

    // The row is now editable in place; change the name.
    const nameInput = screen.getByRole("textbox", { name: "Name" });
    expect((nameInput as HTMLInputElement).value).toBe("Radio One");
    fireEvent.change(nameInput, { target: { value: "Radio One Renamed" } });

    fireEvent.click(screen.getByRole("button", { name: "Save Radio One" }));

    await waitFor(() => {
      expect(updateStream).toHaveBeenCalledTimes(1);
    });
    // The folder is the ORIGINAL stored value, NOT re-derived from the new name.
    expect(updateStream).toHaveBeenCalledWith(1, {
      country: "NL",
      name: "Radio One Renamed",
      folder: "radio_one",
      url: "https://example.com/one",
      codec: "mp3",
      bitrate_kbps: 160,
      bit_depth: null,
      retention_hours: null,
    });
  });

  it("shows each row's retention override or 'global' in the table", async () => {
    getStreams.mockResolvedValue([
      { ...ROWS[0], retention_hours: 48 },
      ROWS[1],
    ]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");
    expect(screen.getByText("Retention: 48 h")).toBeInTheDocument();
    expect(screen.getByText("Retention: global")).toBeInTheDocument();
  });
  it("editing the retention field sends retention_hours; clearing sends null", async () => {
    getStreams.mockResolvedValue([{ ...ROWS[0], retention_hours: 48 }]);
    updateStream.mockResolvedValue(ROWS[0]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");
    fireEvent.click(screen.getByRole("button", { name: "Edit Radio One" }));
    const input = screen.getByRole("textbox", { name: "Retention (hours)" });
    expect(input).toHaveValue("48");
    fireEvent.change(input, { target: { value: "72" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Radio One" }));
    await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(1));
    expect(updateStream.mock.calls[0][1].retention_hours).toBe(72);
    fireEvent.click(screen.getByRole("button", { name: "Edit Radio One" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Retention (hours)" }), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Radio One" }));
    await waitFor(() => expect(updateStream).toHaveBeenCalledTimes(2));
    expect(updateStream.mock.calls[1][1].retention_hours).toBeNull();
  });
  it("Cancel on an edit reverts without calling updateStream", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Edit Radio One" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Changed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("textbox", { name: "Name" }),
      ).not.toBeInTheDocument();
    });
    expect(updateStream).not.toHaveBeenCalled();
    // The original name is still shown.
    expect(screen.getByText("Radio One")).toBeInTheDocument();
  });

  it("a plain name edit does NOT show any folder-move warning", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Edit Radio One" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Radio One Renamed" },
    });

    // The old folder-move warning must never appear (there is no folder field).
    expect(
      screen.queryByText(/Changing the folder MOVES the existing recordings/),
    ).not.toBeInTheDocument();
  });

  it("surfaces a 409 from updateStream inline", async () => {
    getStreams.mockResolvedValue(ROWS);
    updateStream.mockRejectedValue(
      new MockApiError("stream is recording right now, try again next hour", 409),
    );
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Edit Radio One" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Radio One Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Radio One" }));

    expect(await screen.findByText(/recording right now/)).toBeInTheDocument();
  });

  // --- Inline URL Test ----------------------------------------------------

  it("clicking Test inside the editor calls testStreamUrl and shows 'Reachable'", async () => {
    getStreams.mockResolvedValue([]);
    testStreamUrl.mockResolvedValue({
      reachable: true,
      status: 200,
      contentType: "audio/mpeg",
      detail: "reachable audio stream",
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/one" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    await waitFor(() => {
      expect(testStreamUrl).toHaveBeenCalledWith("https://example.com/one");
    });
    expect(await screen.findByText(/Reachable/)).toBeInTheDocument();
  });

  it("shows 'Not reachable: <detail>' when the probe resolves reachable:false", async () => {
    getStreams.mockResolvedValue([]);
    testStreamUrl.mockResolvedValue({
      reachable: false,
      status: 404,
      detail: "server returned HTTP 404",
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/missing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    expect(
      await screen.findByText(/Not reachable: server returned HTTP 404/),
    ).toBeInTheDocument();
  });

  it("the Test button is a non-submit button and does NOT call createStream", async () => {
    getStreams.mockResolvedValue([]);
    testStreamUrl.mockResolvedValue({
      reachable: true,
      status: 200,
      detail: "reachable audio stream",
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/one" },
    });
    const testButton = screen.getByRole("button", { name: "Test" });
    expect(testButton).toHaveAttribute("type", "button");
    fireEvent.click(testButton);

    await waitFor(() => {
      expect(testStreamUrl).toHaveBeenCalledTimes(1);
    });
    expect(createStream).not.toHaveBeenCalled();
  });

  // --- AAC codec + Test auto-detect pre-fill ------------------------------

  it("offers aac as a codec and shows a bitrate (not bit-depth) select for it", async () => {
    getStreams.mockResolvedValue([]);
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    const codecSelect = screen.getByRole("combobox", { name: "Codec" });
    expect(
      within(codecSelect).getByRole("option", { name: "aac" }),
    ).toBeInTheDocument();

    fireEvent.change(codecSelect, { target: { value: "aac" } });

    // aac is lossy -> a Bitrate select appears, Bit depth does not.
    const bitrate = screen.getByRole("combobox", { name: "Bitrate (kbps)" });
    expect(bitrate).toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Bit depth" }),
    ).not.toBeInTheDocument();
    // The aac bitrate set is offered (320 is aac-specific vs opus).
    expect(
      within(bitrate).getByRole("option", { name: "320" }),
    ).toBeInTheDocument();
  });

  it("a successful Test with suggested aac/192 pre-fills the draft codec+bitrate (saved via createStream)", async () => {
    getStreams.mockResolvedValue([]);
    createStream.mockResolvedValue(ROWS[0]);
    testStreamUrl.mockResolvedValue({
      reachable: true,
      status: 200,
      contentType: "audio/aac",
      detail: "reachable audio stream",
      detectedCodec: "aac",
      detectedBitrateKbps: 192,
      formatName: "aac",
      suggested: { codec: "aac", bitrate_kbps: 192, bit_depth: null },
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Jazz AAC" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/aac" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    // The codec + bitrate selects reflect the pre-filled suggestion.
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Codec" })).toHaveValue(
        "aac",
      );
    });
    expect(
      screen.getByRole("combobox", { name: "Bitrate (kbps)" }),
    ).toHaveValue("192");

    fireEvent.click(screen.getByRole("button", { name: "Save new stream" }));
    await waitFor(() => {
      expect(createStream).toHaveBeenCalledTimes(1);
    });
    expect(createStream).toHaveBeenCalledWith(
      expect.objectContaining({
        codec: "aac",
        bitrate_kbps: 192,
        bit_depth: null,
      }),
    );
  });

  it("snaps an off-set suggested bitrate to the codec's nearest allowed value", async () => {
    getStreams.mockResolvedValue([]);
    testStreamUrl.mockResolvedValue({
      reachable: true,
      status: 200,
      detail: "reachable audio stream",
      detectedCodec: "aac",
      detectedBitrateKbps: 200,
      formatName: "aac",
      // 200 is not in the aac set; nearest is 192.
      suggested: { codec: "aac", bitrate_kbps: 200, bit_depth: null },
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/aac" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Codec" })).toHaveValue(
        "aac",
      );
    });
    expect(
      screen.getByRole("combobox", { name: "Bitrate (kbps)" }),
    ).toHaveValue("192");
  });

  it("falls back to mp3/192 when the suggested codec is unknown to the editor", async () => {
    getStreams.mockResolvedValue([]);
    testStreamUrl.mockResolvedValue({
      reachable: true,
      status: 200,
      detail: "reachable audio stream",
      detectedCodec: "vorbis",
      detectedBitrateKbps: 128,
      formatName: "ogg",
      // A codec not in CODEC_OPTIONS -> fall back to mp3/192.
      suggested: { codec: "vorbis" as never, bitrate_kbps: 128, bit_depth: null },
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("No streams yet.");
    openNewRow();

    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), {
      target: { value: "https://example.com/ogg" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Codec" })).toHaveValue(
        "mp3",
      );
    });
    expect(
      screen.getByRole("combobox", { name: "Bitrate (kbps)" }),
    ).toHaveValue("192");
  });

  // --- DELETE: typed-folder confirmation (unchanged behaviour) ------------

  it("Delete opens a typed-confirm panel showing the advisory file/byte count", async () => {
    getStreams.mockResolvedValue(ROWS);
    getDeletionImpact.mockResolvedValue({
      folder: "radio_one",
      fileCount: 3,
      totalBytes: 2048,
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Delete Radio One" }));

    await waitFor(() => {
      expect(getDeletionImpact).toHaveBeenCalledWith(1);
    });
    expect(await screen.findByText(/3 file\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/2\.0 KB/)).toBeInTheDocument();
    expect(deleteStream).not.toHaveBeenCalled();
  });

  it("the delete confirm renders in a dialog with Confirm disabled on open", async () => {
    getStreams.mockResolvedValue(ROWS);
    getDeletionImpact.mockResolvedValue({
      folder: "radio_one",
      fileCount: 1,
      totalBytes: 10,
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Delete Radio One" }));

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Confirm delete" }),
    ).toBeDisabled();
  });

  it("Confirm is disabled until the folder name is typed exactly; then it fires deleteStream", async () => {
    getStreams.mockResolvedValue(ROWS);
    getDeletionImpact.mockResolvedValue({
      folder: "radio_one",
      fileCount: 1,
      totalBytes: 10,
    });
    deleteStream.mockResolvedValue(undefined);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Delete Radio One" }));
    await screen.findByText(/1 file\(s\)/);

    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: "Confirm delete",
    });
    expect(confirmBtn).toBeDisabled();

    const input = screen.getByRole("textbox", {
      name: "Type folder name to confirm delete",
    });
    fireEvent.change(input, { target: { value: "wrong" } });
    expect(confirmBtn).toBeDisabled();
    expect(deleteStream).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "radio_one" } });
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(deleteStream).toHaveBeenCalledWith(1);
    });
  });

  it("Cancel aborts the delete: no deleteStream call and the panel closes", async () => {
    getStreams.mockResolvedValue(ROWS);
    getDeletionImpact.mockResolvedValue({
      folder: "radio_one",
      fileCount: 1,
      totalBytes: 10,
    });
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    fireEvent.click(screen.getByRole("button", { name: "Delete Radio One" }));
    await screen.findByText(/1 file\(s\)/);

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Confirm delete" }),
      ).not.toBeInTheDocument();
    });
    expect(deleteStream).not.toHaveBeenCalled();
  });

  // --- A11y: icon-only controls expose aria-labels; errors use role=alert ---

  it("exposes accessible names on the representative icon-only row controls", async () => {
    getStreams.mockResolvedValue(ROWS);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");

    // Each icon-only ActionIcon is reachable purely by its accessible name.
    expect(
      screen.getByRole("button", { name: "Edit Radio One" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Delete Radio One" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Move Radio One up" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Move Radio Two down" }),
    ).toBeInTheDocument();
    // The set-default star is icon-only too and carries its state name.
    expect(
      screen.getAllByRole("button", { name: "Set as default" }).length,
    ).toBeGreaterThan(0);
  });

  it("surfaces a list-load failure through an element with role='alert'", async () => {
    getStreams.mockRejectedValue(new MockApiError("boom", 500));
    renderWithMantine(<StreamTable />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("boom");
  });

  it("warns that a running recording is stopped, and deletes a stream that is recording", async () => {
    getStreams.mockResolvedValue(ROWS);
    getDeletionImpact.mockResolvedValue({
      folder: "radio_one",
      fileCount: 1,
      totalBytes: 10,
      recordingNow: true,
    });
    deleteStream.mockResolvedValue(undefined);
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");
    fireEvent.click(screen.getByRole("button", { name: "Delete Radio One" }));
    await screen.findByText(/1 file\(s\)/);
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(/running recording is stopped and the current hour is lost/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Radio One is recording right now\./),
    ).toBeInTheDocument();
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Type folder name to confirm delete",
      }),
      { target: { value: "radio_one" } },
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Confirm delete" }),
    );
    await waitFor(() => expect(deleteStream).toHaveBeenCalledWith(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("surfaces a failed delete inline", async () => {
    getStreams.mockResolvedValue(ROWS);
    getDeletionImpact.mockResolvedValue({
      folder: "radio_one",
      fileCount: 1,
      totalBytes: 10,
    });
    deleteStream.mockRejectedValue(new MockApiError("disk exploded", 500));
    renderWithMantine(<StreamTable />);
    await screen.findByText("Radio One");
    fireEvent.click(screen.getByRole("button", { name: "Delete Radio One" }));
    await screen.findByText(/1 file\(s\)/);
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Type folder name to confirm delete",
      }),
      { target: { value: "radio_one" } },
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Confirm delete" }),
    );
    expect(await screen.findByText(/disk exploded/)).toBeInTheDocument();
    expect(screen.queryByText(/Radio One is recording right now\./)).toBeNull();
  });
});
