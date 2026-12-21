import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import React from "react";
import { render } from "ink-testing-library";
import { App } from "../src/cli/tui.tsx";
import { PROTOCOL_VERSION } from "../src/core/protocol.ts";
import type {
  GitLaunchConfig,
  InstanceStatus,
  LaunchConfig,
  SupervisorStatus,
} from "../src/core/types.ts";
import { runtimePaths } from "../src/system/paths.ts";

test(
  "navigates tabs with inline config, live logs, and per-profile saves",
  {
    timeout: 20_000,
  },
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-tui-tabs-"));
    const checkout = path.join(directory, "checkout");
    await fs.mkdir(path.join(checkout, "child"), { recursive: true });
    const previousRuntime = process.env.PRAIRIELEARN_RUNTIME_DIR;
    const previousState = process.env.PRAIRIELEARN_STATE_DIR;
    process.env.PRAIRIELEARN_RUNTIME_DIR = directory;
    process.env.PRAIRIELEARN_STATE_DIR = path.join(directory, "state");
    const config: GitLaunchConfig = {
      mode: "git",
      path: path.join(directory, "check"),
      branch: "main",
      port: 3000,
      isolated_database: "off",
      force_rebuild: false,
      local_only: true,
      no_watch_upstream: true,
      quiet: true,
    };
    const longName = "feature branch with a deliberately long tab name";
    const names = [
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "feature alternate",
      longName,
      "omega",
    ];
    const status: SupervisorStatus = {
      backend: {
        running: true,
        pid: 100,
        protocolVersion: PROTOCOL_VERSION,
        packageVersion: "test",
      },
      instances: names.map((name, index) => {
        const id = String(index);
        const profileConfig = { ...config, port: config.port + index };
        return {
          id,
          name,
          config: profileConfig,
          run: {
            runId: `run-${id}`,
            instanceId: id,
            runDir: `/runs/${id}`,
            workerSocket: "/tmp/worker.sock",
            config: {
              ...profileConfig,
              path: "/run-snapshot",
              branch: "run-ref",
            },
            state: index === 1 ? "running" : "stopped",
            pid: 1,
            childPid: null,
            startedAt: "",
            updatedAt: "",
            exitCode: null,
            errorCode: null,
            errorMessage: null,
          },
        };
      }),
    };
    let finishSave: (() => void) | undefined;
    let saveCount = 0;
    let rejectSaveFor: string | undefined;
    let internetAvailable = true;
    let backendInspections = 0;
    const mutations: string[] = [];
    const starts: unknown[] = [];
    const stops: string[] = [];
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
          payload: {
            instanceId: string;
            name: string;
            config: LaunchConfig;
            path?: string;
            includeBuildCaches?: boolean;
          };
        };
        const reply = (result: unknown) =>
          socket.end(
            `${JSON.stringify({
              protocol: PROTOCOL_VERSION,
              id: request.id,
              ok: true,
              result,
            })}\n`,
          );
        const { type, payload } = request;
        if (type === "hello") reply(status.backend);
        else if (type === "status.get" || type === "backend.status")
          reply(status);
        else if (type === "instance.get")
          reply(status.instances.find(({ id }) => id === payload.instanceId));
        else if (type === "host.inspect") {
          if (!payload.path) backendInspections += 1;
          reply({
            dependencies: { git: true, docker: false, pnpm: true, uv: true },
            internetAvailable,
            currentBranch: "main",
            localBranches: ["main", "feature"],
            ...(payload.includeBuildCaches
              ? {
                  buildCaches: [
                    {
                      path: "/main/.turbo/cache",
                      profiles: [
                        { id: "0", name: "alpha" },
                        { id: "1", name: "beta" },
                      ],
                    },
                    {
                      path: "/branch/.turbo/cache",
                      profiles: [{ id: "2", name: "gamma" }],
                    },
                    {
                      path: "/other/.turbo/cache",
                      profiles: [{ id: "7", name: "omega" }],
                    },
                  ],
                }
              : {}),
          });
        } else if (type === "logs.tail")
          reply(
            Array.from({ length: 40 }, (_, index) => ({
              seq: index + 1,
              phase: "run",
              source: "stdout",
              message:
                index === 39
                  ? `Tail of run ${payload.instanceId}`
                  : `Log entry ${index + 1} for run ${payload.instanceId}`,
            })),
          );
        else if (type === "instance.update") {
          mutations.push(type);
          saveCount += 1;
          const save = () => {
            const instance = status.instances.find(
              ({ id }) => id === payload.instanceId,
            )!;
            instance.name = payload.name;
            if (instance.config.mode !== payload.config.mode)
              instance.alternateConfig = instance.config;
            instance.config = payload.config;
            reply(instance);
          };
          if (saveCount === 1) finishSave = save;
          else if (rejectSaveFor === payload.instanceId) {
            rejectSaveFor = undefined;
            socket.end(
              `${JSON.stringify({
                protocol: PROTOCOL_VERSION,
                id: request.id,
                ok: false,
                error: {
                  code: "INVALID_CONFIG",
                  message: "The save was rejected",
                },
              })}\n`,
            );
          } else save();
        } else if (type === "instance.create") {
          mutations.push(type);
          const created: InstanceStatus = {
            id: "created",
            name: payload.name,
            config: payload.config,
            run: null,
          };
          status.instances.push(created);
          reply(created);
        } else if (type === "instance.delete") {
          mutations.push(type);
          status.instances = status.instances.filter(
            ({ id }) => id !== payload.instanceId,
          );
          reply({ deletedId: payload.instanceId });
        } else if (type === "instance.start") {
          mutations.push(type);
          starts.push(payload);
          reply(null);
        } else if (type === "instance.stop") {
          mutations.push(type);
          stops.push(payload.instanceId);
          reply(null);
        } else reply(null);
      });
    });

    let view: ReturnType<typeof render> | undefined;
    let exited = false;
    const terminalProfileNames: (string | undefined)[] = [];
    const setTerminalTitle = (profileName?: string) => {
      terminalProfileNames.push(profileName);
    };
    function Dashboard() {
      React.useEffect(() => {
        exited = false;
        return () => {
          exited = true;
        };
      }, []);
      return <App setTerminalTitle={setTerminalTitle} />;
    }
    const frame = () => view?.lastFrame() ?? "";
    const waitFor = async (
      condition: RegExp | (() => boolean),
      timeout = 3_000,
    ) => {
      const deadline = Date.now() + timeout;
      const ready =
        typeof condition === "function"
          ? condition
          : () => condition.test(frame());
      while (!ready()) {
        assert.ok(Date.now() < deadline, frame());
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(runtimePaths().backendSocket, resolve);
      });
      view = render(<Dashboard />);
      const key = (input: string) => view!.stdin.write(input);
      const left = "\u001b[D";
      const right = "\u001b[C";
      const command = (input: string) => {
        key(`:${input}`);
        key("\r");
      };
      const resize = (columns: number, rows: number) => {
        Object.defineProperties(view!.stdout, {
          columns: { configurable: true, value: columns },
          rows: { configurable: true, value: rows },
        });
        view!.stdout.emit("resize");
      };
      const tabStrip = () => frame().split("\n")[0] ?? "";
      await waitFor(/Tail of run 0/);
      await waitFor(() => terminalProfileNames.at(-1) === "alpha");
      assert.deepEqual(terminalProfileNames, [undefined, "alpha"]);
      resize(144, 28);
      await waitFor(/Configuration.*Live logs/);
      assert.match(tabStrip(), /\[alpha\].*omega\s+\(settings\)\s*$/);
      resize(80, 24);
      await waitFor(/epsilon.*›/);
      assert.match(tabStrip(), /\[alpha\].*beta.*gamma.*delta.*epsilon.*›/);

      command("h");
      await waitFor(/Brackets mark shortcuts/);
      assert.match(frame(), /:\[r\]un \[--allow-pull-failure\]/);
      key(":b");
      await waitFor(/:\[b\]ackend · Open backend controls/);
      key("\u001b[A");
      await waitFor(/› :back · Return from help or settings/);
      key("\r");
      await waitFor(/Tail of run 0/);

      key(":");
      await waitFor(/:\[l\]ogs · Open retained logs in your editor/);
      key("back[<65;80;20Mend ");
      await waitFor(/databases · Jump to linked databases/);
      key("\u001b[B");
      await waitFor(/› databases · Jump to linked databases/);
      key("\u001b[B");
      await waitFor(/› restart · Restart the backend and preserve instances/);
      key("\t");
      await waitFor(/:backend restart█/);
      assert.doesNotMatch(frame(), /Backend controls/);
      key("\u001b");
      await waitFor(/:logs open in editor/);

      key(":t");
      await waitFor(/:\[t\]ab · Switch to a named profile/);
      key("\t");
      await waitFor(/:tab █/);
      key("feature");
      await waitFor(/feature alternate · stopped/);
      key("\u001b[B");
      await waitFor(/› feature alternate · stopped/);
      key("\u001b[B");
      await waitFor(
        /› feature branch with a deliberately long tab name · stopped/,
      );
      assert.match(frame(), /stopped · localhost:/);
      key("\r");
      await waitFor(() => terminalProfileNames.at(-1) === longName);
      assert.match(tabStrip(), /‹/);
      key(right);
      await waitFor(() => /\[omega\]/.test(tabStrip()));
      key(right);
      await waitFor(/Running · pid \d+/);
      assert.match(tabStrip(), /omega\s+\[settings\]\s*$/);
      assert.match(
        frame(),
        /UI\n› Auto-save · On\nLinked databases\n  alpha: main/,
      );
      await waitFor(/^Linked build caches\n  shared: alpha, beta$/m);

      resize(64, 6);
      await waitFor(
        () =>
          /› Auto-save · On\nLinked databases\n  alpha: main[^\n]*\n  beta: main/.test(
            frame(),
          ) && /PgUp\/PgDn databases/.test(frame()),
      );
      key("\u001b[6~");
      await waitFor(/Linked databases\n  gamma: main[^\n]*\n  delta: main/);
      assert.doesNotMatch(frame(), /alpha: main/);
      command("b databases");
      await waitFor(/alpha: main/);
      key(" ");
      key("\r");
      key("\u001b[A");
      await waitFor(/› Auto-save · On/);
      key("\u001b[B");
      await waitFor(/› alpha: main \(shared;/);
      key("\r");
      await waitFor(/The PrairieLearn config for this run is unavailable/);
      key("\u001b[B".repeat(names.length));
      await waitFor(
        /Linked build caches\n› shared: alpha, beta \(clear cache\)\n  gamma\n/,
      );
      key("\u001b[6~");
      await waitFor(/^› omega \(clear cache\)$/m);
      key("\r");
      await waitFor(
        /Clear the Turbo build cache at “\/other\/\.turbo\/cache”\?/,
      );
      key("n");
      await waitFor(() => !/\[y\/N\]/.test(frame()));
      resize(144, 28);

      key(right);
      await waitFor(/Tail of run 0/);
      assert.match(tabStrip(), /\[alpha\]/);
      key(left);
      await waitFor(/Running · pid \d+/);
      key(left);
      await waitFor(() => /\[omega\]/.test(tabStrip()));

      resize(64, 15);
      command("tab alpha");
      await waitFor(/› Profile name: alpha/);
      await waitFor(/Always run make deps: ✗/);
      assert.match(
        frame(),
        /\nProfile\n[\s\S]*\nRuntime\n[\s\S]*Postgres DB[^\n]*\nSource\n[\s\S]*Always run make deps/,
      );
      assert.doesNotMatch(frame(), /Live logs/);

      resize(64, 21);
      await waitFor(/Tail of run 0/);
      assert.match(frame(), /Profile name: alpha/);
      assert.match(frame(), /Configuration[\s\S]*Live logs · Following/);
      key("\u001b[H");
      await waitFor(/Log entry 1 for run 0/);
      assert.match(frame(), /Log entry 2 for run 0/);
      key("\u001b[F");
      await waitFor(/Tail of run 0/);

      for (const shortcut of ["s", "x", "r", "b", "n", "q", "\u007f"])
        key(shortcut);
      assert.deepEqual(mutations, []);

      key("\r");
      await waitFor(/alpha█/);
      key("-ed[<65;80;20Mited");
      await waitFor(/alpha-edited█/);
      key("\r");
      await waitFor(/› Profile name: alpha\s*$/m);
      assert.match(tabStrip(), /\[alpha\]/);
      assert.doesNotMatch(frame(), /Saving…/);
      await waitFor(/Saving…/);
      assert.match(tabStrip(), /\[alpha…\]/);
      assert.match(frame(), /› Profile name: alpha-edited/);
      assert.equal(terminalProfileNames.at(-1), "alpha");
      key(right);
      await waitFor(/Log entry 31 for run 1/);
      assert.match(
        frame(),
        /db shared · git run-ref[^\n]*\nLive logs · Following/,
      );
      assert.doesNotMatch(frame(), /\/run-snapshot|Configuration/);
      assert.match(frame(), /Tail of run 1/);
      key("\r");
      key(" ");
      assert.doesNotMatch(frame(), /█/);
      assert.equal(saveCount, 1);
      assert.ok(finishSave);
      finishSave();
      finishSave = undefined;
      await waitFor(/alpha-edited/);
      key(left);
      await waitFor(
        () =>
          /\[alpha-edited\]/.test(tabStrip()) &&
          /stopped · localhost:/.test(frame()),
      );
      await waitFor(() => terminalProfileNames.at(-1) === "alpha-edited");
      assert.equal(status.instances[0]?.config.quiet, true);

      key("\u001b[B");
      await waitFor(/› Mode: ● Git  ○ Docker/);
      const beforeFastSave = view.frames.length;
      key(right);
      await waitFor(
        () =>
          saveCount === 2 &&
          /› Mode: ○ Git  ● Docker/.test(frame()) &&
          !/Saving…/.test(frame()),
      );
      assert.match(frame(), /←\/→ or Space toggle/);
      for (const rendered of view.frames.slice(beforeFastSave)) {
        assert.doesNotMatch(rendered, /Saving…/);
        assert.doesNotMatch(rendered.split("\n")[0] ?? "", /\[alpha\S*…\]/);
      }
      assert.match(frame(), /Course path:/);
      assert.equal(status.instances[0]?.config.port, config.port);
      assert.equal(status.instances[0]?.config.quiet, true);
      key(" ");
      await waitFor(
        () =>
          saveCount === 3 &&
          /› Mode: ● Git  ○ Docker/.test(frame()) &&
          !/Saving…/.test(frame()),
      );
      assert.deepEqual(status.instances[0]?.config, config);

      key("\u001b[B".repeat(3));
      await waitFor(/› PrairieLearn path/);
      key("\r");
      await waitFor(/checkout · directory/);
      key("\t");
      await waitFor(/child · directory/);
      key("\r");
      await waitFor(() => saveCount === 4 && !/█|Saving…/.test(frame()));
      assert.equal(status.instances[0]?.config.mode, "git");
      assert.equal(
        (status.instances[0]?.config as GitLaunchConfig).path,
        checkout,
      );

      const beforeBranch = saveCount;
      key("\u001b[B");
      await waitFor(/› Checkout: main · worktree/);
      key("\r");
      await waitFor(/Current checkout \(main\)/);
      key("\r");
      await waitFor(/› Checkout: main · worktree/);
      assert.equal(saveCount, beforeBranch);
      assert.equal(
        (status.instances[0]?.config as GitLaunchConfig).branch,
        "main",
      );
      key("\r");
      await waitFor(/Current checkout \(main\)/);
      key("\u001b[B");
      await waitFor(/› Current checkout \(main\)/);
      key("\r");
      await waitFor(
        () => saveCount === beforeBranch + 1 && !/█|Saving…/.test(frame()),
      );
      assert.equal(
        (status.instances[0]?.config as GitLaunchConfig).branch,
        null,
      );
      await waitFor(/› Checkout: Current checkout \(main\)/);
      key("\r");
      await waitFor(/› Current checkout \(main\)/);
      key("\u001b[B");
      await waitFor(/› main · local/);
      key("\r");
      await waitFor(
        () =>
          saveCount === beforeBranch + 2 &&
          /› Checkout: main · worktree/.test(frame()) &&
          !/Saving…/.test(frame()),
      );
      assert.equal(
        (status.instances[0]?.config as GitLaunchConfig).branch,
        "main",
      );

      resize(104, 16);
      key("\u001b[A".repeat(2));
      await waitFor(/› Postgres DB: ● Shared  ○ Isolated  ○ Ephemeral/);
      assert.match(frame(), /←\/→ or Space cycle/);
      const beforeDatabase = saveCount;
      const databaseModes = [
        {
          arrow: left,
          label: /› Postgres DB: ○ Shared  ○ Isolated  ● Ephemeral/,
          value: "ephemeral",
        },
        {
          arrow: left,
          label: /› Postgres DB: ○ Shared  ● Isolated  ○ Ephemeral/,
          value: "persistent",
        },
        {
          arrow: right,
          label: /› Postgres DB: ○ Shared  ○ Isolated  ● Ephemeral/,
          value: "ephemeral",
        },
        {
          arrow: right,
          label: /› Postgres DB: ● Shared  ○ Isolated  ○ Ephemeral/,
          value: "off",
        },
      ];
      for (const [index, { arrow, label, value }] of databaseModes.entries()) {
        key(arrow);
        await waitFor(
          () =>
            saveCount === beforeDatabase + index + 1 &&
            label.test(frame()) &&
            !/Saving…/.test(frame()),
        );
        assert.equal(
          (status.instances[0]?.config as GitLaunchConfig).isolated_database,
          value,
        );
      }
      resize(64, 16);

      const beforeFlags = saveCount;
      key("\u001b[B".repeat(4));
      await waitFor(/› Always run make deps: ✗/);
      key(" ");
      await waitFor(
        () =>
          saveCount === beforeFlags + 1 &&
          /› Always run make deps: ✓/.test(frame()) &&
          !/Saving…/.test(frame()),
      );
      assert.equal(
        (status.instances[0]?.config as GitLaunchConfig).force_rebuild,
        true,
      );
      key("\u001b[A");
      await waitFor(/› Git updates: ○ Watch  ○ Pull once  ● Local only/);
      key(right);
      await waitFor(
        () =>
          saveCount === beforeFlags + 2 &&
          /› Git updates: ● Watch  ○ Pull once  ○ Local only/.test(frame()) &&
          !/Saving…/.test(frame()),
      );
      const savedConfig = () => status.instances[0]?.config as GitLaunchConfig;
      assert.equal(savedConfig().local_only, false);
      assert.equal(savedConfig().no_watch_upstream, false);
      key(" ");
      await waitFor(
        () =>
          saveCount === beforeFlags + 3 &&
          /› Git updates: ○ Watch  ● Pull once  ○ Local only/.test(frame()) &&
          !/Saving…/.test(frame()),
      );
      assert.equal(savedConfig().local_only, false);
      assert.equal(savedConfig().no_watch_upstream, true);
      key("\r");
      await waitFor(/↑\/↓ choose · Enter save/);
      key(left);
      await waitFor(/› Git updates: ● Watch  ○ Pull once  ○ Local only/);
      assert.equal(saveCount, beforeFlags + 3);
      internetAvailable = false;
      await waitFor(/Offline · Git skips network updates/, 7_000);
      assert.match(
        frame(),
        /› Git updates: ○ Watch  ○ Pull once  ● Local only/,
      );
      assert.doesNotMatch(frame(), /↑\/↓ choose · Enter save/);

      key(right);
      key(" ");
      key("\r");
      key("\u001b[A");
      await waitFor(/› Checkout: main · worktree/);
      key("\u001b[A".repeat(5));
      await waitFor(/› Profile name: alpha-edited/);
      assert.match(frame(), /Offline · Git skips network updates/);
      assert.doesNotMatch(frame(), /Dependencies/);
      assert.equal(saveCount, beforeFlags + 3);
      assert.equal(savedConfig().local_only, false);
      assert.equal(savedConfig().no_watch_upstream, true);

      internetAvailable = true;
      const previousBackendInspections = backendInspections;
      command("b");
      await waitFor(
        () =>
          backendInspections > previousBackendInspections &&
          /Dependencies: git ✓ · docker ✗ · pnpm ✓ · uv ✓/.test(frame()),
      );
      command("t alpha-edited");
      await waitFor(
        () =>
          /› Profile name: alpha-edited/.test(frame()) &&
          !/Offline/.test(frame()),
      );
      key("\u001b[B".repeat(6));
      await waitFor(/› Git updates: ○ Watch  ● Pull once  ○ Local only/);
      key("\u001b[A".repeat(6));
      await waitFor(/› Profile name: alpha-edited/);

      rejectSaveFor = "0";
      key("\r");
      await waitFor(/alpha-edited█/);
      key("-retry");
      await waitFor(/alpha-edited-retry█/);
      key("\r");
      await waitFor(/The save was rejected/);
      command("backend clean-stop");
      await waitFor(/Clean stop blocked by failed saves for “alpha-edited”/);
      assert.doesNotMatch(frame(), /:q!/);
      command("start");
      await waitFor(/Finish saving this profile/);
      assert.doesNotMatch(mutations.join(), /instance.start/);
      command("retry-save");
      await waitFor(
        () =>
          status.instances[0]?.name === "alpha-edited-retry" &&
          /stopped · localhost:/.test(frame()),
      );

      key(":r");
      await waitFor(/:\[r\]un · Start the selected profile/);
      key("\t");
      await waitFor(/:run █/);
      await waitFor(
        /--allow-pull-failure · Continue starting if Git pull fails/,
      );
      key("\u001b");
      await waitFor(/:logs open in editor/);
      command("r --allow-pull-failure");
      await waitFor(() => starts.length === 1);
      assert.deepEqual(starts, [{ instanceId: "0", allowPullFailure: true }]);

      command("n docker");
      await waitFor(/stopped · localhost:3008/);
      assert.equal(status.instances.at(-1)?.config.mode, "docker");
      command("b");
      await waitFor(/^Linked databases$/m);
      await waitFor(/^Linked build caches\n  shared: alpha, beta$/m);
      key("\u001b[B".repeat(names.length + 1));
      await waitFor(/^› shared: alpha, beta \(clear cache\)$/m);
      key("\r");
      await waitFor(
        /Clear the Turbo build cache at “\/main\/\.turbo\/cache”\?/,
      );
      key("n");
      await waitFor(() => !/\[y\/N\]/.test(frame()));
      command("backend clear-cache");
      await waitFor(/^Select a Git profile first\.$/m);
      assert.doesNotMatch(frame(), /\[y\/N\]/);
      command("back");
      await waitFor(/stopped · localhost:3008/);
      const deletePrompt = /Delete “server-1”[\s\S]*\[y\/N\]/;
      for (const cancel of ["\r", "n", "\u001b"]) {
        command("delete");
        await waitFor(deletePrompt);
        key(":r");
        key(cancel);
        await waitFor(/:logs open in editor/);
        assert.match(frame(), /stopped · localhost:3008/);
      }
      assert.doesNotMatch(mutations.join(), /instance.delete/);
      command("delete");
      await waitFor(deletePrompt);
      key("y");
      key("y");
      await waitFor(
        () =>
          status.instances.length === names.length &&
          /stopped · localhost:/.test(frame()),
      );
      assert.equal(status.instances.length, names.length);
      assert.equal(starts.length, 1);
      assert.equal(
        mutations.filter((type) => type === "instance.delete").length,
        1,
      );

      command("t beta");
      await waitFor(
        () =>
          /\[beta\]/.test(tabStrip()) && /running · localhost:/.test(frame()),
      );
      command("s");
      await waitFor(() => stops.length === 1);
      assert.deepEqual(stops, ["1"]);

      resize(120, 26);
      command("settings");
      await waitFor(/Auto-save · On/);
      key(" ");
      await waitFor(/Auto-save · Off/);
      command("back");
      await waitFor(
        () =>
          /\[beta\]/.test(tabStrip()) && /running · localhost:/.test(frame()),
      );

      const editName = async (saved: string, suffix: string) => {
        command(`tab ${saved}`);
        await waitFor(() => frame().includes(`› Profile name: ${saved}`));
        key("\r");
        await waitFor(/Enter apply · Esc cancel/);
        key(suffix);
        await waitFor(() => frame().includes(`${saved}${suffix}█`));
        key("\r");
        await waitFor(() =>
          frame().includes(`› Profile name: ${saved}${suffix}`),
        );
      };
      const beforeManual = saveCount;
      await editName("alpha-edited-retry", "-manual");
      await editName("gamma", "-manual");
      assert.equal(saveCount, beforeManual);
      command("tab alpha-edited-retry");
      await waitFor(/› Profile name: alpha-edited-retry-manual/);
      assert.match(tabStrip(), /gamma\+/);
      assert.match(frame(), /:w write · :revert discard/);

      const guardedExits = [":q", ":qa", "\u0003", "\u001b"];
      for (const [index, input] of guardedExits.entries()) {
        const target = index % 2 === 0 ? "gamma" : "alpha-edited-retry";
        command(`tab ${target}`);
        await waitFor(() =>
          frame().includes(`› Profile name: ${target}-manual`),
        );
        if (input.startsWith(":")) command(input.slice(1));
        else key(input);
        await waitFor(
          /Quit blocked by unsaved edits for “alpha-edited-retry”, “gamma”/,
        );
        assert.equal(exited, false);
      }
      command("backend clean-stop");
      await waitFor(/Clean stop blocked by unsaved edits/);
      command("run");
      await waitFor(/Finish saving this profile with :w/);
      assert.equal(starts.length, 1);

      rejectSaveFor = "0";
      command("w");
      await waitFor(/The save was rejected · :w retry/);
      assert.equal(status.instances[0]?.name, "alpha-edited-retry");
      command("w");
      await waitFor(
        () =>
          status.instances[0]?.name === "alpha-edited-retry-manual" &&
          /stopped · localhost:/.test(frame()),
      );
      assert.equal(status.instances[2]?.name, "gamma");
      assert.equal(saveCount, beforeManual + 2);
      command("w");
      await waitFor(/No changes to write/);
      assert.equal(saveCount, beforeManual + 2);

      command("tab gamma");
      await waitFor(/› Profile name: gamma-manual/);
      key("\u001b[B");
      await waitFor(/› Mode: ● Git  ○ Docker/);
      key(right);
      await waitFor(/› Mode: ○ Git  ● Docker/);
      assert.match(frame(), /Profile name: gamma-manual/);
      key("\u001b[B".repeat(5));
      await waitFor(/› Skip image pulls: ✗/);
      key(" ");
      await waitFor(/› Skip image pulls: ✓/);
      key("\u001b[A".repeat(5));
      await waitFor(/› Mode: ○ Git  ● Docker/);
      key(left);
      await waitFor(/before switching modes with unsaved mode-specific edits/);
      assert.match(frame(), /› Mode: ○ Git  ● Docker/);
      command("revert");
      await waitFor(/› Mode: ● Git  ○ Docker/);
      assert.equal(saveCount, beforeManual + 2);

      await editName("alpha-edited-retry-manual", "-flush");
      await editName("gamma", "-flush");
      rejectSaveFor = "0";
      command("settings");
      await waitFor(/Auto-save · Off/);
      key("\r");
      await waitFor(/Auto-save · On/);
      await waitFor(() => saveCount === beforeManual + 4);
      command("back");
      await waitFor(
        () =>
          status.instances[2]?.name === "gamma-flush" &&
          /stopped · localhost:/.test(frame()),
      );
      command("tab alpha-edited-retry-manual");
      await waitFor(/The save was rejected/);
      command("retry-save");
      await waitFor(
        () =>
          status.instances[0]?.name === "alpha-edited-retry-manual-flush" &&
          /stopped · localhost:/.test(frame()),
      );

      command("settings");
      await waitFor(/Auto-save · On/);
      key(" ");
      await waitFor(/Auto-save · Off/);
      await editName("gamma-flush", "-discard");
      command("qa!");
      await waitFor(() => exited);
      assert.equal(status.instances[2]?.name, "gamma-flush");

      view = render(<Dashboard />);
      await waitFor(/stopped · localhost:/);
      command("settings");
      await waitFor(/Auto-save · Off/);
      const settingsFile = path.join(
        runtimePaths().stateDir,
        "dashboard-settings.json",
      );
      await fs.rm(settingsFile);
      await fs.mkdir(settingsFile);
      key(" ");
      await waitFor(/Could not save Auto-save/);
      assert.match(frame(), /Auto-save · Off/);
      assert.deepEqual(await fs.readdir(runtimePaths().stateDir), [
        "dashboard-settings.json",
      ]);
      command("q");
      await waitFor(() => exited);
    } finally {
      finishSave?.();
      view?.unmount();
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      if (previousRuntime === undefined)
        delete process.env.PRAIRIELEARN_RUNTIME_DIR;
      else process.env.PRAIRIELEARN_RUNTIME_DIR = previousRuntime;
      if (previousState === undefined)
        delete process.env.PRAIRIELEARN_STATE_DIR;
      else process.env.PRAIRIELEARN_STATE_DIR = previousState;
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
