import { isActive } from "./instances.js";
import type { DatabaseIsolation, InstanceStatus } from "./types.js";

/** Normalize persisted settings, including the former boolean representation. */
export function migrateDatabaseIsolation(value: unknown): DatabaseIsolation {
  if (value === true || value === "true") return "persistent";
  if (value === false || value === "false" || value == null || value === "")
    return "off";
  if (value === "off" || value === "persistent" || value === "ephemeral")
    return value;
  throw new Error(`invalid database isolation: ${String(value)}`);
}

export function formatDatabaseDetails(instance: InstanceStatus): string {
  const previous = (instance.unresolvedDatabases ?? [])
    .filter((item) => item.runId !== instance.run?.runId)
    .map(
      ({ runId, database }) =>
        `${instance.name}: ${database.name} (ephemeral; ${database.cleanupStatus === "drop_failed" ? "drop failed" : "cleanup unknown"}; previous run ${runId})`,
    );
  return [formatCurrentDatabase(instance), ...previous].join("\n");
}

function formatCurrentDatabase(instance: InstanceStatus): string {
  const run = instance.run;
  const config = run?.config ?? instance.config;
  const state = run?.state ?? "stopped";
  const context = run && !isActive(state) ? `last run, ${state}` : state;
  if (config.mode !== "git" || config.isolated_database === "off")
    return `${instance.name}: not managed (${context})`;
  if (!run?.database) return `${instance.name}: unavailable (${context})`;
  const lifetime = run.database.ephemeral ? "ephemeral" : "persistent";
  const cleanup =
    run.database.cleanupStatus === "dropped"
      ? "; dropped"
      : run.database.cleanupStatus === "drop_failed"
        ? "; drop failed"
        : run.database.ephemeral && !isActive(state)
          ? "; cleanup unknown"
          : "";
  return `${instance.name}: ${run.database.name} (${lifetime}${cleanup}; ${context})`;
}
