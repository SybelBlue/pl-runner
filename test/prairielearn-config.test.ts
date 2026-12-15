import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createEffectiveConfigRefresher,
  createEphemeralDatabase,
  dropEphemeralDatabase,
  ensureIsolatedDatabase,
  writeEffectivePrairieLearnConfig,
} from "../src/worker/prairielearn-config.ts";
import type { Logger } from "../src/core/types.ts";

test("an optional config source must stay absent across refreshes before its settings are removed", async (t) => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-config-removal-"),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => path.join(directory, "home"));
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const source = path.join(directory, "config.json");
  const options = {
    launchPath: directory,
    runDir: directory,
    instanceId: "a",
    runId: "a",
    port: 3000,
    isolatedDatabase: "off" as const,
    env: {},
  };
  await fs.writeFile(source, JSON.stringify({ authName: "Original" }));
  const initial = await writeEffectivePrairieLearnConfig(options);
  const refresh = createEffectiveConfigRefresher(options, initial, logger);
  await fs.unlink(source);
  assert.equal(await refresh(), false);
  assert.deepEqual(
    JSON.parse(await fs.readFile(initial.path, "utf8")),
    initial.config,
  );

  await fs.writeFile(source, JSON.stringify({ authName: "Replacement" }));
  now += 1_000;
  assert.equal(await refresh(), true);
  await fs.unlink(source);
  assert.equal(await refresh(), false);
  now += 100;
  assert.equal(await refresh(), false);
  now += 900;
  assert.equal(await refresh(), true);
  assert.deepEqual(JSON.parse(await fs.readFile(initial.path, "utf8")), {
    serverPort: "3000",
  });
});

const logger: Logger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
};

test("writes a private effective config with the selected port", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-effective-config-test-"),
  );
  const source = path.join(directory, "source.json");
  await fs.writeFile(
    source,
    JSON.stringify({
      serverPort: "9999",
      nested: { preserved: true },
      list: ["preserved"],
    }),
  );
  try {
    const result = await writeEffectivePrairieLearnConfig({
      launchPath: directory,
      runDir: directory,
      instanceId: "instance-a",
      runId: "run-a",
      port: 3012,
      isolatedDatabase: "off",
      env: { PL_CONFIG_PATH: source },
    });
    const config = JSON.parse(await fs.readFile(result.path, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(config.serverPort, "3012");
    assert.deepEqual(config.nested, { preserved: true });
    assert.deepEqual(config.list, ["preserved"]);
    assert.equal(result.databaseName, null);
    assert.equal((await fs.stat(result.path)).mode & 0o777, 0o600);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("ephemeral database names are fresh per run and match prairielearn_* cleanup", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-ephemeral-config-test-"),
  );
  const source = path.join(directory, "source.json");
  await fs.writeFile(
    source,
    JSON.stringify({ postgresqlDatabase: "existing_persistent" }),
  );
  const options = {
    launchPath: directory,
    runDir: directory,
    instanceId: "ABC-123",
    runId: "run-a",
    port: 3000,
    isolatedDatabase: "ephemeral" as const,
    env: { PL_CONFIG_PATH: source },
  };
  try {
    const first = await writeEffectivePrairieLearnConfig(options);
    const repeated = await writeEffectivePrairieLearnConfig(options);
    const next = await writeEffectivePrairieLearnConfig({
      ...options,
      runId: "run-b".repeat(100),
    });
    assert.equal(first.databaseName, repeated.databaseName);
    assert.notEqual(first.databaseName, next.databaseName);
    assert.match(first.databaseName!, /^prairielearn_[a-z0-9_]+$/);
    assert.ok(Buffer.byteLength(next.databaseName!) <= 63);
    assert.equal(
      JSON.parse(await fs.readFile(next.path, "utf8")).postgresqlDatabase,
      next.databaseName,
    );
    const persistent = await writeEffectivePrairieLearnConfig({
      ...options,
      isolatedDatabase: "persistent",
    });
    assert.equal(persistent.databaseName, "prairielearn_pl_runner_abc_123");
    const shared = await writeEffectivePrairieLearnConfig({
      ...options,
      isolatedDatabase: "off",
    });
    assert.equal(shared.databaseName, null);
    assert.equal(
      JSON.parse(await fs.readFile(shared.path, "utf8")).postgresqlDatabase,
      "existing_persistent",
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("checks dropdb before creating an ephemeral database and reports command failures", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-ephemeral-tools-test-"),
  );
  const calls = path.join(directory, "calls");
  const env = { ...process.env, PATH: directory, DB_CALLS: calls };
  const name = "prairielearn_pl_runner_ephemeral_test";
  await fs.writeFile(
    path.join(directory, "createdb"),
    '#!/bin/sh\nprintf "created %s\\n" "$*" >> "$DB_CALLS"\n',
  );
  await fs.chmod(path.join(directory, "createdb"), 0o755);
  try {
    await assert.rejects(
      createEphemeralDatabase(name, logger, { env }),
      /requires the dropdb command/,
    );
    await assert.rejects(fs.access(calls));
    await fs.writeFile(
      path.join(directory, "dropdb"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "dropdb (PostgreSQL) 16.0"; exit 0; fi\nprintf "dropped %s\\n" "$*" >> "$DB_CALLS"\nexit "${DROP_STATUS:-0}"\n',
    );
    await fs.chmod(path.join(directory, "dropdb"), 0o755);
    await fs.writeFile(
      path.join(directory, "psql"),
      '#!/bin/sh\ncase "$*" in *server_version_num*) echo 160000 ;; esac\n',
      {
        mode: 0o755,
      },
    );
    await createEphemeralDatabase(name, logger, { env });
    await dropEphemeralDatabase(name, logger, { env });
    assert.equal(
      await fs.readFile(calls, "utf8"),
      `created -U postgres ${name}\ndropped -U postgres --if-exists --force ${name}\n`,
    );
    await assert.rejects(
      dropEphemeralDatabase(name, logger, {
        env: { ...env, DROP_STATUS: "23" },
      }),
      /dropdb exited with 23/,
    );
    await fs.rm(path.join(directory, "createdb"));
    await assert.rejects(
      createEphemeralDatabase(name, logger, { env }),
      /requires the createdb command/,
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("overlays a stable database name only when isolation is enabled", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-isolated-config-test-"),
  );
  const source = path.join(directory, "source.json");
  await fs.writeFile(
    source,
    JSON.stringify({ postgresqlDatabase: "postgres" }),
  );
  try {
    const result = await writeEffectivePrairieLearnConfig({
      launchPath: directory,
      runDir: directory,
      instanceId: "ABC-123",
      runId: "run-a",
      port: 3004,
      isolatedDatabase: "persistent",
      env: { PL_CONFIG_PATH: source },
    });
    const config = JSON.parse(await fs.readFile(result.path, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(result.databaseName, "prairielearn_pl_runner_abc_123");
    assert.equal(config.postgresqlDatabase, result.databaseName);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("older dropdb clients are rejected before creation is attempted or registered", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-old-dropdb-"));
  let registered = false;
  try {
    await fs.writeFile(
      path.join(directory, "dropdb"),
      '#!/bin/sh\necho "dropdb (PostgreSQL) 12.22"\n',
      { mode: 0o755 },
    );
    await assert.rejects(
      createEphemeralDatabase("prairielearn_old_tools", logger, {
        env: { PATH: directory },
        beforeCreate: () => {
          registered = true;
        },
      }),
      /client tools 13 or newer/,
    );
    assert.equal(registered, false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("only explicit connection settings override inherited PostgreSQL environment variables", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-postgres-connection-test-"),
  );
  const source = path.join(directory, "source.json");
  const env = {
    ...process.env,
    PL_CONFIG_PATH: source,
    PGHOST: "inherited.host",
    PGPORT: "6543",
    PGUSER: "inherited_user",
    PGPASSWORD: "inherited-test-password",
    PATH: directory,
  };
  const options = {
    launchPath: directory,
    runDir: directory,
    instanceId: "instance-a",
    runId: "run-a",
    port: 3000,
    isolatedDatabase: "ephemeral" as const,
    env,
  };
  try {
    await fs.writeFile(source, "{}");
    const inherited = await writeEffectivePrairieLearnConfig(options);
    assert.deepEqual(inherited.postgresqlEnv, {});
    await fs.writeFile(
      source,
      JSON.stringify({
        postgresqlHost: "configured.host",
        postgresqlPort: 5433,
        postgresqlUser: "configured_user",
        postgresqlPassword: "configured-test-password",
      }),
    );
    const configured = await writeEffectivePrairieLearnConfig(options);
    assert.deepEqual(configured.postgresqlEnv, {
      PGHOST: "configured.host",
      PGPORT: "5433",
      PGUSER: "configured_user",
      PGPASSWORD: "configured-test-password",
    });
    const calls = path.join(directory, "calls");
    for (const command of ["psql", "createdb", "dropdb"]) {
      await fs.writeFile(
        path.join(directory, command),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "dropdb (PostgreSQL) 16.0"; exit 0; fi
printf '%s|%s|%s|%s|%s\\n' "$PGHOST" "$PGPORT" "$PGUSER" "$PGPASSWORD" "$*" >> "$DB_CALLS"
case "$*" in *server_version_num*) echo 160000; exit 0 ;; esac
if [ "$DB_EXISTS" = 1 ]; then echo 1; fi
`,
        { mode: 0o755 },
      );
    }
    const connectionEnv = {
      ...env,
      ...configured.postgresqlEnv,
      DB_CALLS: calls,
    };
    await ensureIsolatedDatabase(configured.databaseName!, logger, {
      env: { ...connectionEnv, DB_EXISTS: "1" },
      user: configured.postgresqlEnv.PGUSER,
    });
    await createEphemeralDatabase(configured.databaseName!, logger, {
      env: connectionEnv,
      user: configured.postgresqlEnv.PGUSER,
    });
    await dropEphemeralDatabase(configured.databaseName!, logger, {
      env: connectionEnv,
      user: configured.postgresqlEnv.PGUSER,
    });
    const records = (await fs.readFile(calls, "utf8")).trim().split("\n");
    assert.equal(records.length, 5);
    for (const record of records) {
      const [host, port, user, password, args] = record.split("|");
      assert.deepEqual(
        [host, port, user, password],
        [
          "configured.host",
          "5433",
          "configured_user",
          "configured-test-password",
        ],
      );
      assert.match(args, /^-U configured_user /);
      assert.doesNotMatch(args, /configured-test-password/);
    }
    await ensureIsolatedDatabase(configured.databaseName!, logger, {
      env: { ...connectionEnv, PGUSER: "shell_user", DB_EXISTS: "1" },
    });
    assert.match(
      (await fs.readFile(calls, "utf8")).trim().split("\n").at(-1)!,
      /\|-U postgres /,
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("modern client tools require a compatible server before creating an ephemeral database", async (t) => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-server-version-"),
  );
  const marker = path.join(directory, "created");
  try {
    await fs.writeFile(
      path.join(directory, "dropdb"),
      '#!/bin/sh\necho "dropdb (PostgreSQL) 16.0"\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(directory, "psql"),
      '#!/bin/sh\ncase "$*" in *server_version_num*) printf "%s\\n" "$SERVER_VERSION" ;; esac\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(directory, "createdb"),
      '#!/bin/sh\nprintf created > "$CREATE_MARKER"\n',
      { mode: 0o755 },
    );
    for (const version of ["120022", "invalid", "130000"]) {
      await t.test(version, async () => {
        let registered = false;
        const operation = createEphemeralDatabase(
          "prairielearn_server_version",
          logger,
          {
            env: {
              PATH: directory,
              SERVER_VERSION: version,
              CREATE_MARKER: marker,
            },
            beforeCreate: () => {
              registered = true;
            },
          },
        );
        if (version === "130000") {
          await operation;
          assert.equal(registered, true);
          assert.equal(await fs.readFile(marker, "utf8"), "created");
        } else {
          await assert.rejects(operation, /server 13 or newer/);
          assert.equal(registered, false);
          await assert.rejects(fs.access(marker));
        }
      });
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test(
  "PostgreSQL setup and cleanup commands have a kill deadline",
  { timeout: 10_000 },
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "pl-pg-timeout-"),
    );
    const name = "prairielearn_timeout_test";
    const script = (command: string) => `#!/bin/sh
if [ "$1" = "--version" ]; then echo "dropdb (PostgreSQL) 16.0"; exit 0; fi
printf '%s\\n' "$PGCONNECT_TIMEOUT" >> "$CONNECT_TIMEOUTS"
case "$*" in *server_version_num*) echo 160000; exit 0 ;; esac
if [ "$HANG_COMMAND" = "${command}" ]; then
  trap '' TERM
  sleep 30
fi
exit 0
`;
    try {
      for (const command of ["psql", "createdb", "dropdb"]) {
        await fs.writeFile(path.join(directory, command), script(command), {
          mode: 0o755,
        });
      }
      const env = {
        ...process.env,
        PGCONNECT_TIMEOUT: "5",
        PATH: `${directory}:${process.env.PATH ?? ""}`,
        CONNECT_TIMEOUTS: path.join(directory, "timeouts"),
      };
      await assert.rejects(
        ensureIsolatedDatabase(name, logger, {
          env: { ...env, HANG_COMMAND: "psql" },
          timeoutMs: 1000,
        }),
        /psql timed out/,
      );
      await assert.rejects(
        createEphemeralDatabase(name, logger, {
          env: { ...env, HANG_COMMAND: "createdb" },
          timeoutMs: 1000,
        }),
        /createdb timed out/,
      );
      await assert.rejects(
        dropEphemeralDatabase(name, logger, {
          env: { ...env, HANG_COMMAND: "dropdb" },
          timeoutMs: 1000,
        }),
        /dropdb timed out/,
      );
      assert.equal(
        await fs.readFile(env.CONNECT_TIMEOUTS, "utf8"),
        "5\n".repeat(5),
      );
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

test("creates a missing isolated database and reports missing PostgreSQL tools", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-isolated-db-test-"),
  );
  const marker = path.join(directory, "created");
  await fs.writeFile(path.join(directory, "psql"), "#!/bin/sh\nexit 0\n");
  await fs.writeFile(
    path.join(directory, "createdb"),
    `#!/bin/sh\nprintf x > ${JSON.stringify(marker)}\n`,
  );
  await Promise.all([
    fs.chmod(path.join(directory, "psql"), 0o755),
    fs.chmod(path.join(directory, "createdb"), 0o755),
  ]);
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = directory;
    await ensureIsolatedDatabase("prairielearn_pl_runner_test", logger);
    assert.equal((await fs.stat(marker)).isFile(), true);

    process.env.PATH = "";
    await assert.rejects(
      ensureIsolatedDatabase("prairielearn_pl_runner_missing", logger),
      /requires the psql command/,
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
