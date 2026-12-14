import { spawn } from "node:child_process";
import {
  linkedDatabaseEntries,
  type DatabaseTarget,
} from "../core/database.js";
import type { InstanceStatus } from "../core/types.js";
import { resolvePath } from "../system/path.js";
import { runDirectory } from "../system/paths.js";
import {
  explicitPostgresEnvironment,
  readEffectivePrairieLearnConfig,
  readPrairieLearnConfig,
} from "../worker/prairielearn-config.js";

export async function openDatabaseTerminal(
  instance: InstanceStatus,
  target: DatabaseTarget,
  withTerminal: (callback: () => Promise<void>) => Promise<void>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const stillLinked = linkedDatabaseEntries(instance).some(
    ({ target: entry }) =>
      entry?.instanceId === target.instanceId &&
      entry.runId === target.runId &&
      entry.name === target.name,
  );
  if (!stillLinked)
    throw new Error("This database is no longer linked. Select it again.");

  const config = await readConnectionConfig(instance, target.runId, env);
  const configuredName = config.postgresqlDatabase;
  if (configuredName != null && typeof configuredName !== "string")
    throw new Error(
      "Invalid PrairieLearn connection setting: postgresqlDatabase",
    );
  const postgresEnv = explicitPostgresEnvironment(config);
  const connection = {
    ...env,
    ...postgresEnv,
    PGHOST: postgresEnv.PGHOST ?? (env.PGHOST || "localhost"),
    PGUSER: postgresEnv.PGUSER?.trim() ? postgresEnv.PGUSER : "postgres",
    PGDATABASE: target.name ?? (configuredName || "postgres"),
    PGCONNECT_TIMEOUT: env.PGCONNECT_TIMEOUT || "5",
  };
  await withTerminal(() => runPsql(connection));
}

async function readConnectionConfig(
  instance: InstanceStatus,
  runId: string | null,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  if (runId) {
    if (!/^[A-Za-z0-9-]+$/u.test(runId))
      throw new Error("The selected database has an invalid run ID.");
    const directory =
      instance.run?.runId === runId
        ? instance.run.runDir
        : runDirectory(runId, env);
    const config = await readEffectivePrairieLearnConfig(directory).catch(
      () => {
        throw new Error("Could not read the PrairieLearn config for this run.");
      },
    );
    if (!config)
      throw new Error("The PrairieLearn config for this run is unavailable.");
    return config;
  }
  if (instance.config.mode !== "git")
    throw new Error(
      "The selected profile has no PrairieLearn connection settings.",
    );
  return readPrairieLearnConfig(resolvePath(instance.config.path), env).catch(
    () => {
      throw new Error(
        "Could not read the PrairieLearn config for this profile.",
      );
    },
  );
}

async function runPsql(env: NodeJS.ProcessEnv): Promise<void> {
  // The foreground terminal sends Ctrl+C to the process group. psql uses it
  // to cancel input or a query, so keep the dashboard alive while it runs.
  const handleInterrupt = () => {};
  process.on("SIGINT", handleInterrupt);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("psql", [], { env, stdio: "inherit" });
      child.once("error", (error: NodeJS.ErrnoException) => {
        reject(
          new Error(
            error.code === "ENOENT"
              ? "Install psql or add it to PATH."
              : "Could not start psql.",
          ),
        );
      });
      child.once("close", (code, signal) => {
        if (code === 0 || signal === "SIGINT") resolve();
        else reject(new Error(`psql exited with ${signal ?? code}.`));
      });
    });
  } finally {
    process.off("SIGINT", handleInterrupt);
  }
}
