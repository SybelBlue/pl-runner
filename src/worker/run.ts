import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hasInternet } from "../system/internet.js";
import { migrateDatabaseIsolation } from "../core/database.js";
import { createBranchWorktree } from "./worktree.js";
import { git, validateProjectPath } from "../system/git.js";
import { resolvePath, withoutVirtualEnv } from "../system/path.js";
import { runCommand, runInteractiveProcess } from "../system/process.js";
import {
  createEffectiveConfigRefresher,
  createEphemeralDatabase,
  dropEphemeralDatabase,
  ensureIsolatedDatabase,
  writeEffectivePrairieLearnConfig,
  type EffectiveConfig,
  type PostgresCommandOptions,
} from "./prairielearn-config.js";
import {
  startConfigWatch,
  startUpstreamWatch,
  waitForConfigChange,
} from "./watch.js";
import type {
  CommandResult,
  GitConfig,
  Logger,
  RunOptions,
  RunDatabase,
} from "../core/types.js";

export type LaunchControl = {
  allowPullFailure?: boolean;
  startDockerDaemon?: boolean;
  shouldStop?: () => boolean;
  onState?: (state: "preparing" | "starting" | "running") => void;
  onProcess?: (terminate: (signal?: NodeJS.Signals) => void) => void;
  onSpawn?: (pid: number | undefined) => void;
  onOutput?: (
    source: "stdout" | "stderr",
    chunk: string,
    phase: string,
  ) => void;
  onFailure?: (code: string, message: string) => void;
  onDatabase?: (database: RunDatabase | null) => void | Promise<void>;
};

export type LaunchRuntime = {
  instanceId: string;
  runId: string;
  runDir: string;
  env?: NodeJS.ProcessEnv;
};

const RESTART_GRACE_MS = 15_000;

export async function normalizeRunConfig(
  options: RunOptions,
  interactive: boolean,
  logger: Logger,
): Promise<GitConfig | null> {
  const rawPath = options.path ?? process.env.PRAIRIELEARN_PATH;
  if (!rawPath) {
    if (!interactive) logger.error("pass --path or set PRAIRIELEARN_PATH");
    return null;
  }
  const internet_available =
    options.internet_available ?? (await hasInternet());
  const config: GitConfig = {
    mode: "git",
    path: resolvePath(rawPath),
    branch: options.branch ?? null,
    port: options.port ?? 3000,
    isolated_database: migrateDatabaseIsolation(options.isolated_database),
    force_rebuild: options.force_rebuild,
    local_only: options.local_only,
    no_watch_upstream: options.no_watch_upstream,
    internet_available,
    quiet: options.quiet,
  };
  applyOfflineDefaults(config, logger);
  return config;
}

export function applyOfflineDefaults(config: GitConfig, logger: Logger): void {
  if (config.internet_available) return;
  if (!config.local_only)
    logger.warn("offline: disabling pulling and using local checkout only.");
  if (!config.no_watch_upstream)
    logger.warn("offline: disabling upstream watching.");
  if (config.force_rebuild)
    logger.warn("offline: disabling dependency rebuild.");
  config.local_only = true;
  config.no_watch_upstream = true;
  config.force_rebuild = false;
}

export async function launchRun(
  config: GitConfig,
  logger: Logger,
  _interactive = false,
  control: LaunchControl = {},
  runtime?: LaunchRuntime,
): Promise<number> {
  control.onState?.("preparing");
  if (!(await validateProjectPath(config.path, logger))) {
    control.onFailure?.(
      "INVALID_CONFIG",
      "PrairieLearn path is not a valid Git checkout",
    );
    return 1;
  }

  let launchPath = config.path;
  let cleanup: (() => Promise<void>) | undefined;
  let ephemeralDatabase: string | undefined;
  let branchWorktree = false;
  const databaseEnv = withoutVirtualEnv(runtime?.env);
  let databaseOptions: PostgresCommandOptions = { env: databaseEnv };

  try {
    if (config.isolated_database === "ephemeral" && !runtime) {
      const message = "ephemeral database requires a managed run ID";
      control.onFailure?.("INVALID_CONFIG", message);
      logger.error(message);
      return 1;
    }
    let launchEnv = databaseEnv;
    const supportStatus = await prepareSupportServices(
      config.path,
      config.quiet,
      logger,
      control,
      launchEnv,
    );
    if (supportStatus !== 0) {
      const message = `PrairieLearn support services exited with ${supportStatus}`;
      control.onFailure?.("SUPPORT_SERVICE_PREPARATION_FAILED", message);
      logger.error(message);
      return supportStatus;
    }
    if (!(await validateLocalRedis(launchEnv, logger, control))) return 1;

    if (control.shouldStop?.()) return 130;

    if (config.branch) {
      const worktree = await createBranchWorktree(
        config.path,
        config.branch,
        config.internet_available,
        config.local_only,
        logger,
        launchEnv,
      );
      launchPath = worktree.path;
      cleanup = worktree.cleanup;
      branchWorktree = true;
      await linkStableS3Data(config.path, launchPath);
    }

    if (control.shouldStop?.()) return 130;

    if (!config.local_only) {
      const pull = await git(launchPath, ["pull"]);
      if (pull.status !== 0) {
        logGitPullFailure(pull, launchPath, logger);
        if (!control.allowPullFailure) {
          control.onFailure?.(
            "PULL_FAILED",
            `git pull exited with ${pull.status}`,
          );
          return pull.status;
        }
        logger.warn(
          "continuing with the local checkout after git pull failed.",
        );
      }
    }

    if (control.shouldStop?.()) return 130;

    let refreshConfig:
      ReturnType<typeof createEffectiveConfigRefresher> | undefined;
    if (runtime) {
      const configOptions = {
        launchPath,
        runDir: runtime.runDir,
        instanceId: runtime.instanceId,
        runId: runtime.runId,
        port: config.port,
        isolatedDatabase: config.isolated_database,
        env: runtime.env,
      };
      let effective: EffectiveConfig;
      try {
        effective = await writeEffectivePrairieLearnConfig(configOptions);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        control.onFailure?.("INVALID_CONFIG", message);
        logger.error(message);
        return 1;
      }
      refreshConfig = createEffectiveConfigRefresher(
        configOptions,
        effective,
        logger,
      );
      databaseOptions = {
        env: { ...databaseEnv, ...effective.postgresqlEnv },
        user: effective.postgresqlEnv.PGUSER,
      };
      launchEnv = { ...launchEnv, PL_CONFIG_PATH: effective.path };
      if (effective.databaseName) {
        try {
          if (config.isolated_database === "ephemeral") {
            await createEphemeralDatabase(effective.databaseName, logger, {
              ...databaseOptions,
              beforeCreate: async () => {
                ephemeralDatabase = effective.databaseName!;
                await control.onDatabase?.({
                  name: ephemeralDatabase,
                  ephemeral: true,
                });
              },
            });
          } else {
            await ensureIsolatedDatabase(
              effective.databaseName,
              logger,
              databaseOptions,
            );
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          control.onFailure?.("DATABASE_PREPARATION_FAILED", message);
          logger.error(message);
          return 1;
        }
      }
      if (config.isolated_database !== "ephemeral")
        await control.onDatabase?.(
          effective.databaseName
            ? {
                name: effective.databaseName,
                ephemeral: false,
              }
            : null,
        );
    }

    let rebuild =
      config.force_rebuild || (branchWorktree && config.internet_available);
    let configReload = false;
    let restartDev: (() => void) | undefined;
    let pendingUpstream: string | undefined;
    const stopUpstreamWatch =
      !config.local_only && !config.no_watch_upstream
        ? await startUpstreamWatch(launchPath, logger, (revision) => {
            pendingUpstream = revision;
            restartDev?.();
          })
        : null;
    try {
      while (!control.shouldStop?.()) {
        if (pendingUpstream) {
          const nextRevision = pendingUpstream;
          pendingUpstream = undefined;
          const merge = await git(
            launchPath,
            ["merge", "--ff-only", nextRevision],
            15_000,
          );
          if (merge.status === 0) {
            rebuild = true;
          } else {
            logger.warn(
              "Could not fast-forward to upstream. Continuing with the current checkout.",
            );
            logCommandOutput("stderr", merge.stderr, logger);
          }
        }
        if (control.shouldStop?.()) return 130;
        if (rebuild) {
          const deps = await runMakeDeps(
            launchPath,
            config.quiet,
            logger,
            control,
          );
          if (deps !== 0) return deps;
          rebuild = false;
        }
        if (control.shouldStop?.()) return 130;
        if (await refreshConfig?.()) configReload = true;
        if (control.shouldStop?.()) return 130;
        if (pendingUpstream) continue;

        logger.info("launching prairielearn...");
        logger.info("--- make dev ---");
        control.onState?.("starting");
        let terminateMake: ((signal?: NodeJS.Signals) => void) | undefined;
        let restartTimer: NodeJS.Timeout | undefined;
        restartDev = () => {
          if (restartTimer || control.shouldStop?.()) return;
          restartTimer = setTimeout(() => {
            logger.warn(
              `make dev did not stop after ${RESTART_GRACE_MS / 1_000}s. Sending SIGKILL.`,
            );
            terminateMake?.("SIGKILL");
          }, RESTART_GRACE_MS);
          restartTimer.unref();
          terminateMake?.("SIGTERM");
        };
        const stopConfigWatch =
          refreshConfig &&
          startConfigWatch(
            async (signal) => !control.shouldStop?.() && refreshConfig(signal),
            () => {
              if (control.shouldStop?.()) return;
              logger.info("PrairieLearn config changed. Restarting.");
              restartDev?.();
            },
          );
        let configChanged = false;
        const status = await runInteractiveProcess(
          "make",
          ["-C", launchPath, "dev"],
          {
            quiet: config.quiet,
            env: { ...launchEnv, FORCE_COLOR: "1", PYTHON_COLORS: "0" },
            handleSignals: false,
            onSpawn: (pid) => {
              control.onSpawn?.(pid);
              control.onState?.("running");
            },
            onOutput: (source, chunk) =>
              control.onOutput?.(source, chunk, "server"),
            onExitRequest: (terminate) => {
              terminateMake = terminate;
              control.onProcess?.(terminate);
            },
          },
        ).finally(async () => {
          clearTimeout(restartTimer);
          restartDev = undefined;
          configChanged = (await stopConfigWatch?.()) ?? false;
        });

        if (control.shouldStop?.()) return 130;
        if (restartTimer || configChanged || pendingUpstream) {
          configReload = configChanged;
          control.onState?.("preparing");
          continue;
        }
        if (status !== 0 && configReload && refreshConfig) {
          logger.warn(
            `make dev exited with ${status} after reloading config. Waiting for a config edit.`,
          );
          const abort = new AbortController();
          control.onProcess?.(() => abort.abort());
          control.onSpawn?.(undefined);
          if (control.shouldStop?.()) return 130;
          control.onState?.("preparing");
          if (
            !(await waitForConfigChange(
              refreshConfig,
              abort.signal,
              control.shouldStop,
            ))
          )
            return 130;
          continue;
        }
        logger.info(`make dev exited with ${status}`);
        return status;
      }
      return 130;
    } finally {
      await stopUpstreamWatch?.();
    }
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    try {
      if (ephemeralDatabase) {
        let cleanupStatus: RunDatabase["cleanupStatus"] = "dropped";
        try {
          await dropEphemeralDatabase(
            ephemeralDatabase,
            logger,
            databaseOptions,
          );
        } catch (error) {
          cleanupStatus = "drop_failed";
          logger.warn(
            `could not drop ephemeral PostgreSQL database ${ephemeralDatabase}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        try {
          await control.onDatabase?.({
            name: ephemeralDatabase,
            ephemeral: true,
            cleanupStatus,
          });
        } catch (error) {
          logger.warn(
            `could not save database cleanup status for ${ephemeralDatabase}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      if (cleanup) await cleanup();
    }
  }
}

async function prepareSupportServices(
  projectPath: string,
  quiet: boolean,
  logger: Logger,
  control: LaunchControl,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  logger.info("--- make start-postgres start-redis ---");
  const status = await runInteractiveProcess(
    "make",
    ["-C", projectPath, "start-postgres", "start-redis"],
    {
      quiet,
      env,
      handleSignals: false,
      onSpawn: control.onSpawn,
      onExitRequest: control.onProcess,
      onOutput: (source, chunk) => control.onOutput?.(source, chunk, "support"),
    },
  );
  if (status !== 0)
    logger.warn(`PrairieLearn support services exited with ${status}`);
  return status;
}

async function validateLocalRedis(
  env: NodeJS.ProcessEnv,
  logger: Logger,
  control: LaunchControl,
): Promise<boolean> {
  if (env.REDIS_HOST) return true;

  const persistence = await runCommand("redis-cli", ["INFO", "persistence"], {
    env,
  });
  if (persistence.status !== 0) {
    reportRedisFailure(
      persistence.stderr.trim() ||
        persistence.stdout.trim() ||
        "redis-cli could not connect",
      logger,
      control,
    );
    return false;
  }
  if (/^rdb_last_bgsave_status:err\r?$/m.test(persistence.stdout)) {
    reportRedisFailure(
      "the last Redis background save failed",
      logger,
      control,
    );
    return false;
  }

  const key = `prairielearn-runner-health-${randomUUID()}`;
  const write = await runCommand(
    "redis-cli",
    ["SET", key, "ok", "EX", "10", "NX"],
    { env },
  );
  if (write.status !== 0 || write.stdout.trim() !== "OK") {
    reportRedisFailure(
      write.stderr.trim() ||
        write.stdout.trim() ||
        "Redis rejected a write probe",
      logger,
      control,
    );
    return false;
  }
  await runCommand("redis-cli", ["DEL", key], { env });
  return true;
}

function reportRedisFailure(
  detail: string,
  logger: Logger,
  control: LaunchControl,
): void {
  const message =
    `Redis is unhealthy or not writable: ${detail}. ` +
    "Stop active PrairieLearn instances, restart Redis from a stable data directory, and retry.";
  control.onFailure?.("SUPPORT_SERVICE_UNHEALTHY", message);
  logger.error(message);
}

async function linkStableS3Data(
  sourcePath: string,
  launchPath: string,
): Promise<void> {
  const stableDataPath = path.join(sourcePath, "s3rver");
  const launchDataPath = path.join(launchPath, "s3rver");
  await fs.mkdir(stableDataPath, { recursive: true });
  try {
    await fs.symlink(stableDataPath, launchDataPath, "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existingTarget = await fs.realpath(launchDataPath);
    const stableTarget = await fs.realpath(stableDataPath);
    if (existingTarget !== stableTarget) {
      throw new Error(
        `${launchDataPath} does not point to stable s3rver data at ${stableDataPath}`,
      );
    }
  }
}

function logGitPullFailure(
  result: CommandResult,
  cwd: string,
  logger: Logger,
): void {
  logger.warn(`git pull exited with ${result.status}`);
  logger.warn(`command: git pull`);
  logger.warn(`directory: ${cwd}`);
  logCommandOutput("stderr", result.stderr, logger);
  logCommandOutput("stdout", result.stdout, logger);
}

function logCommandOutput(label: string, output: string, logger: Logger): void {
  const trimmed = output.trim();
  if (!trimmed) return;
  logger.warn(`${label}:`);
  for (const line of truncateLines(trimmed).split(/\r?\n/)) {
    logger.warn(`  ${line}`);
  }
}

function truncateLines(value: string, maxLines = 20): string {
  const lines = value.split(/\r?\n/);
  if (lines.length <= maxLines) return value;
  const omitted = lines.length - maxLines;
  return [
    ...lines.slice(0, maxLines),
    `... ${omitted} more line${omitted === 1 ? "" : "s"} omitted`,
  ].join("\n");
}

async function runMakeDeps(
  projectPath: string,
  quiet: boolean,
  logger: Logger,
  control: LaunchControl,
): Promise<number> {
  logger.info("--- make deps ---");
  const status = await runInteractiveProcess(
    "make",
    ["-C", projectPath, "deps"],
    {
      quiet,
      env: { ...withoutVirtualEnv(), FORCE_COLOR: "1" },
      handleSignals: false,
      onSpawn: control.onSpawn,
      onExitRequest: control.onProcess,
      onOutput: (source, chunk) =>
        control.onOutput?.(source, chunk, "dependencies"),
    },
  );
  if (status !== 0) logger.warn(`make deps exited with ${status}`);
  return status;
}
