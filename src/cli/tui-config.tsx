import React from "react";
import { Box, Text } from "ink";
import { resolvePath, type DirectorySuggestion } from "../system/path.js";
import type { LaunchConfig } from "../core/types.js";

type ConfigField = {
  label: string;
  key: string;
  kind: "text" | "directory" | "boolean" | "choice" | "readonly";
  choices?: string[];
};

export type EditingField = {
  key: string;
  value: string;
  suggestionIndex: number;
};

type BranchSuggestion = {
  label: string;
  value: string;
  hint: "current" | "local" | "origin" | "custom";
};

export type ProfileDraft = {
  name: string;
  config: LaunchConfig;
};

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
  readOnly,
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
  readOnly?: boolean;
  saving?: boolean;
  rows?: number;
}): React.ReactElement {
  const field = fields[fieldIndex];
  const editingDirectory = editing && field?.kind === "directory";
  const suggestions =
    editing?.key === "branch"
      ? branchSuggestions(hostInfo, editing.value)
      : editingDirectory
        ? directorySuggestions
        : [];
  const suggestionIndex = Math.min(
    editing?.suggestionIndex ?? 0,
    suggestions.length - 1,
  );
  const suggestionRows = Math.max(1, rows - 3);
  const suggestionStart = windowStart(
    suggestions.length,
    suggestionIndex,
    suggestionRows,
  );
  const details: React.ReactNode[] = [];

  if (!readOnly && editing) {
    if (suggestions.length) {
      details.push(
        ...suggestions
          .slice(suggestionStart, suggestionStart + suggestionRows)
          .map((suggestion, index) => (
            <Text
              key={`${suggestion.hint}:${suggestion.value}`}
              wrap="truncate-end"
              color={
                index + suggestionStart === suggestionIndex ? "cyan" : undefined
              }
            >
              {index + suggestionStart === suggestionIndex ? "  › " : "    "}
              {suggestion.label} <Text dimColor>· {suggestion.hint}</Text>
            </Text>
          )),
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
      editingDirectory || editing.key === "branch"
        ? "↑/↓ choose · Tab complete · Enter save"
        : field && fieldChoices(field)
          ? "↑/↓ choose · Enter save · Esc cancel"
          : "Enter save · Esc cancel";
    details.push(
      <Text key="edit" wrap="truncate-end" dimColor>
        {hint}
      </Text>,
    );
  } else if (!readOnly) {
    details.push(
      ...configDetails(draft, field, hostInfo).map((detail) => (
        <Text key={detail} wrap="truncate-end" dimColor>
          {detail}
        </Text>
      )),
    );
  }

  const detailRows = Math.min(details.length, Math.max(0, rows - 2));
  const fieldRows = Math.max(1, rows - 1 - detailRows);
  const start = windowStart(fields.length, fieldIndex, fieldRows);
  const profile = { name: name ?? "", config: draft };
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text wrap="truncate-end">
        <Text bold color="cyan">
          Configuration
        </Text>
        <Text dimColor>
          {" · "}
          {readOnly ? "Read-only" : saving ? "Saving…" : "Enter edit"}
        </Text>
      </Text>
      {fields.slice(start, start + fieldRows).map((entry, index) => {
        const highlighted = !readOnly && start + index === fieldIndex;
        const open = !readOnly && editing?.key === entry.key;
        const value = displayProfileFieldValue(profile, entry.key);
        return (
          <Box key={entry.key} height={1}>
            <Box flexShrink={0}>
              <Text color={highlighted ? "cyan" : undefined}>
                {highlighted ? "› " : readOnly ? "" : "  "}
                {entry.label}
                {": "}
              </Text>
            </Box>
            <Box flexGrow={1} minWidth={0} overflow="hidden">
              <Text
                color={highlighted ? "cyan" : undefined}
                wrap={open ? "truncate-start" : "truncate-end"}
              >
                {open
                  ? `${editing.value}█`
                  : readOnly && entry.kind === "boolean"
                    ? value === "true"
                      ? "✓"
                      : "✗"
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
      return host
        ? [
            `Current branch: ${String(host.currentBranch ?? "unknown")}`,
            `Available branches: ${formatBranches(host)}`,
          ]
        : [];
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
      { label: "Branch/ref (blank=current)", key: "branch", kind: "text" },
      { label: "Host port", key: "port", kind: "text" },
      {
        label: "Isolated database",
        key: "isolated_database",
        kind: "choice",
        choices: ["off", "persistent", "ephemeral"],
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

export function profileFields(
  config: LaunchConfig,
  readOnly = false,
): ConfigField[] {
  const mode: ConfigField = { label: "Mode", key: "mode", kind: "readonly" };
  const fields = configFields(config);
  if (!readOnly) {
    return [
      { label: "Profile name", key: "name", kind: "text" },
      mode,
      ...fields,
    ];
  }

  // The profile header already shows the name and port.
  const defaults =
    config.mode === "git" ? defaultGitConfig() : defaultDockerConfig();
  return [
    mode,
    ...fields
      .filter(
        ({ key }) =>
          key === "path" ||
          key === "course_path" ||
          (key !== "port" &&
            displayFieldValue(config, key) !==
              displayFieldValue(defaults, key)),
      )
      .map((field) =>
        field.key === "branch" ? { ...field, label: "Branch/ref" } : field,
      ),
  ];
}

export function defaultDockerConfig(port = 3000): LaunchConfig {
  return {
    mode: "docker",
    course_path: ".",
    image: "us-prod-live",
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
  if (key === "watch_upstream" && config.mode === "git")
    return String(!config.no_watch_upstream);
  const value = (config as unknown as Record<string, unknown>)[key];
  return value === null ? "" : String(value ?? "");
}

export function fieldChoices(field: ConfigField): string[] | undefined {
  return field.kind === "boolean" ? ["false", "true"] : field.choices;
}

export function updateProfileField(
  draft: ProfileDraft,
  field: ConfigField,
  value: string,
): ProfileDraft {
  const { config } = draft;
  if (field.kind === "readonly") return draft;
  if (field.key === "name") return { ...draft, name: value.trim() };
  if (config.mode === "git") {
    if (field.key === "branch") {
      const branch = value.trim().replace(/^origin\//u, "");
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

function formatBranches(info: Record<string, unknown>): string {
  const local = Array.isArray(info.localBranches) ? info.localBranches : [];
  const remote = Array.isArray(info.remoteBranches) ? info.remoteBranches : [];
  const branches = [...new Set([...local, ...remote].map(String))].slice(0, 8);
  return branches.length > 0 ? branches.join(", ") : "none detected";
}

export function branchSuggestions(
  info: Record<string, unknown> | null,
  query: string,
): BranchSuggestion[] {
  const current =
    typeof info?.currentBranch === "string" ? info.currentBranch : null;
  const local = stringList(info?.localBranches);
  const remote = stringList(info?.remoteBranches);
  const branchNames = [...new Set([...local, ...remote])].filter(
    (branch) => branch !== current,
  );
  const candidates: Array<BranchSuggestion & { searchable: string }> = [
    {
      label: current ? `Current branch (${current})` : "Current branch",
      value: "",
      hint: "current",
      searchable: `current branch ${current ?? ""}`,
    },
    ...branchNames.map((branch): BranchSuggestion & { searchable: string } => ({
      label: branch,
      value: branch,
      hint: local.includes(branch) ? "local" : "origin",
      searchable: branch,
    })),
  ];
  const normalizedQuery = query.trim().replace(/^origin\//, "");
  const needle = normalizedQuery.toLocaleLowerCase();
  const matching = candidates.filter(
    (candidate) =>
      !needle || candidate.searchable.toLocaleLowerCase().includes(needle),
  );
  const custom: BranchSuggestion[] =
    normalizedQuery && !branchNames.includes(normalizedQuery)
      ? [
          {
            label: `Use “${normalizedQuery}” as branch/ref`,
            value: normalizedQuery,
            hint: "custom",
          },
        ]
      : [];
  const visibleMatching = matching.slice(0, custom.length > 0 ? 7 : 8);
  return [...visibleMatching, ...custom].map(({ label, value, hint }) => ({
    label,
    value,
    hint,
  }));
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
