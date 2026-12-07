import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/system/process.ts";

test(
  "command timeouts kill descendants that keep output streams open",
  { timeout: 5000 },
  async () => {
    const script = `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
console.log(child.pid);
child.unref();`;
    const result = await runCommand(process.execPath, ["-e", script], {
      timeoutMs: 500,
    });
    const pid = Number(result.stdout.trim());
    try {
      assert.ok(pid > 1);
      assert.equal(result.status, 124);
      assert.match(result.stderr, /timed out after 500ms/);
      const childState = await runCommand(
        "ps",
        ["-o", "stat=", "-p", String(pid)],
        { timeoutMs: 1000 },
      );
      assert.ok(
        childState.status !== 0 || childState.stdout.trim().startsWith("Z"),
        "the timed-out command left a live descendant",
      );
    } finally {
      if (pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* The timeout already killed it. */
        }
      }
    }
  },
);
