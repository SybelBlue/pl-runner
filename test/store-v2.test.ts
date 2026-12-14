import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runtimePaths } from "../src/system/paths.ts";
import { loadSupervisorState, pruneRunHistory } from "../src/backend/store.ts";
import type { SupervisorState } from "../src/core/types.ts";

test("imports legacy YAML once and leaves it untouched", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-store-test-"));
  const legacy = path.join(directory, "last-config.yaml");
  const stateDir = path.join(directory, "state");
  const contents = [
    "mode: git",
    "path: /PrairieLearn",
    "branch: null",
    "force_rebuild: false",
    "local_only: true",
    "no_watch_upstream: true",
    "internet_available: false",
    "quiet: false",
    "",
  ].join("\n");
  await fs.writeFile(legacy, contents);
  try {
    const env = {
      ...process.env,
      PRAIRIELEARN_STATE_DIR: stateDir,
      PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
      PRAIRIELEARN_PREVIOUS_CONFIG_FILE: legacy,
    };
    const first = await loadSupervisorState(env);
    assert.equal(first.schemaVersion, 4);
    assert.equal(first.instances.length, 1);
    assert.equal(first.instances[0]?.name, "default");
    assert.deepEqual(first.instances[0]?.config, {
      mode: "git",
      path: "/PrairieLearn",
      branch: null,
      port: 3000,
      isolated_database: "off",
      force_rebuild: false,
      local_only: true,
      no_watch_upstream: true,
      quiet: false,
    });
    assert.equal(await fs.readFile(legacy, "utf8"), contents);
    await fs.writeFile(legacy, "mode: docker\n");
    const second = await loadSupervisorState(env);
    assert.deepEqual(second.instances, first.instances);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("migrates v2 Docker mappings into named v3 profiles", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-store-v2-test-"),
  );
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
    PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(directory, "missing.yaml"),
  };
  try {
    await fs.mkdir(env.PRAIRIELEARN_STATE_DIR, { recursive: true });
    await fs.writeFile(
      runtimePaths(env).previousStateFile,
      JSON.stringify({
        schemaVersion: 2,
        savedConfig: {
          mode: "docker",
          course_path: "/course",
          image: "latest",
          port: "3010:3000",
          tmp_dir: "/tmp",
          local_only: true,
          quiet: false,
        },
        currentRun: null,
        history: [],
        migratedLegacyConfig: true,
      }),
    );
    const state = await loadSupervisorState(env);
    assert.equal(state.instances[0]?.config.port, 3010);
    assert.equal(state.instances[0]?.name, "default");
    assert.equal(state.schemaVersion, 4);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("preserves a v2 current run and gives a distinct saved config a free port", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-store-current-v2-test-"),
  );
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
    PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(directory, "missing.yaml"),
  };
  try {
    await fs.mkdir(env.PRAIRIELEARN_STATE_DIR, { recursive: true });
    await fs.writeFile(
      runtimePaths(env).previousStateFile,
      JSON.stringify({
        schemaVersion: 2,
        savedConfig: {
          mode: "docker",
          course_path: "/course",
          image: "us-prod-live",
          port: "3000:3000",
          tmp_dir: "/tmp",
          local_only: true,
          quiet: false,
        },
        currentRun: {
          runId: "run-current",
          runDir: "/state/run-current",
          workerSocket: "/tmp/worker.sock",
          config: {
            mode: "git",
            path: "/PrairieLearn",
            branch: null,
            isolated_database: true,
            force_rebuild: false,
            local_only: true,
            no_watch_upstream: true,
            quiet: false,
          },
          state: "running",
          pid: 12,
          childPid: 34,
          startedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          exitCode: null,
          errorCode: null,
          errorMessage: null,
        },
        history: ["old-run"],
        migratedLegacyConfig: true,
      }),
    );
    const state = await loadSupervisorState(env);
    assert.equal(state.instances.length, 2);
    assert.equal(
      state.instances[0]?.currentRun?.instanceId,
      state.instances[0]?.id,
    );
    assert.equal(state.instances[0]?.config.port, 3000);
    assert.equal(
      state.instances[0]?.config.mode === "git" &&
        state.instances[0].config.isolated_database,
      "persistent",
    );
    assert.equal(state.instances[1]?.config.port, 3001);
    assert.deepEqual(state.instances[0]?.history, ["old-run"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("normalizes v3 profile and run isolation without losing database metadata", async (t) => {
  const warnings = t.mock.method(console, "warn", () => undefined);
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-store-isolation-test-"),
  );
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
  };
  const config = {
    mode: "git",
    path: "/pl",
    branch: null,
    port: 3000,
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    quiet: false,
  };
  const database = {
    name: "prairielearn_pl_runner_ephemeral_test",
    ephemeral: true,
  };
  try {
    await fs.mkdir(env.PRAIRIELEARN_STATE_DIR);
    await fs.writeFile(
      runtimePaths(env).stateFile,
      JSON.stringify({
        schemaVersion: 3,
        migratedLegacyConfig: true,
        instances: [true, false, undefined, "ephemeral", "shared", 1].map(
          (value, index) => ({
            id: `instance-${index}`,
            name: `profile-${index}`,
            config: { ...config, isolated_database: value },
            history: [],
            ...(index === 0
              ? {
                  unresolvedDatabases: [
                    {
                      runId: "failed-drop",
                      database: {
                        name: "prairielearn_failed_drop",
                        ephemeral: true,
                        cleanupStatus: "drop_failed",
                      },
                    },
                    {
                      runId: "unknown-drop",
                      database: {
                        name: "prairielearn_unknown_drop",
                        ephemeral: true,
                      },
                    },
                    {
                      runId: "done",
                      database: {
                        name: "prairielearn_done",
                        ephemeral: true,
                        cleanupStatus: "dropped",
                      },
                    },
                    null,
                  ],
                }
              : {}),
            currentRun: {
              runId: `run-${index}`,
              state: "stopped",
              config: { ...config, isolated_database: value },
              database,
            },
          }),
        ),
      }),
    );
    const state = await loadSupervisorState(env);
    assert.deepEqual(
      state.instances.map(
        (instance) =>
          instance.config.mode === "git" && instance.config.isolated_database,
      ),
      ["persistent", "off", "off", "ephemeral", "off", "off"],
    );
    assert.deepEqual(
      state.instances.map(
        (instance) =>
          instance.currentRun?.config.mode === "git" &&
          instance.currentRun.config.isolated_database,
      ),
      ["persistent", "off", "off", "ephemeral", "off", "off"],
    );
    assert.deepEqual(state.instances[3]?.currentRun?.database, database);
    assert.deepEqual(
      state.instances[0]?.unresolvedDatabases?.map((item) => item.runId),
      ["failed-drop", "unknown-drop"],
    );
    const saved = JSON.parse(
      await fs.readFile(runtimePaths(env).stateFile, "utf8"),
    ) as SupervisorState;
    assert.equal(saved.schemaVersion, 4);
    assert.deepEqual(saved.instances, state.instances);
    assert.deepEqual(
      (await loadSupervisorState(env)).instances,
      state.instances,
    );
    assert.equal(warnings.mock.calls.length, 4);
    assert.match(
      String(warnings.mock.calls[0]?.arguments[0]),
      /invalid saved isolated_database.*using main/,
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("unknown v2 isolation values do not prevent saved or running profiles from loading", async (t) => {
  const warnings = t.mock.method(console, "warn", () => undefined);
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-store-unknown-test-"),
  );
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
  };
  const config = {
    mode: "git",
    path: "/saved",
    branch: null,
    port: 3000,
    isolated_database: "shared",
  };
  try {
    await fs.mkdir(env.PRAIRIELEARN_STATE_DIR);
    await fs.writeFile(
      runtimePaths(env).previousStateFile,
      JSON.stringify({
        schemaVersion: 2,
        savedConfig: config,
        currentRun: {
          runId: "current",
          state: "running",
          config: { ...config, path: "/current", isolated_database: 1 },
        },
      }),
    );
    const state = await loadSupervisorState(env);
    assert.equal(state.instances.length, 2);
    for (const instance of state.instances) {
      assert.equal(
        instance.config.mode === "git" && instance.config.isolated_database,
        "off",
      );
    }
    assert.equal(state.instances[0]?.currentRun?.state, "running");
    assert.equal(warnings.mock.calls.length, 2);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("retains five completed runs per profile without pruning another profile", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-store-retention-test-"),
  );
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
  };
  const histories = [
    ["a-1", "a-2", "a-3", "a-4", "a-5", "a-6"],
    ["b-1", "b-2"],
  ];
  const state: SupervisorState = {
    schemaVersion: 4,
    migratedLegacyConfig: true,
    instances: histories.map((history, index) => ({
      id: `instance-${index}`,
      name: `instance-${index}`,
      config: {
        mode: "docker",
        course_path: "/course",
        image: "us-prod-live",
        port: 3000 + index,
        tmp_dir: "/tmp",
        local_only: true,
        quiet: false,
      },
      currentRun: null,
      history,
    })),
  };
  try {
    const runsDir = runtimePaths(env).runsDir;
    await fs.mkdir(runsDir, { recursive: true });
    await Promise.all(
      histories.flat().map((runId) => fs.mkdir(path.join(runsDir, runId))),
    );
    const unresolved = path.join(runsDir, "b-old");
    await fs.mkdir(unresolved);
    await fs.writeFile(path.join(unresolved, "prairielearn-config.json"), "{}");
    await fs.writeFile(path.join(unresolved, "events.jsonl"), "");
    state.instances[1]!.unresolvedDatabases = [
      {
        runId: "b-old",
        database: { name: "prairielearn_b_old", ephemeral: true },
      },
    ];
    await pruneRunHistory(state, env, 5);
    assert.deepEqual(state.instances[0]?.history, [
      "a-2",
      "a-3",
      "a-4",
      "a-5",
      "a-6",
    ]);
    assert.deepEqual(state.instances[1]?.history, ["b-1", "b-2"]);
    assert.deepEqual((await fs.readdir(runsDir)).sort(), [
      "a-2",
      "a-3",
      "a-4",
      "a-5",
      "a-6",
      "b-1",
      "b-2",
      "b-old",
    ]);
    assert.deepEqual(await fs.readdir(unresolved), [
      "prairielearn-config.json",
    ]);
    state.instances[1]!.unresolvedDatabases = [];
    await pruneRunHistory(state, env, 5);
    await assert.rejects(fs.access(unresolved), { code: "ENOENT" });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("damaged run configurations are discarded without losing their profiles or healthy runs", async (t) => {
  const warnings = t.mock.method(console, "warn", () => undefined);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-broken-run-"));
  const env = {
    ...process.env,
    PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
    PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
  };
  const config = {
    mode: "git",
    path: "/pl",
    branch: null,
    port: 3000,
    isolated_database: "persistent",
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    quiet: true,
  };
  const configurations = [
    undefined,
    null,
    1,
    [],
    { mode: "git", path: "" },
    { mode: "unknown" },
    config,
  ];
  try {
    await fs.mkdir(env.PRAIRIELEARN_STATE_DIR);
    await fs.writeFile(
      runtimePaths(env).stateFile,
      JSON.stringify({
        schemaVersion: 4,
        migratedLegacyConfig: true,
        instances: configurations.map((value, index) => ({
          id: `profile-${index}`,
          name: `profile-${index}`,
          config,
          history: ["older-run"],
          currentRun: {
            runId: `run-${index}`,
            state: "stopped",
            config: value,
            database: { name: "prairielearn_test", ephemeral: false },
          },
        })),
      }),
    );
    const state = await loadSupervisorState(env);
    assert.equal(state.instances.length, configurations.length);
    for (const instance of state.instances.slice(0, -1)) {
      assert.equal(instance.currentRun, null);
      assert.deepEqual(instance.config, config);
      assert.deepEqual(instance.history, ["older-run"]);
    }
    assert.equal(state.instances.at(-1)?.currentRun?.runId, "run-6");
    assert.deepEqual(state.instances.at(-1)?.currentRun?.database, {
      name: "prairielearn_test",
      ephemeral: false,
    });
    assert.equal(warnings.mock.calls.length, configurations.length - 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
