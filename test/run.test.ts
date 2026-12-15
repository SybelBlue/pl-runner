import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import timers, { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { applyOfflineDefaults, launchRun } from "../src/worker/run.ts";
import type {
  DatabaseIsolation,
  GitConfig,
  Logger,
  RunDatabase,
} from "../src/core/types.ts";

const execFile = promisify(execFileCallback);

const logger: Logger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
};

const recordDevLaunch = `exec node -e '
  const fs = require("node:fs");
  const file = process.env.PL_CONFIG_PATH;
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const mode = fs.statSync(file).mode & 0o777;
  fs.appendFileSync(process.env.PL_RELOAD_LOG, JSON.stringify({
    worktree: process.argv[1], file, config, mode
  }) + "\\n");
  if (process.env.PL_TEST_RELOAD_FAILURES) {
    if (typeof config.authName !== "string") process.exit(42);
    if (config.authName === "Original User") process.on("SIGTERM", () => {});
  }
  setInterval(() => {}, 1000);
' "$2"`;

test("offline defaults disable network-dependent Git behavior", () => {
  const config: GitConfig = {
    mode: "git",
    path: "/pl",
    branch: null,
    port: 3000,
    isolated_database: "off",
    force_rebuild: true,
    local_only: false,
    no_watch_upstream: false,
    internet_available: false,
    quiet: true,
  };
  applyOfflineDefaults(config, logger);
  assert.equal(config.local_only, true);
  assert.equal(config.no_watch_upstream, true);
  assert.equal(config.force_rebuild, false);
});

test("git pull failure is typed and requires an explicit override", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-run-test-"));
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project");
  await Promise.all([fs.mkdir(bin), fs.mkdir(project)]);
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await fs.writeFile(
    path.join(bin, "git"),
    `#!/bin/sh
if [ "$1" = "rev-parse" ]; then echo true; exit 0; fi
if [ "$1" = "remote" ]; then echo 'origin https://github.com/PrairieLearn/PrairieLearn.git'; exit 0; fi
if [ "$1" = "pull" ]; then echo 'pull failed' >&2; exit 42; fi
exit 0
`,
  );
  await fs.writeFile(
    path.join(bin, "make"),
    "#!/bin/sh\necho server-ready\nexit 0\n",
  );
  await writeHealthyRedisCli(bin);
  await Promise.all([
    fs.chmod(path.join(bin, "git"), 0o755),
    fs.chmod(path.join(bin, "make"), 0o755),
  ]);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  const config: GitConfig = {
    mode: "git",
    path: project,
    branch: null,
    port: 3000,
    isolated_database: "off",
    force_rebuild: false,
    local_only: false,
    no_watch_upstream: true,
    internet_available: true,
    quiet: true,
  };
  try {
    let failure: string | null = null;
    assert.equal(
      await launchRun(config, logger, false, {
        onFailure: (code) => {
          failure = code;
        },
      }),
      42,
    );
    assert.equal(failure, "PULL_FAILED");
    assert.equal(
      await launchRun(config, logger, false, { allowPullFailure: true }),
      0,
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("managed Git runs refresh merged config and preserve the port override", async (t) => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-run-port-test-"),
  );
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project");
  const runDir = path.join(directory, "run");
  const fixtureHome = path.join(directory, "home");
  const globalConfigDir = path.join(fixtureHome, ".config", "prairielearn");
  const globalConfig = path.join(globalConfigDir, "config.json");
  const app = path.join(project, "apps", "prairielearn");
  const log = path.join(directory, "dev.jsonl");
  t.mock.method(os, "homedir", () => fixtureHome);
  await Promise.all([
    fs.mkdir(bin),
    fs.mkdir(app, { recursive: true }),
    fs.mkdir(runDir),
    fs.mkdir(globalConfigDir, { recursive: true }),
  ]);
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await fs.writeFile(
    path.join(project, "config.json"),
    JSON.stringify({ authName: "Checkout User" }),
  );
  await fs.writeFile(
    path.join(app, "config.json"),
    JSON.stringify({ authName: "App User" }),
  );
  await writeGitStub(bin);
  await fs.writeFile(
    path.join(bin, "make"),
    `#!/bin/sh
if [ "$3" = "dev" ]; then
  ${recordDevLaunch}
fi
`,
    { mode: 0o755 },
  );
  await writeHealthyRedisCli(bin);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  let stopped = false;
  let terminate: ((signal?: NodeJS.Signals) => void) | undefined;
  const warnings: string[] = [];
  const run = launchRun(
    { ...baseConfig(project), port: 3111 },
    { ...logger, warn: (message) => warnings.push(message) },
    false,
    {
      shouldStop: () => stopped,
      onProcess: (stop) => {
        terminate = stop;
      },
    },
    {
      instanceId: "instance-a",
      runId: "run-a",
      runDir,
      env: { ...process.env, PL_CONFIG_PATH: undefined, PL_RELOAD_LOG: log },
    },
  );
  try {
    const [first] = await waitForDevLaunches(log, 1);
    assert.deepEqual(first!.config, {
      authName: "App User",
      serverPort: "3111",
    });
    const initialStat = await fs.stat(first!.file);

    await fs.writeFile(
      globalConfig,
      JSON.stringify({ authName: "Global User", serverPort: "9999" }),
    );
    await delay(1_250);
    assert.equal((await readDevLaunches(log)).length, 1);
    assert.equal((await fs.stat(first!.file)).ino, initialStat.ino);

    await fs.writeFile(globalConfig, '{"contains-secret":');
    await waitFor(
      () => warnings.some((message) => message.includes("Invalid JSON")),
      "invalid config warning",
    );
    await delay(1_250);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0]!, /contains-secret/);
    assert.equal((await readDevLaunches(log)).length, 1);
    assert.equal((await fs.stat(first!.file)).ino, initialStat.ino);

    const temporary = path.join(globalConfigDir, "config.tmp");
    await fs.writeFile(
      temporary,
      JSON.stringify({
        authUid: "updated@example.test",
        authName: "Global User",
      }),
    );
    await fs.rename(temporary, globalConfig);
    const [, second] = await waitForDevLaunches(log, 2);
    assert.equal(second!.file, first!.file);
    assert.equal(second!.mode, 0o600);
    assert.notEqual((await fs.stat(second!.file)).ino, initialStat.ino);
    assert.deepEqual(second!.config, {
      authUid: "updated@example.test",
      authName: "App User",
      serverPort: "3111",
    });
  } finally {
    stopped = true;
    terminate?.();
    await run;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("a fetch that overlaps config reload fast-forwards the checkout before rebuilding", async (t) => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-run-upstream-test-"),
  );
  const bin = path.join(directory, "bin");
  const runDir = path.join(directory, "run");
  const project = path.join(directory, "project");
  const remote = path.join(directory, "remote");
  const publisher = path.join(directory, "publisher");
  const source = path.join(directory, "source.json");
  const log = path.join(directory, "dev.jsonl");
  const heads = path.join(directory, "heads");
  const deps = path.join(directory, "deps");
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await Promise.all([fs.mkdir(bin), fs.mkdir(runDir), fs.mkdir(project)]);

  const realGit = (await execFile("which", ["git"])).stdout.trim();
  const gitIn = (cwd: string, ...args: string[]) =>
    execFile(realGit, ["-C", cwd, ...args]);
  const commit = (cwd: string, message: string) =>
    gitIn(
      cwd,
      "-c",
      "user.name=Runner Test",
      "-c",
      "user.email=runner@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      message,
    );
  await gitIn(directory, "init", "--bare", remote);
  await gitIn(project, "init", "-b", "main");
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await gitIn(project, "add", "Makefile");
  await commit(project, "Initial");
  const initial = (await gitIn(project, "rev-parse", "HEAD")).stdout.trim();
  await gitIn(project, "remote", "add", "origin", remote);
  await gitIn(project, "push", "-u", "origin", "main");
  await gitIn(directory, "clone", "-b", "main", remote, publisher);

  await fs.writeFile(source, JSON.stringify({ authName: "Before edit" }));
  await writeHealthyRedisCli(bin);
  await fs.writeFile(
    path.join(bin, "git"),
    `#!/bin/sh
if [ "$1" = "fetch" ]; then
  while [ ! -f "$PL_TEST_UPSTREAM_DIR/fetch-ready" ]; do sleep 0.05; done
  "$PL_TEST_GIT" "$@" || exit $?
  touch "$PL_TEST_UPSTREAM_DIR/fetch-held"
  while [ ! -f "$PL_TEST_UPSTREAM_DIR/fetch-release" ]; do sleep 0.05; done
  exit 0
fi
exec "$PL_TEST_GIT" "$@"
`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(bin, "make"),
    `#!/bin/sh
case "$3" in
  dev)
    "$PL_TEST_GIT" -C "$2" rev-parse HEAD >> "$PL_TEST_UPSTREAM_DIR/heads"
    ${recordDevLaunch}
    ;;
  deps)
    "$PL_TEST_GIT" -C "$2" rev-parse HEAD >> "$PL_TEST_UPSTREAM_DIR/deps"
    ;;
esac
`,
    { mode: 0o755 },
  );

  const oldEnv = process.env;
  process.env = {
    ...oldEnv,
    PATH: `${bin}:${oldEnv.PATH ?? ""}`,
    PL_TEST_GIT: realGit,
    PL_TEST_UPSTREAM_DIR: directory,
  };
  const realDelay = timers.setTimeout;
  t.mock.method(
    timers,
    "setTimeout",
    (ms?: number, value?: unknown, options?: { signal?: AbortSignal }) =>
      realDelay(ms === 30_000 ? 100 : ms, value, options),
  );
  syncBuiltinESMExports();
  const release = path.join(directory, "fetch-release");
  let stopped = false;
  let terminate: ((signal?: NodeJS.Signals) => void) | undefined;
  const run = launchRun(
    { ...baseConfig(project), local_only: false, no_watch_upstream: false },
    logger,
    false,
    {
      shouldStop: () => stopped,
      onProcess: (stop) => {
        terminate = stop;
      },
    },
    {
      instanceId: "upstream",
      runId: "upstream",
      runDir,
      env: { ...process.env, PL_CONFIG_PATH: source, PL_RELOAD_LOG: log },
    },
  );
  try {
    await waitForDevLaunches(log, 1);
    await fs.writeFile(
      path.join(publisher, "updated.txt"),
      "new upstream checkout",
    );
    await gitIn(publisher, "add", "updated.txt");
    await commit(publisher, "Upstream change");
    const upstream = (
      await gitIn(publisher, "rev-parse", "HEAD")
    ).stdout.trim();
    await gitIn(publisher, "push");
    await fs.writeFile(path.join(directory, "fetch-ready"), "");
    await waitFor(
      async () =>
        fs.access(path.join(directory, "fetch-held")).then(
          () => true,
          () => false,
        ),
      "fetch to update the tracking ref",
    );

    await fs.writeFile(source, JSON.stringify({ authName: "After edit" }));
    const [, reloaded] = await waitForDevLaunches(log, 2);
    assert.equal(reloaded!.config.authName, "After edit");
    assert.equal(await fs.readFile(heads, "utf8"), `${initial}\n${initial}\n`);
    await assert.rejects(fs.access(deps), { code: "ENOENT" });

    await fs.writeFile(release, "");
    await waitForDevLaunches(log, 3);
    assert.equal(await fs.readFile(deps, "utf8"), `${upstream}\n`);
    assert.equal(
      await fs.readFile(heads, "utf8"),
      `${initial}\n${initial}\n${upstream}\n`,
    );
  } finally {
    stopped = true;
    terminate?.();
    await fs.writeFile(path.join(directory, "fetch-ready"), "");
    await fs.writeFile(release, "");
    await run;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = oldEnv;
  }
});

test("support service failures are typed and prevent launch", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-run-support-test-"),
  );
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project");
  const calls = path.join(directory, "make-calls");
  await Promise.all([fs.mkdir(bin), fs.mkdir(project)]);
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await writeGitStub(bin);
  await fs.writeFile(
    path.join(bin, "make"),
    `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(calls)}
case "$*" in
  *start-postgres*) exit 23 ;;
esac
exit 0
`,
  );
  await Promise.all([
    fs.chmod(path.join(bin, "git"), 0o755),
    fs.chmod(path.join(bin, "make"), 0o755),
  ]);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  try {
    let failure: string | null = null;
    assert.equal(
      await launchRun(baseConfig(project), logger, false, {
        onFailure: (code) => {
          failure = code;
        },
      }),
      23,
    );
    assert.equal(failure, "SUPPORT_SERVICE_PREPARATION_FAILED");
    assert.equal(
      await fs.readFile(calls, "utf8"),
      `-C ${project} start-postgres start-redis\n`,
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("an unhealthy local Redis prevents launch", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-run-redis-test-"),
  );
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project");
  const calls = path.join(directory, "make-calls");
  await Promise.all([fs.mkdir(bin), fs.mkdir(project)]);
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await writeGitStub(bin);
  await fs.writeFile(
    path.join(bin, "make"),
    `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(calls)}
exit 0
`,
  );
  await fs.writeFile(
    path.join(bin, "redis-cli"),
    `#!/bin/sh
if [ "$1" = "INFO" ]; then
  printf 'rdb_last_bgsave_status:err\r\n'
  exit 0
fi
exit 1
`,
  );
  await Promise.all([
    fs.chmod(path.join(bin, "git"), 0o755),
    fs.chmod(path.join(bin, "make"), 0o755),
    fs.chmod(path.join(bin, "redis-cli"), 0o755),
  ]);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  try {
    let failure: string | null = null;
    assert.equal(
      await launchRun(baseConfig(project), logger, false, {
        onFailure: (code) => {
          failure = code;
        },
      }),
      1,
    );
    assert.equal(failure, "SUPPORT_SERVICE_UNHEALTHY");
    assert.equal(
      await fs.readFile(calls, "utf8"),
      `-C ${project} start-postgres start-redis\n`,
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("branch worktrees clean up even when saving database cleanup status fails", async (t) => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-run-s3rver-test-"),
  );
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project");
  const marker = path.join(directory, "s3rver-link");
  const supportMarker = path.join(directory, "support-path");
  const runDir = path.join(directory, "run");
  await Promise.all([fs.mkdir(bin), fs.mkdir(project), fs.mkdir(runDir)]);
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await execFile("git", ["init", "-b", "main"], { cwd: project });
  await execFile("git", ["add", "Makefile"], { cwd: project });
  await execFile(
    "git",
    [
      "-c",
      "user.name=PrairieLearn Runner Test",
      "-c",
      "user.email=runner@example.com",
      "commit",
      "-m",
      "initial",
    ],
    { cwd: project },
  );
  await execFile("git", ["branch", "feature"], { cwd: project });
  await fs.writeFile(
    path.join(bin, "make"),
    `#!/bin/sh
if [ "$1" = "-C" ] && [ "$3" = "start-postgres" ]; then
  printf '%s\n' "$2" > ${JSON.stringify(supportMarker)}
fi
if [ "$1" = "-C" ] && [ "$3" = "dev" ]; then
  printf '%s\n%s\n' "$2" "$(readlink "$2/s3rver")" > ${JSON.stringify(marker)}
  if [ -n "$PL_RELOAD_LOG" ]; then
    ${recordDevLaunch}
  fi
fi
exit 0
`,
  );
  await writeHealthyRedisCli(bin);
  await fs.writeFile(
    path.join(bin, "createdb"),
    `#!/bin/sh
if [ -n "$PL_RELOAD_DB_LOG" ]; then
  printf 'create %s %s\n' "$PGHOST" "$3" >> "$PL_RELOAD_DB_LOG"
fi
exit 0
`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(bin, "psql"),
    '#!/bin/sh\ncase "$*" in *server_version_num*) echo 160000 ;; esac\n',
    {
      mode: 0o755,
    },
  );
  await fs.writeFile(
    path.join(bin, "dropdb"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "dropdb (PostgreSQL) 16.0"; exit 0; fi
if [ -n "$PL_RELOAD_DB_LOG" ]; then
  printf 'drop %s %s\n' "$PGHOST" "$5" >> "$PL_RELOAD_DB_LOG"
fi
exit "$DROP_STATUS"
`,
    { mode: 0o755 },
  );
  await fs.chmod(path.join(bin, "make"), 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  try {
    for (const dropStatus of ["0", "23"]) {
      await t.test(`dropdb exits ${dropStatus}`, async () => {
        const warnings: string[] = [];
        const databases: RunDatabase[] = [];
        assert.equal(
          await launchRun(
            {
              ...baseConfig(project),
              branch: "feature",
              isolated_database: "ephemeral",
              internet_available: false,
            },
            { ...logger, warn: (message) => warnings.push(message) },
            false,
            {
              onDatabase: async (database) => {
                assert.ok(database);
                databases.push(database);
                if (database.cleanupStatus) throw new Error("state disk full");
              },
            },
            {
              instanceId: "instance-a",
              runId: `branch-run-${dropStatus}`,
              runDir,
              env: {
                ...process.env,
                DROP_STATUS: dropStatus,
                PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
              },
            },
          ),
          0,
        );
        assert.equal(
          (await fs.readFile(supportMarker, "utf8")).trim(),
          project,
        );
        const [launchPath, stableTarget] = (await fs.readFile(marker, "utf8"))
          .trim()
          .split("\n");
        assert.equal(
          path.dirname(launchPath!),
          path.join(directory, "state", "worktrees"),
        );
        assert.equal(stableTarget, path.join(project, "s3rver"));
        assert.equal((await fs.stat(stableTarget)).isDirectory(), true);
        await assert.rejects(fs.access(launchPath));
        assert.equal(databases.length, 2);
        assert.equal(databases[0]!.cleanupStatus, undefined);
        assert.equal(
          databases[1]!.cleanupStatus,
          dropStatus === "0" ? "dropped" : "drop_failed",
        );
        assert.match(
          warnings.join("\n"),
          /could not save database cleanup status.*state disk full/,
        );
        if (dropStatus === "0") {
          assert.doesNotMatch(warnings.join("\n"), /could not drop ephemeral/);
        } else {
          assert.match(
            warnings.join("\n"),
            /could not drop ephemeral.*dropdb exited with 23/,
          );
        }
      });
    }

    await t.test(
      "reload escalates shutdown, defers connection edits and recovers in the same run",
      async (scenario) => {
        const setRealTimeout = globalThis.setTimeout;
        scenario.mock.method(
          globalThis,
          "setTimeout",
          (callback: () => void, ms?: number) =>
            setRealTimeout(callback, ms === 15_000 ? 200 : ms),
        );
        const source = path.join(directory, "explicit.json");
        const log = path.join(directory, "dev.jsonl");
        const dbLog = path.join(directory, "database.log");
        const warnings: string[] = [];
        const databases: RunDatabase[] = [];
        const original = {
          authName: "Original User",
          postgresqlHost: "initial.example.test",
        };
        await fs.writeFile(source, JSON.stringify(original));
        let stopped = false;
        let stopOnReload = false;
        let terminate: ((signal?: NodeJS.Signals) => void) | undefined;
        const run = launchRun(
          {
            ...baseConfig(project),
            branch: "feature",
            port: 3111,
            isolated_database: "ephemeral",
            internet_available: false,
          },
          { ...logger, warn: (message) => warnings.push(message) },
          false,
          {
            shouldStop: () => stopped,
            onState: (state) => {
              if (stopOnReload && state === "preparing") stopped = true;
            },
            onProcess: (stop) => {
              terminate = stop;
            },
            onDatabase: (database) => {
              assert.ok(database);
              databases.push(database);
            },
          },
          {
            instanceId: "instance-a",
            runId: "branch-reload",
            runDir,
            env: {
              ...process.env,
              DROP_STATUS: "0",
              PL_CONFIG_PATH: source,
              PL_RELOAD_LOG: log,
              PL_RELOAD_DB_LOG: dbLog,
              PL_TEST_RELOAD_FAILURES: "1",
              PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
            },
          },
        );
        try {
          const [first] = await waitForDevLaunches(log, 1);
          const name = databases[0]!.name;
          assert.deepEqual(first!.config, {
            ...original,
            serverPort: "3111",
            postgresqlDatabase: name,
          });

          await fs.writeFile(
            source,
            JSON.stringify({
              ...original,
              postgresqlHost: "different.example.test",
            }),
          );
          await waitFor(
            () =>
              warnings.some((message) => message.includes("Run pl restart")),
            "database restart warning",
          );
          assert.equal((await readDevLaunches(log)).length, 1);
          assert.deepEqual(
            JSON.parse(await fs.readFile(first!.file, "utf8")),
            first!.config,
          );

          await fs.writeFile(
            source,
            JSON.stringify({
              ...original,
              postgresqlHost: "different.example.test",
              authName: "Updated User",
            }),
          );
          const [, second] = await waitForDevLaunches(log, 2);
          assert.equal(second!.worktree, first!.worktree);
          assert.equal(second!.file, first!.file);
          assert.deepEqual(second!.config, {
            ...first!.config,
            authName: "Updated User",
          });
          assert.equal(
            warnings.filter((message) => message.includes("Run pl restart"))
              .length,
            1,
          );
          assert.ok(
            warnings.some((message) => message.includes("Sending SIGKILL")),
          );
          const create = `create initial.example.test ${name}\n`;
          assert.equal(await fs.readFile(dbLog, "utf8"), create);
          assert.equal(databases.length, 1);

          await fs.writeFile(
            source,
            JSON.stringify({ ...original, authName: 42 }),
          );
          await waitForDevLaunches(log, 3);
          await waitFor(
            () =>
              warnings.some((message) =>
                message.includes("Waiting for a config edit"),
              ),
            "failed config reload recovery",
          );
          assert.equal(await fs.readFile(dbLog, "utf8"), create);
          await fs.access(second!.worktree);

          await fs.writeFile(
            source,
            JSON.stringify({ ...original, authName: "Recovered User" }),
          );
          const [, , , recovered] = await waitForDevLaunches(log, 4);
          assert.equal(recovered!.worktree, first!.worktree);
          assert.equal(recovered!.config.authName, "Recovered User");
          assert.equal(recovered!.config.postgresqlDatabase, name);

          stopOnReload = true;
          await fs.writeFile(
            source,
            JSON.stringify({ ...original, authName: "Third User" }),
          );
          await waitFor(() => stopped, "stop during reload");
          assert.equal(await run, 130);
          assert.equal((await readDevLaunches(log)).length, 4);
          assert.equal(
            await fs.readFile(dbLog, "utf8"),
            create + `drop initial.example.test ${name}\n`,
          );
          assert.deepEqual(databases[1], {
            name,
            ephemeral: true,
            cleanupStatus: "dropped",
          });
          await assert.rejects(fs.access(second!.worktree), { code: "ENOENT" });
        } finally {
          stopped = true;
          terminate?.("SIGKILL");
          await run;
        }
      },
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("database cleanup follows run lifetime and never drops unowned databases", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-run-db-test-"));
  const bin = path.join(directory, "bin");
  const project = path.join(directory, "project");
  await Promise.all([fs.mkdir(bin), fs.mkdir(project)]);
  await fs.writeFile(path.join(project, "Makefile"), "dev:\n\t@true\n");
  await writeGitStub(bin);
  await writeHealthyRedisCli(bin);
  const scripts = {
    make: `#!/bin/sh
case "$3" in
  start-postgres) exit 0 ;;
  deps) exit "\${DEPS_STATUS:-0}" ;;
  dev)
    printf 'server|%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGPASSWORD" >> "$DB_CONNECTIONS"
    printf 'server-exited\\n' >> "$DB_CALLS"; exit "\${SERVER_STATUS:-0}" ;;
esac
`,
    psql: '#!/bin/sh\ncase "$*" in *server_version_num*) echo 160000; exit 0 ;; esac\nif [ "$DB_EXISTS" = 1 ]; then echo 1; fi\n',
    createdb: `#!/bin/sh
printf 'create %s\\n' "$3" >> "$DB_CALLS"
printf '%s\\n' "$2" >> "$DB_USERS"
printf 'create|%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGPASSWORD" >> "$DB_CONNECTIONS"
if [ "\${CREATE_STATUS:-0}" != 0 ]; then echo 'creation result uncertain' >&2; exit "$CREATE_STATUS"; fi
`,
    dropdb: `#!/bin/sh
if [ "$1" = "--version" ]; then echo "dropdb (PostgreSQL) 16.0"; exit 0; fi
printf 'drop %s\\n' "$5" >> "$DB_CALLS"
printf '%s\\n' "$2" >> "$DB_USERS"
printf 'drop|%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGPASSWORD" >> "$DB_CONNECTIONS"
exit "\${DROP_STATUS:-0}"
`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    await fs.writeFile(path.join(bin, name), script, { mode: 0o755 });
  }
  const previousPath = process.env.PATH;
  const previousDepsStatus = process.env.DEPS_STATUS;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  const scenarios: Array<{
    name: string;
    mode: DatabaseIsolation;
    status: number;
    server?: string;
    deps?: string;
    create?: string;
    drop?: string;
    stop?: boolean;
    connection?: boolean;
    invalid?: boolean;
    emptyUser?: boolean;
    exists?: boolean;
  }> = [
    { name: "clean exit", mode: "ephemeral", status: 0 },
    {
      name: "empty configured user",
      mode: "ephemeral",
      emptyUser: true,
      status: 0,
    },
    {
      name: "invalid connection settings",
      mode: "ephemeral",
      invalid: true,
      status: 1,
    },
    {
      name: "configured connection",
      mode: "ephemeral",
      status: 0,
      connection: true,
    },
    { name: "server failure", mode: "ephemeral", server: "42", status: 42 },
    { name: "preparation failure", mode: "ephemeral", deps: "23", status: 23 },
    { name: "stop after creation", mode: "ephemeral", stop: true, status: 130 },
    { name: "creation collision", mode: "ephemeral", exists: true, status: 1 },
    { name: "failed creation", mode: "ephemeral", create: "1", status: 1 },
    {
      name: "creation timeout after server success",
      mode: "ephemeral",
      create: "124",
      status: 1,
    },
    { name: "cleanup failure", mode: "ephemeral", drop: "19", status: 0 },
    {
      name: "server and cleanup failure",
      mode: "ephemeral",
      server: "42",
      drop: "19",
      status: 42,
    },
    { name: "persistent database", mode: "persistent", status: 0 },
    { name: "shared database", mode: "off", status: 0 },
  ];
  try {
    for (const [index, scenario] of scenarios.entries()) {
      await t.test(scenario.name, async () => {
        process.env.DEPS_STATUS = scenario.deps ?? "0";
        const runDir = path.join(directory, `run-${index}`);
        const callsFile = path.join(runDir, "calls");
        const connections = path.join(runDir, "connections");
        const source = path.join(runDir, "source.json");
        await fs.mkdir(runDir);
        await fs.writeFile(
          source,
          JSON.stringify(
            scenario.connection
              ? {
                  postgresqlHost: "db.example.test",
                  postgresqlPort: 5433,
                  postgresqlUser: "configured_user",
                  postgresqlPassword: "test-password",
                }
              : scenario.invalid
                ? { postgresqlPassword: 1234 }
                : scenario.emptyUser
                  ? { postgresqlUser: "" }
                  : scenario.mode === "off"
                    ? {
                        postgresqlPassword: 1234,
                        postgresqlHost: "configured.host",
                      }
                    : {},
          ),
        );
        await fs.writeFile(callsFile, "");
        let database: RunDatabase | null | undefined;
        let failure: string | undefined;
        let stop = false;
        const warnings: string[] = [];
        const status = await launchRun(
          {
            ...baseConfig(project),
            isolated_database: scenario.mode,
            force_rebuild: Boolean(scenario.deps),
          },
          { ...logger, warn: (message) => warnings.push(message) },
          false,
          {
            shouldStop: () => stop,
            onDatabase: async (linked) => {
              if (linked?.ephemeral && !linked.cleanupStatus) {
                assert.doesNotMatch(
                  await fs.readFile(callsFile, "utf8"),
                  /create /,
                  "the database must be recorded before createdb runs",
                );
              }
              database = linked;
              stop = Boolean(scenario.stop);
            },
            onFailure: (code) => {
              failure = code;
            },
          },
          {
            instanceId: "instance-a",
            runId: `run-${index}`,
            runDir,
            env: {
              ...process.env,
              DB_CALLS: callsFile,
              DB_USERS: path.join(runDir, "users"),
              DB_CONNECTIONS: connections,
              PL_CONFIG_PATH: source,
              PGHOST: "inherited.host",
              PGPORT: "6543",
              PGUSER: "inherited_user",
              PGPASSWORD: "inherited-password",
              SERVER_STATUS: scenario.server ?? "0",
              DEPS_STATUS: scenario.deps ?? "0",
              CREATE_STATUS: scenario.create ?? "0",
              DB_EXISTS:
                scenario.exists || scenario.mode === "persistent" ? "1" : "0",
              DROP_STATUS: scenario.drop ?? "0",
            },
          },
        );
        assert.equal(status, scenario.status);
        const calls = await fs.readFile(callsFile, "utf8");
        if (scenario.connection) {
          assert.equal(
            await fs.readFile(connections, "utf8"),
            "create|db.example.test|5433|configured_user|test-password\n" +
              "server|inherited.host|6543|inherited_user|inherited-password\n" +
              "drop|db.example.test|5433|configured_user|test-password\n",
          );
        }
        if (scenario.invalid) {
          assert.equal(failure, "INVALID_CONFIG");
          assert.equal(database, undefined);
          assert.equal(calls, "");
        } else if (scenario.exists) {
          assert.equal(failure, "DATABASE_PREPARATION_FAILED");
          assert.equal(database, undefined);
          assert.doesNotMatch(calls, /create /);
          assert.doesNotMatch(calls, /drop /);
        } else if (scenario.mode === "ephemeral") {
          assert.ok(database?.ephemeral);
          assert.equal(
            database.cleanupStatus,
            scenario.drop ? "drop_failed" : "dropped",
          );
          assert.equal(
            await fs.readFile(path.join(runDir, "users"), "utf8"),
            `${scenario.connection ? "configured_user" : "postgres"}\n`.repeat(
              2,
            ),
          );
          const name = database.name;
          if (scenario.create)
            assert.equal(failure, "DATABASE_PREPARATION_FAILED");
          assert.match(name, /^prairielearn_/);
          assert.equal(
            calls.split("\n").filter((line) => line === `create ${name}`)
              .length,
            1,
          );
          assert.equal(
            calls.split("\n").filter((line) => line === `drop ${name}`).length,
            1,
          );
          if (scenario.stop || scenario.deps || scenario.create)
            assert.doesNotMatch(calls, /server-exited/);
          else
            assert.ok(calls.indexOf("server-exited") < calls.indexOf("drop "));
          if (scenario.drop)
            assert.match(
              warnings.join("\n"),
              new RegExp(`could not drop.*${database.name}.*19`),
            );
        } else {
          assert.doesNotMatch(calls, /create |drop /);
          assert.equal(
            database?.ephemeral ?? null,
            scenario.mode === "off" ? null : false,
          );
          if (scenario.mode === "off")
            assert.equal(
              await fs.readFile(connections, "utf8"),
              "server|inherited.host|6543|inherited_user|inherited-password\n",
            );
        }
      });
    }
  } finally {
    if (previousDepsStatus === undefined) delete process.env.DEPS_STATUS;
    else process.env.DEPS_STATUS = previousDepsStatus;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function baseConfig(project: string): GitConfig {
  return {
    mode: "git",
    path: project,
    branch: null,
    port: 3000,
    isolated_database: "off",
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    internet_available: true,
    quiet: true,
  };
}

async function writeGitStub(bin: string): Promise<void> {
  const git = path.join(bin, "git");
  await fs.writeFile(
    git,
    `#!/bin/sh
if [ "$1" = "rev-parse" ]; then echo true; exit 0; fi
if [ "$1" = "remote" ]; then echo 'origin https://github.com/PrairieLearn/PrairieLearn.git'; exit 0; fi
exit 0
`,
  );
  await fs.chmod(git, 0o755);
}

async function writeHealthyRedisCli(bin: string): Promise<void> {
  const redisCli = path.join(bin, "redis-cli");
  await fs.writeFile(
    redisCli,
    `#!/bin/sh
case "$1" in
  INFO) printf 'rdb_last_bgsave_status:ok\r\n' ;;
  SET) echo OK ;;
  DEL) echo 1 ;;
  *) exit 1 ;;
esac
`,
  );
  await fs.chmod(redisCli, 0o755);
}

type DevLaunch = {
  worktree: string;
  file: string;
  config: Record<string, unknown>;
  mode: number;
};

async function readDevLaunches(file: string): Promise<DevLaunch[]> {
  const text = await fs.readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as DevLaunch);
}

async function waitForDevLaunches(
  file: string,
  count: number,
): Promise<DevLaunch[]> {
  let launches: DevLaunch[] = [];
  await waitFor(async () => {
    launches = await readDevLaunches(file);
    return launches.length >= count;
  }, `dev launch ${count}`);
  assert.equal(launches.length, count);
  return launches;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(`timed out waiting for ${description}`);
}
