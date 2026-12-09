import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseArgs } from "../src/cli/cli.ts";

const execFile = promisify(execFileCallback);

test("Fish isolation completions are valid CLI arguments", async (t) => {
  try {
    await execFile("fish", ["--version"]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    t.skip("Fish is not installed");
    return;
  }
  const complete = async (input: string) => {
    const { stdout } = await execFile("fish", [
      "--no-config",
      "-c",
      "source $argv[1]; complete -C $argv[2]",
      path.resolve("completions/pl.fish"),
      input,
    ]);
    return stdout
      .trim()
      .split("\n")
      .map((line) => line.split("\t")[0]);
  };
  const modes = ["ephemeral", "main", "persistent"];
  assert.deepEqual(await complete("pl run --isolated-database "), modes);
  const withEquals = await complete("pl run --isolated-database=");
  assert.deepEqual(
    withEquals,
    modes.map((mode) => `--isolated-database=${mode}`),
  );
  assert.deepEqual(
    withEquals.map((arg) => parseArgs(["run", arg]).options.isolated_database),
    ["ephemeral", "off", "persistent"],
  );
  const positionals = await complete("pl run ");
  assert.ok(positionals.every((value) => !modes.includes(value)));
  assert.ok(
    (await complete("pl run --isolated-database --d")).includes("--detach"),
  );
  assert.equal(
    parseArgs(["run", "--isolated-database", "--detach"]).detach,
    true,
  );
});
