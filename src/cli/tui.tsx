import { setImmediate } from "node:timers/promises";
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
  profileFields,
  updateProfileField,
  windowStart,
  type EditingField,
  type ProfileDraft,
} from "./tui-config.js";
import { formatDatabaseDetails } from "../core/database.js";
import {
  completeDirectoryPath,
  displayHomeRelativePath,
  resolvePath,
  type DirectorySuggestion,
} from "../system/path.js";
import {
  RemoteError,
  instanceNameSchema,
  type HostInspection,
} from "../core/protocol.js";
import { formatRunEventPrefix } from "../worker/event-log.js";
import type { DOMElement } from "ink";
import type {
  InstanceStatus,
  LaunchConfig,
  LifecycleState,
  RunEvent,
  SupervisorStatus,
} from "../core/types.js";

type LogColor = "cyan" | "green" | "yellow" | "red" | undefined;
type BackendAction = "kill" | "restart" | "clean-stop" | "clear-cache";

type ProfileSave = { draft: ProfileDraft } & (
  { state: "saving" } | { state: "failed"; error: string }
);

type Confirmation =
  | { action: "clean-stop" }
  | { action: "clear-cache" | "delete"; instanceId: string; name: string };

type ProfileEditor = EditingField & {
  instanceId: string;
  mode: LaunchConfig["mode"];
};

type CommandPrompt = { text: string; selectedValue: string | null };
type InputPrompt = CommandPrompt | Confirmation;
type LogPosition = { runId: string; anchor: number | "start" };

const POLL_INTERVAL = 500;
const HOST_INSPECTION_INTERVAL = 5_000;
const CONFIG_PANE_WIDTH = 52;
const EMPTY_EVENTS: RunEvent[] = [];

export async function launchTui(): Promise<void> {
  process.stdout.write(titlebarSequence(process.cwd()));
  const instance = render(<App />, {
    exitOnCtrlC: false,
    alternateScreen: true,
  });
  await instance.waitUntilExit();
}

export function titlebarSequence(cwd: string, home?: string): string {
  const title = displayHomeRelativePath(cwd, home).replace(
    /[\u0000-\u001F\u007F]/g,
    "",
  );
  return `\u001B]0;${title}\u0007`;
}

export function App(): React.ReactElement {
  const { exit, suspendTerminal } = useApp();
  const { stdin } = useStdin();
  const { columns, rows } = useWindowSize();
  const tabRef = useRef<DOMElement>(null);
  const workspaceRef = useRef<DOMElement>(null);
  const logPaneRef = useRef<DOMElement>(null);
  const logWindowRef = useRef<DOMElement>(null);
  const logContentRef = useRef<DOMElement>(null);
  const tabBar = useBoxMetrics(tabRef);
  const workspace = useBoxMetrics(workspaceRef);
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
  const [saves, setSaves] = useState<Record<string, ProfileSave | undefined>>(
    {},
  );
  const pendingSaves = useRef(new Set<string>());
  const profileActions = useRef(new Set<string>());
  const creating = useRef(false);
  const [editorBusy, setEditorBusy] = useState(false);

  const [fieldIndex, setFieldIndex] = useState(0);
  const [editing, setEditing] = useState<ProfileEditor | null>(null);
  const [hostInspection, setHostInspection] = useState<{
    mode: LaunchConfig["mode"];
    path?: string;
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
  const [showHelp, setShowHelp] = useState(false);
  const [showBackend, setShowBackend] = useState(false);
  const [backendBusy, setBackendBusy] = useState(false);
  const [backendMessage, setBackendMessage] = useState<string | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [showDatabases, setShowDatabases] = useState(false);
  const [backendPollingPaused, setBackendPollingPaused] = useState(false);

  const instances = status?.instances ?? [];
  const selectedIndex = Math.max(
    0,
    instances.findIndex((instance) => instance.id === selectedId),
  );
  const selected = instances[selectedIndex] ?? null;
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
  const showingProfiles = !showBackend && !showHelp;

  const tabs = [...instances, null];
  const tabIndex = showBackend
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
    if (showBackend && (backendBusy || backendPollingPaused)) return;

    const generation = pollGeneration.current;
    let cancelled = false;
    let inFlight = false;
    const isCurrent = () => !cancelled && generation === pollGeneration.current;
    const poll = async () => {
      if (inFlight || !isCurrent()) return;
      inFlight = true;
      try {
        const next = showBackend
          ? await requestBackend("backend.status", {}, { autoStart: false })
          : await requestBackend("status.get", {});
        if (!isCurrent()) return;
        setStatus(next);
        setConnected(true);
        setPollError(null);

        if (showBackend) return;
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
    showBackend,
    backendBusy,
    backendPollingPaused,
    pollRevision,
  ]);

  // Git inspection without a path returns the backend host diagnostics.
  const inspectionMode =
    showBackend && !showHelp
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
          },
          { autoStart: false },
        );
        if (!cancelled && info)
          setHostInspection({
            mode: inspectionMode,
            path: inspectionPath,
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
  }, [inspectionMode, inspectionPath, showBackend, connected, backendBusy]);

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
    if (id !== selectedId || showBackend) requestRefresh();
    setSelectedId(id);
    setShowBackend(false);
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

  const openBackend = () => {
    if (!showBackend) requestRefresh();
    setShowBackend(true);
    setShowHelp(false);
    setPollError(null);
    setNotice(null);
  };

  const showTab = (index: number) => {
    const instance = tabs[index];
    if (instance === null) {
      if (!showBackend || showHelp) openBackend();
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
    inputPrompt === null && !fieldEditor && !editorBusy && !backendBusy;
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
    setSaves((current) => {
      const updated = { ...current };
      if (next) updated[id] = next;
      else delete updated[id];
      return updated;
    });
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

  const saveProfile = async (id: string, next: ProfileDraft) => {
    if (pendingSaves.current.has(id)) return;
    pendingSaves.current.add(id);
    updateSave(id, { state: "saving", draft: next });
    setNotice(null);
    try {
      const saved = await requestBackend("instance.update", {
        instanceId: id,
        name: next.name,
        config: normalizeClientConfig(next.config),
      });
      applySavedProfile(saved);
      updateSave(id);
    } catch (error) {
      updateSave(id, { state: "failed", draft: next, error: message(error) });
    } finally {
      pendingSaves.current.delete(id);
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

  const controlBackend = async (action: BackendAction, instanceId?: string) => {
    setBackendBusy(true);
    setBackendMessage(null);
    setBackendError(null);
    setPollError(null);
    requestRefresh();
    try {
      if (action === "clear-cache") {
        const result = await requestBackend(
          "backend.clearCache",
          { instanceId },
          { autoStart: false },
        );
        setBackendMessage(`Cleared shared build cache at ${result.path}`);
      } else if (action === "restart") {
        const next = await restartBackend(
          connected ? status?.backend.pid : undefined,
        );
        setBackendPollingPaused(false);
        setStatus(next);
        setConnected(true);
        setBackendMessage(`Backend restarted (pid ${next.backend.pid}).`);
      } else if (action === "clean-stop") {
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
      setBackendError(message(error));
    } finally {
      setBackendBusy(false);
    }
  };

  const checkCanClose = (action: "quit" | "discard" | "clean-stop") => {
    if (pendingSaves.current.size || creating.current)
      throw new Error("Wait for profile saves to finish.");
    if (action === "discard") return;
    const failed = Object.entries(saves).flatMap(([id, save]) =>
      save?.state === "failed"
        ? [
            `“${instances.find((instance) => instance.id === id)?.name ?? save.draft.name}”`,
          ]
        : [],
    );
    if (failed.length) {
      const actionLabel = action === "clean-stop" ? "Clean stop" : "Quit";
      const discardHint = action === "quit" ? " · :q! discard and quit" : "";
      throw new Error(
        `${actionLabel} blocked by failed saves for ${failed.join(", ")}. Select the affected tab and use :retry-save or :revert${discardHint}.`,
      );
    }
  };

  const quit = (discardFailed = false) => {
    try {
      checkCanClose(discardFailed ? "discard" : "quit");
      exit();
    } catch (error) {
      setNotice(message(error));
    }
  };

  const updateInputPrompt = (next: InputPrompt | null) => {
    promptInput.current = next;
    setInputPrompt(next);
  };

  const executeConfirmation = async (confirmed: Confirmation) => {
    try {
      if (confirmed.action === "delete") {
        const { instanceId } = confirmed;
        if (pendingSaves.current.has(instanceId))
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
          confirmed.action,
          confirmed.action === "clear-cache" ? confirmed.instanceId : undefined,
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
      if ((verb === "q" || verb === "q!") && !args) {
        quit(verb === "q!");
        return;
      }
      if (verb === "help" && !args) {
        setShowHelp(true);
        return;
      }
      if (verb === "back" && !args) {
        if (showHelp) setShowHelp(false);
        else if (showBackend) {
          if (backendBusy)
            throw new Error("Wait for the backend action to finish.");
          requestRefresh();
          setShowBackend(false);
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
        if (backendBusy)
          throw new Error("Wait for the backend action to finish.");
        showProfile(target.id);
        return;
      }
      if (verb === "backend") {
        if (backendBusy)
          throw new Error("Wait for the backend action to finish.");
        if (!args || args === "databases") {
          openBackend();
          if (args) setShowDatabases((show) => !show);
        } else if (args === "clear-cache") {
          if (!connected || selected?.config.mode !== "git")
            throw new Error(
              "Select a Git profile connected to the backend first.",
            );
          openBackend();
          updateInputPrompt({
            action: "clear-cache",
            instanceId: selected.id,
            name: selected.name,
          });
        } else if (args === "clean-stop") {
          checkCanClose("clean-stop");
          openBackend();
          updateInputPrompt({ action: "clean-stop" });
        } else if (args === "restart" || args === "kill") {
          if (pendingSaves.current.size || creating.current)
            throw new Error("Wait for profile saves to finish.");
          openBackend();
          await controlBackend(args);
        } else {
          throw new Error("Unknown backend command · :help");
        }
        return;
      }
      if (verb === "new") {
        if (showBackend)
          throw new Error("Use :back to return to the profiles.");
        if (args && args !== "git" && args !== "docker")
          throw new Error("Usage: :new [git|docker]");
        await createProfile(args === "docker" ? "docker" : "git");
        return;
      }
      if (verb === "logs" && !args) {
        if (!run) throw new Error("This profile has no run logs yet.");
        setEditorBusy(true);
        try {
          await openRunLog(run.runDir, (callback) =>
            withMousePaused(() =>
              suspendTerminal(async () => {
                // Let Ink detach its listener, then stop Node's pending TTY
                // read so it cannot consume the editor's first keystroke.
                await setImmediate();
                stdin.pause();
                await callback();
              }),
            ),
          );
        } finally {
          setEditorBusy(false);
        }
        return;
      }

      if (
        (verb !== "run" || (args && !startOptions(args))) &&
        (args ||
          !["stop", "restart", "delete", "retry-save", "revert"].includes(verb))
      ) {
        throw new Error(`Unknown command “:${input.trim()}” · :help`);
      }
      if (showBackend) throw new Error("Use :back to return to the profiles.");
      if (!selected) throw new Error("Create a profile with :new first.");
      const id = selected.id;
      if (verb === "revert" || verb === "retry-save") {
        if (pendingSaves.current.has(id))
          throw new Error("Wait for the profile save to finish.");
        if (save?.state !== "failed")
          throw new Error("No failed save on this profile.");
        if (verb === "revert") updateSave(id);
        else {
          if (active)
            throw new Error("Stop the instance before saving its config.");
          await saveProfile(id, save.draft);
        }
      } else if (verb === "delete") {
        if (active) throw new Error("Stop the instance before deleting it.");
        if (pendingSaves.current.has(id))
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
        if (save || pendingSaves.current.has(id))
          throw new Error("Finish saving this profile before starting it.");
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
    if (editorBusy) return;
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
          void saveProfile(
            selected.id,
            updateProfileField(draft, field, value),
          );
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
    if ((key.leftArrow || key.rightArrow) && !backendBusy) {
      showTab(cycleIndex(tabIndex, tabs.length, key.leftArrow ? -1 : 1));
      return;
    }
    if (!showingProfiles || !selected) return;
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
    } else if ((key.return || space) && field && draft && !active) {
      if (
        pendingSaves.current.has(selected.id) ||
        profileActions.current.has(selected.id) ||
        (gitUpdatesLocked && field.key === "git_updates")
      )
        return;
      if (field.key === "mode" && space) {
        const { mode, port, quiet } = draft.config;
        const otherMode = mode === "git" ? "docker" : "git";
        const previous =
          selected.config.mode === otherMode
            ? selected.config
            : selected.alternateConfig;
        const next =
          previous?.mode === otherMode
            ? previous
            : otherMode === "git"
              ? defaultGitConfig(port)
              : defaultDockerConfig(port);
        void saveProfile(selected.id, {
          ...draft,
          config: { ...next, port, quiet },
        });
      } else if (
        space &&
        (field.kind === "boolean" || field.kind === "radio")
      ) {
        const choices = fieldChoices(field)!;
        const value = displayProfileFieldValue(draft, field.key);
        void saveProfile(
          selected.id,
          updateProfileField(
            draft,
            field,
            choices[cycleIndex(choices.indexOf(value), choices.length, 1)]!,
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
    ? confirmationMessage(confirmation)
    : (notice ??
      (save?.state === "failed" && showingProfiles
        ? `${save.error} · :retry-save · :revert`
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
      {showHelp ? (
        <Box flexGrow={1} minHeight={0} overflow="hidden">
          <CommandHelp />
        </Box>
      ) : showBackend ? (
        <Box flexGrow={1} minHeight={0} overflow="hidden">
          <BackendView
            connected={connected}
            status={status}
            dependencies={hostInspection?.info.dependencies}
            busy={backendBusy}
            canClearCache={connected && selected?.config.mode === "git"}
            showDatabases={showDatabases}
            message={backendMessage}
            error={backendError}
            pollError={pollError}
          />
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
          <Text color="yellow">[y/N]</Text>
        ) : prompt !== null ? (
          <Text wrap="truncate-start">:{prompt.text}█</Text>
        ) : (
          <Text dimColor wrap="truncate-end">
            {editorBusy
              ? "Opening log in editor…"
              : showHelp || showBackend
                ? ":back return · :help commands"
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
  return confirmation.action === "delete"
    ? `Delete “${confirmation.name}” and its retained logs? Persistent databases are kept.`
    : confirmation.action === "clear-cache"
      ? `Clear the shared Turbo build cache for “${confirmation.name}”?`
      : "Stop all managed instances and the backend?";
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
  saves: Record<string, ProfileSave | undefined>;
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
        return (
          <Box
            key={instance ? `profile:${instance.id}` : "backend"}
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
              {instance?.name ?? "(backend)"}
            </Text>
            {selected || state ? (
              <Box flexShrink={0}>
                <Text color="cyan">
                  {state ? (
                    <Text color="yellow">{state === "saving" ? "…" : "!"}</Text>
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
      <Text>
        :retry-save · :revert · :back · {commandLabel("help")} · :q · :q!
      </Text>
      <Text>
        {commandLabel("backend")}{" "}
        [databases|restart|kill|clean-stop|clear-cache]
      </Text>
      <Text>[y/N] · y confirms · n, Enter, or Esc cancels</Text>
      <Text dimColor>
        Brackets mark shortcuts · ↑/↓ select · Enter run · Tab complete
      </Text>
      <Text dimColor>
        ←/→ tabs · ↑/↓ fields · Enter edit · Space toggle · Esc cancel
      </Text>
      <Text dimColor>PgUp/PgDn or wheel scroll logs · End follow</Text>
      <Text dimColor>Ctrl+C quit · Esc dismiss or quit</Text>
    </Box>
  );
}

export function canRestart(state: LifecycleState | undefined): boolean {
  return state === "running";
}

export function BackendView({
  connected,
  status,
  dependencies,
  busy = false,
  canClearCache = false,
  showDatabases = false,
  message,
  error,
  pollError,
}: {
  connected: boolean;
  status: SupervisorStatus | null;
  dependencies?: HostInspection["dependencies"];
  busy?: boolean;
  canClearCache?: boolean;
  showDatabases?: boolean;
  message?: string | null;
  error?: string | null;
  pollError?: string | null;
}): React.ReactElement {
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">
        Backend controls
      </Text>
      <Text>
        State: {connected ? "connected" : "not connected"}
        {connected && status
          ? ` · pid ${status.backend.pid} · v${status.backend.packageVersion} · protocol ${status.backend.protocolVersion}`
          : ""}
      </Text>
      {connected && dependencies ? (
        <Text wrap="truncate-end">
          Dependencies ·{" "}
          {Object.entries(dependencies)
            .map(
              ([command, available]) => `${command} ${available ? "✓" : "✗"}`,
            )
            .join(" · ")}
        </Text>
      ) : null}
      <Text dimColor>
        :backend databases · :backend restart · :backend kill
      </Text>
      <Text dimColor>
        :backend clean-stop
        {canClearCache ? " · :backend clear-cache" : ""}
      </Text>
      <Text dimColor>
        Kill preserves runs · Clean stop stops runs and exits
      </Text>
      {showDatabases ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Linked databases</Text>
          {!connected || !status ? (
            <Text dimColor>
              Database details unavailable: backend not connected.
            </Text>
          ) : status.instances.length === 0 ? (
            <Text dimColor>No profiles configured.</Text>
          ) : (
            status.instances.map((instance) => (
              <Text key={instance.id}>{formatDatabaseDetails(instance)}</Text>
            ))
          )}
        </Box>
      ) : null}
      {busy ? <Text color="yellow">Updating backend…</Text> : null}
      {message ? <Text color="green">{message}</Text> : null}
      {error ? <Text color="red">{error}</Text> : null}
      {pollError ? <Text color="red">{pollError}</Text> : null}
    </Box>
  );
}

export function ProfileHeader({
  instance,
}: {
  instance: InstanceStatus;
}): React.ReactElement {
  const { name, config, run } = instance;
  const state = run?.state ?? "stopped";
  return (
    <Box flexShrink={0}>
      <Text>
        <Text bold>{name}</Text>
        {" · "}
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
    <Box flexShrink={0}>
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
