import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ColorSchemeScript, MantineProvider } from "@mantine/core";
import "./App.css";
// Mantine core styles. Imported AFTER App.css so the app's legacy CSS can still
// override where it needs to during the phased migration.
import "@mantine/core/styles.css";
// Calendar/date-picker styles for the player's DatePickerInput.
import "@mantine/dates/styles.css";
import { theme } from "./theme";
import { systemColorSchemeManager } from "./color-scheme-manager";
import Root from "./Root";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Writes data-mantine-color-scheme before first paint from the device's
        prefers-color-scheme → the UI follows the OS light/dark setting on first
        paint with no flash, and switches live when the device setting changes.
        There is no manual override control: the scheme always follows the
        browser. */}
    <ColorSchemeScript defaultColorScheme="auto" />
    <MantineProvider
      theme={theme}
      defaultColorScheme="auto"
      colorSchemeManager={systemColorSchemeManager()}
    >
      <Root />
    </MantineProvider>
  </StrictMode>,
);
