import React, { type ReactNode } from "react";
import { Box, Text } from "ink";
import {
  databaseTargetKey,
  linkedDatabaseEntries,
  type DatabaseTarget,
  type IsolatedDatabaseTarget,
} from "../core/database.js";
import type { HostInspection } from "../core/protocol.js";
import type { SupervisorStatus } from "../core/types.js";
import { BACKEND_ACTIONS } from "./tui-commands.js";
import { windowStart } from "./tui-config.js";

export const BACKEND_LIFECYCLE_FIELDS = BACKEND_ACTIONS.map(
  ({ name }) => name,
).filter((name) => name !== "databases" && name !== "clear-cache");
type BackendControlField = (typeof BACKEND_LIFECYCLE_FIELDS)[number];
export const SETTINGS_FIELDS = [
  "auto-save",
  ...BACKEND_LIFECYCLE_FIELDS,
] as const;
export type SettingsField = (typeof SETTINGS_FIELDS)[number];
type CachePosition = `cache:${string}`;
type DatabasePosition = `database:${string}`;
export type SettingsPosition =
  | SettingsField
  | "databases"
  | "drop-databases"
  | CachePosition
  | DatabasePosition;
type DatabaseRow = {
  label: string;
  detail?: string;
  target?: DatabaseTarget & { position: DatabasePosition };
  dropTarget?: IsolatedDatabaseTarget;
};
export type BuildCacheTarget = {
  path: string;
  instanceId: string;
  position: CachePosition;
};
type BuildCacheRow = { label: string; target?: BuildCacheTarget };
type UnavailableBackendActions = Partial<
  Record<BackendControlField, string | undefined>
>;

const BACKEND_LABELS: Record<BackendControlField, string> = {
  restart: "Restart",
  kill: "Force-kill",
  "clean-stop": "Clean stop",
};

export function linkedDatabaseRows(
  connected: boolean,
  status: SupervisorStatus | null,
): DatabaseRow[] {
  if (!connected || !status)
    return [{ label: "Database details unavailable · backend not connected" }];
  if (status.instances.length === 0)
    return [{ label: "No profiles configured." }];
  return status.instances.flatMap((instance) =>
    linkedDatabaseEntries(instance).map(
      ({ label, detail, target, dropTarget }): DatabaseRow => ({
        label,
        detail,
        dropTarget,
        target: target
          ? {
              ...target,
              position: `database:${databaseTargetKey(target)}`,
            }
          : undefined,
      }),
    ),
  );
}

export function linkedBuildCacheRows(
  connected: boolean,
  status: SupervisorStatus | null,
  inspection: Pick<HostInspection, "buildCaches"> | undefined,
): BuildCacheRow[] {
  if (!connected || !status)
    return [
      { label: "Build cache details unavailable · backend not connected" },
    ];
  if (!status.instances.some(({ config }) => config.mode === "git"))
    return [{ label: "No Git profiles configured." }];
  if (!inspection) return [{ label: "Build cache details unavailable." }];
  if (!inspection.buildCaches)
    return [{ label: "Select Restart to load build cache details." }];
  if (inspection.buildCaches.length === 0)
    return [{ label: "No linked build caches." }];
  return inspection.buildCaches.map(({ path, profiles }) => {
    const names = profiles
      .map(({ name }) => name?.trim() ?? "")
      .filter(Boolean);
    const instanceId = profiles[0]?.id;
    if (!path)
      return {
        label: names.length
          ? `${names.join(", ")} · Cache location unavailable`
          : "Cache location unavailable",
      };
    const label =
      profiles.length > 1 && names.length
        ? `shared: ${names.join(", ")}`
        : (names[0] ?? path);
    return {
      label,
      target: instanceId
        ? { path, instanceId, position: `cache:${path}` }
        : undefined,
    };
  });
}

export function settingsListPageSizes(
  rows: number,
  databaseCount: number,
  cacheCount: number,
  canDropDatabases: boolean,
): { databaseRows: number; cacheRows: number } {
  // Four headings, the drop action, and two diagnostics accompany the controls.
  const available = Math.max(
    4,
    rows - (SETTINGS_FIELDS.length + 6 + Number(canDropDatabases)),
  );
  const share = Math.floor(available / 2);
  const databaseRows = Math.min(
    databaseCount,
    Math.max(0, rows === 2 ? 1 : rows - 2),
    Math.max(share, available - cacheCount),
  );
  const cacheRows = Math.min(
    cacheCount,
    Math.max(0, rows - 1),
    Math.max(share, available - databaseRows),
  );
  return { databaseRows, cacheRows };
}

export function SettingsView({
  position,
  autoSave,
  connected,
  status,
  dependencies,
  busy = false,
  unavailable = {},
  databaseRows,
  canDropDatabases = false,
  cacheRows,
  rows = Infinity,
}: {
  position: SettingsPosition;
  autoSave: boolean | null;
  connected: boolean;
  status: SupervisorStatus | null;
  dependencies?: HostInspection["dependencies"];
  busy?: boolean;
  unavailable?: UnavailableBackendActions;
  databaseRows: DatabaseRow[];
  canDropDatabases?: boolean;
  cacheRows: BuildCacheRow[];
  rows?: number;
}): React.ReactElement {
  const renderField = (
    field: SettingsField | "drop-databases" | CachePosition | DatabasePosition,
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
      {hint && position === field ? <Text dimColor>{hint}</Text> : null}
    </Text>
  );
  const hints: Record<BackendControlField, string> = {
    restart: "Keeps runs",
    kill: "Keeps runs",
    "clean-stop": "Stops runs and exits",
  };
  const menu: {
    position?: SettingsPosition | "build-caches";
    content: ReactNode;
  }[] = [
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
    ...databaseRows.map(({ label, detail, target }, index) => ({
      position: target?.position,
      content: target ? (
        renderField(
          target.position,
          label,
          undefined,
          detail ? ` (${detail})` : undefined,
        )
      ) : (
        <Text key={`database-${index}`} color="grey" wrap="truncate-end">
          {"  "}
          {label}
          {detail ? ` (${detail})` : ""}
        </Text>
      ),
    })),
    ...(canDropDatabases
      ? [
          {
            position: "drop-databases" as const,
            content: renderField(
              "drop-databases",
              "Drop leftover ephemeral databases",
            ),
          },
        ]
      : []),
    {
      position: "build-caches",
      content: (
        <Text key="build-caches" bold color="cyan" wrap="truncate-end">
          Linked build caches
        </Text>
      ),
    },
    ...cacheRows.map(({ label, target }, index) => ({
      position: target?.position,
      content: target ? (
        renderField(target.position, label, undefined, " (clear cache)")
      ) : (
        <Text key={`cache-${index}`} wrap="truncate-end">
          {"  "}
          {label}
        </Text>
      ),
    })),
    {
      content: (
        <Text key="backend" bold color="cyan" wrap="truncate-end">
          Backend controls{connected ? "" : " · Not connected"}
        </Text>
      ),
    },
  ];
  if (connected && status) {
    menu.push({
      content: (
        <Text key="pid" italic wrap="truncate-end">
          {"  [ "}
          <Text bold color="cyan">
            Running
          </Text>
          {` · pid ${status.backend.pid} · `}
          <Text color="grey">
            {`v${status.backend.packageVersion} · protocol ${status.backend.protocolVersion}`}
          </Text>
          {" ]"}
        </Text>
      ),
    });
  }
  for (const name of BACKEND_LIFECYCLE_FIELDS) {
    menu.push({
      position: name,
      content: renderField(
        name,
        BACKEND_LABELS[name],
        undefined,
        ` · ${unavailable[name] ?? hints[name]}`,
        Boolean(unavailable[name]),
      ),
    });
  }
  const cacheHeadingRow = menu.findIndex(
    (row) => row.position === "build-caches",
  );
  const databaseHeadingRow = menu.findIndex(
    (row) => row.position === "databases",
  );
  const currentRow = Math.max(
    0,
    menu.findIndex((row) => row.position === position),
  );
  const databaseSectionRows = 1 + databaseRows.length;
  // Keep the database page together when opening Settings or paging the list.
  const visibleRows =
    position === "databases"
      ? databaseSectionRows
      : position === "auto-save" && databaseSectionRows < rows
        ? 1 + databaseSectionRows
        : 1;
  const centeredStart = windowStart(menu.length, currentRow, rows);
  const selectionSection = position.startsWith("cache:")
    ? { start: cacheHeadingRow, length: cacheRows.length + 1 }
    : position.startsWith("database:")
      ? { start: databaseHeadingRow, length: databaseSectionRows }
      : null;
  const start =
    selectionSection && selectionSection.length <= rows
      ? Math.min(
          selectionSection.start,
          Math.max(
            centeredStart,
            selectionSection.start + selectionSection.length - rows,
          ),
        )
      : Math.max(centeredStart, currentRow + visibleRows - rows);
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
