import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runBackend } from "../src/backend/backend.ts";
import { runtimePaths } from "../src/system/paths.ts";
import { loadWorkerState } from "../src/backend/store.ts";
import {
  PROTOCOL_VERSION,
  type HostInspection,
  type ProtocolResponse,
} from "../src/core/protocol.ts";
import type {
  InstanceStatus,
  RunEvent,
  RunRecord,
  SupervisorStatus,
} from "../src/core/types.ts";

const execFile = promisify(execFileCallback);

test(
  "supervisor manages and recovers multiple workers independently",
  { timeout: 40_000 },
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "pl-backend-test-"),
    );
    const bin = path.join(directory, "bin");
    const course = path.join(directory, "course");
    const jobs = path.join(directory, "jobs");
    await Promise.all([fs.mkdir(bin), fs.mkdir(course), fs.mkdir(jobs)]);
    const docker = path.join(bin, "docker");
    await fs.writeFile(
      docker,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "Docker fake"; exit 0; fi
if [ "$1" = "info" ]; then exit 0; fi
if [ "$1" = "image" ]; then exit 0; fi
if [ "$1" = "run" ]; then
  trap 'exit 0' INT TERM
  echo "fake stdout $*"
  echo "fake stderr" >&2
  while true; do sleep 1; done
fi
exit 0
`,
    );
    await fs.chmod(docker, 0o755);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
      PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
      PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(
        directory,
        "missing-legacy.yaml",
      ),
    };
    const paths = runtimePaths(env);
    const socketPath = paths.backendSocket;
    const [firstPort, secondPort] = await availablePorts(2);

    let firstBackend: Promise<void> | null = null;
    let secondBackend: Promise<void> | null = null;
    let alpha: InstanceStatus | null = null;
    let beta: InstanceStatus | null = null;
    let blockedServer: net.Server | null = null;
    try {
      firstBackend = runBackend(env);
      await waitForSocket(socketPath);
      assert.equal(await waitForPidFile(paths.backendPid), process.pid);
      await assert.rejects(
        request(socketPath, "unknown.operation"),
        /NOT_FOUND/,
      );
      alpha = await request<InstanceStatus>(socketPath, "instance.create", {
        name: "alpha",
        config: dockerConfig(course, jobs, firstPort),
      });
      beta = await request<InstanceStatus>(socketPath, "instance.create", {
        name: "beta",
        config: dockerConfig(course, jobs, secondPort),
      });
      await assert.rejects(
        request(socketPath, "instance.create", {
          name: "duplicate-port",
          config: dockerConfig(course, jobs, firstPort),
        }),
        /PORT_CONFLICT/,
      );
      await assert.rejects(
        request(socketPath, "instance.create", {
          name: "ALPHA",
          config: dockerConfig(course, jobs, await availablePort()),
        }),
        /INSTANCE_NAME_CONFLICT/,
      );

      const portServer = net.createServer();
      blockedServer = portServer;
      await new Promise<void>((resolve, reject) => {
        portServer.once("error", reject);
        portServer.listen(0, "0.0.0.0", () => resolve());
      });
      const blockedPort = (portServer.address() as net.AddressInfo).port;
      const blocked = await request<InstanceStatus>(
        socketPath,
        "instance.create",
        {
          name: "blocked",
          config: dockerConfig(course, jobs, blockedPort),
        },
      );
      await assert.rejects(
        request(socketPath, "instance.start", { instanceId: blocked.id }),
        /PORT_IN_USE/,
      );
      await new Promise<void>((resolve) => portServer.close(() => resolve()));
      blockedServer = null;
      await request(socketPath, "instance.delete", { instanceId: blocked.id });

      const [alphaRun, betaRun] = await Promise.all([
        request<RunRecord>(socketPath, "instance.start", {
          instanceId: alpha.id,
        }),
        request<RunRecord>(socketPath, "instance.start", {
          instanceId: beta.id,
        }),
      ]);
      await Promise.all([
        waitForState(socketPath, alpha.id, alphaRun.runId, "running"),
        waitForState(socketPath, beta.id, betaRun.runId, "running"),
      ]);
      await assert.rejects(
        request(socketPath, "instance.delete", { instanceId: alpha.id }),
        /ACTIVE_INSTANCE_CONFLICT/,
      );
      await assert.rejects(
        request(socketPath, "instance.update", {
          instanceId: alpha.id,
          name: "alpha-renamed",
          config: alpha.config,
        }),
        /ACTIVE_INSTANCE_CONFLICT/,
      );

      await request(socketPath, "backend.shutdown");
      await firstBackend;
      firstBackend = null;
      await assert.rejects(fs.access(paths.backendPid));

      secondBackend = runBackend(env);
      await waitForSocket(socketPath);
      assert.equal(await waitForPidFile(paths.backendPid), process.pid);
      const recovered = await request<SupervisorStatus>(
        socketPath,
        "status.get",
      );
      assert.equal(
        recovered.instances.find((item) => item.id === alpha?.id)?.run?.state,
        "running",
      );
      assert.equal(
        recovered.instances.find((item) => item.id === beta?.id)?.run?.state,
        "running",
      );

      const events = await request<RunEvent[]>(socketPath, "logs.tail", {
        instanceId: alpha.id,
        runId: alphaRun.runId,
        limit: 100,
        stream: "all",
      });
      assert.equal(
        events.some(
          (event) =>
            event.source === "stdout" && event.message.includes("fake stdout"),
        ),
        true,
      );
      assert.equal(
        events.some(
          (event) =>
            event.source === "stderr" && event.message === "fake stderr",
        ),
        true,
      );

      const restartedAlpha = await request<RunRecord>(
        socketPath,
        "instance.restart",
        { instanceId: alpha.id },
      );
      assert.notEqual(restartedAlpha.runId, alphaRun.runId);
      const afterRestart = await waitForState(
        socketPath,
        alpha.id,
        restartedAlpha.runId,
        "running",
      );
      assert.equal(
        afterRestart.instances.find((item) => item.id === beta?.id)?.run?.state,
        "running",
      );
      const retainedEvents = await request<RunEvent[]>(
        socketPath,
        "logs.tail",
        {
          instanceId: alpha.id,
          runId: alphaRun.runId,
          limit: 100,
          stream: "all",
        },
      );
      assert.equal(
        retainedEvents.some((event) => event.message.includes("fake stdout")),
        true,
      );

      await request(socketPath, "instance.stop", { instanceId: alpha.id });
      const stopped = await waitForState(
        socketPath,
        alpha.id,
        restartedAlpha.runId,
        "stopped",
      );
      assert.equal(
        stopped.instances.find((item) => item.id === beta?.id)?.run?.state,
        "running",
      );

      await request(socketPath, "instance.delete", { instanceId: alpha.id });
      const afterDelete = await request<SupervisorStatus>(
        socketPath,
        "status.get",
      );
      assert.equal(
        afterDelete.instances.some((item) => item.id === alpha?.id),
        false,
      );

      await request(socketPath, "instance.stop", { instanceId: beta.id });
      await waitForState(socketPath, beta.id, betaRun.runId, "stopped");
      assert.deepEqual(await fs.readdir(jobs), []);
      await request(socketPath, "backend.shutdown");
      await secondBackend;
      secondBackend = null;
      await assert.rejects(fs.access(paths.backendPid));
    } finally {
      if (blockedServer?.listening) {
        await new Promise<void>((resolve) =>
          blockedServer?.close(() => resolve()),
        );
      }
      if (firstBackend) {
        if (alpha)
          await request(socketPath, "instance.stop", {
            instanceId: alpha.id,
          }).catch(() => undefined);
        if (beta)
          await request(socketPath, "instance.stop", {
            instanceId: beta.id,
          }).catch(() => undefined);
        await request(socketPath, "backend.shutdown").catch(() => undefined);
        await firstBackend.catch(() => undefined);
      }
      if (secondBackend) {
        if (alpha)
          await request(socketPath, "instance.stop", {
            instanceId: alpha.id,
          }).catch(() => undefined);
        if (beta)
          await request(socketPath, "instance.stop", {
            instanceId: beta.id,
          }).catch(() => undefined);
        await request(socketPath, "backend.shutdown").catch(() => undefined);
        await secondBackend.catch(() => undefined);
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "ephemeral database metadata survives backend recovery and cleanup precedes restart",
  { timeout: 40_000 },
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "pl-backend-db-test-"),
    );
    const bin = path.join(directory, "bin");
    const project = path.join(directory, "project");
    const callsFile = path.join(directory, "db-calls");
    await Promise.all([fs.mkdir(bin), fs.mkdir(project)]);
    await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
    const source = path.join(project, "config.json");
    await fs.writeFile(source, "{}");
    const scripts = {
      git: `#!/bin/sh
if [ "$1" = "rev-parse" ]; then echo true; exit 0; fi
if [ "$1" = "remote" ]; then echo 'origin https://github.com/PrairieLearn/PrairieLearn.git'; exit 0; fi
exit 0
`,
      pnpm: "#!/bin/sh\nexit 0\n",
      psql: '#!/bin/sh\ncase "$*" in *server_version_num*) echo 160000 ;; esac\n',
      uv: "#!/bin/sh\nexit 0\n",
      "redis-cli": `#!/bin/sh
case "$1" in
  INFO) echo rdb_last_bgsave_status:ok ;;
  SET) echo OK ;;
  DEL) echo 1 ;;
esac
`,
      make: `#!/bin/sh
if [ "$3" = "dev" ]; then
  trap 'exit 0' INT TERM
  echo server-ready
  while true; do sleep 1; done
fi
exit 0
`,
      createdb: '#!/bin/sh\nprintf "create %s\\n" "$3" >> "$DB_CALLS"\n',
      dropdb:
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "dropdb (PostgreSQL) 16.0"; exit 0; fi\nprintf "drop %s\\n" "$5" >> "$DB_CALLS"\n',
    };
    for (const [name, script] of Object.entries(scripts)) {
      await fs.writeFile(path.join(bin, name), script, { mode: 0o755 });
    }
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      DB_CALLS: callsFile,
      PL_CONFIG_PATH: source,
      PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
      PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
      PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(directory, "missing.yaml"),
    };
    const socketPath = runtimePaths(env).backendSocket;
    let backend: Promise<void> | null = null;
    let instance: InstanceStatus | null = null;
    try {
      backend = runBackend(env);
      await waitForSocket(socketPath);
      instance = await request<InstanceStatus>(socketPath, "instance.create", {
        name: "scratch",
        config: {
          mode: "git",
          path: project,
          branch: null,
          port: await availablePort(),
          isolated_database: "ephemeral",
          force_rebuild: false,
          local_only: true,
          no_watch_upstream: true,
          quiet: true,
        },
      });
      const first = await request<RunRecord>(socketPath, "instance.start", {
        instanceId: instance.id,
      });
      const running = await waitForState(
        socketPath,
        instance.id,
        first.runId,
        "running",
      );
      const database = running.instances[0]!.run!.database;
      assert.ok(database?.ephemeral);
      assert.match(database.name, /^prairielearn_/);
      const worker = await loadWorkerState(first.runDir);
      assert.deepEqual(worker?.database, database);

      await request(socketPath, "backend.shutdown");
      await backend;
      backend = null;
      assert.equal(
        await fs.readFile(callsFile, "utf8"),
        `create ${database.name}\n`,
      );
      backend = runBackend(env);
      await waitForSocket(socketPath);
      const recovered = await request<SupervisorStatus>(
        socketPath,
        "backend.status",
      );
      assert.deepEqual(recovered.instances[0]?.run?.database, database);
      assert.equal(recovered.instances[0]?.run?.state, "running");

      const second = await request<RunRecord>(socketPath, "instance.restart", {
        instanceId: instance.id,
      });
      const restarted = await waitForState(
        socketPath,
        instance.id,
        second.runId,
        "running",
      );
      const nextDatabase = restarted.instances[0]!.run!.database;
      assert.ok(nextDatabase?.ephemeral);
      assert.notEqual(nextDatabase.name, database.name);
      assert.equal(
        await fs.readFile(callsFile, "utf8"),
        `create ${database.name}\ndrop ${database.name}\ncreate ${nextDatabase.name}\n`,
      );
      await request(socketPath, "instance.stop", { instanceId: instance.id });
      const stopped = await waitForState(
        socketPath,
        instance.id,
        second.runId,
        "stopped",
      );
      assert.deepEqual(stopped.instances[0]?.run?.database, {
        ...nextDatabase,
        cleanupStatus: "dropped",
      });
      assert.equal(
        await fs.readFile(callsFile, "utf8"),
        `create ${database.name}\ndrop ${database.name}\ncreate ${nextDatabase.name}\ndrop ${nextDatabase.name}\n`,
      );
    } finally {
      if (backend) {
        if (instance) {
          const current = await request<RunRecord | null>(
            socketPath,
            "instance.stop",
            { instanceId: instance.id },
          ).catch(() => null);
          if (current)
            await waitForState(
              socketPath,
              instance.id,
              current.runId,
              "stopped",
            ).catch(() => undefined);
        }
        await request(socketPath, "backend.shutdown").catch(() => undefined);
        await backend.catch(() => undefined);
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "clears the shared Turbo cache through a linked checkout after its runs stop",
  { timeout: 40_000 },
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "pl-cache-test-"),
    );
    const project = path.join(directory, "project");
    const linked = path.join(directory, "linked checkout");
    const bin = path.join(directory, "bin");
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      TURBO_CACHE_DIR: undefined,
      PRAIRIELEARN_RUNTIME_DIR: path.join(directory, "runtime"),
      PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
      PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(directory, "missing.yaml"),
    };
    const paths = runtimePaths(env);
    const socket = paths.backendSocket;
    let backend: Promise<void> | undefined;
    let running: InstanceStatus | undefined;
    try {
      await Promise.all([fs.mkdir(project), fs.mkdir(bin)]);
      const git = (args: string[]) => execFile("git", args, { cwd: project });
      await git(["init", "-b", "main"]);
      await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
      await git(["add", "Makefile"]);
      await git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      await git(["worktree", "add", "-b", "feature", linked]);

      const scripts = {
        pnpm: "#!/bin/sh\nexit 0\n",
        uv: "#!/bin/sh\nexit 0\n",
        "redis-cli":
          '#!/bin/sh\ncase "$1" in INFO) echo rdb_last_bgsave_status:ok ;; SET) echo OK ;; DEL) echo 1 ;; esac\n',
        make: '#!/bin/sh\nif [ "$3" = "dev" ]; then\n  trap "exit 0" INT TERM\n  while true; do sleep 1; done\nfi\nexit 0\n',
      };
      await Promise.all(
        Object.entries(scripts).map(([name, script]) =>
          fs.writeFile(path.join(bin, name), script, { mode: 0o755 }),
        ),
      );
      const cache = path.join(await fs.realpath(project), ".turbo", "cache");
      const cachedArtifact = path.join(cache, "artifact");
      const retainedFile = path.join(cache, "..", "config.json");
      await fs.mkdir(cache, { recursive: true });
      await fs.writeFile(cachedArtifact, "cached build");
      await fs.writeFile(retainedFile, "{}");

      backend = runBackend(env);
      await waitForSocket(socket);
      const [firstPort, secondPort, otherPort, missingPort] =
        await availablePorts(4);
      const config = {
        mode: "git",
        path: project,
        branch: "main",
        local_only: true,
        no_watch_upstream: true,
        force_rebuild: false,
        quiet: true,
      };
      running = await request<InstanceStatus>(socket, "instance.create", {
        name: "running",
        config: { ...config, port: firstPort },
      });
      const target = await request<InstanceStatus>(socket, "instance.create", {
        name: "linked",
        config: { ...config, path: linked, branch: null, port: secondPort },
      });
      const run = await request<RunRecord>(socket, "instance.start", {
        instanceId: running.id,
      });
      await waitForState(socket, running.id, run.runId, "running");
      assert.equal((await fs.readdir(paths.worktreesDir)).length, 1);
      await assert.rejects(
        request(socket, "backend.clearCache", { instanceId: target.id }),
        /ACTIVE_INSTANCE_CONFLICT.*running/,
      );
      assert.equal(await fs.readFile(cachedArtifact, "utf8"), "cached build");

      await request(socket, "instance.stop", { instanceId: running.id });
      await waitForState(socket, running.id, run.runId, "stopped");
      assert.deepEqual(await fs.readdir(paths.worktreesDir), []);
      await assert.rejects(
        request(socket, "backend.clearCache", {
          instanceId: target.id,
          expectedPath: path.join(linked, ".turbo", "cache"),
        }),
        /The linked build cache changed/,
      );
      assert.equal(await fs.readFile(cachedArtifact, "utf8"), "cached build");

      const { stdout } = await execFile(
        process.execPath,
        [
          path.resolve("dist/entrypoints/index.js"),
          "backend",
          "clear-cache",
          "--instance",
          "linked",
          "--json",
        ],
        { env },
      );
      assert.deepEqual(JSON.parse(stdout), { cleared: true, path: cache });
      await assert.rejects(fs.access(cache), { code: "ENOENT" });
      assert.equal(await fs.readFile(retainedFile, "utf8"), "{}");
      assert.deepEqual(await request(socket, "backend.clearCache"), {
        cleared: true,
        path: cache,
      });

      const other = path.join(directory, "other project");
      await execFile("git", ["init", "-b", "main", other]);
      const otherProfile = await request<InstanceStatus>(
        socket,
        "instance.create",
        {
          name: "other",
          config: { ...config, path: other, port: otherPort },
        },
      );
      const missing = await request<InstanceStatus>(socket, "instance.create", {
        name: "missing",
        config: {
          ...config,
          path: path.join(directory, "missing"),
          port: missingPort,
        },
      });
      const info = await request<HostInspection>(socket, "host.inspect", {
        mode: "git",
        includeBuildCaches: true,
      });
      assert.deepEqual(info.buildCaches, [
        {
          path: cache,
          profiles: [
            { id: running.id, name: "running" },
            { id: target.id, name: "linked" },
          ],
        },
        {
          path: path.join(await fs.realpath(other), ".turbo", "cache"),
          profiles: [{ id: otherProfile.id, name: "other" }],
        },
        { path: null, profiles: [{ id: missing.id, name: "missing" }] },
      ]);
    } finally {
      if (backend) {
        if (running) {
          const record = await request<RunRecord | null>(
            socket,
            "instance.stop",
            { instanceId: running.id },
          ).catch(() => null);
          if (record)
            await waitForState(
              socket,
              running.id,
              record.runId,
              "stopped",
            ).catch(() => undefined);
        }
        await request(socket, "backend.shutdown").catch(() => undefined);
        await backend;
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

function dockerConfig(course: string, jobs: string, port: number) {
  return {
    mode: "docker",
    course_path: course,
    image: "us-prod-live",
    port,
    tmp_dir: jobs,
    local_only: true,
    quiet: true,
  };
}

async function waitForPidFile(pidFile: string): Promise<number> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      return Number((await fs.readFile(pidFile, "utf8")).trim());
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("backend PID file did not become ready");
}

async function request<T = unknown>(
  socketPath: string,
  type: string,
  payload: unknown = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const id = randomUUID();
    let buffer = "";
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(
        `${JSON.stringify({ protocol: PROTOCOL_VERSION, id, type, payload })}\n`,
      );
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const response = JSON.parse(
        buffer.slice(0, newline),
      ) as ProtocolResponse<T>;
      socket.end();
      if (response.ok) resolve(response.result);
      else
        reject(new Error(`${response.error.code}: ${response.error.message}`));
    });
  });
}

async function waitForSocket(socketPath: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await request(socketPath, "hello");
      return;
    } catch {
      await delay(50);
    }
  }
  throw new Error("backend socket did not become ready");
}

async function waitForState(
  socketPath: string,
  instanceId: string,
  runId: string,
  expected: "running" | "stopped",
): Promise<SupervisorStatus> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const status = await request<SupervisorStatus>(socketPath, "status.get");
    const run = status.instances.find((item) => item.id === instanceId)?.run;
    if (run?.runId === runId && run.state === expected) return status;
    if (run?.state === "failed")
      throw new Error(run.errorMessage ?? "worker failed");
    await delay(100);
  }
  throw new Error(`run did not reach ${expected}`);
}

async function availablePorts(count: number): Promise<number[]> {
  const servers: net.Server[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      servers.push(server);
    }
    return servers.map((server) => (server.address() as net.AddressInfo).port);
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  }
}

async function availablePort(): Promise<number> {
  return (await availablePorts(1))[0]!;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
