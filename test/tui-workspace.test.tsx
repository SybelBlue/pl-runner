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
  "navigates tabs with inline config, live logs, and per-profile autosave",
  {
    timeout: 15_000,
  },
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-tui-tabs-"));
    const previousRuntime = process.env.PRAIRIELEARN_RUNTIME_DIR;
    process.env.PRAIRIELEARN_RUNTIME_DIR = directory;
    const config: GitLaunchConfig = {
      mode: "git",
      path: "/profile-config",
      branch: null,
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
            config: { ...profileConfig, path: "/run-snapshot" },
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
    let rejectSave = false;
    const mutations: string[] = [];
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
          payload: { instanceId: string; name: string; config: LaunchConfig };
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
        else if (type === "status.get") reply(status);
        else if (type === "logs.tail")
          reply([
            {
              seq: 1,
              phase: "run",
              source: "stdout",
              message: `Tail of run ${payload.instanceId}`,
            },
          ]);
        else if (type === "instance.update") {
          mutations.push(type);
          saveCount += 1;
          const save = () => {
            const instance = status.instances.find(
              ({ id }) => id === payload.instanceId,
            )!;
            instance.name = payload.name;
            instance.config = payload.config;
            reply(instance);
          };
          if (saveCount === 1) finishSave = save;
          else if (rejectSave) {
            rejectSave = false;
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
          reply(null);
        } else reply(null);
      });
    });

    let view: ReturnType<typeof render> | undefined;
    const frame = () => view?.lastFrame() ?? "";
    const waitFor = async (pattern: RegExp) => {
      const deadline = Date.now() + 3_000;
      while (!pattern.test(frame())) {
        assert.ok(Date.now() < deadline, frame());
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(runtimePaths().backendSocket, resolve);
      });
      view = render(<App />);
      const key = (input: string) => view!.stdin.write(input);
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
      await waitFor(/Tail of run 0/);
      resize(120, 28);
      await waitFor(/Configuration.*Live logs/);
      resize(80, 24);
      await waitFor(/epsilon.*›/);
      const tabStrip = () => frame().split("\n")[1] ?? "";
      assert.match(tabStrip(), /\[alpha\].*beta.*gamma.*delta.*epsilon.*›/);

      key(":");
      await waitFor(/› :logs · Open retained logs in your editor/);
      key("backend ");
      await waitFor(/› databases · Toggle linked database details/);
      key("\u001b[B");
      await waitFor(/› restart · Restart the backend and preserve instances/);
      key("\t");
      await waitFor(/:backend restart█/);
      assert.doesNotMatch(frame(), /Backend controls/);
      key("\u001b");
      await waitFor(/:logs open in editor/);

      key(":ta");
      await waitFor(/› :tab · Switch to a named profile/);
      key("\t");
      await waitFor(/:tab █/);
      key("feature");
      await waitFor(/› feature alternate · stopped/);
      key("\u001b[B");
      await waitFor(
        /› feature branch with a deliberately long tab name · stopped/,
      );
      assert.match(frame(), /alpha · stopped/);
      key("\r");
      await waitFor(/long tab name · stopped/);
      assert.match(tabStrip(), /‹/);
      key("\u001b[C");
      await waitFor(/omega · stopped/);
      key("\u001b[C");
      assert.match(frame(), /omega · stopped/);
      key("\u001b[D");
      await waitFor(/long tab name · stopped/);

      resize(64, 16);
      command("tab alpha");
      await waitFor(/Tail of run 0/);
      assert.match(frame(), /Profile name: alpha/);
      assert.match(frame(), /Configuration[\s\S]*Live logs · Following/);

      for (const shortcut of ["s", "x", "r", "b", "n", "q", "\u007f"])
        key(shortcut);
      assert.deepEqual(mutations, []);

      key("\r");
      await waitFor(/alpha█/);
      key("-edited");
      await waitFor(/alpha-edited█/);
      key("\r");
      await waitFor(/Saving…/);
      key("\u001b[C");
      await waitFor(/Tail of run 1/);
      assert.match(frame(), /Read-only/);
      assert.match(frame(), /PrairieLearn path: \/run-snapshot/);
      key("\r");
      assert.doesNotMatch(frame(), /█/);
      assert.ok(finishSave);
      finishSave();
      finishSave = undefined;
      await waitFor(/alpha-edited/);
      key("\u001b[D");
      await waitFor(/alpha-edited · stopped/);
      assert.equal(status.instances[0]?.config.quiet, true);

      rejectSave = true;
      key("\r");
      await waitFor(/alpha-edited█/);
      key("-retry");
      await waitFor(/alpha-edited-retry█/);
      key("\r");
      await waitFor(/The save was rejected/);
      command("start");
      await waitFor(/Finish saving this profile/);
      assert.doesNotMatch(mutations.join(), /instance.start/);
      command("retry-save");
      await waitFor(/alpha-edited-retry · stopped/);

      command("new docker");
      await waitFor(/server-1 · stopped · localhost:3008/);
      assert.equal(status.instances.at(-1)?.config.mode, "docker");
      command("delete");
      await waitFor(/Delete “server-1”/);
      assert.doesNotMatch(mutations.join(), /instance.delete/);
      command("confirm");
      await waitFor(/alpha-edited-retry · stopped/);
      assert.equal(status.instances.length, names.length);
    } finally {
      finishSave?.();
      view?.unmount();
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      if (previousRuntime === undefined)
        delete process.env.PRAIRIELEARN_RUNTIME_DIR;
      else process.env.PRAIRIELEARN_RUNTIME_DIR = previousRuntime;
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
