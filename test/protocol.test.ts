import assert from "node:assert/strict";
import test from "node:test";
import {
  PROTOCOL_VERSION,
  launchConfigSchema,
  requestSchema,
} from "../src/core/protocol.ts";

test("validates versioned request envelopes", () => {
  assert.deepEqual(
    requestSchema.parse({
      protocol: PROTOCOL_VERSION,
      id: "a",
      type: "status.get",
      payload: {},
    }),
    {
      protocol: PROTOCOL_VERSION,
      id: "a",
      type: "status.get",
      payload: {},
    },
  );
  assert.throws(() =>
    requestSchema.parse({
      protocol: PROTOCOL_VERSION - 1,
      id: "a",
      type: "status.get",
    }),
  );
});

test("rejects malformed launch configurations", () => {
  assert.equal(
    launchConfigSchema.parse({
      mode: "git",
      path: "/pl",
      branch: null,
      port: 3000,
      isolated_database: "off",
      force_rebuild: false,
      local_only: true,
      no_watch_upstream: true,
      quiet: false,
    }).mode,
    "git",
  );
  assert.throws(() => launchConfigSchema.parse({ mode: "git", path: "" }));
  assert.throws(() =>
    launchConfigSchema.parse({
      mode: "docker",
      course_path: "/course",
      image: "unsupported",
      port: 3000,
      tmp_dir: "/tmp",
      local_only: false,
      quiet: false,
    }),
  );
});

test("accepts main as the shared database mode and keeps the wire value", () => {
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
  assert.equal(launchConfigSchema.parse(config).mode, "git");
  assert.equal(
    (launchConfigSchema.parse(config) as { isolated_database: string })
      .isolated_database,
    "off",
  );
  for (const mode of ["main", "off", "persistent", "ephemeral"]) {
    assert.equal(
      (
        launchConfigSchema.parse({ ...config, isolated_database: mode }) as {
          isolated_database: string;
        }
      ).isolated_database,
      mode === "main" ? "off" : mode,
    );
  }
  for (const value of [true, false, "temporary", null]) {
    assert.throws(() =>
      launchConfigSchema.parse({ ...config, isolated_database: value }),
    );
  }
});
