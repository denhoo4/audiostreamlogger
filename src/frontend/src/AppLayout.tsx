import type { ReactNode } from "react";
import { Anchor, Box, Container, Group, Text, Title } from "@mantine/core";
import type { MantineSize } from "@mantine/core";
import { DEFAULT_APP_TITLE } from "./useAppTitle";
import classes from "./AppLayout.module.css";

const SOURCE_URL = "https://github.com/denhoo4/audiostreamlogger";

/**
 * Shared layout shell for both routes (the player in App.tsx and the admin
 * /settings view). Scope is the SHELL only: a consistent AI-Studio frame around
 * each view's existing content — no panel/control restyle.
 *
 * Shape: a top header/app bar on a scheme-aware surface with a subtle 1px
 * bottom border, holding a brand title on the left; below it a centered,
 * max-width Container with generous padding that renders the page content.
 * The color scheme always follows the browser's prefers-color-scheme (set up
 * in main.tsx) — there is no manual override control. The header surface/border
 * flip per color
 * scheme via `AppLayout.module.css` (`light-dark()` + `--mantine-color-*`
 * vars); the body uses the scheme-aware `--mantine-color-body`. Dark mode is
 * visually unchanged; light mode gets a clean near-white header.
 *
 * Responsive: the Container is auto-centered and collapses to full width with
 * padding on narrow screens; the header Group stays usable on mobile.
 *
 * useAppTitle is intentionally NOT called here — App and SettingsPage each call
 * it already to keep document.title in sync with the branding config.
 */
export default function AppLayout({
  children,
  title = DEFAULT_APP_TITLE,
  size = "lg",
  headerRight,
}: {
  children: ReactNode;
  title?: string;
  /** Optional header content on the right (the player's user menu). */
  headerRight?: ReactNode;
  /** Max-width of the centered content Container (default 'lg'; admin uses 'xl'). */
  size?: MantineSize | (string & {});
}) {
  return (
    <Box
      style={{
        minHeight: "100vh",
        backgroundColor: "var(--mantine-color-body)",
      }}
    >
      <Box
        component="header"
        px={{ base: "md", sm: "lg" }}
        py="md"
        className={classes.header}
      >
        <Group justify="space-between" wrap="nowrap">
          <Title order={1} size="h4">
            {title}
          </Title>
          {headerRight}
        </Group>
      </Box>
      <Container size={size} py="lg">
        {children}
        {/* The AGPL asks for this link. If you change the code, link to yours. */}
        <Text component="footer" size="xs" c="dimmed" ta="center" mt="xl">
          <Anchor href={SOURCE_URL} target="_blank" rel="noreferrer" inherit c="dimmed">
            Source code
          </Anchor>{" "}
          (AGPL-3.0)
        </Text>
      </Container>
    </Box>
  );
}
