import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveSupervisorState } from "../src/backend/store.ts";
import {
  Supervisor,
  SupervisorError,
  type SupervisorDependencyOverrides,
} from "../src/backend/supervisor.ts";
import type {
  InstanceRecord,
  LaunchConfig,
  RunEvent,
  RunRecord,
  SupervisorState,
  WorkerState,
} from "../src/core/types.ts";
import { RUN_STOP_TIMEOUT_MS } from "../src/core/instances.ts";
import {
  formatDatabaseDetails,
  linkedDatabaseEntries,
} from "../src/core/database.ts";

const dockerConfig = (port: number): LaunchConfig => ({
  mode: "docker",
  course_path: "/course",
  image: "us-prod-live",
  port,
  tmp_dir: "/tmp",
  local_only: true,
  quiet: true,
});

test("commits mode changes together with the previous settings", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-mode-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
    PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(directory, "missing.yaml"),
  };
  let rejectSave = false;
  const supervisor = await Supervisor.create(env, {
    persistence: {
      save: (state) =>
        rejectSave
          ? Promise.reject(new Error("save failed"))
          : saveSupervisorState(state, env),
    },
  });
  const docker = dockerConfig(3001);
  const profile = await supervisor.createInstance({
    name: "example",
    config: docker,
  });
  const git: LaunchConfig = {
    mode: "git",
    path: "/PrairieLearn",
    branch: "topic",
    port: docker.port,
    isolated_database: "persistent",
    force_rebuild: true,
    local_only: false,
    no_watch_upstream: true,
    quiet: docker.quiet,
  };
  const update = { instanceId: profile.id, name: profile.name, config: git };
  rejectSave = true;
  await assert.rejects(supervisor.updateInstance(update), /save failed/);
  assert.deepEqual(await supervisor.getInstance(update), profile);

  rejectSave = false;
  const switched = await supervisor.updateInstance(update);
  assert.deepEqual(switched.config, git);
  assert.deepEqual(switched.alternateConfig, docker);

  const reopened = await Supervisor.create(env);
  assert.deepEqual(await reopened.getInstance(update), switched);
  const restored = await reopened.updateInstance({ ...update, config: docker });
  assert.deepEqual(restored.config, docker);
  assert.deepEqual(restored.alternateConfig, git);
});

type Harness = {
  supervisor: Supervisor;
  state: SupervisorState;
  saved: SupervisorState[];
  workerStates: Map<string, WorkerState>;
  events: Map<string, RunEvent[]>;
  deleted: string[];
  writtenRequests: unknown[];
  pruneCount(): number;
};

async function createHarness(
  state: SupervisorState,
  ids: string[],
  extra: SupervisorDependencyOverrides = {},
): Promise<Harness> {
  const saved: SupervisorState[] = [];
  const workerStates = new Map<string, WorkerState>();
  const events = new Map<string, RunEvent[]>();
  const deleted: string[] = [];
  const writtenRequests: unknown[] = [];
  let pruneCount = 0;
  let now = Date.parse("2026-01-01T00:00:10.000Z");
  const supervisor = await Supervisor.create(
    {},
    {
      persistence: {
        load: async () => state,
        save: async (next) => {
          saved.push(structuredClone(next));
        },
        loadWorker: async (runDir) => workerStates.get(runDir) ?? null,
        prepareRun: async (runId) => ({
          runDir: `/runs/${runId}`,
          workerSocket: `/sockets/${runId}`,
          requestFile: `/runs/${runId}/request.json`,
        }),
        writeWorkerRequest: async (_file, request) => {
          writtenRequests.push(structuredClone(request));
        },
        readEvents: async (runDir) => events.get(runDir) ?? [],
        prune: async () => {
          pruneCount += 1;
        },
        deleteRuns: async (instance) => {
          deleted.push(instance.id);
        },
        historicalRunDirectory: (runId) => `/runs/${runId}`,
        ...extra.persistence,
      },
      workers: {
        spawn: () => 1234,
        request: async () => ({ accepted: true }),
        waitForTerminal: async (runDir) => {
          const record = state.instances.find(
            (instance) => instance.currentRun?.runDir === runDir,
          )?.currentRun;
          if (!record) return null;
          const terminal: WorkerState = {
            ...record,
            state: "stopped",
            childPid: null,
            exitCode: 0,
            updatedAt: new Date(now).toISOString(),
          };
          workerStates.set(runDir, terminal);
          return terminal;
        },
        ...extra.workers,
      },
      host: {
        portIsAvailable: async () => true,
        inspect: async () => ({
          dependencies: { git: true, docker: true, pnpm: true, uv: true },
          internetAvailable: true,
          dockerImages: [],
        }),
        startDockerDaemon: async () => 0,
        ...extra.host,
      },
      createId: () => {
        const id = ids.shift();
        if (!id) throw new Error("test ID sequence exhausted");
        return id;
      },
      now: extra.now ?? (() => new Date(now++)),
      packageVersion: () => "test",
    },
  );
  return {
    supervisor,
    state,
    saved,
    workerStates,
    events,
    deleted,
    writtenRequests,
    pruneCount: () => pruneCount,
  };
}

test("supervisor owns conflicts, lifecycle, retention, deletion, and run-pinned logs", async () => {
  const state: SupervisorState = {
    schemaVersion: 4,
    instances: [],
    migratedLegacyConfig: true,
  };
  const harness = await createHarness(state, ["instance-1", "run-1", "run-2"]);
  const alpha = await harness.supervisor.createInstance({
    name: "alpha",
    config: dockerConfig(3000),
  });

  await assert.rejects(
    harness.supervisor.createInstance({
      name: " ALPHA ",
      config: dockerConfig(3001),
    }),
    (error: unknown) =>
      error instanceof SupervisorError &&
      error.code === "INSTANCE_NAME_CONFLICT",
  );
  await assert.rejects(
    harness.supervisor.createInstance({
      name: "beta",
      config: dockerConfig(3000),
    }),
    (error: unknown) =>
      error instanceof SupervisorError && error.code === "PORT_CONFLICT",
  );

  const first = await harness.supervisor.startInstance({
    instanceId: alpha.id,
  });
  assert.equal(first.runId, "run-1");
  assert.equal(first.pid, 1234);
  assert.equal(harness.writtenRequests.length, 1);
  await assert.rejects(
    harness.supervisor.updateInstance({
      instanceId: alpha.id,
      name: "renamed",
      config: dockerConfig(3000),
    }),
    (error: unknown) =>
      error instanceof SupervisorError &&
      error.code === "ACTIVE_INSTANCE_CONFLICT",
  );

  harness.events.set(first.runDir, [
    {
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      source: "stdout",
      phase: "running",
      message: "first run",
    },
  ]);
  const second = await harness.supervisor.restartInstance({
    instanceId: alpha.id,
  });
  assert.equal(second.runId, "run-2");
  assert.equal(harness.state.instances[0]?.history.includes(first.runId), true);
  assert.equal(
    (
      await harness.supervisor.tailLogs({
        instanceId: alpha.id,
        runId: first.runId,
        stream: "all",
      })
    )[0]?.message,
    "first run",
  );
  assert.equal(harness.pruneCount(), 2);

  await harness.supervisor.stopInstance({ instanceId: alpha.id });
  harness.workerStates.set(second.runDir, {
    ...second,
    state: "stopped",
    childPid: null,
    exitCode: 0,
    updatedAt: "2026-01-01T00:00:10.000Z",
  });
  assert.deepEqual(
    await harness.supervisor.deleteInstance({ instanceId: alpha.id }),
    { deletedId: alpha.id },
  );
  assert.deepEqual(harness.deleted, [alpha.id]);
  assert.deepEqual(harness.state.instances, []);
});

test("supervisor marks an unreachable durable worker as failed", async () => {
  const record = runRecord(
    "instance-1",
    "run-1",
    "running",
    "2026-01-01T00:00:00.000Z",
  );
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [instanceRecord("instance-1", record)],
  };
  const harness = await createHarness(state, [], {
    persistence: { loadWorker: async () => ({ ...record }) },
    workers: {
      request: async () => {
        throw new Error("gone");
      },
    },
  });

  const status = await harness.supervisor.status();
  assert.equal(status.instances[0]?.run?.state, "failed");
  assert.equal(status.instances[0]?.run?.errorCode, "WORKER_RECOVERY_FAILED");
  assert.equal(harness.saved.length, 1);
});

test("restart waits for cleanup and reports a timeout instead of returning the old stopping run", async () => {
  const record = runRecord(
    "instance-1",
    "run-1",
    "running",
    "2026-01-01T00:00:10.000Z",
  );
  record.config = {
    mode: "git",
    path: "/pl",
    branch: null,
    port: 3000,
    isolated_database: "ephemeral",
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    quiet: true,
  };
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [
      { ...instanceRecord("instance-1", record), config: record.config },
    ],
  };
  let terminal = false;
  const harness = await createHarness(state, ["run-2"], {
    workers: {
      waitForTerminal: async (runDir, timeoutMs) => {
        assert.equal(runDir, record.runDir);
        assert.ok(timeoutMs <= RUN_STOP_TIMEOUT_MS);
        assert.ok(timeoutMs > 20_000);
        const workerState = {
          ...record,
          state: terminal ? ("stopped" as const) : ("stopping" as const),
        };
        harness.workerStates.set(runDir, workerState);
        return workerState;
      },
      request: async (_socket, type) =>
        type === "worker.status"
          ? harness.workerStates.get(record.runDir)
          : { accepted: true },
    },
  });
  await assert.rejects(
    harness.supervisor.restartInstance({ instanceId: "instance-1" }),
    (error: unknown) =>
      error instanceof SupervisorError &&
      error.code === "STOP_TIMEOUT" &&
      /still stopping/.test(error.message),
  );
  assert.equal(harness.writtenRequests.length, 0);
  assert.equal(state.instances[0]?.currentRun?.runId, "run-1");
  assert.equal(state.instances[0]?.currentRun?.state, "stopping");
  terminal = true;
  const restarted = await harness.supervisor.restartInstance({
    instanceId: "instance-1",
  });
  assert.equal(restarted.runId, "run-2");
  assert.equal(harness.writtenRequests.length, 1);
});

test("a concurrent refresh cannot overwrite a queued profile mutation", async () => {
  const record = runRecord(
    "instance-1",
    "run-1",
    "stopped",
    "2026-01-01T00:00:00.000Z",
  );
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [instanceRecord("instance-1", record)],
  };
  let announceLoad!: () => void;
  let releaseLoad!: () => void;
  const loadStarted = new Promise<void>((resolve) => {
    announceLoad = resolve;
  });
  const loadReleased = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const harness = await createHarness(state, ["instance-2"], {
    persistence: {
      loadWorker: async () => {
        announceLoad();
        await loadReleased;
        return null;
      },
    },
  });

  const refreshing = harness.supervisor.status();
  await loadStarted;
  const creating = harness.supervisor.createInstance({
    name: "beta",
    config: dockerConfig(3001),
  });
  releaseLoad();
  await Promise.all([refreshing, creating]);
  const status = await harness.supervisor.status();
  assert.deepEqual(
    status.instances.map((instance) => instance.name),
    ["alpha", "beta"],
  );
});

test("slow restarts leave the queue available and respect later stop or shutdown requests", async (t) => {
  for (const action of ["finish", "stop", "shutdown"] as const) {
    await t.test(action, async () => {
      const first = runRecord(
        "instance-1",
        "run-1",
        "running",
        "2026-01-01T00:00:10.000Z",
      );
      const second = runRecord(
        "instance-2",
        "run-other",
        "running",
        "2026-01-01T00:00:10.000Z",
      );
      second.config = dockerConfig(3001);
      const state: SupervisorState = {
        schemaVersion: 4,
        migratedLegacyConfig: true,
        instances: [
          instanceRecord("instance-1", first),
          {
            ...instanceRecord("instance-2", second),
            name: "beta",
            config: second.config,
          },
        ],
      };
      let started!: () => void;
      let release!: () => void;
      let signal: AbortSignal | undefined;
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const harness = await createHarness(state, ["run-2"], {
        workers: {
          waitForTerminal: async (_directory, _timeout, abortSignal) => {
            signal = abortSignal;
            started();
            await gate;
            const stopped: WorkerState = { ...first, state: "stopped" };
            harness.workerStates.set(first.runDir, stopped);
            return stopped;
          },
        },
      });
      const restarting = harness.supervisor.restartInstance({
        instanceId: "instance-1",
      });
      void restarting.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      try {
        await waiting;
        const requests = Promise.all([
          harness.supervisor.status(),
          harness.supervisor.getInstance({ instanceId: "instance-1" }),
          harness.supervisor.stopInstance({ instanceId: "instance-2" }),
        ]);
        const [status, selected, stopped] = await Promise.race([
          requests,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("restart blocked the supervisor queue")),
              1000,
            );
          }),
        ]);
        clearTimeout(timer);
        assert.equal(status.instances[0]?.run?.state, "stopping");
        assert.equal(selected.run?.runId, "run-1");
        assert.equal(stopped?.state, "stopping");
        await assert.rejects(
          harness.supervisor.restartInstance({ instanceId: "instance-1" }),
          (error: unknown) =>
            error instanceof SupervisorError &&
            error.code === "ACTIVE_INSTANCE_CONFLICT",
        );
        await assert.rejects(
          harness.supervisor.startInstance({ instanceId: "instance-1" }),
          (error: unknown) =>
            error instanceof SupervisorError &&
            error.code === "ACTIVE_INSTANCE_CONFLICT",
        );
        if (action === "stop")
          await harness.supervisor.stopInstance({ instanceId: "instance-1" });
        if (action === "shutdown") await harness.supervisor.shutdown();
        assert.equal(signal?.aborted, action !== "finish");
        release();
        if (action === "finish")
          assert.equal((await restarting).runId, "run-2");
        else {
          await assert.rejects(restarting, /restart was cancelled/);
          assert.equal(harness.writtenRequests.length, 0);
        }
      } finally {
        if (timer) clearTimeout(timer);
        release();
        await restarting.catch(() => undefined);
      }
    });
  }
});

test("restart budgets include time spent queued and never start a late replacement", async () => {
  let now = Date.parse("2026-01-01T00:00:10.000Z");
  const record = runRecord(
    "instance-1",
    "run-1",
    "running",
    new Date(now).toISOString(),
  );
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [instanceRecord("instance-1", record)],
  };
  let entered!: () => void;
  let release!: () => void;
  let blocked = true;
  let stops = 0;
  const loading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = await createHarness(state, ["new-run"], {
    now: () => new Date(now),
    persistence: {
      loadWorker: async () => {
        if (blocked) {
          entered();
          await gate;
          blocked = false;
        }
        return { ...record, updatedAt: new Date(now).toISOString() };
      },
    },
    workers: {
      request: async (_socket, type) => {
        if (type === "worker.stop") stops += 1;
        return { ...record, updatedAt: new Date(now).toISOString() };
      },
    },
  });
  const refreshing = harness.supervisor.status();
  await loading;
  const restarting = harness.supervisor.restartInstance({
    instanceId: "instance-1",
  });
  now += RUN_STOP_TIMEOUT_MS + 1;
  release();
  await refreshing;
  await assert.rejects(restarting, /restart deadline expired/);
  assert.equal(stops, 0);
  assert.equal(harness.writtenRequests.length, 0);

  const afterWait = await createHarness(state, ["new-run"], {
    now: () => new Date(now),
    workers: {
      waitForTerminal: async () => {
        now += RUN_STOP_TIMEOUT_MS + 1;
        const stopped: WorkerState = { ...record, state: "stopped" };
        afterWait.workerStates.set(record.runDir, stopped);
        return stopped;
      },
    },
  });
  await assert.rejects(
    afterWait.supervisor.restartInstance({ instanceId: "instance-1" }),
    /restart deadline expired/,
  );
  assert.equal(afterWait.writtenRequests.length, 0);
  const stoppedRecord = {
    ...record,
    state: "failed" as const,
    updatedAt: new Date(now).toISOString(),
  };
  const setupState: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [instanceRecord("instance-1", stoppedRecord)],
  };
  let spawns = 0;
  const duringSetup = await createHarness(setupState, ["late-run"], {
    now: () => new Date(now),
    persistence: {
      prepareRun: async (runId) => {
        now += RUN_STOP_TIMEOUT_MS + 1;
        return {
          runDir: `/runs/${runId}`,
          workerSocket: `/sockets/${runId}`,
          requestFile: `/runs/${runId}/request.json`,
        };
      },
    },
    workers: {
      spawn: () => {
        spawns += 1;
        return 1;
      },
    },
  });
  await assert.rejects(
    duringSetup.supervisor.restartInstance({ instanceId: "instance-1" }),
    /restart deadline expired before worker startup/,
  );
  assert.equal(spawns, 0);
  assert.equal(setupState.instances[0]?.currentRun?.state, "failed");
  assert.equal(setupState.instances[0]?.currentRun?.errorCode, "STOP_TIMEOUT");
});

test("unresolved ephemeral databases remain visible after later runs and history pruning", async () => {
  const record = runRecord(
    "instance-1",
    "old-run",
    "stopped",
    "2026-01-01T00:00:10.000Z",
  );
  record.database = {
    name: "prairielearn_failed_drop",
    ephemeral: true,
    cleanupStatus: "drop_failed",
  };
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [instanceRecord("instance-1", record)],
  };
  const harness = await createHarness(state, ["next-run", "third-run"], {
    persistence: {
      prune: async (saved) => {
        saved.instances[0]!.history = [];
      },
    },
  });
  const next = await harness.supervisor.startInstance({
    instanceId: "instance-1",
  });
  harness.workerStates.set(next.runDir, {
    ...next,
    state: "stopped",
    database: { name: "prairielearn_unknown_drop", ephemeral: true },
  });
  await harness.supervisor.startInstance({ instanceId: "instance-1" });
  const status = await harness.supervisor.status();
  assert.deepEqual(state.instances[0]?.history, []);
  assert.equal(status.instances[0]?.unresolvedDatabases?.length, 2);
  assert.match(
    formatDatabaseDetails(status.instances[0]!),
    /prairielearn_failed_drop.*drop failed.*previous run old-run/,
  );
  assert.match(
    formatDatabaseDetails(status.instances[0]!),
    /prairielearn_unknown_drop.*cleanup unknown.*previous run next-run/,
  );
  assert.deepEqual(
    harness.saved.at(-1)?.instances[0]?.unresolvedDatabases,
    status.instances[0]?.unresolvedDatabases,
  );
});

test("bulk drop cleans up only confirmed leftover ephemeral databases", async () => {
  const run = runRecord(
    "one",
    "current",
    "running",
    "2026-01-01T00:00:10.000Z",
  );
  run.config = {
    mode: "git",
    path: "/pl",
    branch: null,
    port: 3000,
    isolated_database: "ephemeral",
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    quiet: true,
  };
  run.database = { name: "prairielearn_current", ephemeral: true };
  const profile = { ...instanceRecord("one", run), config: run.config };
  profile.unresolvedDatabases = [
    {
      runId: "old",
      database: {
        name: "prairielearn_old",
        ephemeral: true,
        cleanupStatus: "drop_failed",
      },
    },
    {
      runId: "other",
      database: { name: "prairielearn_other", ephemeral: true },
    },
  ];
  const shared = {
    ...profile,
    id: "shared",
    currentRun: null,
    unresolvedDatabases: [],
    config: { ...run.config, isolated_database: "off" as const },
  };
  const persistent = runRecord("persistent", "saved", "stopped", run.updatedAt);
  persistent.config = {
    ...run.config,
    port: 3001,
    isolated_database: "persistent",
  };
  persistent.database = { name: "prairielearn_saved", ephemeral: false };
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: [profile, shared, instanceRecord("persistent", persistent)],
  };
  const calls: Array<{ runDir: string; name: string }> = [];
  let failOther = true;
  const harness = await createHarness(state, [], {
    host: {
      async dropDatabase(runDir, name) {
        calls.push({ runDir, name });
        if (name === "prairielearn_other" && failOther)
          throw new Error("connection failed");
      },
    },
  });
  const before = await harness.supervisor.status();
  const activeTarget = {
    instanceId: "one",
    runId: run.runId,
    name: run.database.name,
  };
  const persistentTarget = {
    instanceId: "persistent",
    runId: persistent.runId,
    name: persistent.database.name,
  };
  const oldTarget = {
    instanceId: "one",
    runId: "old",
    name: "prairielearn_old",
  };
  const otherTarget = {
    instanceId: "one",
    runId: "other",
    name: "prairielearn_other",
  };
  const activeEntries = linkedDatabaseEntries(before.instances[0]!);
  const [persistentEntry] = linkedDatabaseEntries(before.instances[2]!);
  assert.deepEqual(activeEntries[0]?.target, activeTarget);
  assert.deepEqual(
    activeEntries.map(({ dropTarget }) => dropTarget),
    [undefined, oldTarget, otherTarget],
  );
  assert.equal(
    linkedDatabaseEntries(before.instances[1]!)[0]?.dropTarget,
    undefined,
  );
  assert.deepEqual(persistentEntry?.target, persistentTarget);
  assert.equal(persistentEntry?.dropTarget, undefined);

  assert.deepEqual(
    await harness.supervisor.dropDatabases({
      targets: [activeTarget, persistentTarget, oldTarget],
    }),
    {
      dropped: [oldTarget.name],
      failed: [activeTarget, persistentTarget].map(({ name }) => ({
        name,
        message: "This database is no longer eligible for cleanup.",
      })),
    },
  );
  assert.deepEqual(calls, [{ runDir: "/runs/old", name: oldTarget.name }]);

  run.state = "stopped";
  harness.workerStates.set(run.runDir, structuredClone(run));
  assert.deepEqual(
    await harness.supervisor.dropDatabases({
      targets: [
        { ...activeTarget, name: "postgres" },
        activeTarget,
        otherTarget,
      ],
    }),
    {
      dropped: [activeTarget.name],
      failed: [
        {
          name: "postgres",
          message: "This database is no longer eligible for cleanup.",
        },
        { name: otherTarget.name, message: "connection failed" },
      ],
    },
  );
  assert.deepEqual(calls, [
    { runDir: "/runs/old", name: oldTarget.name },
    { runDir: run.runDir, name: activeTarget.name },
    { runDir: "/runs/other", name: otherTarget.name },
  ]);
  const after = await harness.supervisor.status();
  assert.equal(after.instances[0]?.run?.database?.cleanupStatus, "dropped");
  assert.equal(
    harness.saved.at(-1)?.instances[0]?.currentRun?.database?.cleanupStatus,
    "dropped",
  );
  assert.deepEqual(
    after.instances[0]?.unresolvedDatabases?.map(({ runId }) => runId),
    ["other"],
  );
  failOther = false;
  assert.deepEqual(
    await harness.supervisor.dropDatabases({ targets: [otherTarget] }),
    {
      dropped: [otherTarget.name],
      failed: [],
    },
  );
  assert.equal(
    (await harness.supervisor.status()).instances[0]?.unresolvedDatabases,
    undefined,
  );
});

function instanceRecord(id: string, currentRun: RunRecord): InstanceRecord {
  return {
    id,
    name: "alpha",
    config: dockerConfig(3000),
    currentRun,
    history: [],
  };
}

function runRecord(
  instanceId: string,
  runId: string,
  state: RunRecord["state"],
  updatedAt: string,
): RunRecord {
  return {
    instanceId,
    runId,
    runDir: `/runs/${runId}`,
    workerSocket: `/sockets/${runId}`,
    config: dockerConfig(3000),
    state,
    pid: 10,
    childPid: 11,
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
  };
}
