import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { Box, renderToString } from "ink";
import { render } from "ink-testing-library";
import {
  LogLine,
  ProfileHeader,
  canRestart,
  logColor,
  titlebarSequence,
  visibleLogEvents,
} from "../src/cli/tui.tsx";
import {
  SettingsView,
  linkedBuildCacheRows,
  linkedDatabaseRows,
} from "../src/cli/tui-settings-view.tsx";
import { completeCommand } from "../src/cli/tui-commands.tsx";
import {
  branchSuggestions,
  ConfigView,
  configFields,
  displayProfileFieldValue,
  profileFields,
  RunConfigBar,
  updateProfileField,
} from "../src/cli/tui-config.tsx";
import type {
  LaunchConfig,
  InstanceStatus,
  RunEvent,
  SupervisorStatus,
} from "../src/core/types.ts";

const gitConfig: Extract<LaunchConfig, { mode: "git" }> = {
  mode: "git",
  path: "/PrairieLearn",
  branch: "main",
  port: 3000,
  isolated_database: "off",
  force_rebuild: false,
  local_only: true,
  no_watch_upstream: false,
  quiet: false,
};

const dockerConfig: Extract<LaunchConfig, { mode: "docker" }> = {
  mode: "docker",
  course_path: "/course",
  image: "us-prod-live",
  port: 3001,
  tmp_dir: "/tmp",
  local_only: false,
  quiet: false,
};

test("renders the dashboard status summary without the profile name", () => {
  const status: SupervisorStatus = {
    backend: {
      running: true,
      pid: 123,
      protocolVersion: 2,
      packageVersion: "0.2.0",
    },
    instances: [
      {
        id: "instance-a",
        name: "alpha",
        config: gitConfig,
        run: {
          instanceId: "instance-a",
          runId: "12345678-aaaa-bbbb-cccc-dddddddddddd",
          runDir: "/state/run",
          workerSocket: "/tmp/worker.sock",
          config: gitConfig,
          state: "running",
          pid: 456,
          childPid: 789,
          startedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          exitCode: null,
          errorCode: null,
          errorMessage: null,
        },
      },
    ],
  };
  const view = render(<ProfileHeader instance={status.instances[0]!} />);
  assert.match(
    view.lastFrame() ?? "",
    /^running · localhost:3000 · run 12345678$/,
  );
  assert.doesNotMatch(view.lastFrame() ?? "", /alpha/);
});

test("only enables restart while the instance is running", () => {
  assert.equal(canRestart("running"), true);
  for (const state of [
    undefined,
    "stopped",
    "failed",
    "preparing",
    "starting",
    "stopping",
  ] as const) {
    assert.equal(canRestart(state), false);
  }
});

test("prefers exact shortcuts while keeping longer command matches", () => {
  const labels = (input: string) =>
    completeCommand(input, []).map(({ label }) => label);

  assert.deepEqual(labels("r"), [
    ":[r]un",
    ":restart",
    ":retry-save",
    ":revert",
  ]);
  assert.deepEqual(labels("b"), [":[b]ackend", ":back"]);
  assert.deepEqual(labels("s"), [":[s]top", ":[r]un", ":settings"]);
  assert.deepEqual(labels("st"), [":[r]un", ":[s]top"]);
  assert.deepEqual(labels("start"), [":[r]un"]);
  assert.deepEqual(labels("q"), [":q", ":qa", ":q!", ":qa!"]);
  assert.deepEqual(labels("qa"), [":qa", ":qa!"]);
  assert.deepEqual(labels("w"), [":w"]);
  assert.deepEqual(labels("confirm"), []);
});

test("offers the remaining run flags for each spelling", () => {
  for (const verb of ["run", "r", "start"]) {
    const choices = completeCommand(`${verb} --allow-pull-failure `, []);
    assert.deepEqual(
      choices.map(({ value }) => value),
      ["run --allow-pull-failure --start-docker-daemon"],
    );
  }
});

test("groups both profile modes into Profile, Runtime, and Source", () => {
  assert.deepEqual(
    profileFields(gitConfig).map(({ section, key }) => [section, key]),
    [
      ["Profile", "name"],
      ["Profile", "mode"],
      ["Runtime", "port"],
      ["Runtime", "isolated_database"],
      ["Source", "path"],
      ["Source", "branch"],
      ["Source", "git_updates"],
      ["Source", "force_rebuild"],
    ],
  );
  assert.deepEqual(
    profileFields(dockerConfig).map(({ section, key }) => [section, key]),
    [
      ["Profile", "name"],
      ["Profile", "mode"],
      ["Runtime", "port"],
      ["Runtime", "tmp_dir"],
      ["Source", "course_path"],
      ["Source", "image"],
      ["Source", "local_only"],
    ],
  );
});

test("maps the Git update radio choices to the existing profile flags", () => {
  const fields = configFields(gitConfig);
  const fieldIndex = fields.findIndex(({ key }) => key === "git_updates");
  const updates = fields[fieldIndex]!;
  const draft = { name: "example", config: gitConfig };
  assert.equal(displayProfileFieldValue(draft, updates.key), "local only");

  for (const [choice, localOnly, noWatch] of [
    ["watch", false, false],
    ["pull once", false, true],
    ["local only", true, true],
  ] as const) {
    const updated = updateProfileField(draft, updates, choice);
    assert.deepEqual(updated.config, {
      ...gitConfig,
      local_only: localOnly,
      no_watch_upstream: noWatch,
    });
    assert.equal(displayProfileFieldValue(updated, updates.key), choice);
  }
  assert.match(
    renderToString(
      <ConfigView
        draft={gitConfig}
        fields={fields}
        fieldIndex={fieldIndex}
        editing={null}
        hostInfo={null}
        columns={42}
      />,
      { columns: 42 },
    ),
    /Git updates\n› ○ Watch  ○ Pull once  ● Local only/,
  );
});

test("shows all Postgres choices in wide and narrow config panes", () => {
  const fields = configFields(gitConfig);
  const fieldIndex = fields.findIndex(({ key }) => key === "isolated_database");
  const isolation = fields[fieldIndex];
  assert.ok(isolation);
  assert.equal(isolation.kind, "radio");
  assert.deepEqual(isolation.choices, ["main", "persistent", "ephemeral"]);
  const frame = (columns: number) =>
    renderToString(
      <ConfigView
        draft={gitConfig}
        fields={fields}
        fieldIndex={fieldIndex}
        editing={{
          key: "isolated_database",
          value: "persistent",
          suggestionValue: null,
        }}
        hostInfo={null}
        columns={columns}
        rows={4}
      />,
      { columns },
    );
  assert.match(frame(52), /› Postgres DB: ○ Shared  ● Isolated  ○ Ephemeral/);
  assert.match(frame(42), /Postgres DB\n› ○ Shared  ● Isolated  ○ Ephemeral/);
  const draft = { name: "example", config: gitConfig };
  assert.equal(displayProfileFieldValue(draft, isolation.key), "main");
  const isolated = updateProfileField(draft, isolation, "ephemeral");
  assert.deepEqual(updateProfileField(isolated, isolation, "main"), draft);
});

test("lists linked build caches by profile or path above backend controls", () => {
  const status: SupervisorStatus = {
    backend: {
      running: true,
      pid: 123,
      protocolVersion: 3,
      packageVersion: "0.3.0",
    },
    instances: [
      { id: "feature", name: "feature", config: gitConfig, run: null },
    ],
  };
  const view = render(
    <SettingsView
      position="kill"
      autoSave={true}
      connected={true}
      status={status}
      dependencies={{ git: true, docker: false, pnpm: true, uv: true }}
      databaseRows={linkedDatabaseRows(true, status)}
      cacheRows={linkedBuildCacheRows(true, status, {
        buildCaches: [
          {
            path: "/pl/.turbo/cache",
            profiles: [
              { id: "feature", name: "feature" },
              { id: "dev", name: "dev" },
            ],
          },
          { path: "/other/.turbo/cache", profiles: [{ id: "unnamed" }] },
        ],
      })}
    />,
  );
  const frame = view.lastFrame() ?? "";
  assert.match(
    frame,
    /^UI\n  Auto-save · On\nLinked databases\n  feature: main\nLinked build caches\n  shared: feature, dev\n  \/other\/\.turbo\/cache\nBackend controls\n  \[ Running · pid 123 · v0\.3\.0 · protocol 3 \]$/m,
  );
  assert.match(frame, /^  Restart\n› Force-kill · Keeps runs\n  Clean stop$/m);
  assert.match(frame, /Dependencies: git ✓ · docker ✗ · pnpm ✓ · uv ✓/);
  assert.deepEqual(linkedBuildCacheRows(true, status, {}), [
    { label: "Select Restart to load build cache details." },
  ]);
});

test("backend database details show run snapshots and refresh after reconnection", () => {
  const config = { ...gitConfig, isolated_database: "ephemeral" as const };
  const instance: InstanceStatus = {
    id: "scratch",
    name: "scratch",
    config: gitConfig,
    run: {
      config,
      instanceId: "scratch",
      runId: "run-a",
      runDir: "/state/run-a",
      workerSocket: "/tmp/worker.sock",
      state: "running",
      pid: 10,
      childPid: 11,
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      exitCode: null,
      errorCode: null,
      errorMessage: null,
      database: { name: "prairielearn_run_a", ephemeral: true },
    },
  };
  const status: SupervisorStatus = {
    backend: {
      running: true,
      pid: 123,
      protocolVersion: 4,
      packageVersion: "test",
    },
    instances: [
      instance,
      { id: "docker", name: "docker", config: dockerConfig, run: null },
    ],
  };
  const frame = (
    current: SupervisorStatus,
    connected = true,
    focusDatabase = false,
  ) => {
    const databaseRows = linkedDatabaseRows(connected, current);
    const position = focusDatabase
      ? databaseRows[0]?.target?.position
      : undefined;
    return renderToString(
      <SettingsView
        position={position ?? "auto-save"}
        autoSave={true}
        connected={connected}
        status={current}
        databaseRows={databaseRows}
        cacheRows={[{ label: "Build cache details unavailable." }]}
      />,
    );
  };
  assert.match(
    frame(status),
    /^Linked databases\n  scratch: prairielearn_run_a\n  docker: not managed \(stopped\)\nLinked build caches$/m,
  );
  assert.match(
    frame(status, true, true),
    /^› scratch: prairielearn_run_a \(ephemeral; running\)$/m,
  );
  const disconnected = frame(status, false);
  assert.doesNotMatch(disconnected, /prairielearn_run_a/);
  assert.match(disconnected, /backend not connected/);
  assert.match(disconnected, /^Backend controls · Not connected$/m);
  assert.match(
    frame(
      {
        ...status,
        instances: [
          { ...instance, run: { ...instance.run!, state: "stopped" } },
        ],
      },
      true,
      true,
    ),
    /ephemeral; cleanup unknown; last run, stopped/,
  );
  for (const cleanupStatus of ["dropped", "drop_failed"] as const) {
    assert.match(
      frame(
        {
          ...status,
          instances: [
            {
              ...instance,
              run: {
                ...instance.run!,
                state: "stopped",
                database: { ...instance.run!.database!, cleanupStatus },
              },
            },
          ],
        },
        true,
        true,
      ),
      cleanupStatus === "dropped"
        ? /ephemeral; dropped;/
        : /ephemeral; drop failed;/,
    );
  }
  assert.match(frame({ ...status, instances: [] }), /No profiles configured/);
});

test("formats the terminal title and strips control characters", () => {
  assert.equal(titlebarSequence(1), "\u001B]1;plrunner\u0007");
  assert.equal(
    titlebarSequence(1, "feature\u001B\u0007\u009C branch"),
    "\u001B]1;plrunner · feature branch\u0007",
  );
  assert.equal(
    titlebarSequence(0, "feature branch"),
    "\u001B]0;plrunner · feature branch\u0007",
  );
});

test("keeps host dependency and network diagnostics out of the config fields", () => {
  const fields = configFields(gitConfig);
  const view = render(
    <ConfigView
      draft={gitConfig}
      fields={fields}
      fieldIndex={fields.findIndex(({ key }) => key === "force_rebuild")}
      editing={null}
      hostInfo={{
        internetAvailable: true,
        dependencies: { git: true, docker: true, pnpm: true, uv: true },
      }}
    />,
  );
  const frame = view.lastFrame() ?? "";
  assert.match(frame, /Configuration · Space toggle/);
  assert.match(frame, /› Always run make deps: ✗/);
  assert.doesNotMatch(frame, /Network|Dependencies|Offline/);
});

test("keeps the offline note visible as the config fields scroll", () => {
  const fields = configFields(gitConfig);
  const props = {
    draft: { ...gitConfig, local_only: false },
    fields,
    editing: null,
    hostInfo: { internetAvailable: false },
    rows: 3,
  };
  const view = render(
    <ConfigView
      {...props}
      fieldIndex={fields.findIndex(({ key }) => key === "path")}
    />,
  );

  assert.match(view.lastFrame() ?? "", /Offline · Git skips network updates/);
  assert.match(view.lastFrame() ?? "", /› PrairieLearn path/);
  assert.doesNotMatch(view.lastFrame() ?? "", /Git updates/);

  view.rerender(
    <ConfigView
      {...props}
      fieldIndex={fields.findIndex(({ key }) => key === "git_updates")}
    />,
  );
  assert.match(view.lastFrame() ?? "", /Offline · Git skips network updates/);
  assert.match(
    view.lastFrame() ?? "",
    /› Git updates: ○ Watch  ○ Pull once  ● Local only/,
  );
  assert.doesNotMatch(view.lastFrame() ?? "", /Space cycle/);
});

test("shows the Docker image update date inline for the current or previewed tag", () => {
  const fields = configFields(dockerConfig);
  const hostInfo = {
    internetAvailable: true,
    dockerImages: [
      { tag: "us-prod-live" as const, updatedAt: "2026-10-26T12:00:00.000Z" },
      { tag: "latest" as const, updatedAt: "2026-10-23T12:00:00.000Z" },
    ],
  };
  const view = render(
    <ConfigView
      draft={dockerConfig}
      fields={fields}
      fieldIndex={0}
      editing={null}
      hostInfo={hostInfo}
    />,
  );
  assert.match(
    view.lastFrame() ?? "",
    /Image: us-prod-live · updated 2026-10-26/,
  );
  assert.doesNotMatch(view.lastFrame() ?? "", /2026-10-23/);

  view.rerender(
    <ConfigView
      draft={dockerConfig}
      fields={fields}
      fieldIndex={fields.findIndex(({ key }) => key === "image")}
      editing={{ key: "image", value: "latest", suggestionValue: null }}
      hostInfo={hostInfo}
    />,
  );
  assert.match(view.lastFrame() ?? "", /› Image: latest█ · updated 2026-10-23/);
  assert.doesNotMatch(view.lastFrame() ?? "", /2026-10-26/);
});

test("summarizes an active run on one line and prioritizes database isolation", () => {
  assert.equal(
    renderToString(<RunConfigBar config={gitConfig} />, { columns: 80 }),
    "db shared · git main · ✓ local only",
  );
  const longBranch = {
    ...gitConfig,
    local_only: false,
    branch: "a-branch-name-that-is-too-long-for-the-config-bar",
    isolated_database: "persistent" as const,
  };
  const narrow = renderToString(<RunConfigBar config={longBranch} />, {
    columns: 32,
  });
  assert.match(narrow, /^db isolated · ⊙ git a-branch.*…$/);
  assert.equal(
    renderToString(<RunConfigBar config={{ ...gitConfig, branch: null }} />),
    "db shared · git · ✓ local only",
  );
  assert.equal(
    renderToString(<RunConfigBar config={dockerConfig} />),
    "docker",
  );
});

test("offers repository branches while editing the branch field", () => {
  const fields = configFields(gitConfig);
  const view = render(
    <ConfigView
      draft={{ ...gitConfig, branch: null }}
      fields={fields}
      fieldIndex={fields.findIndex(({ key }) => key === "branch")}
      editing={{ key: "branch", value: "feat", suggestionValue: null }}
      hostInfo={{
        currentBranch: "main",
        localBranches: ["main", "feature/local"],
        remoteBranches: ["feature/remote"],
      }}
    />,
  );
  const frame = view.lastFrame() ?? "";
  assert.match(frame, /feature\/local · local/);
  assert.match(frame, /feature\/remote · origin/);
  assert.match(frame, /Current checkout \(main\)/);
  assert.match(frame, /Use “feat” as ref/);
});

test("offers directory autocomplete while editing path fields", () => {
  const fields = configFields(gitConfig);
  const view = render(
    <ConfigView
      draft={gitConfig}
      fields={fields}
      fieldIndex={fields.findIndex(({ key }) => key === "path")}
      editing={{
        key: "path",
        value: "/Users/example/Doc",
        suggestionValue: "/Users/example/Documents",
      }}
      hostInfo={null}
      directorySuggestions={[
        {
          label: "Documents",
          value: "/Users/example/Documents",
          hint: "directory",
        },
        { label: "Docker", value: "/Users/example/Docker", hint: "directory" },
      ]}
    />,
  );
  const frame = view.lastFrame() ?? "";
  assert.match(frame, /Tab complete/);
  assert.match(frame, /Documents · directory/);
  assert.match(frame, /Docker · directory/);
});

test("shows directory autocomplete progress and empty results", () => {
  const fields = configFields(gitConfig);
  const props = {
    draft: gitConfig,
    fields,
    fieldIndex: fields.findIndex(({ key }) => key === "path"),
    editing: {
      key: "path",
      value: "/Users/example/Doc",
      suggestionValue: null,
    },
    hostInfo: null,
  };
  const view = render(<ConfigView {...props} directorySuggestionsLoading />);
  assert.match(view.lastFrame() ?? "", /Loading directories…/);

  view.rerender(<ConfigView {...props} directorySuggestions={[]} />);
  assert.match(view.lastFrame() ?? "", /No matching directories/);
});

test("filters and classifies branch autocomplete suggestions", () => {
  const hostInfo = {
    currentBranch: "main",
    localBranches: ["main", "feature/local", "shared"],
    remoteBranches: ["shared", "release"],
  };

  const current = { label: "Current checkout (main)", value: "" };
  assert.deepEqual(branchSuggestions(hostInfo, "rel"), [
    current,
    { label: "release", value: "release", hint: "origin" },
    { label: "Use “rel” as ref", value: "rel" },
  ]);
  assert.deepEqual(branchSuggestions(hostInfo, "origin/release"), [
    current,
    { label: "release", value: "release", hint: "origin" },
  ]);
  assert.deepEqual(branchSuggestions(hostInfo, "main"), [
    current,
    { label: "main", value: "main", hint: "local" },
  ]);
  assert.deepEqual(branchSuggestions(hostInfo, "topic/new"), [
    current,
    { label: "Use “topic/new” as ref", value: "topic/new" },
  ]);
});

test("scrolls the complete merged log model without filtering", () => {
  const events: RunEvent[] = [
    event(1, "system"),
    event(2, "stdout"),
    event(3, "stderr"),
    event(4, "stdout"),
  ];
  assert.deepEqual(
    visibleLogEvents(events, 0, 10).map((item) => item.seq),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    visibleLogEvents(events, 1, 2).map((item) => item.seq),
    [2, 3],
  );
});

test("keeps normal output neutral and accents status, warnings, and errors", () => {
  assert.equal(
    logColor({ ...event(1, "system"), message: "starting git run" }),
    "cyan",
  );
  assert.equal(
    logColor({ ...event(2, "stdout"), message: "server ready" }),
    "green",
  );
  assert.equal(
    logColor({
      ...event(3, "system"),
      message: "warning: using offline defaults",
    }),
    "yellow",
  );
  assert.equal(
    logColor({ ...event(4, "stderr"), message: "command failed" }),
    "red",
  );
  assert.equal(
    logColor({
      ...event(5, "system"),
      phase: "failed",
      message: "managed instance exited with 130",
    }),
    "red",
  );
  assert.equal(
    logColor({
      ...event(6, "stdout"),
      message: "Compiling application modules",
    }),
    undefined,
  );
  assert.equal(
    logColor({
      ...event(7, "stderr"),
      message: "A tool wrote an ordinary diagnostic",
    }),
    undefined,
  );
});

test("indents wrapped log output past the event prefix", () => {
  const longEvent: RunEvent = {
    ...event(10_001, "stdout"),
    phase: "docker-daemon",
    message:
      "$ tsx watch --clear-screen=false --tsconfig src/tsconfig.json --include **/*.sql",
  };
  for (const [previousPhase, prefix] of [
    [undefined, "dock "],
    ["docker-daemon", "     "],
  ] as const) {
    const output = renderToString(
      <Box width={50}>
        <LogLine event={longEvent} previousPhase={previousPhase} />
      </Box>,
      { columns: 50 },
    );
    const lines = output.split("\n");

    assert.ok(lines.length > 1);
    assert.equal(lines[0]?.slice(0, 5), prefix);
    assert.equal(lines[0]?.[5], "$");
    for (const line of lines.slice(1)) assert.match(line, /^ {5}\S/);
  }
});

test("separates phase changes in live logs", () => {
  const events: RunEvent[] = [
    { ...event(1, "system"), phase: "preparing" },
    { ...event(2, "stdout"), phase: "preparing" },
    { ...event(3, "stdout"), phase: "server" },
  ];
  const output = renderToString(
    <Box flexDirection="column" width={30}>
      {events.map((item, index) => (
        <LogLine
          key={item.seq}
          event={item}
          previousPhase={events[index - 1]?.phase}
        />
      ))}
    </Box>,
    { columns: 30 },
  );

  assert.equal(output, "prep 1\n     2\n\nserv 3");
});

test("does not overlap mixed log events when a message wraps", () => {
  const events: RunEvent[] = [
    { ...event(544, "stdout"), message: "Exit status 130" },
    {
      ...event(545, "stdout"),
      message:
        "A long command with enough content that it wraps onto another terminal line",
    },
    { ...event(546, "stderr"), message: "make: *** [dev] Error 130" },
    {
      ...event(547, "system"),
      phase: "failed",
      message: "make dev exited with 130",
    },
  ];
  const output = renderToString(
    <Box
      width={70}
      height={5}
      flexDirection="column"
      overflow="hidden"
      contentOffsetY={1}
    >
      <Box flexDirection="column" flexShrink={0}>
        {events.map((item, index) => (
          <LogLine
            key={item.seq}
            event={item}
            previousPhase={events[index - 1]?.phase}
          />
        ))}
      </Box>
    </Box>,
    { columns: 70 },
  );

  assert.match(output, /^ {5}make: \*\*\* \[dev\] Error 130$/m);
  assert.match(output, /^fail make dev exited with 130$/m);
  assert.doesNotMatch(output, /Error 130\S/);
});

function event(seq: number, source: RunEvent["source"]): RunEvent {
  return {
    seq,
    source,
    timestamp: "2026-01-01T00:00:00.000Z",
    phase: "server",
    message: String(seq),
  };
}
