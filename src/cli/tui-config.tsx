import React from "react";
import { Box, Text } from "ink";
import {
  DATABASE_ISOLATION_MODES,
  databaseIsolationLabel,
  parseDatabaseIsolation,
} from "../core/database.js";
import { resolvePath, type DirectorySuggestion } from "../system/path.js";
import type { LaunchConfig } from "../core/types.js";
import { DEFAULT_DOCKER_IMAGE_TAG } from "../worker/docker.js";

type ConfigField = {
  label: string;
  key: string;
} & (
  | { kind: "text" | "directory" | "boolean" }
  | {
      kind: "choice" | "radio";
      choices: string[];
      choiceLabels?: Record<string, string>;
    }
);

export type EditingField = {
  key: string;
  value: string;
  suggestionValue: string | null;
};

type BranchSuggestion = {
  label: string;
  value: string;
  hint?: "local" | "origin";
};

export type ProfileDraft = {
  name: string;
  config: LaunchConfig;
};

const CHECK_MARK = "✓";

export function defaultGitConfig(port = 3000): LaunchConfig {
  return {
    mode: "git",
    path: process.env.PRAIRIELEARN_PATH ?? "",
    branch: null,
    port,
    isolated_database: "off",
    force_rebuild: false,
    local_only: false,
    no_watch_upstream: false,
    quiet: false,
  };
}

export function windowStart(
  count: number,
  selected: number,
  slots: number,
): number {
  return Math.max(0, Math.min(selected - Math.floor(slots / 2), count - slots));
}

export function RunConfigBar({
  config,
}: {
  config: LaunchConfig;
}): React.ReactElement {
  const items: string[] = [];
  if (config.mode === "git") {
    if (config.force_rebuild) items.push(`${CHECK_MARK} make deps`);
  } else {
    items.push("docker");
    if (config.image !== DEFAULT_DOCKER_IMAGE_TAG) items.push(config.image);
  }
  if (config.local_only) items.push(`${CHECK_MARK} local only`);

  return (
    <Box height={1} flexShrink={0} overflow="hidden">
      {config.mode === "git" ? (
        <Box flexShrink={0}>
          <Text color="yellow">
            db{" "}
            {config.isolated_database === "off"
              ? "shared"
              : config.isolated_database}
          </Text>
        </Box>
      ) : null}
      <Text wrap="truncate-end">
        {config.mode === "git" ? (
          <>
            {" · "}
            <Text color="blue">
              {config.no_watch_upstream ? "git" : "⊙ git"}
            </Text>
            {config.branch ? ` ${config.branch}` : ""}
            {items.length ? " · " : ""}
          </>
        ) : null}
        {items.join(" · ")}
      </Text>
    </Box>
  );
}

export function ConfigView({
  name,
  draft,
  fields,
  fieldIndex,
  editing,
  hostInfo,
  directorySuggestions = [],
  directorySuggestionsLoading,
  directorySuggestionsError,
  saving,
  rows = Infinity,
}: {
  name?: string;
  draft: LaunchConfig;
  fields: ConfigField[];
  fieldIndex: number;
  editing: EditingField | null;
  hostInfo: Record<string, unknown> | null;
  directorySuggestions?: DirectorySuggestion[];
  directorySuggestionsLoading?: boolean;
  directorySuggestionsError?: string | null;
  saving?: boolean;
  rows?: number;
}): React.ReactElement {
  const field = fields[fieldIndex];
  const editingDirectory = editing && field?.kind === "directory";
  const suggestions: Array<BranchSuggestion | DirectorySuggestion> =
    editing?.key === "branch"
      ? branchSuggestions(hostInfo, editing.value)
      : editingDirectory
        ? directorySuggestions
        : [];
  const suggestionRows = Math.max(1, rows - 3);
  const pinned =
    editing?.key === "branch" && suggestionRows > 1
      ? suggestions.slice(0, 1)
      : [];
  const scrollable = suggestions.slice(pinned.length);
  const suggestionIndex = scrollable.findIndex(
    ({ value }) => value === editing?.suggestionValue,
  );
  const scrollableRows = suggestionRows - pinned.length;
  const suggestionStart = windowStart(
    scrollable.length,
    suggestionIndex,
    scrollableRows,
  );
  const details: React.ReactNode[] = [];

  if (editing) {
    if (suggestions.length) {
      details.push(
        ...[
          ...pinned,
          ...scrollable.slice(
            suggestionStart,
            suggestionStart + scrollableRows,
          ),
        ].map((suggestion) => {
          const selected = suggestion.value === editing.suggestionValue;
          return (
            <Text
              key={suggestion.value}
              wrap="truncate-end"
              color={selected ? "cyan" : undefined}
            >
              {selected ? "  › " : "    "}
              {suggestion.label}
              {suggestion.hint ? (
                <Text dimColor> · {suggestion.hint}</Text>
              ) : null}
            </Text>
          );
        }),
      );
    } else if (editingDirectory) {
      const result = directorySuggestionsLoading
        ? "Loading directories…"
        : (directorySuggestionsError ?? "No matching directories");
      details.push(
        <Text
          key="completion"
          wrap="truncate-end"
          dimColor={!directorySuggestionsError}
          color={directorySuggestionsError ? "red" : undefined}
        >
          {"  "}
          {result}
        </Text>,
      );
    }
    const hint =
      editing.key === "branch"
        ? "Type ref · ↑/↓ choose · Tab · Enter save"
        : editingDirectory
          ? "↑/↓ choose · Tab complete · Enter save"
          : field && fieldChoices(field)
            ? "↑/↓ choose · Enter save · Esc cancel"
            : "Enter save · Esc cancel";
    details.push(
      <Text key="edit" wrap="truncate-end" dimColor>
        {hint}
      </Text>,
    );
  } else {
    details.push(
      ...configDetails(draft, field, hostInfo).map((detail) => (
        <Text key={detail} wrap="truncate-end" dimColor>
          {detail}
        </Text>
      )),
    );
  }

  const detailRows = Math.min(details.length, Math.max(0, rows - 2));
  const fieldRows = Math.max(0, rows - 1 - detailRows);
  const start = windowStart(fields.length, fieldIndex, fieldRows);
  const profile = { name: name ?? "", config: draft };
  const action =
    field?.kind === "radio" && field.choices.length > 2
      ? "Space cycle"
      : field?.kind === "radio" || field?.kind === "boolean"
        ? "Space toggle"
        : "Enter edit";
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text wrap="truncate-end">
        <Text bold color="cyan">
          Configuration
        </Text>
        {saving || !editing ? (
          <Text dimColor> · {saving ? "Saving…" : action}</Text>
        ) : null}
      </Text>
      {fields.slice(start, start + fieldRows).map((entry) => {
        const highlighted = entry === field;
        const color = highlighted ? "cyan" : undefined;
        const open = editing?.key === entry.key;
        let value = open
          ? editing.value
          : displayProfileFieldValue(profile, entry.key);
        if (entry.kind === "boolean")
          value = value === "true" ? CHECK_MARK : "✗";
        else if (open && entry.kind !== "radio") value += "█";
        else if (entry.key === "branch")
          value = value
            ? `${value} · worktree`
            : currentCheckoutLabel(hostInfo);
        return (
          <Box key={entry.key} height={1}>
            <Box flexShrink={0}>
              <Text color={color}>
                {highlighted ? "› " : "  "}
                {entry.label}
                {": "}
              </Text>
            </Box>
            <Box flexGrow={1} minWidth={0} overflow="hidden">
              <Text
                color={entry.kind === "radio" ? undefined : color}
                wrap={open ? "truncate-start" : "truncate-end"}
              >
                {entry.kind === "radio"
                  ? entry.choices.map((choice, index) => {
                      const selected = choice === value;
                      const label =
                        entry.choiceLabels?.[choice] ??
                        choice.charAt(0).toUpperCase() + choice.slice(1);
                      return (
                        <React.Fragment key={choice}>
                          {index > 0 ? "  " : ""}
                          <Text
                            color={
                              selected
                                ? entry.key === "isolated_database"
                                  ? "yellow"
                                  : "cyan"
                                : undefined
                            }
                            dimColor={!selected}
                          >
                            {selected ? "● " : "○ "}
                            {label}
                          </Text>
                        </React.Fragment>
                      );
                    })
                  : value}
              </Text>
            </Box>
          </Box>
        );
      })}
      {details.slice(0, detailRows)}
    </Box>
  );
}

function configDetails(
  config: LaunchConfig,
  field: ConfigField | undefined,
  host: Record<string, unknown> | null,
): string[] {
  switch (field?.key) {
    case "branch":
      return config.mode === "git" && config.branch
        ? ["Runs this ref in a separate Git worktree."]
        : ["Uses the repository’s existing checkout at launch."];
    case "force_rebuild":
      return host
        ? [`Dependencies: ${formatDependencies(host.dependencies)}`]
        : [];
    case "local_only":
      return host
        ? [`Network: ${host.internetAvailable ? "online" : "offline"}`]
        : [];
    case "image":
      return host ? [`Images: ${formatDockerImages(host.dockerImages)}`] : [];
    case "isolated_database":
      if (config.mode !== "git") return [];
      switch (config.isolated_database) {
        case "ephemeral":
          return [
            "Fresh PostgreSQL database per run, dropped on cleanup.",
            "Redis remains shared.",
          ];
        case "persistent":
          return [
            "Reuses a profile-specific PostgreSQL database.",
            "Redis remains shared.",
          ];
        case "off":
          return [
            "Uses the shared PostgreSQL database.",
            "Redis remains shared.",
          ];
      }
    default:
      return [];
  }
}

export function configFields(config: LaunchConfig): ConfigField[] {
  if (config.mode === "git") {
    return [
      { label: "PrairieLearn path", key: "path", kind: "directory" },
      { label: "Checkout", key: "branch", kind: "text" },
      { label: "Host port", key: "port", kind: "text" },
      {
        label: "DB",
        key: "isolated_database",
        kind: "radio",
        choices: [...DATABASE_ISOLATION_MODES],
        choiceLabels: { main: "Shared" },
      },
      {
        label: "Always run make deps",
        key: "force_rebuild",
        kind: "boolean",
      },
      { label: "Local checkout only", key: "local_only", kind: "boolean" },
      { label: "Watch upstream", key: "watch_upstream", kind: "boolean" },
    ];
  }
  return [
    { label: "Course path", key: "course_path", kind: "directory" },
    {
      label: "Image",
      key: "image",
      kind: "choice",
      choices: ["us-prod-live", "latest"],
    },
    { label: "Host port", key: "port", kind: "text" },
    { label: "Jobs temp directory", key: "tmp_dir", kind: "directory" },
    { label: "Local image only", key: "local_only", kind: "boolean" },
  ];
}

export function profileFields(config: LaunchConfig): ConfigField[] {
  return [
    { label: "Profile name", key: "name", kind: "text" },
    { label: "Mode", key: "mode", kind: "radio", choices: ["git", "docker"] },
    ...configFields(config),
  ];
}

export function defaultDockerConfig(port = 3000): LaunchConfig {
  return {
    mode: "docker",
    course_path: ".",
    image: DEFAULT_DOCKER_IMAGE_TAG,
    port,
    tmp_dir: "/tmp",
    local_only: false,
    quiet: false,
  };
}

export function displayProfileFieldValue(
  draft: ProfileDraft,
  key: string,
): string {
  if (key === "name") return draft.name;
  return displayFieldValue(draft.config, key);
}

function displayFieldValue(config: LaunchConfig, key: string): string {
  if (key === "isolated_database" && config.mode === "git")
    return databaseIsolationLabel(config.isolated_database);
  if (key === "watch_upstream" && config.mode === "git")
    return String(!config.no_watch_upstream);
  const value = (config as unknown as Record<string, unknown>)[key];
  return value === null ? "" : String(value ?? "");
}

export function fieldChoices(field: ConfigField): string[] | undefined {
  if (field.kind === "boolean") return ["false", "true"];
  return "choices" in field ? field.choices : undefined;
}

export function updateProfileField(
  draft: ProfileDraft,
  field: ConfigField,
  value: string,
): ProfileDraft {
  const { config } = draft;
  if (field.key === "mode") return draft;
  if (field.key === "name") return { ...draft, name: value.trim() };
  if (config.mode === "git") {
    if (field.key === "isolated_database") {
      const mode = parseDatabaseIsolation(value);
      return mode
        ? { ...draft, config: { ...config, isolated_database: mode } }
        : draft;
    }
    if (field.key === "branch") {
      const branch = normalizeCheckoutRef(value);
      return { ...draft, config: { ...config, branch: branch || null } };
    }
    if (field.key === "watch_upstream")
      return {
        ...draft,
        config: { ...config, no_watch_upstream: value === "false" },
      };
  }
  const fieldValue =
    field.key === "port"
      ? Number(value)
      : field.kind === "boolean"
        ? value === "true"
        : value;
  return { ...draft, config: { ...config, [field.key]: fieldValue } };
}

function currentCheckoutLabel(info: Record<string, unknown> | null): string {
  if (typeof info?.currentBranch === "string")
    return `Current checkout (${info.currentBranch})`;
  if (info?.validProjectPath && info.currentBranch === null)
    return "Current checkout (detached HEAD)";
  return "Current checkout";
}

export function normalizeCheckoutRef(value: string): string {
  return value.trim().replace(/^origin\//u, "");
}

export function branchSuggestions(
  info: Record<string, unknown> | null,
  query: string,
): BranchSuggestion[] {
  const local = stringList(info?.localBranches);
  const remote = stringList(info?.remoteBranches);
  const branchNames = [...new Set([...local, ...remote])];
  const normalizedQuery = normalizeCheckoutRef(query);
  const needle = normalizedQuery.toLocaleLowerCase();
  const custom = Boolean(
    normalizedQuery && !branchNames.includes(normalizedQuery),
  );
  const matching = branchNames
    .filter((branch) => branch.toLocaleLowerCase().includes(needle))
    .slice(0, custom ? 6 : 7)
    .map((branch): BranchSuggestion => ({
      label: branch,
      value: branch,
      hint: local.includes(branch) ? "local" : "origin",
    }));
  const suggestions = [
    { label: currentCheckoutLabel(info), value: "" },
    ...matching,
  ];
  if (custom)
    suggestions.push({
      label: `Use “${normalizedQuery}” as ref`,
      value: normalizedQuery,
    });
  return suggestions;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function formatDependencies(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return "unknown";
  return Object.entries(value as Record<string, unknown>)
    .map(([command, available]) => `${command}:${available ? "ok" : "missing"}`)
    .join(" ");
}

function formatDockerImages(value: unknown): string {
  if (!Array.isArray(value)) return "unknown";
  return value
    .map((item) => {
      if (!item || typeof item !== "object") return String(item);
      const info = item as { tag?: unknown; updatedAt?: unknown };
      const updated =
        typeof info.updatedAt === "string"
          ? info.updatedAt.slice(0, 10)
          : "update unknown";
      return `${String(info.tag ?? "unknown")} (${updated})`;
    })
    .join(", ");
}

export function normalizeClientConfig(config: LaunchConfig): LaunchConfig {
  if (config.mode === "git")
    return { ...config, path: resolvePath(config.path) };
  return {
    ...config,
    course_path: resolvePath(config.course_path),
    tmp_dir: resolvePath(config.tmp_dir),
  };
}
