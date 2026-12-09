import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  eventLogFile,
  formatRunEvent,
  readEventLog,
} from "../worker/event-log.js";

export async function openRunLog(
  runDir: string,
  withTerminal: (callback: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const events = await readEventLog(eventLogFile(runDir)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  if (events.length === 0) throw new Error("This run has no retained logs.");

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pl-log-"));
  const file = path.join(directory, "run.log");
  try {
    const lines = events.map((event, index) =>
      formatRunEvent(event, events[index - 1]?.phase),
    );
    await fs.writeFile(file, `${lines.join("\n")}\n`, {
      mode: 0o600,
    });
    await withTerminal(() => runEditor(file));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function runEditor(file: string): Promise<void> {
  const editor =
    process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
  return new Promise((resolve, reject) => {
    // The local editor setting can include arguments. Pass the generated
    // filename as a shell argument so its contents cannot become shell code.
    const child = spawn(
      "/bin/sh",
      ["-c", `${editor} "$1"`, "pl-editor", file],
      {
        stdio: "inherit",
      },
    );
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Log editor exited with ${signal ?? code}.`));
    });
  });
}
