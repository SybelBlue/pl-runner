import React, { type ReactNode } from "react";
import { Box, Text } from "ink";
import { formatDatabaseDetails } from "../core/database.js";
import type { HostInspection } from "../core/protocol.js";
import type { SupervisorStatus } from "../core/types.js";
import { BACKEND_ACTIONS } from "./tui-commands.js";
import { windowStart } from "./tui-config.js";

type BackendSetting = (typeof BACKEND_ACTIONS)[number]["name"];
export const SETTINGS_FIELDS = [
  "auto-save",
  ...BACKEND_ACTIONS.map(({ name }) => name),
] as const;
export type SettingsField = (typeof SETTINGS_FIELDS)[number];
type UnavailableBackendActions = Partial<
  Record<BackendSetting, string | undefined>
>;

const BACKEND_LABELS: Record<BackendSetting, string> = {
  databases: "Linked databases",
  restart: "Restart backend",
  kill: "Force-kill backend",
  "clean-stop": "Clean stop",
  "clear-cache": "Clear build cache",
};

export function linkedDatabaseLines(
  connected: boolean,
  status: SupervisorStatus | null,
): string[] {
  if (!connected || !status)
    return ["Database details unavailable · backend not connected"];
  if (status.instances.length === 0) return ["No profiles configured."];
  return status.instances.flatMap((instance) =>
    formatDatabaseDetails(instance).split("\n"),
  );
}

export function databasePageSize(rows: number): number {
  // Two section headings and up to two backend diagnostics sit above the fields.
  const menuRows = SETTINGS_FIELDS.length + 4;
  return Math.min(Math.max(0, rows - 1), Math.max(2, rows - menuRows));
}

export function SettingsView({
  focused,
  autoSave,
  connected,
  status,
  dependencies,
  busy = false,
  gitProfileName,
  unavailable = {},
  showDatabases = false,
  databaseLines = [],
  rows = Infinity,
}: {
  focused: SettingsField;
  autoSave: boolean | null;
  connected: boolean;
  status: SupervisorStatus | null;
  dependencies?: HostInspection["dependencies"];
  busy?: boolean;
  gitProfileName?: string;
  unavailable?: UnavailableBackendActions;
  showDatabases?: boolean;
  databaseLines?: string[];
  rows?: number;
}): React.ReactElement {
  const renderField = (
    field: SettingsField,
    label: string,
    value?: string,
    hint?: string,
    disabled = false,
  ) => (
    <Text key={field} wrap="truncate-end" dimColor={busy || disabled}>
      <Text color={focused === field ? "cyan" : undefined}>
        {focused === field ? "› " : "  "}
        {label}
      </Text>
      {value ? ` · ${value}` : null}
      {hint ? <Text dimColor> · {hint}</Text> : null}
    </Text>
  );
  const hints: Partial<Record<BackendSetting, string>> = {
    restart: "Keeps runs",
    kill: "Keeps runs",
    "clean-stop": "Stops runs and exits",
  };
  const values: Partial<Record<BackendSetting, string | undefined>> = {
    databases: showDatabases ? "Shown" : "Hidden",
    "clear-cache": gitProfileName,
  };
  const menu: { field?: SettingsField; content: ReactNode }[] = [
    {
      content: (
        <Text key="ui" bold color="cyan" wrap="truncate-end">
          UI
        </Text>
      ),
    },
    {
      field: "auto-save",
      content: renderField(
        "auto-save",
        "Auto-save",
        autoSave === null ? "Loading…" : autoSave ? "On" : "Off",
      ),
    },
    {
      content: (
        <Text key="backend" bold color="cyan" wrap="truncate-end">
          Backend controls · {connected ? "Running" : "Not connected"}
        </Text>
      ),
    },
  ];
  if (connected && status) {
    menu.push({
      content: (
        <Text key="pid" wrap="truncate-end">
          {`pid ${status.backend.pid} · v${status.backend.packageVersion} · protocol ${status.backend.protocolVersion}`}
        </Text>
      ),
    });
  }
  if (connected && dependencies) {
    menu.push({
      content: (
        <Text key="dependencies" wrap="truncate-end">
          Dependencies ·{" "}
          {Object.entries(dependencies)
            .map(
              ([command, available]) => `${command} ${available ? "✓" : "✗"}`,
            )
            .join(" · ")}
        </Text>
      ),
    });
  }
  for (const { name } of BACKEND_ACTIONS) {
    menu.push({
      field: name,
      content: renderField(
        name,
        BACKEND_LABELS[name],
        values[name],
        unavailable[name] ?? hints[name],
        Boolean(unavailable[name]),
      ),
    });
  }
  const menuRows = Math.max(0, rows - databaseLines.length);
  const focusedRow = menu.findIndex(({ field }) => field === focused);
  const start = windowStart(menu.length, focusedRow, menuRows);
  return (
    <Box flexDirection="column">
      {menu.slice(start, start + menuRows).map(({ content }) => content)}
      {databaseLines.map((line, index) => (
        <Text key={index} wrap="truncate-end">
          {"  "}
          {line}
        </Text>
      ))}
    </Box>
  );
}
