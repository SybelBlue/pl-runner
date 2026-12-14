import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import React from "react";
import { render } from "ink-testing-library";
import { App } from "../src/cli/tui.tsx";
import { requestBackend } from "../src/cli/client.ts";

test(
  "a deliberate backend kill pauses database polling until restart",
  { timeout: 20_000 },
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-tui-kill-"));
    const previous = {
      PRAIRIELEARN_RUNTIME_DIR: process.env.PRAIRIELEARN_RUNTIME_DIR,
      PRAIRIELEARN_STATE_DIR: process.env.PRAIRIELEARN_STATE_DIR,
      PRAIRIELEARN_PREVIOUS_CONFIG_FILE:
        process.env.PRAIRIELEARN_PREVIOUS_CONFIG_FILE,
    };
    Object.assign(process.env, {
      PRAIRIELEARN_RUNTIME_DIR: directory,
      PRAIRIELEARN_STATE_DIR: path.join(directory, "state"),
      PRAIRIELEARN_PREVIOUS_CONFIG_FILE: path.join(directory, "missing.yaml"),
    });
    let view: ReturnType<typeof render> | undefined;
    const waitUntil = async (pattern: RegExp) => {
      const deadline = Date.now() + 7000;
      while (!pattern.test(view?.lastFrame() ?? "")) {
        assert.ok(
          Date.now() < deadline,
          view?.lastFrame() ?? "UI did not become ready",
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    try {
      await requestBackend("status.get", {});
      view = render(<App />);
      await waitUntil(/No profiles configured · :new/);
      view.stdin.write(":backend");
      view.stdin.write("\r");
      await waitUntil(/^Linked databases\n  No profiles configured\.$/m);
      view.stdin.write("\u001b[B".repeat(2));
      await waitUntil(/› Force-kill · Keeps runs/);
      view.stdin.write("\r");
      await waitUntil(/Backend killed/);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.match(view.lastFrame() ?? "", /Backend killed/);
      assert.match(
        view.lastFrame() ?? "",
        /^Backend controls · Not connected$/m,
      );
      assert.doesNotMatch(
        view.lastFrame() ?? "",
        /pl-runner backend is not running/,
      );
      view.stdin.write(":settings");
      view.stdin.write("\r");
      await waitUntil(/\[settings\]/);
      await waitUntil(/› Auto-save · On/);
      view.stdin.write(" ");
      await waitUntil(/Auto-save · Off/);
      assert.match(
        view.lastFrame() ?? "",
        /^Backend controls · Not connected$/m,
      );
      view.stdin.write(":backend restart");
      view.stdin.write("\r");
      await waitUntil(/Backend restarted/);
      assert.match(
        view.lastFrame() ?? "",
        /^Backend controls\n  \[ Running · pid \d+ · v[^\n]+ · protocol \d+ \]$/m,
      );
      assert.match(view.lastFrame() ?? "", /› Restart · Keeps runs/);
      assert.match(view.lastFrame() ?? "", /Auto-save · Off/);
      assert.match(
        view.lastFrame() ?? "",
        /^Linked databases\n  No profiles configured\.$/m,
      );
    } catch (error) {
      const log = await fs
        .readFile(path.join(directory, "state", "backend.log"), "utf8")
        .catch(() => "no backend log");
      throw new Error(log, { cause: error });
    } finally {
      view?.unmount();
      await requestBackend("backend.shutdown", {}, { autoStart: false }).catch(
        () => undefined,
      );
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
