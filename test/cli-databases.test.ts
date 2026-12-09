import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../src/cli/cli.ts";
import { PROTOCOL_VERSION } from "../src/core/protocol.ts";
import type {
  GitLaunchConfig,
  RunRecord,
  SupervisorStatus,
} from "../src/core/types.ts";
import { runtimePaths } from "../src/system/paths.ts";

test("backend databases prints lifetimes, filters JSON, and leaves a stopped backend stopped", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-cli-databases-test-"),
  );
  const previousRuntime = process.env.PRAIRIELEARN_RUNTIME_DIR;
  process.env.PRAIRIELEARN_RUNTIME_DIR = directory;
  const config: GitLaunchConfig = {
    mode: "git",
    path: "/pl",
    branch: null,
    port: 3000,
    isolated_database: "ephemeral",
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    quiet: false,
  };
  const run: RunRecord = {
    config,
    instanceId: "scratch",
    runId: "run-a",
    runDir: "/state/run-a",
    workerSocket: "/tmp/worker.sock",
    state: "stopped",
    pid: 10,
    childPid: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    database: {
      name: "prairielearn_scratch_run_a",
      ephemeral: true,
      cleanupStatus: "dropped",
    },
  };
  const persistent = { ...config, isolated_database: "persistent" as const };
  const status: SupervisorStatus = {
    backend: {
      running: true,
      pid: 100,
      protocolVersion: PROTOCOL_VERSION,
      packageVersion: "test",
    },
    instances: [
      {
        id: "scratch",
        name: "Scratch",
        config: persistent,
        run,
        unresolvedDatabases: [
          {
            runId: "previous-run",
            database: {
              name: "prairielearn_failed_drop",
              ephemeral: true,
              cleanupStatus: "drop_failed",
            },
          },
        ],
      },
      {
        id: "main",
        name: "Main",
        config: persistent,
        run: {
          ...run,
          state: "running",
          config: persistent,
          database: { name: "prairielearn_main", ephemeral: false },
        },
      },
      {
        id: "legacy",
        name: "Legacy",
        config: persistent,
        run: {
          ...run,
          state: "running",
          config: persistent,
          database: undefined,
        },
      },
      {
        id: "shared",
        name: "Shared",
        config: { ...config, isolated_database: "off" },
        run: null,
      },
    ],
  };
  const requests: string[] = [];
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline)) as {
        id: string;
        type: string;
      };
      requests.push(request.type);
      assert.ok(request.type === "hello" || request.type === "backend.status");
      socket.end(
        `${JSON.stringify({ protocol: PROTOCOL_VERSION, id: request.id, ok: true, result: request.type === "hello" ? status.backend : status })}\n`,
      );
    });
  });
  const originalLog = console.log;
  const originalError = console.error;
  const output: string[] = [];
  const errors: string[] = [];
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(runtimePaths().backendSocket, resolve);
    });
    assert.equal(await main(["backend", "databases"]), 0);
    assert.match(
      output.join("\n"),
      /Scratch: prairielearn_scratch_run_a \(ephemeral; dropped; last run, stopped\)/,
    );
    assert.match(
      output.join("\n"),
      /Main: prairielearn_main \(persistent; running\)/,
    );
    assert.match(output.join("\n"), /Legacy: unavailable/);
    assert.match(output.join("\n"), /Shared: main \(shared; stopped\)/);
    assert.match(
      output.join("\n"),
      /prairielearn_failed_drop.*drop failed.*previous run previous-run/,
    );
    output.length = 0;
    assert.equal(
      await main(["backend", "databases", "--instance", "scratch", "--json"]),
      0,
    );
    assert.deepEqual(JSON.parse(output.join("\n")), {
      ...status,
      instances: [status.instances[0]],
    });
    assert.equal(
      await main(["backend", "databases", "--instance", "missing"]),
      1,
    );
    assert.match(errors.join("\n"), /INSTANCE_NOT_FOUND/);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    output.length = 0;
    assert.equal(await main(["backend", "databases", "--json"]), 0);
    assert.deepEqual(JSON.parse(output.join("\n")), { running: false });
    assert.deepEqual(await fs.readdir(directory), []);
    assert.equal(
      requests.filter((type) => type === "backend.status").length,
      3,
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousRuntime === undefined)
      delete process.env.PRAIRIELEARN_RUNTIME_DIR;
    else process.env.PRAIRIELEARN_RUNTIME_DIR = previousRuntime;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
