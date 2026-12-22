import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import React, { useEffect, useRef, useState } from "react";
import {
  Box,
  Text,
  render,
  useApp,
  useBoxMetrics,
  useInput,
  usePaste,
  useStdin,
  useWindowSize,
} from "ink";
import {
  cleanStopBackend,
  killBackend,
  requestBackend,
  restartBackend,
} from "./client.js";
import {
  findInstanceByName,
  isActive,
  nextAvailablePort,
  nextProfileName,
} from "../core/instances.js";
import { mouseEventIsInside, stripMouseReports, useMouse } from "./mouse.js";
import { openDatabaseTerminal } from "./database-terminal.js";
import { openRunLog } from "./log-editor.js";
import {
  CommandCompletions,
  commandLabel,
  completeCommand,
  resolveCommandVerb,
  startOptions,
} from "./tui-commands.js";
import {
  ConfigView,
  RunConfigBar,
  branchSuggestions,
  defaultDockerConfig,
  defaultGitConfig,
  displayProfileFieldValue,
  fieldChoices,
  normalizeCheckoutRef,
  normalizeClientConfig,
  profileConfigForMode,
  profileFields,
  updateProfileField,
  windowStart,
  type EditingField,
  type ProfileDraft,
} from "./tui-config.js";
import { loadAutoSave, saveAutoSave } from "./tui-settings.js";
import {
  BACKEND_LIFECYCLE_FIELDS,
  SETTINGS_FIELDS,
  SettingsView,
  linkedBuildCacheRows,
  linkedDatabaseRows,
  settingsListPageSizes,
  type BuildCacheTarget,
  type SettingsField,
  type SettingsPosition,
} from "./tui-settings-view.js";
import {
  completeDirectoryPath,
  resolvePath,
  type DirectorySuggestion,
} from "../system/path.js";
import {
  RemoteError,
  instanceNameSchema,
  type HostInspection,
} from "../core/protocol.js";
import { formatRunEventPrefix } from "../worker/event-log.js";
import {
  DATABASE_DROP_TIMEOUT_MS,
  type DatabaseTarget,
  type IsolatedDatabaseTarget,
} from "../core/database.js";
import type { DOMElement } from "ink";
import type {
  InstanceStatus,
  LaunchConfig,
  LifecycleState,
  RunEvent,
  SupervisorStatus,
} from "../core/types.js";

type LogColor = "cyan" | "green" | "yellow" | "red" | undefined;
type BackendAction =
  | { action: "kill" | "restart" | "clean-stop" }
  | { action: "clear-cache"; instanceId: string; expectedPath?: string }
  | { action: "drop-databases"; targets: IsolatedDatabaseTarget[] };

type ProfileSave = { draft: ProfileDraft } & (
  { state: "dirty" | "saving" } | { state: "failed"; error: string }
);
type ProfileSaves = Record<string, ProfileSave | undefined>;

type Confirmation =
  | { action: "clean-stop" }
  | { action: "drop-databases"; targets: IsolatedDatabaseTarget[] }
  | { action: "clear-cache"; instanceId: string; name?: string; path?: string }
  | { action: "delete"; instanceId: string; name: string };

type ProfileEditor = EditingField & {
  instanceId: string;
  mode: LaunchConfig["mode"];
};

type CommandPrompt = { text: string; selectedValue: string | null };
type InputPrompt = CommandPrompt | Confirmation;
type LogPosition = { runId: string; anchor: number | "start" };

const POLL_INTERVAL = 500;
const SAVE_DISPLAY_DELAY = 200;
const HOST_INSPECTION_INTERVAL = 5_000;
const CONFIG_PANE_WIDTH = 52;
const EMPTY_EVENTS: RunEvent[] = [];
const SAVE_MARKERS = { dirty: "+", saving: "…", failed: "!" };
const BACKEND_BUSY_NOTICE = "Wait for the backend action to finish.";
const BACKEND_DISCONNECTED = "Backend is not connected.";
const SELECT_GIT_PROFILE = "Select a Git profile first.";

export async function launchTui(): Promise<void> {
  // iTerm2 uses the icon title as the session name shown in the tab.
  const titleTarget = process.env.TERM_PROGRAM === "iTerm.app" ? 1 : 0;
  const setTerminalTitle = (profileName?: string) => {
    process.stdout.write(titlebarSequence(titleTarget, profileName));
  };
  process.stdout.write(`\u001B[22;${titleTarget}t`);
  try {
    const instance = render(<App setTerminalTitle={setTerminalTitle} />, {
      exitOnCtrlC: false,
      alternateScreen: true,
    });
    await instance.waitUntilExit();
  } finally {
    process.stdout.write(`\u001B[23;${titleTarget}t`);
  }
}

export function titlebarSequence(target: 0 | 1, profileName?: string): string {
  const name = profileName?.replace(/\p{Cc}/gu, "").trim();
  const title = name ? `plrunner · ${name}` : "plrunner";
  return `\u001B]${target};${title}\u0007`;
}

export function App({
  setTerminalTitle,
}: {
  setTerminalTitle?: (profileName?: string) => void;
}): React.ReactElement {
  const { exit, suspendTerminal } = useApp();
  const { stdin } = useStdin();
  const { columns, rows } = useWindowSize();
  const tabRef = useRef<DOMElement>(null);
  const workspaceRef = useRef<DOMElement>(null);
  const settingsRef = useRef<DOMElement>(null);
  const logPaneRef = useRef<DOMElement>(null);
  const logWindowRef = useRef<DOMElement>(null);
  const logContentRef = useRef<DOMElement>(null);
  const tabBar = useBoxMetrics(tabRef);
  const workspace = useBoxMetrics(workspaceRef);
  const settingsWorkspace = useBoxMetrics(settingsRef);
  const logPane = useBoxMetrics(logPaneRef);
  const logWindow = useBoxMetrics(logWindowRef);
  const logContent = useBoxMetrics(logContentRef);

  const pollGeneration = useRef(0);
  const [pollRevision, setPollRevision] = useState(0);
  const [status, setStatus] = useState<SupervisorStatus | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tail, setTail] = useState<{
    runId: string;
    events: RunEvent[];
  } | null>(null);
  const [logPosition, setLogPosition] = useState<LogPosition | null>(null);
  const [connected, setConnected] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [profileErrors, setProfileErrors] = useState<
    Record<string, { code: string; message: string } | undefined>
  >({});
  const [saves, setSaves] = useState<ProfileSaves>({});
  const profileSaves = useRef(saves);
  const saveDisplayTimers = useRef(new Set<NodeJS.Timeout>());
  const profileActions = useRef(new Set<string>());
  const creating = useRef(false);
  const [terminalActivity, setTerminalActivity] = useState<string | null>(null);
  const terminalBusy = useRef(false);

  const [fieldIndex, setFieldIndex] = useState(0);
  const [editing, setEditing] = useState<ProfileEditor | null>(null);
  const [hostInspection, setHostInspection] = useState<{
    mode: LaunchConfig["mode"];
    path?: string;
    settings: boolean;
    info: HostInspection;
  } | null>(null);
  const [directoryResults, setDirectoryResults] = useState<{
    value: string;
    suggestions: DirectorySuggestion[];
    error?: string;
  } | null>(null);

  const [inputPrompt, setInputPrompt] = useState<InputPrompt | null>(null);
  const promptInput = useRef<InputPrompt | null>(null);
  const prompt = inputPrompt && "text" in inputPrompt ? inputPrompt : null;
  const confirmation =
    inputPrompt && "action" in inputPrompt ? inputPrompt : null;
  const dropConfirmation =
    confirmation?.action === "drop-databases" ? confirmation : null;
  const [dropReviewOffset, setDropReviewOffset] = useState(0);
  const [showHelp, setShowHelp] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsPosition, setSettingsPosition] =
    useState<SettingsPosition>("auto-save");
  const [autoSave, setAutoSave] = useState<boolean | null>(null);
  const autoSaveMode = useRef<boolean | null>(null);
  const savingSettings = useRef(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [backendBusy, setBackendBusy] = useState(false);
  const backendActionInFlight = useRef(false);
  const [backendMessage, setBackendMessage] = useState<string | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [databaseOffset, setDatabaseOffset] = useState(0);
  const [backendPollingPaused, setBackendPollingPaused] = useState(false);

  const instances = status?.instances ?? [];
  const selectedIndex = Math.max(
    0,
    instances.findIndex((instance) => instance.id === selectedId),
  );
  const selected = instances[selectedIndex] ?? null;
  const selectedName = selected?.name;
  const selectedGitProfile = selected?.config.mode === "git" ? selected : null;
  const run = selected?.run ?? null;
  const active = Boolean(run && isActive(run.state));
  const save = selected ? saves[selected.id] : undefined;
  const draft = selected
    ? active && run
      ? { name: selected.name, config: run.config }
      : (save?.draft ?? selected)
    : null;
  const config = draft?.config;
  const gitPath = config?.mode === "git" ? config.path : undefined;
  const hostInfo =
    hostInspection &&
    hostInspection.mode === config?.mode &&
    hostInspection.path === gitPath
      ? hostInspection.info
      : null;
  const internetAvailable = hostInspection?.info.internetAvailable;
  const gitUpdatesLocked =
    config?.mode === "git" && internetAvailable === false;
  const fields = config && !active ? profileFields(config) : [];
  const field = fields[Math.min(fieldIndex, fields.length - 1)];
  const fieldEditor =
    !active &&
    editing?.instanceId === selected?.id &&
    editing?.mode === config?.mode &&
    !(gitUpdatesLocked && editing?.key === "git_updates")
      ? editing
      : null;
  const editingDirectory = fieldEditor && field?.kind === "directory";
  const directoryMatches =
    directoryResults?.value === fieldEditor?.value ? directoryResults : null;
  const showingProfiles = !showSettings && !showHelp;
  const settingsHostInfo = hostInspection?.settings
    ? hostInspection.info
    : undefined;

  const tabs = [...instances, null];
  const tabIndex = showSettings
    ? instances.length
    : selected
      ? selectedIndex
      : -1;
  const tabRange = tabWindow(tabs.length, tabIndex, columns);
  const splitWorkspace = !active && columns >= 104;
  const commandRows = Math.min(5, Math.floor((rows - 4) / 3));
  const workspaceRows = workspace.hasMeasured
    ? workspace.height
    : Math.max(2, rows - 4);
  const settingsRows = settingsWorkspace.hasMeasured
    ? settingsWorkspace.height
    : Math.max(0, rows - 2);
  const databases =
    showSettings && !showHelp ? linkedDatabaseRows(connected, status) : [];
  const dropTargets = databases.flatMap(({ dropTarget }) =>
    dropTarget ? [dropTarget] : [],
  );
  const dropReviewLines = databaseReviewLines(
    dropConfirmation?.targets ?? [],
    columns,
  );
  const dropReviewRows = Math.max(1, rows - 3);
  const maxDropReviewOffset = Math.max(
    0,
    dropReviewLines.length - dropReviewRows,
  );
  const dropReviewStart = Math.min(dropReviewOffset, maxDropReviewOffset);
  const buildCaches =
    showSettings && !showHelp
      ? linkedBuildCacheRows(connected, status, settingsHostInfo)
      : [];
  const { databaseRows, cacheRows } = settingsListPageSizes(
    settingsRows,
    databases.length,
    buildCaches.length,
    dropTargets.length > 0,
  );
  const databaseIndex = databases.findIndex(
    ({ target }) => target?.position === settingsPosition,
  );
  const selectedDatabase = databases[databaseIndex]?.target;
  const maxDatabaseOffset = databases.length - databaseRows;
  const databaseStart = selectedDatabase
    ? windowStart(databases.length, databaseIndex, databaseRows)
    : Math.min(databaseOffset, maxDatabaseOffset);
  const visibleDatabases = databases.slice(
    databaseStart,
    databaseStart + databaseRows,
  );
  const databaseTargets = databases.flatMap(({ target }) =>
    target ? [target] : [],
  );
  const cacheIndex = buildCaches.findIndex(
    ({ target }) => target?.position === settingsPosition,
  );
  const selectedCache = buildCaches[cacheIndex]?.target;
  const cacheStart = windowStart(buildCaches.length, cacheIndex, cacheRows);
  const cacheTargets = buildCaches.flatMap(({ target }) =>
    target ? [target] : [],
  );
  const settingsControls = [
    SETTINGS_FIELDS[0],
    ...databaseTargets.map(({ position }) => position),
    ...(dropTargets.length ? (["drop-databases"] as const) : []),
    ...cacheTargets.map(({ position }) => position),
    ...SETTINGS_FIELDS.slice(1),
  ];
  const activeSettingsField = SETTINGS_FIELDS.find(
    (field) => field === settingsPosition,
  );
  const canPageSettings = selectedCache
    ? cacheRows > 0 && buildCaches.length > cacheRows
    : databaseRows > 0 && maxDatabaseOffset > 0;
  const logRows = Math.max(1, logWindow.clientHeight);
  const events = tail && tail.runId === run?.runId ? tail.events : EMPTY_EVENTS;
  const maxLogOffset = Math.max(0, events.length - logRows);
  const firstLogPage =
    logPosition?.runId === run?.runId && logPosition?.anchor === "start";
  const offset = logScrollOffset(events, run?.runId, logPosition, maxLogOffset);
  const visible = visibleLogEvents(events, offset, logRows);
  const logError = selected ? profileErrors[selected.id] : undefined;
  const runError =
    run?.state === "failed" && run.errorMessage
      ? { code: run.errorCode, message: run.errorMessage }
      : undefined;
  const actionError = logError ?? runError;

  const requestRefresh = () => {
    pollGeneration.current += 1;
    setPollRevision((revision) => revision + 1);
  };

  useEffect(() => {
    if (!terminalActivity) setTerminalTitle?.(selectedName);
  }, [selectedName, setTerminalTitle, terminalActivity]);

  useEffect(() => {
    let cancelled = false;
    void loadAutoSave()
      .catch((error: unknown) => {
        if (!cancelled)
          setSettingsError(`Could not load Auto-save: ${message(error)}`);
        return true;
      })
      .then((value) => {
        if (cancelled) return;
        autoSaveMode.current = value;
        setAutoSave(value);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const timers = saveDisplayTimers.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (showSettings && (backendBusy || backendPollingPaused)) return;

    const generation = pollGeneration.current;
    let cancelled = false;
    let inFlight = false;
    const isCurrent = () => !cancelled && generation === pollGeneration.current;
    const poll = async () => {
      if (inFlight || !isCurrent()) return;
      inFlight = true;
      try {
        const next = showSettings
          ? await requestBackend("backend.status", {}, { autoStart: false })
          : await requestBackend("status.get", {});
        if (!isCurrent()) return;
        setStatus(next);
        setConnected(true);
        setPollError(null);

        if (showSettings) return;
        const target =
          next.instances.find((instance) => instance.id === selectedId) ??
          next.instances[0];
        if (target?.id !== selectedId) setSelectedId(target?.id ?? null);
        if (!target?.run) {
          setTail(null);
          return;
        }
        const runId = target.run.runId;
        try {
          const nextEvents = await requestBackend(
            "logs.tail",
            { instanceId: target.id, runId, limit: 1_000, stream: "all" },
            { autoStart: false },
          );
          if (isCurrent()) setTail({ runId, events: nextEvents });
        } catch (error) {
          if (isCurrent())
            setPollError(`Unable to load logs: ${message(error)}`);
        }
      } catch (error) {
        if (isCurrent()) {
          setConnected(false);
          setPollError(message(error));
        }
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const interval = setInterval(() => void poll(), POLL_INTERVAL);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [
    selectedId,
    showSettings,
    backendBusy,
    backendPollingPaused,
    pollRevision,
  ]);

  // Git inspection without a path returns the backend host diagnostics.
  const inspectionMode =
    showSettings && !showHelp
      ? "git"
      : showingProfiles && !active
        ? config?.mode
        : undefined;
  const inspectionPath = showingProfiles ? gitPath : undefined;
  useEffect(() => {
    if (!inspectionMode || !connected || backendBusy) return;
    let cancelled = false;
    const inspect = async () => {
      try {
        const info = await requestBackend(
          "host.inspect",
          {
            mode: inspectionMode,
            ...(inspectionPath ? { path: resolvePath(inspectionPath) } : {}),
            ...(showSettings ? { includeBuildCaches: true } : {}),
          },
          { autoStart: false },
        );
        if (!cancelled && info)
          setHostInspection({
            mode: inspectionMode,
            path: inspectionPath,
            settings: showSettings,
            info,
          });
      } catch {
        // Keep the last observed host status during transient failures.
      } finally {
        if (!cancelled && inspectionMode === "git")
          timer = setTimeout(() => void inspect(), HOST_INSPECTION_INTERVAL);
      }
    };
    let timer = setTimeout(() => void inspect(), 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [inspectionMode, inspectionPath, showSettings, connected, backendBusy]);

  useEffect(() => {
    if (editing && !fieldEditor) setEditing(null);
  }, [editing, fieldEditor]);

  const directoryInput = editingDirectory ? fieldEditor?.value : undefined;
  useEffect(() => {
    setDirectoryResults(null);
    if (directoryInput === undefined) return;
    let cancelled = false;
    void completeDirectoryPath(directoryInput)
      .then((suggestions) => {
        if (!cancelled)
          setDirectoryResults({ value: directoryInput, suggestions });
      })
      .catch((error) => {
        if (!cancelled) {
          setDirectoryResults({
            value: directoryInput,
            suggestions: [],
            error: message(error),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [directoryInput]);

  const showProfile = (id: string) => {
    if (id === selectedId && showingProfiles) return;
    if (id !== selectedId || showSettings) requestRefresh();
    setSelectedId(id);
    setShowSettings(false);
    setShowHelp(false);
    setBackendPollingPaused(false);
    setBackendMessage(null);
    setBackendError(null);
    setPollError(null);
    setNotice(null);
    setEditing(null);
    setFieldIndex(0);
    if (id !== selectedId) setLogPosition(null);
  };

  const openSettings = (position: SettingsPosition = "auto-save") => {
    if (!showSettings) {
      requestRefresh();
      setPollError(null);
    }
    setShowSettings(true);
    setSettingsPosition(position);
    setShowHelp(false);
    setNotice(null);
  };

  const showTab = (index: number) => {
    const instance = tabs[index];
    if (instance === null) {
      if (!showSettings || showHelp) openSettings();
    } else if (instance) showProfile(instance.id);
  };

  const scrollLogs = (delta: number) => {
    if (!run || events.length === 0) return;
    setLogPosition((position) => {
      const next =
        logScrollOffset(events, run.runId, position, maxLogOffset) + delta;
      if (next <= 0) return null;
      if (next >= maxLogOffset) {
        return maxLogOffset > 0 || logContent.height > logRows
          ? { runId: run.runId, anchor: "start" }
          : null;
      }
      return {
        runId: run.runId,
        anchor: events[events.length - next - 1]!.seq,
      };
    });
  };

  const mouseNavigationEnabled =
    inputPrompt === null && !fieldEditor && !terminalActivity && !backendBusy;
  const withMousePaused = useMouse((event) => {
    if (!mouseNavigationEnabled) return;
    if (
      event.type === "click" &&
      tabBar.hasMeasured &&
      mouseEventIsInside(event, tabBar)
    ) {
      const x = event.x - tabBar.left - 1;
      const slot = Math.floor((x - tabRange.gutter) / tabRange.width);
      const index =
        slot < 0
          ? tabRange.start - 1
          : Math.min(tabRange.start + slot, tabRange.end);
      if (
        x <
        tabRange.gutter * 2 + (tabRange.end - tabRange.start) * tabRange.width
      )
        showTab(index);
    } else if (
      event.type === "wheel" &&
      showingProfiles &&
      workspace.hasMeasured &&
      logPane.hasMeasured &&
      logWindow.hasMeasured &&
      mouseEventIsInside(event, {
        ...logWindow,
        left: workspace.left + logPane.left + logWindow.left,
        top: workspace.top + logPane.top + logWindow.top,
      })
    ) {
      scrollLogs(event.direction === "up" ? 1 : -1);
    }
  });

  const updateSave = (id: string, next?: ProfileSave) => {
    profileSaves.current = withProfileSave(profileSaves.current, id, next);
    setSaves((visible) => withProfileSave(visible, id, next));
  };

  const applySavedProfile = (saved: InstanceStatus) => {
    requestRefresh();
    setStatus((current) => {
      if (!current) return current;
      const existing = current.instances.some(({ id }) => id === saved.id);
      return {
        ...current,
        instances: existing
          ? current.instances.map((instance) =>
              instance.id === saved.id ? saved : instance,
            )
          : [...current.instances, saved],
      };
    });
  };

  const saveProfile = async (
    id: string,
    next: ProfileDraft,
    options?: { autoStart: false },
  ) => {
    if (profileSaves.current[id]?.state === "saving") return;
    const pending = { state: "saving", draft: next } as const;
    let displayTimer: NodeJS.Timeout | undefined;
    if (autoSaveMode.current) {
      // Guard the in-flight write immediately and give fast saves time to settle.
      profileSaves.current = withProfileSave(profileSaves.current, id, pending);
      displayTimer = setTimeout(() => {
        if (profileSaves.current[id] === pending)
          setSaves((visible) => withProfileSave(visible, id, pending));
      }, SAVE_DISPLAY_DELAY);
      saveDisplayTimers.current.add(displayTimer);
    } else {
      updateSave(id, pending);
    }
    try {
      const saved = await requestBackend(
        "instance.update",
        {
          instanceId: id,
          name: next.name,
          config: normalizeClientConfig(next.config),
        },
        options,
      );
      if (profileSaves.current[id] !== pending) return;
      applySavedProfile(saved);
      updateSave(id);
    } catch (error) {
      if (profileSaves.current[id] === pending)
        updateSave(id, { state: "failed", draft: next, error: message(error) });
    } finally {
      if (displayTimer) {
        clearTimeout(displayTimer);
        saveDisplayTimers.current.delete(displayTimer);
      }
    }
  };

  const commitProfile = (instance: InstanceStatus, next: ProfileDraft) => {
    setNotice(null);
    if (autoSaveMode.current === null) {
      setNotice("Auto-save is still loading. Try again in a moment.");
    } else if (
      next.name === instance.name &&
      configsMatch(next.config, instance.config)
    ) {
      updateSave(instance.id);
    } else if (autoSaveMode.current) {
      void saveProfile(instance.id, next);
    } else {
      updateSave(instance.id, { state: "dirty", draft: next });
    }
  };

  const toggleAutoSave = async () => {
    if (autoSaveMode.current === null || savingSettings.current || backendBusy)
      return;
    savingSettings.current = true;
    setSettingsError(null);
    setNotice(null);
    const enabled = !autoSaveMode.current;
    try {
      await saveAutoSave(enabled);
      autoSaveMode.current = enabled;
      setAutoSave(enabled);
      if (enabled) {
        for (const [id, save] of Object.entries(profileSaves.current)) {
          if (save && save.state !== "saving")
            void saveProfile(id, save.draft, { autoStart: false });
        }
      }
    } catch (error) {
      setSettingsError(`Could not save Auto-save: ${message(error)}`);
    } finally {
      savingSettings.current = false;
    }
  };

  const createProfile = async (mode: LaunchConfig["mode"]) => {
    if (creating.current)
      throw new Error("A profile is already being created.");
    creating.current = true;
    try {
      const current = await requestBackend("status.get", {});
      const port = nextAvailablePort(current.instances);
      const saved = await requestBackend("instance.create", {
        name: nextProfileName(current.instances),
        config: normalizeClientConfig(
          mode === "git" ? defaultGitConfig(port) : defaultDockerConfig(port),
        ),
      });
      setStatus((previous) => previous ?? current);
      applySavedProfile(saved);
      showProfile(saved.id);
    } finally {
      creating.current = false;
    }
  };

  const perform = async (id: string, action: () => Promise<unknown>) => {
    if (profileActions.current.has(id))
      throw new Error(
        "A lifecycle action is already running for this profile.",
      );
    profileActions.current.add(id);
    setProfileErrors((current) => ({ ...current, [id]: undefined }));
    try {
      await action();
    } catch (error) {
      setProfileErrors((current) => ({
        ...current,
        [id]: {
          code: error instanceof RemoteError ? error.code : "INTERNAL_ERROR",
          message: message(error),
        },
      }));
    } finally {
      profileActions.current.delete(id);
      requestRefresh();
    }
  };

  const controlBackend = async (action: BackendAction) => {
    if (backendActionInFlight.current) throw new Error(BACKEND_BUSY_NOTICE);
    backendActionInFlight.current = true;
    setBackendBusy(true);
    setBackendMessage(null);
    setBackendError(null);
    setPollError(null);
    requestRefresh();
    try {
      if (action.action === "clear-cache") {
        const result = await requestBackend(
          "backend.clearCache",
          { instanceId: action.instanceId, expectedPath: action.expectedPath },
          { autoStart: false },
        );
        setBackendMessage(`Cleared shared build cache at ${result.path}`);
      } else if (action.action === "drop-databases") {
        const result = await requestBackend(
          "backend.dropDatabases",
          { targets: action.targets },
          {
            autoStart: false,
            timeoutMs:
              30_000 + action.targets.length * DATABASE_DROP_TIMEOUT_MS,
          },
        );
        if (result.dropped.length)
          setBackendMessage(
            `Dropped ${result.dropped.length} linked database${result.dropped.length === 1 ? "" : "s"}.`,
          );
        if (result.failed.length)
          setBackendError(
            result.failed
              .map(({ name, message }) => `${name} · ${message}`)
              .join("\n"),
          );
      } else if (action.action === "restart") {
        const next = await restartBackend(
          connected ? status?.backend.pid : undefined,
        );
        setBackendPollingPaused(false);
        setStatus(next);
        setConnected(true);
        setHostInspection(null);
        setBackendMessage(`Backend restarted (pid ${next.backend.pid}).`);
      } else if (action.action === "clean-stop") {
        await cleanStopBackend();
        exit();
      } else {
        const result = await killBackend(
          connected ? status?.backend.pid : undefined,
        );
        setBackendPollingPaused(true);
        setConnected(false);
        setBackendMessage(
          result.killedPids.length > 0
            ? `Backend killed (pid ${result.killedPids.join(", ")}). Managed instances were preserved.`
            : "Backend was already stopped.",
        );
      }
    } catch (error) {
      setBackendError(
        action.action === "drop-databases" &&
          error instanceof RemoteError &&
          error.code === "NOT_FOUND"
          ? "Select Restart to enable dropping linked databases."
          : message(error),
      );
    } finally {
      backendActionInFlight.current = false;
      setBackendBusy(false);
      setNotice((current) =>
        current === BACKEND_BUSY_NOTICE ? null : current,
      );
    }
  };

  const checkNoProfileWrites = () => {
    if (
      creating.current ||
      Object.values(profileSaves.current).some(
        (save) => save?.state === "saving",
      )
    )
      throw new Error("Wait for profile saves to finish.");
  };

  const checkCanClose = (action: "quit" | "discard" | "clean-stop") => {
    checkNoProfileWrites();
    if (savingSettings.current)
      throw new Error("Wait for dashboard settings to finish saving.");
    if (action === "discard") return;
    const edits = Object.entries(profileSaves.current);
    const names = edits.flatMap(([id, save]) =>
      save
        ? [
            `“${instances.find((instance) => instance.id === id)?.name ?? save.draft.name}”`,
          ]
        : [],
    );
    if (names.length) {
      const actionLabel = action === "clean-stop" ? "Clean stop" : "Quit";
      const reason = edits.every(([, save]) => save?.state === "failed")
        ? "failed saves"
        : "unsaved edits";
      const discardHint = action === "quit" ? " · :q! discard and quit" : "";
      throw new Error(
        `${actionLabel} blocked by ${reason} for ${names.join(", ")}. Use :w or :revert on each affected tab${discardHint}.`,
      );
    }
  };

  const quit = (discard = false) => {
    try {
      checkCanClose(discard ? "discard" : "quit");
      exit();
    } catch (error) {
      setNotice(message(error));
    }
  };

  const updateInputPrompt = (next: InputPrompt | null) => {
    promptInput.current = next;
    setInputPrompt(next);
  };

  const withForegroundTerminal = async (
    activity: string,
    action: (
      withTerminal: (callback: () => Promise<void>) => Promise<void>,
    ) => Promise<void>,
  ) => {
    if (terminalBusy.current) return;
    terminalBusy.current = true;
    setTerminalActivity(activity);
    try {
      await action((callback) =>
        withMousePaused(() =>
          suspendTerminal(async () => {
            // Let Ink detach before handing the TTY to the foreground process.
            await setImmediate();
            stdin.pause();
            await callback();
          }),
        ),
      );
    } finally {
      terminalBusy.current = false;
      setTerminalActivity(null);
    }
  };

  const openLinkedDatabase = async (target: DatabaseTarget) => {
    setNotice(null);
    await withForegroundTerminal("Opening psql…", async (withTerminal) => {
      const instance = await requestBackend(
        "instance.get",
        { instanceId: target.instanceId },
        { autoStart: false },
      );
      await openDatabaseTerminal(instance, target, withTerminal);
    });
  };

  const confirmCacheClear = ({ instanceId, path }: BuildCacheTarget) => {
    updateInputPrompt({ action: "clear-cache", instanceId, path });
  };

  const activateSettingsField = async (field: SettingsField) => {
    if (backendActionInFlight.current) throw new Error(BACKEND_BUSY_NOTICE);
    setNotice(null);
    if (field === "auto-save") {
      await toggleAutoSave();
      return;
    }

    if (showSettings) setSettingsPosition(field);
    if (field === "clean-stop") {
      if (!connected) throw new Error(BACKEND_DISCONNECTED);
      checkCanClose(field);
      openSettings(field);
      updateInputPrompt({ action: field });
    } else {
      checkNoProfileWrites();
      openSettings(field);
      await controlBackend({ action: field });
    }
  };

  const executeConfirmation = async (confirmed: Confirmation) => {
    try {
      if (confirmed.action === "delete") {
        const { instanceId } = confirmed;
        if (profileSaves.current[instanceId]?.state === "saving")
          throw new Error("Wait for the profile save to finish.");
        await perform(instanceId, async () => {
          await requestBackend("instance.delete", { instanceId });
          updateSave(instanceId);
          setStatus(
            (current) =>
              current && {
                ...current,
                instances: current.instances.filter(
                  ({ id }) => id !== instanceId,
                ),
              },
          );
        });
      } else {
        if (confirmed.action === "clean-stop") checkCanClose("clean-stop");
        await controlBackend(
          confirmed.action === "clear-cache"
            ? {
                action: confirmed.action,
                instanceId: confirmed.instanceId,
                expectedPath: confirmed.path,
              }
            : confirmed,
        );
      }
    } catch (error) {
      setNotice(message(error));
    }
  };

  const executeCommand = async (input: string) => {
    const match = /^(\S+)(?:\s+(.*))?$/u.exec(input.trim());
    if (!match) return;
    const verb = resolveCommandVerb(match[1]!);
    const args = match[2] ?? "";
    setNotice(null);
    try {
      if (["q", "qa", "q!", "qa!"].includes(verb) && !args) {
        quit(verb.endsWith("!"));
        return;
      }
      if (verb === "help" && !args) {
        setShowHelp(true);
        return;
      }
      if (verb === "settings" && !args) {
        openSettings();
        return;
      }
      if (verb === "back" && !args) {
        if (showHelp) setShowHelp(false);
        else if (showSettings) {
          if (backendActionInFlight.current)
            throw new Error(BACKEND_BUSY_NOTICE);
          requestRefresh();
          setShowSettings(false);
          setBackendPollingPaused(false);
          setBackendMessage(null);
          setBackendError(null);
          setPollError(null);
        }
        return;
      }
      if (verb === "tab" && args) {
        const target = findInstanceByName(instances, args);
        if (!target) throw new Error(`No profile named “${args}”.`);
        if (backendActionInFlight.current) throw new Error(BACKEND_BUSY_NOTICE);
        showProfile(target.id);
        return;
      }
      if (verb === "backend") {
        if (!args || args === "databases") {
          if (backendActionInFlight.current)
            throw new Error(BACKEND_BUSY_NOTICE);
          if (args) setDatabaseOffset(0);
          openSettings("databases");
        } else if (args === "clear-cache") {
          if (backendActionInFlight.current)
            throw new Error(BACKEND_BUSY_NOTICE);
          if (!connected) throw new Error(BACKEND_DISCONNECTED);
          if (!selectedGitProfile) throw new Error(SELECT_GIT_PROFILE);
          const cache = settingsHostInfo?.buildCaches?.find(({ profiles }) =>
            profiles.some(({ id }) => id === selectedGitProfile.id),
          );
          openSettings(cache?.path ? `cache:${cache.path}` : "databases");
          updateInputPrompt({
            action: "clear-cache",
            instanceId: selectedGitProfile.id,
            name: selectedGitProfile.name,
            path: cache?.path ?? undefined,
          });
        } else {
          const action = BACKEND_LIFECYCLE_FIELDS.find((name) => name === args);
          if (!action) throw new Error("Unknown backend command · :help");
          await activateSettingsField(action);
        }
        return;
      }
      if (verb === "new") {
        if (showSettings)
          throw new Error("Use :back to return to the profiles.");
        if (args && args !== "git" && args !== "docker")
          throw new Error("Usage: :new [git|docker]");
        await createProfile(args === "docker" ? "docker" : "git");
        return;
      }
      if (verb === "logs" && !args) {
        if (!run) throw new Error("This profile has no run logs yet.");
        await withForegroundTerminal("Opening log in editor…", (withTerminal) =>
          openRunLog(run.runDir, withTerminal),
        );
        return;
      }

      if (
        (verb !== "run" || (args && !startOptions(args))) &&
        (args ||
          !["stop", "restart", "delete", "w", "retry-save", "revert"].includes(
            verb,
          ))
      ) {
        throw new Error(`Unknown command “:${input.trim()}” · :help`);
      }
      if (showSettings) throw new Error("Use :back to return to the profiles.");
      if (!selected) throw new Error("Create a profile with :new first.");
      const id = selected.id;
      const pending = profileSaves.current[id];
      if (verb === "revert" || verb === "retry-save" || verb === "w") {
        if (pending?.state === "saving")
          throw new Error("Wait for the profile save to finish.");
        if (verb === "retry-save" && pending?.state !== "failed")
          throw new Error("No failed save on this profile.");
        if (!pending) {
          setNotice(
            verb === "w" ? "No changes to write." : "No changes to revert.",
          );
          return;
        }
        if (verb === "revert") updateSave(id);
        else {
          if (active)
            throw new Error("Stop the instance before saving its config.");
          if (profileActions.current.has(id))
            throw new Error("Wait for the profile action to finish.");
          await saveProfile(id, pending.draft);
        }
      } else if (verb === "delete") {
        if (active) throw new Error("Stop the instance before deleting it.");
        if (pending?.state === "saving")
          throw new Error("Wait for the profile save to finish.");
        updateInputPrompt({
          action: "delete",
          instanceId: id,
          name: selected.name,
        });
      } else if (verb === "stop") {
        if (!active) throw new Error("This profile is already stopped.");
        await perform(id, () =>
          requestBackend("instance.stop", { instanceId: id }),
        );
      } else {
        if (pending?.state === "saving")
          throw new Error("Wait for the profile save to finish.");
        if (pending)
          throw new Error(
            "Finish saving this profile with :w or use :revert before starting it.",
          );
        if (verb === "restart") {
          if (!canRestart(run?.state))
            throw new Error("This profile is not running.");
          await perform(id, () =>
            requestBackend("instance.restart", { instanceId: id }),
          );
        } else {
          if (active) throw new Error("This profile is already active.");
          await perform(id, () =>
            requestBackend("instance.start", {
              instanceId: id,
              ...startOptions(args),
            }),
          );
        }
      }
    } catch (error) {
      setNotice(message(error));
    }
  };

  const updatePrompt = (text: string, selectedValue: string | null = null) => {
    updateInputPrompt({ text, selectedValue });
  };

  const editValue = (value: string) => {
    setEditing(
      (current) => current && { ...current, value, suggestionValue: null },
    );
    setNotice(null);
  };

  usePaste(
    (text) => {
      const input = text.replace(/[\u0000-\u001F\u007F]/g, "");
      const entered = promptInput.current;
      if (entered) {
        if ("text" in entered) updatePrompt(entered.text + input);
      } else if (fieldEditor && field && !fieldChoices(field))
        editValue(fieldEditor.value + input);
    },
    { isActive: !confirmation && (prompt !== null || fieldEditor !== null) },
  );

  useInput((rawInput, key) => {
    if (terminalBusy.current) return;
    const input = stripMouseReports(rawInput);
    const space = input === " " && !key.ctrl && !key.meta;
    const entered = promptInput.current;
    const confirming = entered && "action" in entered;
    if (key.ctrl && input === "c") {
      if (confirming) updateInputPrompt(null);
      quit();
      return;
    }
    if (confirming) {
      const answer = !key.ctrl && !key.meta ? input.toLowerCase() : "";
      if (key.escape || key.return || answer === "n") {
        updateInputPrompt(null);
        setNotice(null);
      } else if (answer === "y") {
        updateInputPrompt(null);
        void executeConfirmation(entered);
      } else if (
        entered.action === "drop-databases" &&
        (key.pageUp || key.pageDown)
      ) {
        const delta = key.pageUp ? -dropReviewRows : dropReviewRows;
        setDropReviewOffset(
          Math.max(0, Math.min(dropReviewStart + delta, maxDropReviewOffset)),
        );
      }
      return;
    }
    if (entered !== null) {
      if (key.escape) updateInputPrompt(null);
      else if (key.return || key.upArrow || key.downArrow || key.tab) {
        const choices =
          commandRows > 0 ? completeCommand(entered.text, instances) : [];
        const index = choices.findIndex(
          ({ value }) => value === entered.selectedValue,
        );
        const choice = choices[index];
        if (key.return) {
          updateInputPrompt(null);
          void executeCommand(choice?.value ?? entered.text);
        } else if (choices.length) {
          if (key.tab) updatePrompt((choice ?? choices[0]!).value);
          else {
            const direction = key.upArrow ? -1 : 1;
            updatePrompt(
              entered.text,
              choices[cycleIndex(index, choices.length, direction)]!.value,
            );
          }
        }
      } else if (key.backspace || key.delete)
        updatePrompt(entered.text.slice(0, -1));
      else if (!key.ctrl && !key.meta && input)
        updatePrompt(entered.text + input);
      return;
    }

    if (fieldEditor && draft && selected && field) {
      const choices = fieldChoices(field);
      const suggestions =
        field.key === "branch"
          ? branchSuggestions(hostInfo, fieldEditor.value)
          : (directoryMatches?.suggestions ?? []);
      const suggestion = suggestions.find(
        ({ value }) => value === fieldEditor.suggestionValue,
      );
      if (key.escape) {
        setEditing(null);
        setNotice(null);
      } else if (key.return) {
        if (profileSaves.current[selected.id]?.state === "saving") {
          setNotice("Wait for the profile save to finish.");
          return;
        }
        if (autoSaveMode.current === null) {
          setNotice("Auto-save is still loading. Try again in a moment.");
          return;
        }
        const value = suggestion?.value ?? fieldEditor.value;
        if (
          field.key === "branch" &&
          !suggestion &&
          !normalizeCheckoutRef(value)
        ) {
          setNotice("Choose Current checkout or enter a Git ref.");
          return;
        }
        if (
          field.key === "port" &&
          (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > 65_535)
        ) {
          setNotice("Port must be an integer from 1 to 65535.");
          return;
        }
        if (
          field.key === "name" &&
          !instanceNameSchema.safeParse(value).success
        ) {
          setNotice("Profile name must be 1 to 64 characters.");
          return;
        }
        setEditing(null);
        setNotice(null);
        if (value !== displayProfileFieldValue(draft, field.key))
          commitProfile(selected, updateProfileField(draft, field, value));
      } else if (key.tab && suggestions.length) {
        const completion = suggestion ?? suggestions.find(({ value }) => value);
        if (completion?.value)
          editValue(
            editingDirectory ? `${completion.value}/` : completion.value,
          );
      } else if (
        key.upArrow ||
        key.downArrow ||
        key.leftArrow ||
        key.rightArrow ||
        (space && (field.kind === "boolean" || field.kind === "radio")) ||
        key.tab
      ) {
        const direction = key.upArrow || key.leftArrow || key.shift ? -1 : 1;
        if (choices) {
          const index = choices.indexOf(fieldEditor.value);
          editValue(choices[cycleIndex(index, choices.length, direction)]!);
        } else if (suggestions.length) {
          setEditing((current) => {
            if (!current) return current;
            const index = suggestions.findIndex(
              ({ value }) => value === current.suggestionValue,
            );
            return {
              ...current,
              suggestionValue:
                suggestions[cycleIndex(index, suggestions.length, direction)]!
                  .value,
            };
          });
        }
      } else if (!choices) {
        if (key.backspace || key.delete)
          editValue(fieldEditor.value.slice(0, -1));
        else if (!key.ctrl && !key.meta && input)
          editValue(fieldEditor.value + input);
      }
      return;
    }

    if (!key.ctrl && !key.meta && input.startsWith(":")) {
      updatePrompt(input.slice(1));
      return;
    }
    if (key.escape) {
      if (showHelp) setShowHelp(false);
      else quit();
      return;
    }
    const horizontalDirection = key.leftArrow ? -1 : key.rightArrow ? 1 : null;
    const radioDirection =
      showingProfiles && field?.kind === "radio" ? horizontalDirection : null;
    if (
      horizontalDirection !== null &&
      radioDirection === null &&
      !backendBusy
    ) {
      showTab(cycleIndex(tabIndex, tabs.length, horizontalDirection));
      return;
    }
    if (showSettings && !showHelp) {
      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1;
        setSettingsPosition((current) => {
          if (current === "databases") {
            if (key.upArrow) return "auto-save";
            return (
              visibleDatabases.find(({ target }) => target)?.target?.position ??
              settingsControls[1]!
            );
          }
          const index = settingsControls.indexOf(current) + direction;
          return settingsControls[
            Math.max(0, Math.min(index, settingsControls.length - 1))
          ]!;
        });
      } else if ((key.pageUp || key.pageDown) && canPageSettings) {
        const direction = key.pageUp ? -1 : 1;
        if (selectedCache || selectedDatabase) {
          const targets = selectedCache ? cacheTargets : databaseTargets;
          const pageSize = selectedCache ? cacheRows : databaseRows;
          const index =
            targets.findIndex(({ position }) => position === settingsPosition) +
            direction * pageSize;
          setSettingsPosition(
            targets[Math.max(0, Math.min(index, targets.length - 1))]!.position,
          );
        } else {
          setSettingsPosition("databases");
          setDatabaseOffset((offset) =>
            Math.max(
              0,
              Math.min(
                maxDatabaseOffset,
                Math.min(offset, maxDatabaseOffset) + direction * databaseRows,
              ),
            ),
          );
        }
      } else if (!backendActionInFlight.current) {
        if (key.return && selectedDatabase)
          void openLinkedDatabase(selectedDatabase).catch((error: unknown) =>
            setNotice(message(error)),
          );
        else if (key.return && selectedCache) confirmCacheClear(selectedCache);
        else if (
          key.return &&
          settingsPosition === "drop-databases" &&
          dropTargets.length
        ) {
          setDropReviewOffset(0);
          updateInputPrompt({ action: "drop-databases", targets: dropTargets });
        } else if (
          activeSettingsField &&
          (key.return || (space && activeSettingsField === "auto-save"))
        )
          void activateSettingsField(activeSettingsField).catch(
            (error: unknown) => setNotice(message(error)),
          );
      }
      return;
    }
    if (!showingProfiles || !selected) return;
    const cycleDirection = space ? 1 : radioDirection;
    if (key.pageUp || key.pageDown) scrollLogs(key.pageUp ? logRows : -logRows);
    else if (key.end) setLogPosition(null);
    else if (key.home) scrollLogs(events.length);
    else if (!active && (key.upArrow || key.downArrow)) {
      const direction = key.upArrow ? -1 : 1;
      setFieldIndex((index) =>
        Math.max(
          0,
          Math.min(
            Math.min(index, fields.length - 1) + direction,
            fields.length - 1,
          ),
        ),
      );
    } else if (
      (key.return || cycleDirection !== null) &&
      field &&
      draft &&
      !active
    ) {
      if (
        profileSaves.current[selected.id]?.state === "saving" ||
        profileActions.current.has(selected.id) ||
        (gitUpdatesLocked && field.key === "git_updates")
      )
        return;
      if (field.key === "mode" && cycleDirection !== null) {
        const { mode, port, quiet } = draft.config;
        const baseline = profileConfigForMode(selected, mode);
        if (save && !configsMatch(draft.config, { ...baseline, port, quiet })) {
          setNotice(
            "Use :w or :revert before switching modes with unsaved mode-specific edits.",
          );
          return;
        }
        const next = profileConfigForMode(
          selected,
          mode === "git" ? "docker" : "git",
        );
        commitProfile(selected, {
          ...draft,
          config: { ...next, port, quiet },
        });
      } else if (
        cycleDirection !== null &&
        (field.kind === "boolean" || field.kind === "radio")
      ) {
        const choices = fieldChoices(field)!;
        const value = displayProfileFieldValue(draft, field.key);
        commitProfile(
          selected,
          updateProfileField(
            draft,
            field,
            choices[
              cycleIndex(choices.indexOf(value), choices.length, cycleDirection)
            ]!,
          ),
        );
      } else if (field.key !== "mode" && key.return) {
        setNotice(null);
        const value = displayProfileFieldValue(draft, field.key);
        setEditing({
          instanceId: selected.id,
          mode: draft.config.mode,
          key: field.key,
          value,
          suggestionValue: field.key === "branch" && !value ? "" : null,
        });
      }
    }
  });

  const feedback = confirmation
    ? dropConfirmation
      ? null
      : confirmationMessage(confirmation)
    : (notice ??
      (save?.state === "failed" && showingProfiles
        ? `${save.error} · :w retry · :revert`
        : showingProfiles
          ? (pollError ?? (actionError && actionErrorMessage(actionError)))
          : null));

  return (
    <Box flexDirection="column" height={rows}>
      <Box ref={tabRef} height={1} flexShrink={0} overflow="hidden">
        <Tabs
          tabs={tabs}
          selectedIndex={tabIndex}
          range={tabRange}
          saves={saves}
        />
      </Box>
      {dropConfirmation ? (
        <Box
          flexDirection="column"
          flexGrow={1}
          minHeight={0}
          overflow="hidden"
        >
          <Text bold color="yellow" wrap="truncate-end">
            {confirmationMessage(dropConfirmation)}
          </Text>
          {dropReviewLines
            .slice(dropReviewStart, dropReviewStart + dropReviewRows)
            .map((line, index) => (
              <Text key={dropReviewStart + index} wrap="truncate-end">
                {"  "}
                {line}
              </Text>
            ))}
        </Box>
      ) : showHelp ? (
        <Box flexGrow={1} minHeight={0} overflow="hidden">
          <CommandHelp />
        </Box>
      ) : showSettings ? (
        <Box
          flexGrow={1}
          minHeight={0}
          overflow="hidden"
          flexDirection="column"
        >
          <Box
            ref={settingsRef}
            flexDirection="column"
            flexGrow={1}
            flexBasis={0}
            minHeight={0}
            overflow="hidden"
          >
            <SettingsView
              position={settingsPosition}
              autoSave={autoSave}
              connected={connected}
              status={status}
              dependencies={hostInspection?.info.dependencies}
              busy={backendBusy}
              unavailable={{
                "clean-stop": connected ? undefined : BACKEND_DISCONNECTED,
              }}
              databaseRows={visibleDatabases}
              canDropDatabases={dropTargets.length > 0}
              cacheRows={buildCaches.slice(cacheStart, cacheStart + cacheRows)}
              rows={settingsRows}
            />
          </Box>
          <Box
            flexDirection="column"
            flexShrink={0}
            maxHeight={Math.max(0, rows - 3)}
            overflow="hidden"
          >
            {backendBusy ? (
              <Text color="yellow" wrap="truncate-end">
                Updating backend…
              </Text>
            ) : null}
            {backendError ? (
              <Text color="red" wrap="truncate-end">
                {backendError}
              </Text>
            ) : null}
            {pollError ? (
              <Text color="red" wrap="truncate-end">
                {pollError}
              </Text>
            ) : null}
            {settingsError ? (
              <Text color="red" wrap="truncate-end">
                {settingsError}
              </Text>
            ) : null}
            {backendMessage ? (
              <Text color="green" wrap="truncate-end">
                {backendMessage}
              </Text>
            ) : null}
          </Box>
        </Box>
      ) : !selected || !draft ? (
        <Box flexGrow={1}>
          <Text dimColor>
            {connected ? "No profiles configured · :new" : "Loading profiles…"}
          </Text>
        </Box>
      ) : (
        <>
          <ProfileHeader instance={selected} />
          <Box
            ref={workspaceRef}
            flexDirection={splitWorkspace ? "row" : "column"}
            flexGrow={1}
            minHeight={0}
            overflow="hidden"
          >
            {active ? (
              <RunConfigBar config={draft.config} />
            ) : (
              <Box
                width={splitWorkspace ? CONFIG_PANE_WIDTH : undefined}
                marginRight={splitWorkspace ? 2 : 0}
                maxHeight={workspaceRows}
                flexShrink={0}
                flexDirection="column"
                overflow="hidden"
              >
                <ConfigView
                  name={draft.name}
                  draft={draft.config}
                  fields={fields}
                  fieldIndex={Math.min(fieldIndex, fields.length - 1)}
                  editing={fieldEditor}
                  hostInfo={hostInfo}
                  internetAvailable={internetAvailable}
                  directorySuggestions={directoryMatches?.suggestions}
                  directorySuggestionsLoading={Boolean(
                    editingDirectory && !directoryMatches,
                  )}
                  directorySuggestionsError={directoryMatches?.error}
                  autoSave={autoSave !== false}
                  saving={save?.state === "saving"}
                  columns={splitWorkspace ? CONFIG_PANE_WIDTH : columns}
                  rows={workspaceRows}
                />
              </Box>
            )}
            <Box
              ref={logPaneRef}
              flexDirection="column"
              flexGrow={1}
              flexBasis={0}
              minHeight={0}
              overflow="hidden"
            >
              <Box height={1} flexShrink={0} overflow="hidden">
                <Text wrap="truncate-end">
                  <Text bold color="cyan">
                    Live logs
                  </Text>
                  <Text dimColor>
                    {" "}
                    ·{" "}
                    {offset === 0 && !firstLogPage
                      ? "Following"
                      : "Paused · End to follow"}
                  </Text>
                </Text>
              </Box>
              <Box
                ref={logWindowRef}
                flexDirection="column"
                flexGrow={1}
                flexBasis={0}
                minHeight={0}
                overflow="hidden"
                contentOffsetY={
                  firstLogPage ? 0 : Math.max(0, logContent.height - logRows)
                }
              >
                <Box ref={logContentRef} flexDirection="column" flexShrink={0}>
                  {visible.length ? (
                    visible.map((event, index) => (
                      <LogLine
                        key={event.seq}
                        event={event}
                        previousPhase={visible[index - 1]?.phase}
                      />
                    ))
                  ) : (
                    <Text dimColor>
                      {run && tail?.runId !== run.runId
                        ? "Loading logs…"
                        : "No output for this profile yet."}
                    </Text>
                  )}
                </Box>
              </Box>
            </Box>
          </Box>
        </>
      )}
      {feedback ? (
        <Box flexShrink={0} maxHeight={2} overflow="hidden">
          <Text color={confirmation ? "yellow" : "red"}>{feedback}</Text>
        </Box>
      ) : null}
      {prompt !== null ? (
        <CommandCompletions
          completions={completeCommand(prompt.text, instances)}
          selectedValue={prompt.selectedValue}
          rows={commandRows}
        />
      ) : null}
      <Box flexShrink={0} height={1}>
        {confirmation ? (
          <Text color="yellow" wrap="truncate-end">
            [y/N]
            {dropConfirmation && maxDropReviewOffset > 0
              ? " · PgUp/PgDn review"
              : ""}
          </Text>
        ) : prompt !== null ? (
          <Text wrap="truncate-start">:{prompt.text}█</Text>
        ) : (
          <Text dimColor wrap="truncate-end">
            {terminalActivity
              ? terminalActivity
              : showHelp
                ? ":back return · :help commands"
                : showSettings
                  ? selectedDatabase
                    ? canPageSettings
                      ? "↑/↓ select · Enter psql · PgUp/PgDn databases · :back"
                      : "↑/↓ select · Enter psql · :back"
                    : canPageSettings
                      ? `↑/↓ select · Enter activate · PgUp/PgDn ${selectedCache ? "caches" : "databases"} · :back`
                      : "↑/↓ select · Enter activate · Space toggle · :back"
                  : save?.state === "dirty"
                    ? ":w write · :revert discard · :help commands"
                    : selected
                      ? ":logs open in editor · :help commands"
                      : ":new create profile · :help commands"}
          </Text>
        )}
      </Box>
    </Box>
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withProfileSave(saves: ProfileSaves, id: string, save?: ProfileSave) {
  if (save) return { ...saves, [id]: save };
  if (!(id in saves)) return saves;
  const updated = { ...saves };
  delete updated[id];
  return updated;
}

function configsMatch(left: LaunchConfig, right: LaunchConfig): boolean {
  return isDeepStrictEqual(
    normalizeClientConfig(left),
    normalizeClientConfig(right),
  );
}

function cycleIndex(index: number, length: number, direction: -1 | 1): number {
  if (index < 0) return direction < 0 ? length - 1 : 0;
  return (index + direction + length) % length;
}

function actionErrorMessage(error: {
  code: string | null;
  message: string;
}): string {
  const retry =
    error.code === "PULL_FAILED"
      ? " · :run --allow-pull-failure"
      : error.code === "DOCKER_DAEMON_UNAVAILABLE"
        ? " · :run --start-docker-daemon"
        : "";
  return `${error.code ? `${error.code}: ` : ""}${error.message}${retry}`;
}

function confirmationMessage(confirmation: Confirmation): string {
  if (confirmation.action === "drop-databases")
    return "Permanently drop these leftover ephemeral databases?";
  return confirmation.action === "delete"
    ? `Delete “${confirmation.name}” and its retained logs? Persistent databases are kept.`
    : confirmation.action === "clear-cache"
      ? confirmation.path
        ? `Clear the Turbo build cache at “${confirmation.path}”?`
        : `Clear the shared Turbo build cache for “${confirmation.name}”?`
      : "Stop all managed instances and the backend?";
}

function databaseReviewLines(
  targets: IsolatedDatabaseTarget[],
  columns: number,
): string[] {
  const width = Math.max(1, columns - 2);
  return targets.flatMap(({ name }) =>
    Array.from({ length: Math.ceil(name.length / width) }, (_, index) =>
      name.slice(index * width, (index + 1) * width),
    ),
  );
}

function logScrollOffset(
  events: RunEvent[],
  runId: string | undefined,
  position: LogPosition | null,
  maxOffset: number,
): number {
  if (!position || position.runId !== runId || events.length === 0) return 0;
  if (position.anchor === "start") return maxOffset;
  let anchor = events.length - 1;
  while (anchor > 0 && events[anchor]!.seq > position.anchor) anchor -= 1;
  return Math.min(maxOffset, events.length - 1 - anchor);
}

function tabWindow(count: number, selected: number, columns: number) {
  const gutter = count * 15 > columns && columns > 4 ? 2 : 0;
  const width = Math.min(15, Math.max(1, columns - gutter * 2));
  const slots = Math.max(1, Math.floor((columns - gutter * 2) / width));
  const start = windowStart(count, selected, slots);
  return { start, end: Math.min(count, start + slots), width, gutter };
}

function Tabs({
  tabs,
  selectedIndex,
  range,
  saves,
}: {
  tabs: (InstanceStatus | null)[];
  selectedIndex: number;
  range: ReturnType<typeof tabWindow>;
  saves: ProfileSaves;
}): React.ReactElement {
  return (
    <>
      {range.gutter > 0 ? (
        <Box width={range.gutter}>
          <Text dimColor>{range.start > 0 ? "‹" : " "}</Text>
        </Box>
      ) : null}
      {tabs.slice(range.start, range.end).map((instance, index) => {
        const selected = index + range.start === selectedIndex;
        const state = instance ? saves[instance.id]?.state : undefined;
        const name = instance?.name ?? (selected ? "settings" : "(settings)");
        return (
          <Box
            key={instance ? `profile:${instance.id}` : "settings"}
            width={range.width}
            flexShrink={0}
            paddingLeft={1}
          >
            {selected ? (
              <Box flexShrink={0}>
                <Text color="cyan">[</Text>
              </Box>
            ) : null}
            <Text
              bold={selected}
              color={selected ? "cyan" : instance ? undefined : "gray"}
              wrap="truncate-end"
            >
              {name}
            </Text>
            {selected || state ? (
              <Box flexShrink={0}>
                <Text color="cyan">
                  {state ? (
                    <Text color="yellow">{SAVE_MARKERS[state]}</Text>
                  ) : null}
                  {selected ? "]" : null}
                </Text>
              </Box>
            ) : null}
          </Box>
        );
      })}
      {range.gutter > 0 ? (
        <Box width={range.gutter}>
          <Text dimColor>{range.end < tabs.length ? "›" : " "}</Text>
        </Box>
      ) : null}
    </>
  );
}

function CommandHelp(): React.ReactElement {
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">
        Commands
      </Text>
      <Text>
        {commandLabel("new")} [git|docker] · {commandLabel("tab")} &lt;name&gt;
        · {commandLabel("logs")}
      </Text>
      <Text>
        {commandLabel("run")} [--allow-pull-failure] [--start-docker-daemon]
      </Text>
      <Text>{commandLabel("stop")} · :restart · :delete</Text>
      <Text>:settings · :back · {commandLabel("help")}</Text>
      <Text>
        {commandLabel("backend")}{" "}
        [databases|restart|kill|clean-stop|clear-cache]
      </Text>
      <Text>
        Auto-save writes applied edits · :w writes the selected profile
      </Text>
      <Text>
        :revert discard profile edits · :retry-save retry a failed write
      </Text>
      <Text>
        :q / :qa quit when saved · :q! / :qa! discard all edits and quit
      </Text>
      <Text>[y/N] · y confirms · n, Enter, or Esc cancels</Text>
      <Text dimColor>
        Brackets mark shortcuts · ↑/↓ select · Enter run · Tab complete
      </Text>
      <Text dimColor>
        ←/→ radio options or tabs · ↑/↓ fields · Enter edit · Space toggle
      </Text>
      <Text dimColor>
        Settings · ↑/↓ select · Enter activate · Space toggle
      </Text>
      <Text dimColor>
        PgUp/PgDn page through linked databases or build caches
      </Text>
      <Text dimColor>PgUp/PgDn or wheel scroll logs · End follow</Text>
      <Text dimColor>Ctrl+C quit · Esc dismiss or quit</Text>
    </Box>
  );
}

export function canRestart(state: LifecycleState | undefined): boolean {
  return state === "running";
}

export function ProfileHeader({
  instance,
}: {
  instance: InstanceStatus;
}): React.ReactElement {
  const { config, run } = instance;
  const state = run?.state ?? "stopped";
  return (
    <Box flexShrink={0}>
      <Text>
        <Text
          color={
            state === "running"
              ? "green"
              : state === "failed"
                ? "red"
                : undefined
          }
        >
          {state}
        </Text>
        {` · localhost:${run && isActive(run.state) ? run.config.port : config.port}`}
        {run ? ` · run ${run.runId.slice(0, 8)}` : ""}
      </Text>
    </Box>
  );
}

export function LogLine({
  event,
  previousPhase,
}: {
  event: RunEvent;
  previousPhase?: string;
}): React.ReactElement {
  const color = logColor(event);
  const prefix = formatRunEventPrefix(event.phase, previousPhase);
  return (
    <Box flexDirection="column" flexShrink={0}>
      {previousPhase !== undefined && event.phase !== previousPhase ? (
        <Text> </Text>
      ) : null}
      <Box>
        <Box width={prefix.length} flexShrink={0}>
          <Text dimColor color={color}>
            {prefix}
          </Text>
        </Box>
        <Box flexGrow={1}>
          <Text color={color} dimColor={color === undefined}>
            {event.message}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

export function logColor(event: RunEvent): LogColor {
  if (/\b(?:warn(?:ing)?|deprecated|deprecation)\b/i.test(event.message))
    return "yellow";
  if (
    event.phase === "failed" ||
    /\b(?:error|failed|failure|fatal)\b/i.test(event.message) ||
    /\bexit(?:ed)?(?: status| with)? [1-9]\d*\b/i.test(event.message)
  )
    return "red";
  if (
    /\b(?:ready|started|running|listening|succeeded|completed|passed|connected|stopped)\b/i.test(
      event.message,
    )
  )
    return "green";
  return event.source === "system" ? "cyan" : undefined;
}

export function visibleLogEvents(
  events: RunEvent[],
  scrollOffset: number,
  rows: number,
): RunEvent[] {
  const end = Math.max(0, events.length - scrollOffset);
  return events.slice(Math.max(0, end - rows), end);
}
