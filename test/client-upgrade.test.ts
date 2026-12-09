import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { requestBackend } from "../src/cli/client.ts";
import { PROTOCOL_VERSION } from "../src/core/protocol.ts";
import { runtimePaths } from "../src/system/paths.ts";

for (const legacyProtocol of [3, 4])
  test(
    `hands off a v${legacyProtocol} backend without stopping instances`,
    { timeout: 15_000 },
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), "pl-client-upgrade-test-"),
      );
      const previousRuntime = process.env.PRAIRIELEARN_RUNTIME_DIR;
      const previousState = process.env.PRAIRIELEARN_STATE_DIR;
      process.env.PRAIRIELEARN_RUNTIME_DIR = path.join(directory, "runtime");
      process.env.PRAIRIELEARN_STATE_DIR = path.join(directory, "state");
      const paths = runtimePaths();
      const requests: Array<{ protocol: number; type: string }> = [];
      const legacy = net.createServer((socket) => {
        socket.setEncoding("utf8");
        let buffer = "";
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          const newline = buffer.indexOf("\n");
          if (newline < 0) return;
          const request = JSON.parse(buffer.slice(0, newline)) as {
            protocol: number;
            id: string;
            type: string;
          };
          requests.push({ protocol: request.protocol, type: request.type });
          socket.end(
            `${JSON.stringify({ protocol: legacyProtocol, id: request.id, ok: true, result: {} })}\n`,
          );
          if (request.type === "backend.shutdown") legacy.close();
        });
      });
      try {
        await Promise.all([
          fs.mkdir(process.env.PRAIRIELEARN_RUNTIME_DIR),
          fs.mkdir(process.env.PRAIRIELEARN_STATE_DIR),
        ]);
        await fs.writeFile(
          paths.stateFile,
          JSON.stringify({
            schemaVersion: legacyProtocol,
            migratedLegacyConfig: true,
            instances: [
              {
                id: "main",
                name: "main",
                history: [],
                currentRun: null,
                config: {
                  mode: "git",
                  path: "/pl",
                  branch: null,
                  port: 3000,
                  isolated_database: legacyProtocol === 3 ? true : "persistent",
                  force_rebuild: false,
                  local_only: true,
                  no_watch_upstream: true,
                  quiet: false,
                },
              },
            ],
          }),
        );
        await new Promise<void>((resolve, reject) => {
          legacy.once("error", reject);
          legacy.listen(paths.backendSocket, resolve);
        });
        const status = await requestBackend(
          "status.get",
          {},
          { timeoutMs: 5_000 },
        );
        assert.equal(status.backend.protocolVersion, PROTOCOL_VERSION);
        assert.equal(
          status.instances[0]?.config.mode === "git" &&
            status.instances[0].config.isolated_database,
          "persistent",
        );
        assert.deepEqual(requests, [
          { protocol: PROTOCOL_VERSION, type: "hello" },
          { protocol: legacyProtocol, type: "backend.shutdown" },
        ]);
      } finally {
        await requestBackend(
          "backend.shutdown",
          {},
          { autoStart: false, timeoutMs: 2_000 },
        ).catch(() => undefined);
        if (legacy.listening)
          await new Promise<void>((resolve) => legacy.close(() => resolve()));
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
