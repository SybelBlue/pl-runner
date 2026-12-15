import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DATABASE_DROP_TIMEOUT_MS } from "../core/database.js";
import { runCommand } from "../system/process.js";
import { expandHome } from "../system/path.js";
import type { DatabaseIsolation, Logger } from "../core/types.js";

export type PostgresCommandOptions = {
  env?: NodeJS.ProcessEnv;
  user?: string;
  timeoutMs?: number;
  beforeCreate?: () => void | Promise<void>;
};

export type EffectiveConfig = {
  path: string;
  config: Record<string, unknown>;
  databaseName: string | null;
  postgresqlEnv: NodeJS.ProcessEnv;
};

export const EFFECTIVE_CONFIG_FILENAME = "prairielearn-config.json";

const POSTGRES_ENVIRONMENT_FIELDS = [
  ["postgresqlHost", "PGHOST"],
  ["postgresqlPort", "PGPORT"],
  ["postgresqlUser", "PGUSER"],
  ["postgresqlPassword", "PGPASSWORD"],
] as const;
const POSTGRES_CONNECTION_FIELDS = [
  ...POSTGRES_ENVIRONMENT_FIELDS.map(([key]) => key),
  "postgresqlSsl",
];

type EffectiveConfigOptions = {
  launchPath: string;
  runDir: string;
  instanceId: string;
  runId: string;
  port: number;
  isolatedDatabase: DatabaseIsolation;
  env?: NodeJS.ProcessEnv;
};

export async function writeEffectivePrairieLearnConfig(
  options: EffectiveConfigOptions,
  previous?: EffectiveConfig,
  signal?: AbortSignal,
): Promise<EffectiveConfig> {
  const config = await readPrairieLearnConfig(
    options.launchPath,
    options.env,
    signal,
  );
  const databaseName =
    options.isolatedDatabase === "off"
      ? null
      : options.isolatedDatabase === "ephemeral"
        ? `prairielearn_pl_runner_ephemeral_${createHash("sha256").update(options.runId).digest("hex").slice(0, 24)}`
        : isolatedDatabaseName(options.instanceId);
  config.serverPort = String(options.port);
  if (databaseName) config.postgresqlDatabase = databaseName;
  if (previous) {
    if (isDeepStrictEqual(config, previous.config)) return previous;
    if (
      databaseName &&
      POSTGRES_CONNECTION_FIELDS.some(
        (key) => !isDeepStrictEqual(config[key], previous.config[key]),
      )
    ) {
      throw new Error(
        "PostgreSQL connection settings changed. Run pl restart to apply them.",
      );
    }
  }
  const postgresqlEnv =
    options.isolatedDatabase === "off"
      ? {}
      : explicitPostgresEnvironment(config);

  const configPath = effectiveConfigPath(options.runDir);
  const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
      signal,
    });
    signal?.throwIfAborted();
    await fs.rename(temporaryPath, configPath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return { path: configPath, config, databaseName, postgresqlEnv };
}

export function createEffectiveConfigRefresher(
  options: EffectiveConfigOptions,
  initial: EffectiveConfig,
  logger: Logger,
): (signal?: AbortSignal) => Promise<boolean> {
  let applied = initial;
  let lastWarning: string | undefined;
  return async (signal) => {
    try {
      const next = await writeEffectivePrairieLearnConfig(
        options,
        applied,
        signal,
      );
      const changed = next !== applied;
      applied = next;
      lastWarning = undefined;
      return changed;
    } catch (error) {
      if (signal?.aborted) return false;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastWarning) {
        logger.warn(`Could not refresh PrairieLearn config. ${message}`);
        lastWarning = message;
      }
      return false;
    }
  };
}

export async function readPrairieLearnConfig(
  launchPath: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (env.PL_CONFIG_PATH)
    return (await readConfigObject(
      resolveConfigPath(env.PL_CONFIG_PATH, launchPath),
      true,
      signal,
    ))!;
  let config: Record<string, unknown> = {};
  for (const file of [
    path.join(os.homedir(), ".config", "prairielearn", "config.json"),
    path.join(launchPath, "config.json"),
    path.join(launchPath, "apps", "prairielearn", "config.json"),
  ]) {
    const source = await readConfigObject(file, false, signal);
    if (source) config = deepMerge(config, source);
  }
  return config;
}

export function readEffectivePrairieLearnConfig(
  runDir: string,
): Promise<Record<string, unknown> | null> {
  return readConfigObject(effectiveConfigPath(runDir), false);
}

function effectiveConfigPath(runDir: string): string {
  return path.join(runDir, EFFECTIVE_CONFIG_FILENAME);
}

export function explicitPostgresEnvironment(
  config: Record<string, unknown>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, variable] of POSTGRES_ENVIRONMENT_FIELDS) {
    const value = config[key];
    if (value == null) continue;
    if (
      typeof value !== "string" &&
      !(key === "postgresqlPort" && typeof value === "number")
    )
      throw new Error(`invalid PrairieLearn connection setting: ${key}`);
    env[variable] = String(value);
  }
  return env;
}

export async function ensureIsolatedDatabase(
  databaseName: string,
  logger: Logger,
  options: PostgresCommandOptions = {},
): Promise<void> {
  const user = options.user?.trim() ? options.user : "postgres";
  if (await databaseExists(databaseName, options)) return;

  logger.info(`creating isolated PostgreSQL database ${databaseName}...`);
  const create = await runPostgresCommand(
    "createdb",
    ["-U", user, databaseName],
    options,
  );
  if (create.status === 0) return;
  if (create.status === 127)
    throw new Error("isolated database requires the createdb command");

  // A concurrent creator may have won the race. Verify before reporting failure.
  if (await databaseExists(databaseName, options)) return;
  throw new Error(
    create.stderr.trim() ||
      `could not create PostgreSQL database ${databaseName}`,
  );
}

export async function createEphemeralDatabase(
  databaseName: string,
  logger: Logger,
  options: PostgresCommandOptions = {},
): Promise<void> {
  const user = options.user?.trim() ? options.user : "postgres";
  const dropTool = await runPostgresCommand("dropdb", ["--version"], options);
  if (dropTool.status === 127)
    throw new Error("ephemeral database requires the dropdb command");
  if (dropTool.status !== 0)
    throw new Error(
      dropTool.stderr.trim() || "could not inspect the dropdb command",
    );
  const version = /\(PostgreSQL\)\s+(\d+)/.exec(dropTool.stdout);
  if (!version || Number(version[1]) < 13)
    throw new Error(
      "ephemeral databases require PostgreSQL client tools 13 or newer for dropdb --force",
    );
  const serverVersion = Number(
    await queryPostgres("SHOW server_version_num", options),
  );
  if (!Number.isInteger(serverVersion) || serverVersion < 130000)
    throw new Error(
      "ephemeral databases require a PostgreSQL server 13 or newer for dropdb --force",
    );
  if (await databaseExists(databaseName, options))
    throw new Error(
      `ephemeral PostgreSQL database ${databaseName} already exists; refusing to reuse it`,
    );

  logger.info(`creating ephemeral PostgreSQL database ${databaseName}...`);
  // The server may commit creation before the client reports a timeout/error.
  await options.beforeCreate?.();
  // Unlike persistent databases, an ephemeral database must never be reused.
  const create = await runPostgresCommand(
    "createdb",
    ["-U", user, databaseName],
    options,
  );
  if (create.status === 127)
    throw new Error("ephemeral database requires the createdb command");
  if (create.status !== 0)
    throw new Error(
      create.stderr.trim() ||
        `could not create PostgreSQL database ${databaseName}`,
    );
}

async function databaseExists(
  databaseName: string,
  options: PostgresCommandOptions,
): Promise<boolean> {
  const query = `SELECT 1 FROM pg_database WHERE datname = '${databaseName.replaceAll("'", "''")}'`;
  return (await queryPostgres(query, options)) === "1";
}

async function queryPostgres(
  query: string,
  options: PostgresCommandOptions,
): Promise<string> {
  const user = options.user?.trim() ? options.user : "postgres";
  const check = await runPostgresCommand(
    "psql",
    ["-U", user, "-d", "postgres", "-X", "-Atqc", query],
    options,
  );
  if (check.status === 127)
    throw new Error("isolated database requires the psql command");
  if (check.status !== 0)
    throw new Error(
      check.stderr.trim() || "could not inspect PostgreSQL databases",
    );
  return check.stdout.trim();
}

export async function dropEphemeralDatabase(
  databaseName: string,
  logger: Logger,
  options: PostgresCommandOptions = {},
): Promise<void> {
  const user = options.user?.trim() ? options.user : "postgres";
  logger.info(`dropping ephemeral PostgreSQL database ${databaseName}...`);
  const drop = await runPostgresCommand(
    "dropdb",
    ["-U", user, "--if-exists", "--force", databaseName],
    options,
  );
  if (drop.status !== 0)
    throw new Error(drop.stderr.trim() || `dropdb exited with ${drop.status}`);
}

export async function dropLinkedDatabase(
  name: string,
  env: NodeJS.ProcessEnv,
  explicit: NodeJS.ProcessEnv,
): Promise<void> {
  // Use the same connection settings as creation, with PostgreSQL's normal
  // protection against dropping databases that have open connections.
  const user = explicit.PGUSER?.trim() ? explicit.PGUSER : "postgres";
  const drop = await runPostgresCommand(
    "dropdb",
    [
      "--no-password",
      "--if-exists",
      "--maintenance-db=postgres",
      "-U",
      user,
      "--",
      name,
    ],
    { env: { ...env, ...explicit }, timeoutMs: DATABASE_DROP_TIMEOUT_MS },
  );
  if (drop.status === 127) throw new Error("Install dropdb or add it to PATH.");
  if (drop.status !== 0)
    throw new Error(drop.stderr.trim() || `dropdb exited with ${drop.status}.`);
}

function runPostgresCommand(
  command: string,
  args: string[],
  options: PostgresCommandOptions,
) {
  const env = options.env ?? process.env;
  return runCommand(command, args, {
    env: { ...env, PGCONNECT_TIMEOUT: env.PGCONNECT_TIMEOUT || "5" },
    timeoutMs: options.timeoutMs ?? 10_000,
  });
}

function isolatedDatabaseName(instanceId: string): string {
  const suffix = instanceId
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]/g, "_")
    .slice(0, 45);
  return `prairielearn_pl_runner_${suffix}`;
}

function resolveConfigPath(input: string, cwd: string): string {
  const expanded = expandHome(input);
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

async function readConfigObject(
  file: string,
  required: boolean,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  let contents: string;
  try {
    contents = await fs.readFile(file, { encoding: "utf8", signal });
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT")
      return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    throw new Error(`Invalid JSON in PrairieLearn config: ${file}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`PrairieLearn config must contain an object: ${file}`);
  }
  return parsed as Record<string, unknown>;
}

function deepMerge(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...left };
  for (const [key, value] of Object.entries(right)) {
    const current = merged[key];
    merged[key] =
      isRecord(current) && isRecord(value) ? deepMerge(current, value) : value;
  }
  return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
