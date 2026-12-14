import React from "react";
import { Box, Text } from "ink";
import {
  DATABASE_ISOLATION_MODES,
  databaseIsolationLabel,
  parseDatabaseIsolation,
} from "../core/database.js";
import type { HostInspection } from "../core/protocol.js";
import { resolvePath, type DirectorySuggestion } from "../system/path.js";
import type {
  GitLaunchConfig,
  InstanceStatus,
  LaunchConfig,
} from "../core/types.js";
import { DEFAULT_DOCKER_IMAGE_TAG } from "../worker/docker.js";

type ConfigField = {
  label: string;
  key: string;
  section: "Profile" | "Runtime" | "Source";
} & (
  | { kind: "text" | "directory" | "boolean" }
  | {
      kind: "choice" | "radio";
      choices: string[];
      choiceLabels?: Record<string, string>;
    }
);

type ConfigRow =
  | { heading: string; indented?: boolean }
  | { field: ConfigField; showLabel: boolean };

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
const DATABASE_CHOICE_LABELS = {
  main: "Shared",
  persistent: "Isolated",
  ephemeral: "Ephemeral",
};
const GIT_UPDATE_CHOICES = ["watch", "pull once", "local only"] as const;

function gitUpdateMode(
  config: GitLaunchConfig,
): (typeof GIT_UPDATE_CHOICES)[number] {
  if (config.local_only) return "local only";
  return config.no_watch_upstream ? "pull once" : "watch";
}

function choiceLabel(choice: string, labels?: Record<string, string>): string {
  return labels?.[choice] ?? choice.charAt(0).toUpperCase() + choice.slice(1);
}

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
            {DATABASE_CHOICE_LABELS[
              databaseIsolationLabel(config.isolated_database)
            ].toLowerCase()}
          </Text>
        </Box>
      ) : null}
      <Text wrap="truncate-end">
        {config.mode === "git" ? (
          <>
            {" · "}
            <Text color="blue">
              {gitUpdateMode(config) === "watch" ? "⊙ git" : "git"}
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
  internetAvailable = hostInfo?.internetAvailable,
  directorySuggestions = [],
  directorySuggestionsLoading,
  directorySuggestionsError,
  autoSave = true,
  saving,
  columns = Infinity,
  rows = Infinity,
}: {
  name?: string;
  draft: LaunchConfig;
  fields: ConfigField[];
  fieldIndex: number;
  editing: EditingField | null;
  hostInfo: Partial<HostInspection> | null;
  internetAvailable?: boolean;
  directorySuggestions?: DirectorySuggestion[];
  directorySuggestionsLoading?: boolean;
  directorySuggestionsError?: string | null;
  autoSave?: boolean;
  saving?: boolean;
  columns?: number;
  rows?: number;
}): React.ReactElement {
  const field = fields[fieldIndex];
  const gitUpdatesLocked = draft.mode === "git" && internetAvailable === false;
  const contentRows = Math.max(0, rows - Number(gitUpdatesLocked));
  const editingDirectory = editing && field?.kind === "directory";
  const suggestions: Array<BranchSuggestion | DirectorySuggestion> =
    editing?.key === "branch"
      ? branchSuggestions(hostInfo, editing.value)
      : editingDirectory
        ? directorySuggestions
        : [];
  const suggestionRows = Math.max(1, contentRows - 3);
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
    const commit = autoSave ? "Enter save" : "Enter apply";
    const hint =
      editing.key === "branch"
        ? `Type ref · ↑/↓ choose · Tab · ${commit}`
        : editingDirectory
          ? `↑/↓ choose · Tab complete · ${commit}`
          : field && fieldChoices(field)
            ? `↑/↓ choose · ${commit} · Esc cancel`
            : `${commit} · Esc cancel`;
    details.push(
      <Text key="edit" wrap="truncate-end" dimColor>
        {hint}
      </Text>,
    );
  }

  const detailRows = Math.min(details.length, Math.max(0, contentRows - 2));
  const fieldRows = Math.max(0, contentRows - 1 - detailRows);
  const configRows = fields.flatMap((entry, index): ConfigRow[] => {
    const sectionStarts = entry.section !== fields[index - 1]?.section;
    let stackRadio = false;
    if (entry.kind === "radio" && fieldRows > 1) {
      const options = entry.choices
        .map((choice) => `○ ${choiceLabel(choice, entry.choiceLabels)}`)
        .join("  ");
      stackRadio = `  ${entry.label}: ${options}`.length > columns;
    }
    const rows: ConfigRow[] = [];
    if (fieldRows > 1 && sectionStarts) rows.push({ heading: entry.section });
    if (stackRadio) rows.push({ heading: entry.label, indented: true });
    rows.push({ field: entry, showLabel: !stackRadio });
    return rows;
  });
  const focusedRow = configRows.findIndex(
    (row) => "field" in row && row.field === field,
  );
  const start = windowStart(configRows.length, focusedRow, fieldRows);
  const visibleRows = configRows.slice(start, start + fieldRows);
  while (
    visibleRows.length &&
    "heading" in visibleRows[visibleRows.length - 1]!
  )
    visibleRows.pop();
  const profile = { name: name ?? "", config: draft };
  const action =
    gitUpdatesLocked && field?.key === "git_updates"
      ? null
      : field?.kind === "radio"
        ? field.choices.length > 2
          ? "←/→ or Space cycle"
          : "←/→ or Space toggle"
        : field?.kind === "boolean"
          ? "Space toggle"
          : "Enter edit";
  return (
    <Box flexDirection="column" flexShrink={0}>
      {contentRows > 0 ? (
        <Text wrap="truncate-end">
          <Text bold color="cyan">
            Configuration
          </Text>
          {saving || (!editing && action) ? (
            <Text dimColor> · {saving ? "Saving…" : action}</Text>
          ) : null}
        </Text>
      ) : null}
      {gitUpdatesLocked ? (
        <Text color="gray" wrap="truncate-end">
          Offline · Git skips network updates
        </Text>
      ) : null}
      {visibleRows.map((row) => {
        if ("heading" in row)
          return (
            <Text
              key={row.heading}
              wrap="truncate-end"
              bold={!row.indented}
              dimColor={!row.indented}
            >
              {row.indented ? "  " : ""}
              {row.heading}
            </Text>
          );
        const entry = row.field;
        const highlighted = entry === field;
        const locked = gitUpdatesLocked && entry.key === "git_updates";
        const color = locked ? "gray" : highlighted ? "cyan" : undefined;
        const selectionColor =
          entry.key === "isolated_database" ? "yellow" : "cyan";
        const open = editing?.key === entry.key;
        let value = open
          ? editing.value
          : displayProfileFieldValue(profile, entry.key);
        const imageUpdatedAt =
          entry.key === "image"
            ? hostInfo?.dockerImages?.find(({ tag }) => tag === value)
                ?.updatedAt
            : undefined;
        if (locked) value = "local only";
        else if (entry.kind === "boolean")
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
                {row.showLabel ? `${entry.label}: ` : ""}
              </Text>
            </Box>
            <Box flexGrow={1} minWidth={0} overflow="hidden">
              <Text
                color={entry.kind === "radio" ? undefined : color}
                wrap={
                  open && entry.kind !== "choice"
                    ? "truncate-start"
                    : "truncate-end"
                }
              >
                {entry.kind === "radio"
                  ? entry.choices.map((choice, index) => {
                      const selected = choice === value;
                      const label = choiceLabel(choice, entry.choiceLabels);
                      return (
                        <React.Fragment key={choice}>
                          {index > 0 ? "  " : ""}
                          <Text
                            color={
                              locked
                                ? "gray"
                                : selected
                                  ? selectionColor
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
                {imageUpdatedAt ? (
                  <Text color="gray">
                    {" "}
                    · updated {imageUpdatedAt.slice(0, 10)}
                  </Text>
                ) : null}
              </Text>
            </Box>
          </Box>
        );
      })}
      {details.slice(0, detailRows)}
    </Box>
  );
}

export function configFields(config: LaunchConfig): ConfigField[] {
  if (config.mode === "git") {
    return [
      { section: "Runtime", label: "Host port", key: "port", kind: "text" },
      {
        section: "Runtime",
        label: "Postgres DB",
        key: "isolated_database",
        kind: "radio",
        choices: [...DATABASE_ISOLATION_MODES],
        choiceLabels: DATABASE_CHOICE_LABELS,
      },
      {
        section: "Source",
        label: "PrairieLearn path",
        key: "path",
        kind: "directory",
      },
      { section: "Source", label: "Checkout", key: "branch", kind: "text" },
      {
        section: "Source",
        label: "Git updates",
        key: "git_updates",
        kind: "radio",
        choices: [...GIT_UPDATE_CHOICES],
      },
      {
        section: "Source",
        label: "Always run make deps",
        key: "force_rebuild",
        kind: "boolean",
      },
    ];
  }
  return [
    { section: "Runtime", label: "Host port", key: "port", kind: "text" },
    {
      section: "Runtime",
      label: "Jobs temp directory",
      key: "tmp_dir",
      kind: "directory",
    },
    {
      section: "Source",
      label: "Course path",
      key: "course_path",
      kind: "directory",
    },
    {
      section: "Source",
      label: "Image",
      key: "image",
      kind: "choice",
      choices: ["us-prod-live", "latest"],
    },
    {
      section: "Source",
      label: "Skip image pulls",
      key: "local_only",
      kind: "boolean",
    },
  ];
}

export function profileFields(config: LaunchConfig): ConfigField[] {
  return [
    { section: "Profile", label: "Profile name", key: "name", kind: "text" },
    {
      section: "Profile",
      label: "Mode",
      key: "mode",
      kind: "radio",
      choices: ["git", "docker"],
    },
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

export function profileConfigForMode(
  instance: InstanceStatus,
  mode: LaunchConfig["mode"],
): LaunchConfig {
  const saved =
    instance.config.mode === mode ? instance.config : instance.alternateConfig;
  if (saved?.mode === mode) return saved;
  const { port } = instance.config;
  return mode === "git" ? defaultGitConfig(port) : defaultDockerConfig(port);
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
  if (key === "git_updates" && config.mode === "git")
    return gitUpdateMode(config);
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
    if (field.key === "git_updates") {
      if (!GIT_UPDATE_CHOICES.some((choice) => choice === value)) return draft;
      return {
        ...draft,
        config: {
          ...config,
          local_only: value === "local only",
          no_watch_upstream: value !== "watch",
        },
      };
    }
  }
  const fieldValue =
    field.key === "port"
      ? Number(value)
      : field.kind === "boolean"
        ? value === "true"
        : value;
  return { ...draft, config: { ...config, [field.key]: fieldValue } };
}

function currentCheckoutLabel(info: Partial<HostInspection> | null): string {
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
  info: Partial<HostInspection> | null,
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

export function normalizeClientConfig(config: LaunchConfig): LaunchConfig {
  if (config.mode === "git")
    return { ...config, path: resolvePath(config.path) };
  return {
    ...config,
    course_path: resolvePath(config.course_path),
    tmp_dir: resolvePath(config.tmp_dir),
  };
}
