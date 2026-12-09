import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { Box, renderToString } from "ink";
import { render } from "ink-testing-library";
import {
  BackendView,
  LogLine,
  ProfileHeader,
  canRestart,
  logColor,
  relativeInstanceId,
  titlebarSequence,
  visibleLogEvents,
} from "../src/cli/tui.tsx";
import {
  branchSuggestions,
  ConfigView,
  configFields,
  displayProfileFieldValue,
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

test("renders the dashboard status summary", () => {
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
    /alpha · running · localhost:3000 · run 12345678/,
  );
});

test("navigates profiles in the corresponding direction and stops at the edges", () => {
  const instances: InstanceStatus[] = [
    { id: "one", name: "one", config: gitConfig, run: null },
    { id: "two", name: "two", config: dockerConfig, run: null },
    { id: "three", name: "three", config: gitConfig, run: null },
  ];
  const view = render(<ProfileHeader instance={instances[1]!} />);
  assert.match(view.lastFrame() ?? "", /two · stopped · localhost:3001/);
  assert.equal(relativeInstanceId(instances, "two", -1), "one");
  assert.equal(relativeInstanceId(instances, "two", 1), "three");
  assert.equal(relativeInstanceId(instances, "one", -1), null);
  assert.equal(relativeInstanceId(instances, "three", 1), null);
});

test("disables relative navigation when only one profile exists", () => {
  const instances = [{ id: "one", name: "main", config: gitConfig, run: null }];
  assert.equal(relativeInstanceId(instances, "one", -1), null);
  assert.equal(relativeInstanceId(instances, "one", 1), null);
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

test("exposes profile ports and displays the shared Git database as main", () => {
  assert.deepEqual(
    configFields(gitConfig)
      .slice(2, 4)
      .map((field) => field.key),
    ["port", "isolated_database"],
  );
  assert.equal(
    configFields(dockerConfig).some((field) => field.key === "port"),
    true,
  );
  const isolation = configFields(gitConfig).find(
    (field) => field.key === "isolated_database",
  );
  assert.ok(isolation);
  assert.deepEqual(isolation.choices, ["main", "persistent", "ephemeral"]);
  const draft = { name: "example", config: gitConfig };
  assert.equal(displayProfileFieldValue(draft, isolation.key), "main");
  const isolated = updateProfileField(draft, isolation, "ephemeral");
  assert.deepEqual(updateProfileField(isolated, isolation, "main"), draft);
});

test("shows backend recovery controls in a dedicated view", () => {
  const view = render(
    <BackendView
      connected={true}
      status={{
        backend: {
          running: true,
          pid: 123,
          protocolVersion: 3,
          packageVersion: "0.3.0",
        },
        instances: [],
      }}
      message="Backend restarted (pid 123)."
    />,
  );
  const frame = view.lastFrame() ?? "";
  assert.match(frame, /Backend controls/);
  assert.match(frame, /pid 123 · v0\.3\.0 · protocol 3/);
  assert.match(frame, /:backend kill/);
  assert.match(frame, /:backend clean-stop/);
  assert.match(frame, /:backend restart/);
  assert.match(frame, /:backend databases/);
  assert.match(
    frame,
    /leaves managed workers and PrairieLearn processes running/,
  );
  assert.match(
    frame,
    /stops all managed processes and the backend, then exits/,
  );
  assert.match(frame, /Backend restarted/);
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
  const view = render(<BackendView connected status={status} />);
  assert.doesNotMatch(view.lastFrame() ?? "", /prairielearn_run_a/);
  view.rerender(<BackendView connected status={status} showDatabases />);
  assert.match(
    view.lastFrame() ?? "",
    /scratch: prairielearn_run_a \(ephemeral; running\)/,
  );
  assert.match(view.lastFrame() ?? "", /docker: not managed/);
  view.rerender(
    <BackendView connected={false} status={status} showDatabases />,
  );
  assert.doesNotMatch(view.lastFrame() ?? "", /prairielearn_run_a/);
  assert.match(view.lastFrame() ?? "", /backend not connected/);
  view.rerender(
    <BackendView
      connected
      status={{
        ...status,
        instances: [
          { ...instance, run: { ...instance.run!, state: "stopped" } },
        ],
      }}
      showDatabases
    />,
  );
  assert.match(
    view.lastFrame() ?? "",
    /ephemeral; cleanup unknown; last run, stopped/,
  );
  for (const cleanupStatus of ["dropped", "drop_failed"] as const) {
    view.rerender(
      <BackendView
        connected
        status={{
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
        }}
        showDatabases
      />,
    );
    assert.match(
      view.lastFrame() ?? "",
      cleanupStatus === "dropped"
        ? /ephemeral; dropped;/
        : /ephemeral; drop failed;/,
    );
  }
  view.rerender(
    <BackendView
      connected
      status={{ ...status, instances: [] }}
      showDatabases
    />,
  );
  assert.match(view.lastFrame() ?? "", /No profiles configured/);
});

test("removes the user-home prefix from the titlebar", () => {
  assert.equal(
    titlebarSequence("/Users/example/Documents/PrairieLearn", "/Users/example"),
    "\u001B]0;Documents/PrairieLearn\u0007",
  );
});

test("hides configuration diagnostics until their field is highlighted", () => {
  const fields = configFields(gitConfig);
  const view = render(
    <ConfigView
      draft={gitConfig}
      fields={fields}
      fieldIndex={0}
      editing={null}
      hostInfo={{
        internetAvailable: true,
        currentBranch: "main",
        localBranches: ["main", "feature"],
      }}
    />,
  );
  const frame = view.lastFrame() ?? "";
  assert.match(frame, /Configuration · Enter edit/);
  assert.match(frame, /PrairieLearn path: \/PrairieLearn/);
  assert.doesNotMatch(frame, /Network:/);
  assert.doesNotMatch(frame, /Dependencies:/);
  assert.doesNotMatch(frame, /Current branch:/);
  assert.doesNotMatch(frame, /Available branches:/);
});

test("shows only the diagnostic relevant to the highlighted configuration field", () => {
  const fields = configFields(gitConfig);
  const hostInfo = {
    internetAvailable: true,
    dependencies: { git: true, docker: true, pnpm: true, uv: true },
    currentBranch: "main",
    localBranches: ["main", "feature"],
  };
  const view = render(
    <ConfigView
      draft={gitConfig}
      fields={fields}
      fieldIndex={1}
      editing={null}
      hostInfo={hostInfo}
    />,
  );

  assert.match(view.lastFrame() ?? "", /Current branch: main/);
  assert.match(view.lastFrame() ?? "", /Available branches: main, feature/);
  assert.doesNotMatch(view.lastFrame() ?? "", /Network:|Dependencies:/);

  view.rerender(
    <ConfigView
      draft={gitConfig}
      fields={fields}
      fieldIndex={4}
      editing={null}
      hostInfo={hostInfo}
    />,
  );
  assert.match(
    view.lastFrame() ?? "",
    /Dependencies: git:ok docker:ok pnpm:ok uv:ok/,
  );
  assert.doesNotMatch(
    view.lastFrame() ?? "",
    /Network:|Current branch:|Available branches:/,
  );

  view.rerender(
    <ConfigView
      draft={gitConfig}
      fields={fields}
      fieldIndex={5}
      editing={null}
      hostInfo={hostInfo}
    />,
  );
  assert.match(view.lastFrame() ?? "", /Network: online/);
  assert.doesNotMatch(
    view.lastFrame() ?? "",
    /Dependencies:|Current branch:|Available branches:/,
  );
});

test("shows Docker image details only while the image field is highlighted", () => {
  const fields = configFields(dockerConfig);
  const hostInfo = {
    internetAvailable: true,
    dockerImages: [
      { tag: "us-prod-live", updatedAt: "2026-10-26T12:00:00.000Z" },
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
  assert.doesNotMatch(view.lastFrame() ?? "", /Images:/);

  view.rerender(
    <ConfigView
      draft={dockerConfig}
      fields={fields}
      fieldIndex={1}
      editing={null}
      hostInfo={hostInfo}
    />,
  );
  assert.match(view.lastFrame() ?? "", /Images: us-prod-live \(2026-10-26\)/);
});

test("summarizes an active run on one line and prioritizes database isolation", () => {
  assert.equal(
    renderToString(
      <RunConfigBar config={{ ...gitConfig, no_watch_upstream: true }} />,
      { columns: 80 },
    ),
    "db main · ✗ watch upstream · git main · ✓ local only",
  );
  const longBranch = {
    ...gitConfig,
    branch: "a-branch-name-that-is-too-long-for-the-config-bar",
    isolated_database: "persistent" as const,
  };
  const narrow = renderToString(<RunConfigBar config={longBranch} />, {
    columns: 32,
  });
  assert.match(narrow, /^db persistent · ✓ watch upstream/);
  assert.equal(
    renderToString(<RunConfigBar config={{ ...gitConfig, branch: null }} />),
    "db main · ✓ watch upstream · git · ✓ local only",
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
      fieldIndex={1}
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
  assert.match(frame, /Use “feat” as branch\/ref · custom/);
});

test("offers directory autocomplete while editing path fields", () => {
  const view = render(
    <ConfigView
      draft={gitConfig}
      fields={configFields(gitConfig)}
      fieldIndex={0}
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
  const props = {
    draft: gitConfig,
    fields: configFields(gitConfig),
    fieldIndex: 0,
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

  assert.deepEqual(branchSuggestions(hostInfo, "rel"), [
    { label: "release", value: "release", hint: "origin" },
    { label: "Use “rel” as branch/ref", value: "rel", hint: "custom" },
  ]);
  assert.deepEqual(branchSuggestions(hostInfo, "origin/release"), [
    { label: "release", value: "release", hint: "origin" },
  ]);
  assert.deepEqual(branchSuggestions(hostInfo, "main"), [
    { label: "Current branch (main)", value: "", hint: "current" },
    { label: "Use “main” as branch/ref", value: "main", hint: "custom" },
  ]);
  assert.deepEqual(branchSuggestions(hostInfo, "topic/new"), [
    {
      label: "Use “topic/new” as branch/ref",
      value: "topic/new",
      hint: "custom",
    },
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
    ...event(304, "stdout"),
    message:
      "$ tsx watch --clear-screen=false --tsconfig src/tsconfig.json --include **/*.sql",
  };
  const output = renderToString(
    <Box width={50}>
      <LogLine event={longEvent} />
    </Box>,
    { columns: 50 },
  );
  const lines = output.split("\n");

  assert.ok(lines.length > 1);
  assert.equal(lines[0]?.slice(0, 18), " 304 server       ");
  for (const line of lines.slice(1)) assert.match(line, /^ {18}/);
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
    { ...event(547, "system"), message: "make dev exited with 130" },
  ];
  const output = renderToString(
    <Box
      width={70}
      height={4}
      flexDirection="column"
      overflow="hidden"
      contentOffsetY={1}
    >
      <Box flexDirection="column" flexShrink={0}>
        {events.map((item) => (
          <LogLine key={item.seq} event={item} />
        ))}
      </Box>
    </Box>,
    { columns: 70 },
  );

  assert.match(output, /^ 546 server {7}make: \*\*\* \[dev\] Error 130$/m);
  assert.match(output, /^ 547 server {7}make dev exited with 130$/m);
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
