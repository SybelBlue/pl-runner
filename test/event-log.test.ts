import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EventLog,
  formatRunEvent,
  omitDependencyPackageChanges,
  readEventLog,
  readEvents,
  sanitizeTerminalText,
} from "../src/worker/event-log.ts";
import type { RunEvent } from "../src/core/types.ts";

test("formats every run phase with a five-column lowercase prefix", () => {
  const prefixes = {
    preparing: "prep ",
    starting: "boot ",
    running: "run  ",
    stopping: "stop ",
    stopped: "done ",
    failed: "fail ",
    support: "svcs ",
    dependencies: "deps ",
    server: "serv ",
    "docker-daemon": "dock ",
    cleanup: "cln  ",
    "unrecognized-phase": "???? ",
  };
  for (const [phase, prefix] of Object.entries(prefixes)) {
    const formatted = formatRunEvent({ ...event(10_001, "message"), phase });
    assert.equal(formatted.slice(0, 5), prefix);
    assert.equal(formatted.slice(5), "message");
  }
});

test("only labels the first event in each consecutive group", () => {
  const phases = ["preparing", "preparing", "server", "server", "preparing"];
  const lines = phases.map((phase, index) =>
    formatRunEvent(
      { ...event(index + 1, "message"), phase },
      phases[index - 1],
    ),
  );

  assert.deepEqual(lines, [
    "prep message",
    "     message",
    "\nserv message",
    "     message",
    "\nprep message",
  ]);
});

test("sanitizes terminal control sequences", () => {
  assert.equal(
    sanitizeTerminalText("red\x1b[31m!\x1b[0m\x1b]11;#fff\x07"),
    "red!",
  );
  assert.equal(
    sanitizeTerminalText("\x1b]11;?\x1b\\first\x1b]11;?\x1b\\ second\x1b[6n"),
    "first second",
  );
  assert.equal(
    sanitizeTerminalText(
      String.raw`\u001b]11;?\u0007\u001b[33mwarning\x1b[0m\u001b[6n`,
    ),
    "warning",
  );
});

test("persists sequenced stdout and stderr events", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-event-log-test-"),
  );
  try {
    const file = path.join(directory, "events.jsonl");
    const log = new EventLog(file, "run");
    await log.initialize();
    await log.append("stdout", "server", "one\ntwo\n");
    await log.append("stderr", "server", String.raw`\u001b[33mthree\u001b[0m`);
    await log.append("stderr", "server", "\x1b]11;?\x07\x1b[6n");
    await log.flush();
    assert.doesNotMatch(
      await fs.readFile(file, "utf8"),
      /\[33m|\[0m|\]11;|\[6n/,
    );
    const events = await readEvents(file, 10);
    assert.deepEqual(
      events.map(({ seq, source, message }) => ({ seq, source, message })),
      [
        { seq: 1, source: "stdout", message: "one" },
        { seq: 2, source: "stdout", message: "two" },
        { seq: 3, source: "stderr", message: "three" },
      ],
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("cleans retained traceback styles while preserving bracketed text", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-event-log-test-"),
  );
  try {
    const file = path.join(directory, "events.jsonl");
    const events = [
      event(
        1,
        '  f"[0m[1;4;33mDuplicate params variable name: [0m[1;4;33m{[0m[1;4mname[0m[1;4;33m}"[0m',
      ),
      event(2, String.raw`\u001b[31mValueError\u001b[0m: invalid`),
      event(3, "rate(requests[5m]) and [0m]"),
      event(4, "[31mrate(requests[5m])[0m"),
    ];
    await fs.writeFile(
      file,
      events.map((item) => JSON.stringify(item)).join("\n"),
    );

    assert.deepEqual(await readEventLog(file), [
      { ...events[0], message: '  f"Duplicate params variable name: {name}"' },
      { ...events[1], message: "ValueError: invalid" },
      events[2],
      { ...events[3], message: "rate(requests[5m])" },
    ]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("omits uv's dependency package-change list", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "pl-event-log-test-"),
  );
  try {
    const file = path.join(directory, "events.jsonl");
    const log = new EventLog(file, "run");
    await log.initialize();
    await log.append(
      "stderr",
      "dependencies",
      "Installed 131 packages in 1.30s\n",
    );
    await log.append(
      "stderr",
      "dependencies",
      "Bytecode compiled 12102 files in 5.54s\n",
    );
    await log.append(
      "stderr",
      "dependencies",
      " \n+ typing-extensions==4.16.0\n",
    );
    await log.append(
      "stderr",
      "dependencies",
      " + typing-inspection==0.4.2\n0\n + wrapt==2.4.1\n",
    );
    await log.append(
      "stdout",
      "dependencies",
      "Tasks: 48 successful, 48 total\n",
    );
    await log.append("stderr", "dependencies", "a later diagnostic\n");
    await log.flush();

    const events = await readEvents(file, 20);
    assert.deepEqual(
      events.map((event) => event.message),
      [
        "Installed 131 packages in 1.30s",
        "Bytecode compiled 12102 files in 5.54s",
        "Tasks: 48 successful, 48 total",
        "a later diagnostic",
      ],
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("omits dependency package changes from existing event logs", () => {
  const events: RunEvent[] = [
    event(1, "Installed 2 packages in 10ms"),
    event(2, "Bytecode compiled 20 files in 5ms"),
    event(3, "+ first==1.0"),
    event(4, ".1"),
    { ...event(5, "build complete"), source: "stdout" },
  ];

  assert.deepEqual(
    omitDependencyPackageChanges(events).map((item) => item.seq),
    [1, 2, 5],
  );
});

function event(seq: number, message: string): RunEvent {
  return {
    seq,
    timestamp: "2026-01-01T00:00:00.000Z",
    source: "stderr",
    phase: "dependencies",
    message,
  };
}
