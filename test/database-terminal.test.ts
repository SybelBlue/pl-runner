import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openDatabaseTerminal } from "../src/cli/database-terminal.ts";
import { linkedDatabaseEntries } from "../src/core/database.ts";
import type { GitLaunchConfig, InstanceStatus } from "../src/core/types.ts";

test("opens psql with checkout or saved run settings and keeps credentials out of arguments", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-psql-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, "psql-output");
  const checkoutConfig = path.join(directory, "config.json");
  await fs.writeFile(
    path.join(directory, "psql"),
    '#!/bin/sh\nprintf "%s\\n" "$#" "$PGDATABASE" "$PGHOST" "$PGPORT" "$PGUSER" "$PGPASSWORD" > "$PL_PSQL_TEST_OUTPUT"\n',
    { mode: 0o700 },
  );
  await fs.writeFile(
    checkoutConfig,
    JSON.stringify({
      postgresqlDatabase: "shared db",
      postgresqlHost: "checkout",
      postgresqlPort: 5439,
    }),
  );
  const env = {
    PATH: directory,
    PL_CONFIG_PATH: checkoutConfig,
    PL_PSQL_TEST_OUTPUT: output,
    PGUSER: "shell-user",
  };
  const config: GitLaunchConfig = {
    mode: "git",
    path: directory,
    branch: null,
    port: 3000,
    isolated_database: "off",
    force_rebuild: false,
    local_only: true,
    no_watch_upstream: true,
    quiet: false,
  };
  const instance: InstanceStatus = {
    id: "profile",
    name: "profile",
    config,
    run: null,
  };
  let sessions = 0;
  const withTerminal = async (callback: () => Promise<void>) => {
    sessions += 1;
    await callback();
  };
  await openDatabaseTerminal(
    instance,
    linkedDatabaseEntries(instance)[0]!.target!,
    withTerminal,
    env,
  );
  assert.equal(
    await fs.readFile(output, "utf8"),
    "0\nshared db\ncheckout\n5439\npostgres\n\n",
  );

  const runDir = path.join(directory, "run");
  await fs.mkdir(runDir);
  const effectiveConfig = path.join(runDir, "prairielearn-config.json");
  await fs.writeFile(
    effectiveConfig,
    JSON.stringify({
      postgresqlDatabase: "isolated",
      postgresqlHost: "snapshot",
      postgresqlPort: "5440",
      postgresqlUser: "owner",
      postgresqlPassword: "test-only password",
    }),
  );
  const now = new Date().toISOString();
  instance.run = {
    runId: "run-one",
    instanceId: instance.id,
    runDir,
    workerSocket: "/worker.sock",
    config: { ...config, isolated_database: "ephemeral" },
    state: "running",
    startedAt: now,
    updatedAt: now,
    pid: 1,
    childPid: null,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
    database: { name: "isolated", ephemeral: true },
  };
  const target = linkedDatabaseEntries(instance)[0]!.target!;
  await openDatabaseTerminal(instance, target, withTerminal, env);
  assert.equal(
    await fs.readFile(output, "utf8"),
    "0\nisolated\nsnapshot\n5440\nowner\ntest-only password\n",
  );

  await fs.rm(effectiveConfig);
  await assert.rejects(
    openDatabaseTerminal(instance, target, withTerminal, env),
    /config for this run is unavailable/,
  );
  instance.run.database = {
    name: "isolated",
    ephemeral: true,
    cleanupStatus: "dropped",
  };
  assert.equal(linkedDatabaseEntries(instance)[0]!.target, undefined);
  await assert.rejects(
    openDatabaseTerminal(instance, target, withTerminal, env),
    /no longer linked/,
  );
  assert.equal(sessions, 2);
});
