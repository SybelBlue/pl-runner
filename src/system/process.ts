import { spawn } from "node:child_process";
import type { CommandResult } from "../core/types.js";
import { stripOsc11 } from "./format.js";
import { withoutVirtualEnv } from "./path.js";

type RunCommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
};

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function runCommand(
  command: string,
  args: string[] = [],
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: withoutVirtualEnv(options.env),
      detached: options.timeoutMs !== undefined,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: CommandResult) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      stderr += `${error.message}\n`;
      finish({ status: 127, stdout, stderr });
    });
    child.on("close", (code, signal) => {
      finish({
        status: signal ? signalStatus(signal) : (code ?? 1),
        stdout,
        stderr,
      });
    });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              /* The process may already be gone. */
            }
          }
        }
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        finish({
          status: 124,
          stdout,
          stderr: `${stderr}\n${command} timed out after ${options.timeoutMs}ms`,
        });
      }, options.timeoutMs);
    }
    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

export type InteractiveProcessOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  quiet?: boolean;
  onExitRequest?: (terminate: (signal?: NodeJS.Signals) => void) => void;
  onSpawn?: (pid: number | undefined) => void;
  onOutput?: (source: "stdout" | "stderr", chunk: string) => void;
  handleSignals?: boolean;
};

export function runInteractiveProcess(
  command: string,
  args: string[],
  options: InteractiveProcessOptions = {},
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: withoutVirtualEnv(options.env),
      detached: true,
      stdio: ["inherit", "pipe", "pipe"],
    });
    options.onSpawn?.(child.pid);

    let interruptCount = 0;
    let resolved = false;

    const terminate = (signal: NodeJS.Signals = "SIGTERM") => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {
            // Process may already be gone.
          }
        }
      }
    };

    options.onExitRequest?.(terminate);

    const onSigint = () => {
      interruptCount += 1;
      terminate(interruptCount === 1 ? "SIGINT" : "SIGTERM");
    };
    if (options.handleSignals !== false) process.on("SIGINT", onSigint);

    const forward = (source: "stdout" | "stderr", chunk: Buffer | string) => {
      options.onOutput?.(source, String(chunk));
      if (!options.quiet) process.stdout.write(stripOsc11(String(chunk)));
    };
    child.stdout.on("data", (chunk) => forward("stdout", chunk));
    child.stderr.on("data", (chunk) => forward("stderr", chunk));
    child.on("error", () => {
      cleanup();
      resolved = true;
      resolve(127);
    });
    child.on("close", (code, signal) => {
      cleanup();
      if (resolved) return;
      if (interruptCount > 0) {
        resolve(130);
        return;
      }
      resolve(signal ? signalStatus(signal) : (code ?? 1));
    });

    function cleanup() {
      if (options.handleSignals !== false) process.off("SIGINT", onSigint);
    }
  });
}

function signalStatus(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  return 1;
}
