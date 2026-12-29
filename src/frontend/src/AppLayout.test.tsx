import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { renderWithMantine } from "./test/render-with-mantine";
import AppLayout from "./AppLayout";
import { DEFAULT_APP_TITLE, useBrandTitle } from "./useAppTitle";

// Mock getPublicConfig so useBrandTitle resolves against fixed data without
// touching the network. Only the title field matters for the brand.
const getPublicConfig = vi.fn();

vi.mock("./api", () => ({
  getPublicConfig: () => getPublicConfig(),
}));

// Root-style wrapper mirroring main.tsx: calls the hook and feeds the resolved
// brand title into AppLayout so we can assert a configured title reaches the
// header.
function BrandedLayout() {
  const title = useBrandTitle();
  return (
    <AppLayout title={title}>
      <div />
    </AppLayout>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AppLayout", () => {
  it("shows an explicit title prop as the level-1 brand heading", () => {
    renderWithMantine(
      <AppLayout title="My Station">
        <div />
      </AppLayout>,
    );
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent("My Station");
  });

  it("links to the source code, which the license asks for", () => {
    renderWithMantine(
      <AppLayout>
        <div />
      </AppLayout>,
    );
    expect(screen.getByRole("link", { name: "Source code" })).toHaveAttribute(
      "href",
      "https://github.com/denhoo4/audiostreamlogger",
    );
  });

  it("falls back to the default brand when no title prop is given", () => {
    renderWithMantine(
      <AppLayout>
        <div />
      </AppLayout>,
    );
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent(DEFAULT_APP_TITLE);
  });

  it("flows a configured title from getPublicConfig into the header", async () => {
    getPublicConfig.mockResolvedValue({
      title: "Configured Radio",
      default_stream_folder: "",
      country_order: [],
    });
    renderWithMantine(<BrandedLayout />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
        "Configured Radio",
      );
    });
  });

  it("falls back to the default brand when the config fetch fails", async () => {
    getPublicConfig.mockRejectedValue(new Error("network"));
    renderWithMantine(<BrandedLayout />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
        DEFAULT_APP_TITLE,
      );
    });
  });

  it("renders no color-scheme toggle in the header (scheme follows the browser)", () => {
    renderWithMantine(
      <AppLayout title="My Station">
        <div />
      </AppLayout>,
    );
    // The removed ColorSchemeToggle was a SegmentedControl labelled
    // "Color scheme"; neither the group nor its options should exist now.
    expect(
      screen.queryByRole("radiogroup", { name: /color scheme/i }),
    ).toBeNull();
    expect(screen.queryByRole("radio", { name: /system/i })).toBeNull();
    expect(screen.queryByRole("radio", { name: /light/i })).toBeNull();
    expect(screen.queryByRole("radio", { name: /dark/i })).toBeNull();
  });
});
