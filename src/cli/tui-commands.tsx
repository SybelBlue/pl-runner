import React from "react";
import { Box, Text } from "ink";
import { instanceNameKey } from "../core/instances.js";
import type { BackendPayload } from "../core/protocol.js";
import type { InstanceStatus } from "../core/types.js";
import { windowStart } from "./tui-config.js";

type CommandHint = {
  name: string;
  hint: string;
  hasArguments?: true;
  shortcut?: string;
  legacyName?: string;
};
type CommandCompletion = { label: string; value: string; hint: string };

const COMMANDS: CommandHint[] = [
  { name: "logs", shortcut: "l", hint: "Open retained logs in your editor" },
  {
    name: "tab",
    shortcut: "t",
    hint: "Switch to a named profile",
    hasArguments: true,
  },
  { name: "new", shortcut: "n", hint: "Create a profile", hasArguments: true },
  {
    name: "run",
    shortcut: "r",
    legacyName: "start",
    hint: "Start the selected profile",
    hasArguments: true,
  },
  { name: "stop", shortcut: "s", hint: "Stop the selected instance" },
  { name: "restart", hint: "Restart the selected running instance" },
  { name: "settings", hint: "Open dashboard settings" },
  {
    name: "backend",
    shortcut: "b",
    hint: "Open backend controls",
    hasArguments: true,
  },
  { name: "delete", hint: "Delete a stopped profile and its logs" },
  { name: "w", hint: "Write the selected profile’s changes" },
  { name: "retry-save", hint: "Retry the selected profile’s failed save" },
  { name: "revert", hint: "Discard the selected profile’s changes" },
  { name: "back", hint: "Return from help or settings" },
  {
    name: "help",
    shortcut: "h",
    hint: "Show the command and navigation reference",
  },
  { name: "q", hint: "Quit when all profiles are saved" },
  { name: "qa", hint: "Quit when all profiles are saved" },
  { name: "q!", hint: "Discard all unsaved edits and quit" },
  { name: "qa!", hint: "Discard all unsaved edits and quit" },
];

export const BACKEND_ACTIONS = [
  { name: "databases", hint: "Toggle linked database details" },
  { name: "restart", hint: "Restart the backend and preserve instances" },
  { name: "kill", hint: "Force-kill only the backend" },
  { name: "clean-stop", hint: "Stop all instances and the backend, then quit" },
  {
    name: "clear-cache",
    hint: "Clear the selected profile’s shared build cache",
  },
] as const;

const PROFILE_MODES = [
  { name: "git", hint: "Create a Git profile" },
  { name: "docker", hint: "Create a Docker profile" },
];

const START_FLAGS = [
  {
    name: "--allow-pull-failure",
    hint: "Continue starting if Git pull fails",
    key: "allowPullFailure",
  },
  {
    name: "--start-docker-daemon",
    hint: "Start the Docker daemon if needed",
    key: "startDockerDaemon",
  },
] as const;

type StartOptions = Pick<
  BackendPayload<"instance.start">,
  (typeof START_FLAGS)[number]["key"]
>;

export function startOptions(args: string): StartOptions | null {
  const options: StartOptions = {};
  for (const word of args.trim().split(/\s+/u).filter(Boolean)) {
    const flag = START_FLAGS.find(({ name }) => name === word);
    if (!flag) return null;
    options[flag.key] = true;
  }
  return options;
}

function matchesAlias({ shortcut, legacyName }: CommandHint, word: string) {
  return word === shortcut || word === legacyName;
}

export function resolveCommandVerb(word: string): string {
  return COMMANDS.find((command) => matchesAlias(command, word))?.name ?? word;
}

export function commandLabel(name: string): string {
  const shortcut = COMMANDS.find((command) => command.name === name)?.shortcut;
  return `:${shortcut ? name.replace(shortcut, `[${shortcut}]`) : name}`;
}

export function completeCommand(
  input: string,
  profiles: InstanceStatus[],
): CommandCompletion[] {
  const [, word = "", args] =
    /^(\S*)(?:\s+(.*))?$/u.exec(input.trimStart()) ?? [];
  const verb = word.toLocaleLowerCase();
  if (args === undefined) {
    return matchingHints(COMMANDS, verb).map(
      ({ name, hint, hasArguments }) => ({
        label: commandLabel(name),
        value: hasArguments ? `${name} ` : name,
        hint,
      }),
    );
  }

  switch (resolveCommandVerb(verb)) {
    case "backend":
      return completeArgument(BACKEND_ACTIONS, args, "backend ");
    case "new":
      return completeArgument(PROFILE_MODES, args, "new ");
    case "tab":
      return completeArgument(
        profiles.map(({ name, config, run }) => ({
          name,
          hint: `${run?.state ?? "stopped"} · localhost:${config.port}`,
        })),
        args,
        "tab ",
      );
    case "run": {
      const partial = /\S*$/u.exec(args)?.[0] ?? "";
      const previous = args.slice(0, args.length - partial.length);
      const used = startOptions(previous);
      if (!used) return [];
      return completeArgument(
        START_FLAGS.filter(({ key }) => !used[key]),
        partial,
        `run ${previous}`,
      );
    }
    default:
      return [];
  }
}

function completeArgument(
  choices: readonly CommandHint[],
  input: string,
  prefix: string,
): CommandCompletion[] {
  return matchingHints(choices, input).map(({ name, hint }) => ({
    label: name,
    value: prefix + name,
    hint,
  }));
}

function matchingHints(
  choices: readonly CommandHint[],
  input: string,
): CommandHint[] {
  const filter = instanceNameKey(input);
  const matches = choices.filter(
    ({ name, shortcut, legacyName }) =>
      instanceNameKey(name).startsWith(filter) ||
      shortcut === filter ||
      legacyName?.startsWith(filter),
  );
  const exact = matches.findIndex(
    (choice) =>
      instanceNameKey(choice.name) === filter || matchesAlias(choice, filter),
  );
  if (exact > 0) matches.unshift(...matches.splice(exact, 1));
  return matches;
}

export function CommandCompletions({
  completions,
  selectedValue,
  rows,
}: {
  completions: CommandCompletion[];
  selectedValue: string | null;
  rows: number;
}): React.ReactElement | null {
  if (!completions.length || rows <= 0) return null;
  const selected = completions.findIndex(
    ({ value }) => value === selectedValue,
  );
  const start = windowStart(completions.length, selected, rows);
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      aria-role="listbox"
      aria-label="Command completions"
    >
      {completions
        .slice(start, start + rows)
        .map(({ label, hint, value }, index) => {
          const highlighted = start + index === selected;
          return (
            <Box
              key={value}
              height={1}
              overflow="hidden"
              aria-role="option"
              aria-state={{ selected: highlighted }}
            >
              <Text wrap="truncate-end">
                <Text
                  bold={highlighted}
                  color={highlighted ? "cyan" : undefined}
                >
                  {highlighted ? "› " : "  "}
                  {label}
                </Text>
                <Text dimColor> · {hint}</Text>
              </Text>
            </Box>
          );
        })}
      <Text wrap="truncate-end" dimColor>
        ↑/↓ select · Enter run · Tab complete · Esc cancel
      </Text>
    </Box>
  );
}
