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
import { runtimePaths } from "../src/system/paths.ts";
import type { GitLaunchConfig, SupervisorStatus } from "../src/core/types.ts";

test(
  "database panel recovers from a failed poll without leaving the backend view",
  { timeout: 10_000 },
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-tui-db-"));
    const previousRuntime = process.env.PRAIRIELEARN_RUNTIME_DIR;
    const previousState = process.env.PRAIRIELEARN_STATE_DIR;
    process.env.PRAIRIELEARN_RUNTIME_DIR = directory;
    process.env.PRAIRIELEARN_STATE_DIR = path.join(directory, "state");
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
          name: "scratch",
          config,
          unresolvedDatabases: [
            {
              runId: "older-run",
              database: {
                name: "prairielearn_older_test",
                ephemeral: true,
                cleanupStatus: "drop_failed",
              },
            },
          ],
          run: {
            config,
            instanceId: "scratch",
            runId: "run-1",
            runDir: "/runs/run-1",
            workerSocket: "/tmp/worker.sock",
            state: "stopped",
            pid: 10,
            childPid: null,
            startedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            exitCode: 0,
            errorCode: null,
            errorMessage: null,
            database: { name: "prairielearn_scratch_test", ephemeral: true },
          },
        },
      ],
    };
    let polls = 0;
    let failStatusPolls = true;
    let stopRequests = 0;
    let finishCache: (() => void) | undefined;
    const cacheRequests: unknown[] = [];
    const dropRequests: unknown[] = [];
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
          payload?: unknown;
        };
        if (request.type === "backend.status") polls += 1;
        if (request.type === "backend.clearCache") {
          cacheRequests.push(request.payload);
          finishCache = () =>
            socket.end(
              `${JSON.stringify({ protocol: PROTOCOL_VERSION, id: request.id, ok: true, result: { cleared: true, path: "/pl/.turbo/cache" } })}\n`,
            );
        } else if (request.type === "backend.dropDatabases") {
          dropRequests.push(request.payload);
          socket.end(
            `${JSON.stringify({ protocol: PROTOCOL_VERSION, id: request.id, ok: true, result: { dropped: ["prairielearn_scratch_test", "prairielearn_older_test"], failed: [] } })}\n`,
          );
        } else if (request.type === "instance.stop") {
          stopRequests += 1;
          socket.end(
            `${JSON.stringify({ protocol: PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "STOP_TIMEOUT", message: "clean stop timed out" } })}\n`,
          );
        } else if (request.type === "backend.status" && failStatusPolls) {
          socket.end(
            `${JSON.stringify({ protocol: PROTOCOL_VERSION, id: request.id, ok: false, error: { code: "INTERNAL_ERROR", message: "transient status failure" } })}\n`,
          );
        } else {
          const result =
            request.type === "hello"
              ? status.backend
              : request.type === "logs.tail"
                ? []
                : request.type === "host.inspect"
                  ? {
                      buildCaches: [
                        {
                          path: "/pl/.turbo/cache",
                          profiles: [{ id: "scratch", name: "scratch" }],
                        },
                      ],
                    }
                  : status;
          socket.end(
            `${JSON.stringify({ protocol: PROTOCOL_VERSION, id: request.id, ok: true, result })}\n`,
          );
        }
      });
    });
    let view: ReturnType<typeof render> | undefined;
    const waitUntil = async (predicate: () => boolean) => {
      const deadline = Date.now() + 5_000;
      while (!predicate()) {
        assert.ok(
          Date.now() < deadline,
          view?.lastFrame() ?? "UI did not become ready",
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(runtimePaths().backendSocket, resolve);
      });
      view = render(<App />);
      await waitUntil(() =>
        /scratch · stopped · localhost:3000/.test(view?.lastFrame() ?? ""),
      );
      view.stdin.write(":backend");
      view.stdin.write("\r");
      await waitUntil(() => {
        const frame = view?.lastFrame() ?? "";
        return (
          /transient status failure/.test(frame) &&
          /^Linked databases\n  Database details unavailable · backend not connected$/m.test(
            frame,
          )
        );
      });
      assert.match(view.lastFrame() ?? "", /backend not connected/);
      // Keep the failure active until React has rendered it, then recover.
      failStatusPolls = false;
      await waitUntil(() => {
        const frame = view?.lastFrame() ?? "";
        return (
          polls >= 2 &&
          /prairielearn_scratch_test/.test(frame) &&
          /^Linked build caches\n  scratch$/m.test(frame) &&
          /Running · pid \d+/.test(frame) &&
          !/transient status failure/.test(frame)
        );
      });
      assert.match(
        view.lastFrame() ?? "",
        /^Backend controls\n  \[ Running · pid 100 · vtest · protocol \d+ \]$/m,
      );
      assert.doesNotMatch(view.lastFrame() ?? "", /transient status failure/);
      status.instances[0]!.run!.state = "running";
      view.stdin.write("\u001b[B".repeat(7));
      await waitUntil(() => /› Clean stop/.test(view?.lastFrame() ?? ""));
      view.stdin.write("\r");
      const cleanStopPrompt =
        /Stop all managed instances and the backend\?[\s\S]*\[y\/N\]/;
      await waitUntil(() => cleanStopPrompt.test(view?.lastFrame() ?? ""));
      view.stdin.write("\r");
      await waitUntil(() => !cleanStopPrompt.test(view?.lastFrame() ?? ""));
      assert.equal(stopRequests, 0);
      view.stdin.write("\r");
      await waitUntil(() => cleanStopPrompt.test(view?.lastFrame() ?? ""));
      view.stdin.write("y");
      await waitUntil(() =>
        /clean stop timed out/.test(view?.lastFrame() ?? ""),
      );
      const pollsAfterFailure = polls;
      await waitUntil(
        () =>
          polls >= pollsAfterFailure + 2 &&
          /Running · pid \d+/.test(view?.lastFrame() ?? ""),
      );
      assert.match(view.lastFrame() ?? "", /clean stop timed out/);
      status.instances[0]!.run!.state = "stopped";
      view.stdin.write("\u001b[A".repeat(3));
      await waitUntil(() =>
        /^› scratch \(clear cache\)$/m.test(view?.lastFrame() ?? ""),
      );
      view.stdin.write("\r");
      await waitUntil(() =>
        /Clear the Turbo build cache at “\/pl\/\.turbo\/cache”\?[\s\S]*\[y\/N\]/.test(
          view?.lastFrame() ?? "",
        ),
      );
      assert.deepEqual(cacheRequests, []);
      view.stdin.write("Y");
      await waitUntil(() => cacheRequests.length === 1);
      view.stdin.write("\r");
      view.stdin.write(":backend clear-cache");
      view.stdin.write("\r");
      await waitUntil(() =>
        /Wait for the backend action to finish/.test(view?.lastFrame() ?? ""),
      );
      assert.deepEqual(cacheRequests, [
        { instanceId: "scratch", expectedPath: "/pl/.turbo/cache" },
      ]);
      finishCache?.();
      finishCache = undefined;
      await waitUntil(() =>
        /Cleared shared build cache/.test(view?.lastFrame() ?? ""),
      );
      assert.deepEqual(cacheRequests, [
        { instanceId: "scratch", expectedPath: "/pl/.turbo/cache" },
      ]);
      view.stdin.write("\u001b[A");
      await waitUntil(() =>
        /› Drop linked isolated databases/.test(view?.lastFrame() ?? ""),
      );
      view.stdin.write("\r");
      const dropPrompt =
        /Permanently drop these isolated databases\?\n  prairielearn_scratch_test\n  prairielearn_older_test[\s\S]*\[y\/N\]/;
      await waitUntil(() => dropPrompt.test(view?.lastFrame() ?? ""));
      view.stdin.write("n");
      await waitUntil(() => !dropPrompt.test(view?.lastFrame() ?? ""));
      assert.deepEqual(dropRequests, []);
      view.stdin.write("\r");
      await waitUntil(() => dropPrompt.test(view?.lastFrame() ?? ""));
      view.stdin.write("y");
      await waitUntil(() =>
        /Dropped 2 linked databases\./.test(view?.lastFrame() ?? ""),
      );
      assert.deepEqual(dropRequests, [
        {
          targets: [
            {
              instanceId: "scratch",
              runId: "run-1",
              name: "prairielearn_scratch_test",
            },
            {
              instanceId: "scratch",
              runId: "older-run",
              name: "prairielearn_older_test",
            },
          ],
        },
      ]);
      view.stdin.write(":back");
      view.stdin.write("\r");
      await waitUntil(() =>
        /scratch · stopped · localhost:3000/.test(view?.lastFrame() ?? ""),
      );
      view.stdin.write(":delete");
      view.stdin.write("\r");
      await waitUntil(() =>
        /Persistent databases are kept/.test(view?.lastFrame() ?? ""),
      );
    } finally {
      finishCache?.();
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
