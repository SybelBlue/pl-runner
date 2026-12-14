import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import { checkPreflightDependencies } from "../system/deps.js";
import { dockerImageInfo, startDockerDaemon } from "../worker/docker.js";
import { nodeEntrypoint } from "../system/entrypoint.js";
import {
  eventLogFile,
  omitDependencyPackageChanges,
  readEvents,
} from "../worker/event-log.js";
import {
  currentBranch,
  localBranches,
  mainWorktreePath,
  remoteOnlyBranches,
  validateProjectPath,
} from "../system/git.js";
import { hasInternet } from "../system/internet.js";
import { databaseTargetKey, linkedDatabaseEntries } from "../core/database.js";
import {
  instanceNameKey,
  instanceStatus,
  isActive,
  RUN_STOP_TIMEOUT_MS,
} from "../core/instances.js";
import { createLogger } from "../system/logger.js";
import { processExists } from "../system/process.js";
import {
  ensurePrivateDirectory,
  runDirectory,
  workerSocketPath,
} from "../system/paths.js";
import {
  PROTOCOL_VERSION,
  WORKER_PROTOCOL_VERSION,
  instanceNameSchema,
  parseLaunchConfig,
  type BackendPayload,
  type BackendResult,
  type HostInspection,
  type LinkedBuildCache,
  type ProtocolErrorCode,
} from "../core/protocol.js";
import {
  clearTurboCache,
  deleteInstanceRuns,
  loadSupervisorState,
  loadWorkerState,
  pruneRunHistory,
  saveSupervisorState,
  turboCachePath,
  workerRequestFile,
} from "./store.js";
import type {
  InstanceRecord,
  LaunchConfig,
  RunEvent,
  RunRecord,
  SupervisorState,
  WorkerState,
} from "../core/types.js";
import { packageVersion } from "../system/version.js";
import {
  dropLinkedDatabase,
  explicitPostgresEnvironment,
  readEffectivePrairieLearnConfig,
} from "../worker/prairielearn-config.js";
import type { WorkerRequest } from "../worker/worker.js";

export type LogTarget = { instanceId: string; runId: string; runDir: string };

type SupervisorPersistence = {
  load(): Promise<SupervisorState>;
  save(state: SupervisorState): Promise<void>;
  loadWorker(runDir: string): Promise<WorkerState | null>;
  prepareRun(
    runId: string,
  ): Promise<{ runDir: string; workerSocket: string; requestFile: string }>;
  writeWorkerRequest(file: string, request: WorkerRequest): Promise<void>;
  readEvents(
    runDir: string,
    limit: number,
    afterSeq: number,
  ): Promise<RunEvent[]>;
  prune(state: SupervisorState, retainedCompletedRuns: number): Promise<void>;
  deleteRuns(instance: InstanceRecord): Promise<void>;
  historicalRunDirectory(runId: string): string;
  clearCache(mainWorktree: string): Promise<string>;
};

type SupervisorWorkers = {
  spawn(requestFile: string): number;
  request(
    socketPath: string,
    type: "worker.status" | "worker.stop",
  ): Promise<unknown>;
  waitForTerminal(
    runDir: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkerState | null>;
};

type SupervisorHost = {
  portIsAvailable(port: number): Promise<boolean>;
  inspect(input: BackendPayload<"host.inspect">): Promise<HostInspection>;
  startDockerDaemon(): Promise<number>;
  mainWorktreePath(checkout: string): Promise<string>;
  dropDatabase(runDir: string, name: string): Promise<void>;
};

export type SupervisorDependencies = {
  persistence: SupervisorPersistence;
  workers: SupervisorWorkers;
  host: SupervisorHost;
  createId(): string;
  now(): Date;
  packageVersion(): string;
};

export type SupervisorDependencyOverrides = Partial<
  Omit<SupervisorDependencies, "persistence" | "workers" | "host">
> & {
  persistence?: Partial<SupervisorPersistence>;
  workers?: Partial<SupervisorWorkers>;
  host?: Partial<SupervisorHost>;
};

export class SupervisorError extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export class Supervisor {
  private stateQueue: Promise<void> = Promise.resolve();
  private pendingRestarts = new Map<string, AbortController>();

  private constructor(
    private state: SupervisorState,
    private readonly dependencies: SupervisorDependencies,
  ) {}

  static async create(
    env: NodeJS.ProcessEnv = process.env,
    overrides: SupervisorDependencyOverrides = {},
  ): Promise<Supervisor> {
    const defaults = defaultDependencies(env);
    const dependencies: SupervisorDependencies = {
      ...defaults,
      ...overrides,
      persistence: { ...defaults.persistence, ...overrides.persistence },
      workers: { ...defaults.workers, ...overrides.workers },
      host: { ...defaults.host, ...overrides.host },
    };
    return new Supervisor(await dependencies.persistence.load(), dependencies);
  }

  status(): Promise<BackendResult<"status.get">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      return {
        backend: {
          running: true,
          pid: process.pid,
          protocolVersion: PROTOCOL_VERSION,
          packageVersion: this.dependencies.packageVersion(),
        },
        instances: this.state.instances.map(instanceStatus),
      };
    });
  }

  getInstance(
    input: BackendPayload<"instance.get">,
  ): Promise<BackendResult<"instance.get">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      return instanceStatus(this.requireInstance(input.instanceId));
    });
  }

  createInstance(
    input: BackendPayload<"instance.create">,
  ): Promise<BackendResult<"instance.create">> {
    return this.enqueue(async () => {
      const name = this.parseInstanceName(input.name);
      const config = this.parseConfig(input.config);
      this.assertUniqueProfile(name, config);
      const instance: InstanceRecord = {
        id: this.dependencies.createId(),
        name,
        config,
        currentRun: null,
        history: [],
      };
      this.state.instances.push(instance);
      await this.dependencies.persistence.save(this.state);
      return instanceStatus(instance);
    });
  }

  updateInstance(
    input: BackendPayload<"instance.update">,
  ): Promise<BackendResult<"instance.update">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      const instance = this.requireInstance(input.instanceId);
      if (instance.currentRun && isActive(instance.currentRun.state)) {
        throw new SupervisorError(
          "ACTIVE_INSTANCE_CONFLICT",
          "an active instance cannot be configured",
        );
      }
      const name = this.parseInstanceName(input.name);
      const config = this.parseConfig(input.config);
      this.assertUniqueProfile(name, config, instance.id);
      const updated = { ...instance, name, config };
      if (config.mode !== instance.config.mode)
        updated.alternateConfig = instance.config;
      const instances = this.state.instances.map((candidate) =>
        candidate === instance ? updated : candidate,
      );
      await this.dependencies.persistence.save({ ...this.state, instances });
      this.state.instances = instances;
      this.cancelRestart(instance.id);
      return instanceStatus(updated);
    });
  }

  deleteInstance(
    input: BackendPayload<"instance.delete">,
  ): Promise<BackendResult<"instance.delete">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      const instance = this.requireInstance(input.instanceId);
      if (instance.currentRun && isActive(instance.currentRun.state)) {
        throw new SupervisorError(
          "ACTIVE_INSTANCE_CONFLICT",
          "stop the instance before deleting it",
        );
      }
      this.state.instances = this.state.instances.filter(
        (candidate) => candidate.id !== instance.id,
      );
      this.cancelRestart(instance.id);
      await this.dependencies.persistence.save(this.state);
      await this.dependencies.persistence.deleteRuns(instance);
      return { deletedId: instance.id };
    });
  }

  startInstance(
    input: BackendPayload<"instance.start">,
  ): Promise<BackendResult<"instance.start">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      if (this.pendingRestarts.has(input.instanceId)) {
        throw new SupervisorError(
          "ACTIVE_INSTANCE_CONFLICT",
          "a restart is already in progress for this instance",
        );
      }
      return this.startUnlocked(input);
    });
  }

  stopInstance(
    input: BackendPayload<"instance.stop">,
  ): Promise<BackendResult<"instance.stop">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      this.cancelRestart(input.instanceId);
      return this.stopUnlocked(input.instanceId);
    });
  }

  async restartInstance(
    input: BackendPayload<"instance.restart">,
  ): Promise<BackendResult<"instance.restart">> {
    const token = new AbortController();
    const deadline = this.dependencies.now().getTime() + RUN_STOP_TIMEOUT_MS;
    const remaining = () =>
      Math.max(0, deadline - this.dependencies.now().getTime());
    const checkDeadline = () => {
      if (remaining() === 0)
        throw new SupervisorError(
          "STOP_TIMEOUT",
          "restart deadline expired while waiting for the supervisor or cleanup; no replacement was started",
        );
    };
    try {
      const current = await this.enqueue(async () => {
        await this.refreshUnlocked();
        checkDeadline();
        const instance = this.requireInstance(input.instanceId);
        if (this.pendingRestarts.has(instance.id)) {
          throw new SupervisorError(
            "ACTIVE_INSTANCE_CONFLICT",
            "a restart is already in progress for this instance",
          );
        }
        const run = instance.currentRun;
        if (!run || run.state === "stopped") {
          throw new SupervisorError(
            "NOT_RUNNING",
            `instance ${instance.name} has no active or failed run; use \`pl start\``,
          );
        }
        this.pendingRestarts.set(instance.id, token);
        if (isActive(run.state)) await this.stopUnlocked(instance.id);
        return {
          runId: run.runId,
          runDir: run.runDir,
          active: isActive(run.state),
        };
      });
      // Cleanup may be slow. Keep the state queue available to other requests.
      if (current.active) {
        await this.dependencies.workers.waitForTerminal(
          current.runDir,
          remaining(),
          token.signal,
        );
      }
      return await this.enqueue(async () => {
        if (this.pendingRestarts.get(input.instanceId) !== token) {
          throw new SupervisorError(
            "ACTIVE_INSTANCE_CONFLICT",
            "restart was cancelled by another instance operation",
          );
        }
        await this.refreshUnlocked();
        checkDeadline();
        const instance = this.requireInstance(input.instanceId);
        if (instance.currentRun?.runId !== current.runId) {
          throw new SupervisorError(
            "ACTIVE_INSTANCE_CONFLICT",
            "the current run changed while restarting",
          );
        }
        if (instance.currentRun && isActive(instance.currentRun.state)) {
          throw new SupervisorError(
            "STOP_TIMEOUT",
            `instance ${instance.name} is still stopping after ${RUN_STOP_TIMEOUT_MS / 1000}s; cleanup may still be running, retry restart once it finishes`,
          );
        }
        return this.startUnlocked(input, deadline);
      });
    } finally {
      if (this.pendingRestarts.get(input.instanceId) === token)
        this.pendingRestarts.delete(input.instanceId);
    }
  }

  async inspectHost(
    input: BackendPayload<"host.inspect">,
  ): Promise<BackendResult<"host.inspect">> {
    const inspection = this.dependencies.host.inspect(input);
    if (!input.includeBuildCaches) return inspection;
    const [info, buildCaches] = await Promise.all([
      inspection,
      this.linkedBuildCaches(),
    ]);
    return { ...info, buildCaches };
  }

  async tailLogs(
    input: BackendPayload<"logs.tail">,
  ): Promise<BackendResult<"logs.tail">> {
    const target = await this.resolveLogTarget(input);
    if (!target) return [];
    const limit = Math.min(1_000, Math.max(1, numberValue(input.limit, 200)));
    const afterSeq = numberValue(input.afterSeq, 0);
    const events = omitDependencyPackageChanges(
      await this.dependencies.persistence.readEvents(
        target.runDir,
        1_000,
        afterSeq,
      ),
    );
    const filtered =
      input.stream === "stdout" || input.stream === "stderr"
        ? events.filter(
            (event) =>
              event.source === input.stream || event.source === "system",
          )
        : events;
    return filtered.slice(-limit);
  }

  resolveLogTarget(
    input: Pick<BackendPayload<"logs.tail">, "instanceId" | "runId">,
  ): Promise<LogTarget | null> {
    return this.enqueue(() =>
      Promise.resolve(this.resolveLogTargetUnlocked(input)),
    );
  }

  startDockerDaemon(): Promise<BackendResult<"docker.startDaemon">> {
    return this.dependencies.host
      .startDockerDaemon()
      .then((exitCode) => ({ exitCode }));
  }

  clearCache(
    input: BackendPayload<"backend.clearCache">,
  ): Promise<BackendResult<"backend.clearCache">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      const selected = input.instanceId
        ? [this.requireInstance(input.instanceId)]
        : this.state.instances;
      const checkouts = selected.flatMap(({ config }) =>
        config.mode === "git" ? [config.path] : [],
      );
      const resolveMainWorktree = this.mainWorktreeResolver();
      const [repository, ...otherRepositories] = new Set(
        await Promise.all(checkouts.map(resolveMainWorktree)),
      );
      if (!repository)
        throw new SupervisorError(
          "INVALID_CONFIG",
          "select a Git instance to clear its build cache",
        );
      if (otherRepositories.length > 0)
        throw new SupervisorError(
          "INVALID_CONFIG",
          "select a Git instance with --instance to choose a repository",
        );
      if (
        input.expectedPath &&
        input.expectedPath !== turboCachePath(repository)
      )
        throw new SupervisorError(
          "INVALID_CONFIG",
          "The linked build cache changed. Select it again.",
        );

      const active = await Promise.all(
        this.state.instances.map(async ({ name, currentRun }) => {
          if (
            currentRun?.config.mode !== "git" ||
            !mayHaveLiveProcesses(currentRun)
          )
            return null;
          return (await resolveMainWorktree(currentRun.config.path)) ===
            repository
            ? name
            : null;
        }),
      );
      const blocking = active.filter((name) => name !== null);
      if (blocking.length > 0)
        throw new SupervisorError(
          "ACTIVE_INSTANCE_CONFLICT",
          `stop these instances before clearing the shared build cache: ${blocking.join(", ")}`,
        );

      return {
        cleared: true,
        path: await this.dependencies.persistence.clearCache(repository),
      };
    });
  }

  dropDatabases(
    input: BackendPayload<"backend.dropDatabases">,
  ): Promise<BackendResult<"backend.dropDatabases">> {
    return this.enqueue(async () => {
      await this.refreshUnlocked();
      const linked = new Map(
        this.state.instances.flatMap((instance) =>
          linkedDatabaseEntries(instanceStatus(instance)).flatMap(
            ({ dropTarget }) =>
              dropTarget
                ? [[databaseTargetKey(dropTarget), instance] as const]
                : [],
          ),
        ),
      );
      const confirmed = new Map(
        input.targets.map((target) => [databaseTargetKey(target), target]),
      );
      const plan = [...confirmed].map(([key, target]) => {
        const instance = linked.get(key);
        if (!instance)
          throw new SupervisorError(
            "INVALID_CONFIG",
            "The linked databases changed. Review them and confirm again.",
          );
        const run =
          instance.currentRun?.runId === target.runId
            ? instance.currentRun
            : null;
        if (
          run &&
          (mayHaveLiveProcesses(run) || this.pendingRestarts.has(instance.id))
        )
          throw new SupervisorError(
            "ACTIVE_INSTANCE_CONFLICT",
            `Stop ${instance.name} before dropping its linked database.`,
          );
        return { target, instance, run };
      });

      const result: BackendResult<"backend.dropDatabases"> = {
        dropped: [],
        failed: [],
      };
      for (const { target, instance, run } of plan) {
        const runDir =
          run?.runDir ??
          this.dependencies.persistence.historicalRunDirectory(target.runId);
        try {
          await this.dependencies.host.dropDatabase(runDir, target.name);
        } catch (error) {
          result.failed.push({
            name: target.name,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        if (run?.database) {
          run.database = { ...run.database, cleanupStatus: "dropped" };
        } else {
          instance.unresolvedDatabases = instance.unresolvedDatabases?.filter(
            ({ runId }) => runId !== target.runId,
          );
        }
        await this.dependencies.persistence.save(this.state);
        result.dropped.push(target.name);
      }
      return result;
    });
  }

  private async linkedBuildCaches(): Promise<LinkedBuildCache[]> {
    const resolveMainWorktree = this.mainWorktreeResolver();
    const entries = await Promise.all(
      this.state.instances.flatMap(({ id, name, config }) =>
        config.mode === "git"
          ? [
              resolveMainWorktree(config.path).then(
                (root) => ({
                  profile: { id, name },
                  path: turboCachePath(root),
                }),
                () => ({ profile: { id, name }, path: null }),
              ),
            ]
          : [],
      ),
    );
    const caches: LinkedBuildCache[] = [];
    const byPath = new Map<string, LinkedBuildCache>();
    for (const { profile, path } of entries) {
      const existing = path ? byPath.get(path) : undefined;
      if (existing) {
        existing.profiles.push(profile);
      } else {
        const cache = { path, profiles: [profile] };
        caches.push(cache);
        if (path) byPath.set(path, cache);
      }
    }
    return caches;
  }

  private mainWorktreeResolver(): (checkout: string) => Promise<string> {
    const roots = new Map<string, Promise<string>>();
    return (checkout) => {
      const cached = roots.get(checkout);
      if (cached) return cached;
      const root = this.dependencies.host.mainWorktreePath(checkout);
      roots.set(checkout, root);
      return root;
    };
  }

  shutdown(): Promise<BackendResult<"backend.shutdown">> {
    return this.enqueue(async () => {
      for (const instanceId of this.pendingRestarts.keys())
        this.cancelRestart(instanceId);
      return {
        accepted: true as const,
        activeInstancesPreserved: this.state.instances.filter(
          (instance) =>
            instance.currentRun && isActive(instance.currentRun.state),
        ).length,
      };
    });
  }

  private cancelRestart(instanceId: string): void {
    const pending = this.pendingRestarts.get(instanceId);
    this.pendingRestarts.delete(instanceId);
    pending?.abort();
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = this.stateQueue.then(action, action);
    this.stateQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async refreshUnlocked(): Promise<void> {
    const refreshed = await Promise.all(
      this.state.instances.map(async (instance) => {
        const current = instance.currentRun;
        if (!current)
          return {
            instanceId: instance.id,
            runId: null,
            run: null,
            changed: false,
          };
        const workerState = await this.dependencies.persistence.loadWorker(
          current.runDir,
        );
        if (workerState) {
          if (isActive(workerState.state)) {
            try {
              const liveState = (await this.dependencies.workers.request(
                current.workerSocket,
                "worker.status",
              )) as WorkerState;
              Object.assign(workerState, liveState);
            } catch {
              const age =
                this.dependencies.now().getTime() -
                new Date(workerState.updatedAt).getTime();
              if (age > 3_000) {
                Object.assign(workerState, {
                  state: "failed",
                  updatedAt: this.nowIso(),
                  errorCode: "WORKER_RECOVERY_FAILED",
                  errorMessage: "the durable worker is no longer reachable",
                } satisfies Partial<WorkerState>);
              }
            }
          }
          const nextRun = { ...current, ...workerState };
          if (
            current.database?.cleanupStatus === "dropped" &&
            current.database.name === nextRun.database?.name
          )
            nextRun.database = current.database;
          return {
            instanceId: instance.id,
            runId: current.runId,
            run: nextRun,
            changed:
              JSON.stringify(stripConfig(nextRun)) !==
              JSON.stringify(stripConfig(current)),
          };
        }
        if (isActive(current.state)) {
          const age =
            this.dependencies.now().getTime() -
            new Date(current.updatedAt).getTime();
          if (age > 3_000) {
            return {
              instanceId: instance.id,
              runId: current.runId,
              run: {
                ...current,
                state: "failed" as const,
                updatedAt: this.nowIso(),
                errorCode: "WORKER_RECOVERY_FAILED",
                errorMessage: "the durable worker is no longer reachable",
              },
              changed: true,
            };
          }
        }
        return {
          instanceId: instance.id,
          runId: current.runId,
          run: current,
          changed: false,
        };
      }),
    );
    if (!refreshed.some((item) => item.changed)) return;
    for (const item of refreshed) {
      if (!item.changed || !item.runId || !item.run) continue;
      const currentInstance = this.state.instances.find(
        (instance) => instance.id === item.instanceId,
      );
      if (currentInstance?.currentRun?.runId === item.runId)
        currentInstance.currentRun = item.run;
    }
    await this.dependencies.persistence.save(this.state);
  }

  private async startUnlocked(
    input:
      BackendPayload<"instance.start"> | BackendPayload<"instance.restart">,
    deadline?: number,
  ): Promise<RunRecord> {
    const instance = this.requireInstance(input.instanceId);
    if (instance.currentRun && isActive(instance.currentRun.state))
      return instance.currentRun;
    if (!(await this.dependencies.host.portIsAvailable(instance.config.port))) {
      throw new SupervisorError(
        "PORT_IN_USE",
        `port ${instance.config.port} is already in use`,
        {
          instanceId: instance.id,
          port: instance.config.port,
        },
      );
    }
    if (deadline !== undefined && this.dependencies.now().getTime() >= deadline)
      throw new SupervisorError(
        "STOP_TIMEOUT",
        "restart deadline expired before preparing the replacement",
      );

    if (instance.currentRun) {
      const previous = instance.currentRun;
      if (
        previous.database?.ephemeral &&
        previous.database.cleanupStatus !== "dropped"
      ) {
        const unresolved = instance.unresolvedDatabases ?? [];
        if (!unresolved.some((item) => item.runId === previous.runId))
          instance.unresolvedDatabases = [
            ...unresolved,
            { runId: previous.runId, database: { ...previous.database } },
          ];
      }
      instance.history.push(previous.runId);
    }
    const runId = this.dependencies.createId();
    const location = await this.dependencies.persistence.prepareRun(runId);
    const now = this.nowIso();
    const config = { ...instance.config } as LaunchConfig;
    const workerRequest: WorkerRequest = {
      instanceId: instance.id,
      runId,
      runDir: location.runDir,
      workerSocket: location.workerSocket,
      config,
      allowPullFailure: input.allowPullFailure === true,
      startDockerDaemon: input.startDockerDaemon === true,
    };
    await this.dependencies.persistence.writeWorkerRequest(
      location.requestFile,
      workerRequest,
    );
    const record: RunRecord = {
      instanceId: instance.id,
      runId,
      runDir: location.runDir,
      workerSocket: location.workerSocket,
      config,
      state: "preparing",
      pid: 0,
      childPid: null,
      startedAt: now,
      updatedAt: now,
      exitCode: null,
      errorCode: null,
      errorMessage: null,
    };
    instance.currentRun = record;
    await this.dependencies.persistence.prune(this.state, 5);
    await this.dependencies.persistence.save(this.state);

    if (
      deadline !== undefined &&
      this.dependencies.now().getTime() >= deadline
    ) {
      record.state = "failed";
      record.exitCode = 1;
      record.errorCode = "STOP_TIMEOUT";
      record.errorMessage = "restart deadline expired before worker startup";
      record.updatedAt = this.nowIso();
      await this.dependencies.persistence.save(this.state);
      throw new SupervisorError("STOP_TIMEOUT", record.errorMessage);
    }
    record.pid = this.dependencies.workers.spawn(location.requestFile);
    record.updatedAt = this.nowIso();
    instance.currentRun = record;
    await this.dependencies.persistence.save(this.state);
    return record;
  }

  private async stopUnlocked(instanceId: string): Promise<RunRecord | null> {
    const instance = this.requireInstance(instanceId);
    const current = instance.currentRun;
    if (!current || !isActive(current.state)) return current;
    await this.dependencies.workers
      .request(current.workerSocket, "worker.stop")
      .catch((error) => {
        throw new SupervisorError(
          "WORKER_RECOVERY_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      });
    instance.currentRun = {
      ...current,
      state: "stopping",
      updatedAt: this.nowIso(),
    };
    await this.dependencies.persistence.save(this.state);
    return instance.currentRun;
  }

  private resolveLogTargetUnlocked(
    input: Pick<BackendPayload<"logs.tail">, "instanceId" | "runId">,
  ): LogTarget | null {
    const instance = this.requireInstance(input.instanceId);
    if (!input.runId) {
      return instance.currentRun
        ? {
            instanceId: instance.id,
            runId: instance.currentRun.runId,
            runDir: instance.currentRun.runDir,
          }
        : null;
    }
    if (instance.currentRun?.runId === input.runId) {
      return {
        instanceId: instance.id,
        runId: input.runId,
        runDir: instance.currentRun.runDir,
      };
    }
    if (
      instance.history.includes(input.runId) &&
      /^[A-Za-z0-9-]+$/.test(input.runId)
    ) {
      return {
        instanceId: instance.id,
        runId: input.runId,
        runDir: this.dependencies.persistence.historicalRunDirectory(
          input.runId,
        ),
      };
    }
    throw new SupervisorError(
      "NOT_FOUND",
      `run ${input.runId} does not belong to instance ${instance.name}`,
    );
  }

  private requireInstance(instanceId: string): InstanceRecord {
    const instance = this.state.instances.find(
      (candidate) => candidate.id === instanceId,
    );
    if (!instance)
      throw new SupervisorError(
        "INSTANCE_NOT_FOUND",
        `instance not found: ${instanceId}`,
      );
    return instance;
  }

  private assertUniqueProfile(
    name: string,
    config: LaunchConfig,
    excludeId?: string,
  ): void {
    const sameName = this.state.instances.find(
      (instance) =>
        instance.id !== excludeId &&
        instanceNameKey(instance.name) === instanceNameKey(name),
    );
    if (sameName) {
      throw new SupervisorError(
        "INSTANCE_NAME_CONFLICT",
        `an instance named ${name} already exists`,
        { instanceId: sameName.id },
      );
    }
    const samePort = this.state.instances.find(
      (instance) =>
        instance.id !== excludeId && instance.config.port === config.port,
    );
    if (samePort) {
      throw new SupervisorError(
        "PORT_CONFLICT",
        `port ${config.port} is assigned to instance ${samePort.name}`,
        {
          instanceId: samePort.id,
          port: config.port,
        },
      );
    }
  }

  private parseInstanceName(value: unknown): string {
    try {
      return instanceNameSchema.parse(value);
    } catch (error) {
      throw new SupervisorError(
        "INVALID_CONFIG",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private parseConfig(value: unknown): LaunchConfig {
    try {
      return parseLaunchConfig(value);
    } catch (error) {
      throw new SupervisorError(
        "INVALID_CONFIG",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private nowIso(): string {
    return this.dependencies.now().toISOString();
  }
}

function mayHaveLiveProcesses(run: RunRecord): boolean {
  if (isActive(run.state)) return true;
  if (run.errorCode !== "WORKER_RECOVERY_FAILED") return false;
  // A worker or its child process group can outlive an unreachable socket.
  return (
    (run.pid > 1 && processExists(run.pid)) ||
    (run.childPid !== null && run.childPid > 1 && processExists(-run.childPid))
  );
}

function defaultDependencies(env: NodeJS.ProcessEnv): SupervisorDependencies {
  return {
    persistence: {
      load: () => loadSupervisorState(env),
      save: (state) => saveSupervisorState(state, env),
      loadWorker: (runDir) => loadWorkerState(runDir),
      async prepareRun(runId) {
        const runDir = runDirectory(runId, env);
        await ensurePrivateDirectory(runDir);
        return {
          runDir,
          workerSocket: workerSocketPath(runId, env),
          requestFile: workerRequestFile(runDir),
        };
      },
      writeWorkerRequest: (file, request) =>
        fs.writeFile(file, `${JSON.stringify(request, null, 2)}\n`, {
          mode: 0o600,
        }),
      readEvents: (runDir, limit, afterSeq) =>
        readEvents(eventLogFile(runDir), limit, afterSeq),
      prune: (state, retainedCompletedRuns) =>
        pruneRunHistory(state, env, retainedCompletedRuns),
      deleteRuns: (instance) => deleteInstanceRuns(instance, env),
      historicalRunDirectory: (runId) => runDirectory(runId, env),
      clearCache: (mainWorktree) => {
        if (env.TURBO_CACHE_DIR)
          throw new SupervisorError(
            "INVALID_CONFIG",
            "TURBO_CACHE_DIR is set. This command clears the default shared build cache.",
          );
        return clearTurboCache(mainWorktree);
      },
    },
    workers: {
      spawn(requestFile) {
        const entry = nodeEntrypoint("worker-entry");
        const child = spawn(entry.command, [...entry.args, requestFile], {
          detached: true,
          stdio: "ignore",
          env,
        });
        child.unref();
        return child.pid ?? 0;
      },
      request: requestWorker,
      waitForTerminal,
    },
    host: {
      portIsAvailable,
      inspect: inspectHost,
      startDockerDaemon: () => startDockerDaemon(true, createLogger(true)),
      mainWorktreePath,
      async dropDatabase(runDir, name) {
        const config = await readEffectivePrairieLearnConfig(runDir).catch(
          () => {
            throw new Error("Could not read the saved PrairieLearn config.");
          },
        );
        if (!config)
          throw new Error(
            "The saved PrairieLearn connection settings are unavailable.",
          );
        if (config.postgresqlDatabase !== name)
          throw new Error(
            "The saved PrairieLearn config names a different database.",
          );
        const explicit = explicitPostgresEnvironment(config);
        if (Object.values(explicit).some((value) => value?.includes("\0")))
          throw new Error(
            "Invalid characters in the saved PostgreSQL settings.",
          );
        await dropLinkedDatabase(name, env, explicit);
      },
    },
    createId: randomUUID,
    now: () => new Date(),
    packageVersion,
  };
}

async function inspectHost(
  input: BackendPayload<"host.inspect">,
): Promise<HostInspection> {
  const [dependencies, internetAvailable] = await Promise.all([
    checkPreflightDependencies(),
    hasInternet(),
  ]);
  const dockerImages =
    input.mode === "docker" ? await dockerImageInfo(internetAvailable) : [];
  const result: HostInspection = {
    dependencies,
    internetAvailable,
    dockerImages,
  };
  if (input.path) {
    const warnings: string[] = [];
    const logger = {
      error: (message: string) => warnings.push(message),
      warn: (message: string) => warnings.push(message),
      info: () => undefined,
    };
    result.validProjectPath = await validateProjectPath(input.path, logger);
    result.warnings = warnings;
    if (result.validProjectPath) {
      const [current, local, remote] = await Promise.all([
        currentBranch(input.path),
        localBranches(input.path),
        internetAvailable
          ? remoteOnlyBranches(input.path)
          : Promise.resolve([]),
      ]);
      result.currentBranch = current;
      result.localBranches = local;
      result.remoteBranches = remote;
    }
  }
  return result;
}

function requestWorker(
  socketPath: string,
  type: "worker.status" | "worker.stop",
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const id = randomUUID();
    let buffer = "";
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      action();
    };
    const timeout = setTimeout(() => {
      socket.destroy();
      finish(() => reject(new Error("worker request timed out")));
    }, 1_000);
    socket.setEncoding("utf8");
    socket.once("error", (error) => finish(() => reject(error)));
    socket.once("close", () =>
      finish(() =>
        reject(new Error("worker closed the connection without a response")),
      ),
    );
    socket.once("connect", () => {
      socket.write(
        `${JSON.stringify({ protocol: WORKER_PROTOCOL_VERSION, id, type, payload: {} })}\n`,
      );
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const response = JSON.parse(buffer.slice(0, newline)) as {
        ok: boolean;
        result?: unknown;
        error?: { message: string };
      };
      socket.end();
      if (response.ok) finish(() => resolve(response.result));
      else
        finish(() =>
          reject(new Error(response.error?.message ?? "worker request failed")),
        );
    });
  });
}

async function waitForTerminal(
  runDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WorkerState | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !signal?.aborted) {
    const state = await loadWorkerState(runDir);
    if (state && !isActive(state.state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return loadWorkerState(runDir);
}

async function portIsAvailable(port: number): Promise<boolean> {
  if (!(await addressPortIsAvailable(port, "0.0.0.0"))) return false;
  return addressPortIsAvailable(port, "::");
}

function addressPortIsAvailable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES")
        resolve(false);
      else if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL")
        resolve(true);
      else reject(error);
    });
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

function stripConfig(record: RunRecord): Omit<RunRecord, "config"> {
  const { config: _config, ...rest } = record;
  return rest;
}

function numberValue(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
