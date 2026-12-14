import React, { type ReactNode } from "react";
import { Box, Text } from "ink";
import { formatDatabaseDetails } from "../core/database.js";
import type { HostInspection } from "../core/protocol.js";
import type { SupervisorStatus } from "../core/types.js";
import { BACKEND_ACTIONS } from "./tui-commands.js";
import { windowStart } from "./tui-config.js";

export const BACKEND_CONTROL_FIELDS = BACKEND_ACTIONS.map(
  ({ name }) => name,
).filter((name) => name !== "databases");
type BackendControlField = (typeof BACKEND_CONTROL_FIELDS)[number];
export const SETTINGS_FIELDS = [
  "auto-save",
  ...BACKEND_CONTROL_FIELDS,
] as const;
export type SettingsField = (typeof SETTINGS_FIELDS)[number];
export type SettingsPosition = SettingsField | "databases";
type UnavailableBackendActions = Partial<
  Record<BackendControlField, string | undefined>
>;

const BACKEND_LABELS: Record<BackendControlField, string> = {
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
  if (rows <= 3) return Math.max(0, Math.min(1, rows - 1));
  // Three section headings and up to two backend diagnostics take extra rows.
  const menuRows = SETTINGS_FIELDS.length + 5;
  return Math.max(2, rows - menuRows);
}

export function SettingsView({
  position,
  autoSave,
  connected,
  status,
  dependencies,
  busy = false,
  gitProfileName,
  unavailable = {},
  databaseLines,
  rows = Infinity,
}: {
  position: SettingsPosition;
  autoSave: boolean | null;
  connected: boolean;
  status: SupervisorStatus | null;
  dependencies?: HostInspection["dependencies"];
  busy?: boolean;
  gitProfileName?: string;
  unavailable?: UnavailableBackendActions;
  databaseLines: string[];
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
      <Text color={position === field ? "cyan" : undefined}>
        {position === field ? "› " : "  "}
        {label}
      </Text>
      {value ? ` · ${value}` : null}
      {hint ? <Text dimColor> · {hint}</Text> : null}
    </Text>
  );
  const hints: Partial<Record<BackendControlField, string>> = {
    restart: "Keeps runs",
    kill: "Keeps runs",
    "clean-stop": "Stops runs and exits",
  };
  const menu: { position?: SettingsPosition; content: ReactNode }[] = [
    {
      content: (
        <Text key="ui" bold color="cyan" wrap="truncate-end">
          UI
        </Text>
      ),
    },
    {
      position: "auto-save",
      content: renderField(
        "auto-save",
        "Auto-save",
        autoSave === null ? "Loading…" : autoSave ? "On" : "Off",
      ),
    },
    {
      position: "databases",
      content: (
        <Text key="databases" bold color="cyan" wrap="truncate-end">
          Linked databases
        </Text>
      ),
    },
    ...databaseLines.map((line, index) => ({
      content: (
        <Text key={`database-${index}`} wrap="truncate-end">
          {"  "}
          {line}
        </Text>
      ),
    })),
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
  for (const name of BACKEND_CONTROL_FIELDS) {
    menu.push({
      position: name,
      content: renderField(
        name,
        BACKEND_LABELS[name],
        name === "clear-cache" ? gitProfileName : undefined,
        unavailable[name] ?? hints[name],
        Boolean(unavailable[name]),
      ),
    });
  }
  const currentRow = menu.findIndex((row) => row.position === position);
  const databaseSectionRows = 1 + databaseLines.length;
  // Keep the database page together when opening Settings or paging the list.
  const visibleRows =
    position === "databases"
      ? databaseSectionRows
      : position === "auto-save" && databaseSectionRows < rows
        ? 1 + databaseSectionRows
        : 1;
  const start = Math.max(
    windowStart(menu.length, currentRow, rows),
    currentRow + visibleRows - rows,
  );
  if (connected && dependencies) {
    menu.push({
      content: (
        <Text key="dependencies" wrap="truncate-end" color="grey">
          Dependencies:{" "}
          {Object.entries(dependencies)
            .map(
              ([command, available]) => `${command} ${available ? "✓" : "✗"}`,
            )
            .join(" · ")}
        </Text>
      ),
    });
  }
  return (
    <Box flexDirection="column">
      {menu.slice(start, start + rows).map(({ content }) => content)}
    </Box>
  );
}
