import { isActive } from "./instances.js";
import type { DatabaseIsolation, InstanceStatus } from "./types.js";

export type DatabaseTarget = {
  instanceId: string;
  runId: string | null;
  name: string | null;
};

type LinkedDatabaseEntry = { label: string; target?: DatabaseTarget };

export const DATABASE_ISOLATION_MODES = [
  "main",
  "persistent",
  "ephemeral",
] as const;

export function databaseIsolationLabel(
  value: DatabaseIsolation,
): (typeof DATABASE_ISOLATION_MODES)[number] {
  return value === "off" ? "main" : value;
}

export function parseDatabaseIsolation(
  value: unknown,
): DatabaseIsolation | undefined {
  if (value === "main" || value === "off") return "off";
  if (value === "persistent" || value === "ephemeral") return value;
  return undefined;
}

/** Normalize persisted settings, including the former boolean representation. */
export function migrateDatabaseIsolation(value: unknown): DatabaseIsolation {
  if (value === true || value === "true") return "persistent";
  if (value === false || value === "false" || value == null || value === "")
    return "off";
  const mode = parseDatabaseIsolation(value);
  if (mode) return mode;
  throw new Error(`invalid database isolation: ${String(value)}`);
}

export function formatDatabaseDetails(instance: InstanceStatus): string {
  return linkedDatabaseEntries(instance)
    .map(({ label }) => label)
    .join("\n");
}

export function linkedDatabaseEntries(
  instance: InstanceStatus,
): LinkedDatabaseEntry[] {
  const previous = (instance.unresolvedDatabases ?? [])
    .filter((item) => item.runId !== instance.run?.runId)
    .map(({ runId, database }) => ({
      label: `${instance.name}: ${database.name} (ephemeral; ${database.cleanupStatus === "drop_failed" ? "drop failed" : "cleanup unknown"}; previous run ${runId})`,
      target:
        database.cleanupStatus !== "dropped"
          ? { instanceId: instance.id, runId, name: database.name }
          : undefined,
    }));
  return [currentDatabaseEntry(instance), ...previous];
}

function currentDatabaseEntry(instance: InstanceStatus): LinkedDatabaseEntry {
  const run = instance.run;
  const config = run?.config ?? instance.config;
  const state = run?.state ?? "stopped";
  const context = run && !isActive(state) ? `last run, ${state}` : state;
  if (config.mode !== "git")
    return { label: `${instance.name}: not managed (${context})` };
  if (config.isolated_database === "off")
    return {
      label: `${instance.name}: main (shared; ${context})`,
      target: {
        instanceId: instance.id,
        runId: run?.runId ?? null,
        name: null,
      },
    };
  if (!run?.database)
    return { label: `${instance.name}: unavailable (${context})` };
  const lifetime = run.database.ephemeral ? "ephemeral" : "persistent";
  const cleanup =
    run.database.cleanupStatus === "dropped"
      ? "; dropped"
      : run.database.cleanupStatus === "drop_failed"
        ? "; drop failed"
        : run.database.ephemeral && !isActive(state)
          ? "; cleanup unknown"
          : "";
  return {
    label: `${instance.name}: ${run.database.name} (${lifetime}${cleanup}; ${context})`,
    target:
      run.database.cleanupStatus !== "dropped" &&
      run.state !== "preparing" &&
      run.state !== "stopping"
        ? { instanceId: instance.id, runId: run.runId, name: run.database.name }
        : undefined,
  };
}
