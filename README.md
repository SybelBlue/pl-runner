# PrairieLearn Runner

`pl` is a local PrairieLearn host manager with a full-screen terminal dashboard and a headless CLI. A per-user backend owns named instance profiles and lifecycle policy, while one durable worker per run keeps each PrairieLearn process and its logs alive when clients or the backend exit.

Requires macOS or Linux and Node.js 22 or newer.

## Usage

```console
pl                         # open the dashboard
pl status                  # concise noninteractive status
pl run --instance main --path ~/PrairieLearn --port 3000 --detach
pl run --instance feature --path ~/PrairieLearn --branch feature --port 3001 --detach
pl run --instance scratch --path ~/PrairieLearn --isolated-database ephemeral --detach
pl docker --instance course ./exampleCourse --port 3002 --detach
pl status                  # show every configured instance
pl logs --instance feature --follow
pl stop --instance feature
pl backend status
pl backend databases       # show linked database names and lifetimes
pl backend clear-cache --instance feature
pl backend stop            # leaves managed instances running
```

`pl run` and `pl docker` create or update a named profile and then start it. Both accept `--port <host-port>`; Docker maps that port to the image's internal port 3000. Git profiles accept `--isolated-database [main|persistent|ephemeral]`. `main` is the default and uses PrairieLearn’s configured PostgreSQL database. The legacy `off` argument is accepted as an alias. The bare flag selects `persistent`, which reuses a stable profile-specific PostgreSQL database. `ephemeral` creates a fresh database per run and drops it, including its tables, when the run ends or is stopped. Upstream-triggered reloads within a run reuse its database. Both naming schemes start with `prairielearn_`, matching `prairielearn_*` bulk cleanup commands. Redis remains shared.

`pl backend databases` lists each profile's linked database name, persistent/ephemeral label, and run state. It accepts `--instance <name>` and `--json`; JSON includes the status envelope with database metadata under each run. Completed ephemeral runs show `dropped` or `drop failed`; older run records without a cleanup outcome show `cleanup unknown`. Failed or uncertain cleanup records remain listed after later runs and log pruning, until the profile is deleted. Database existence is not queried. Git profiles using the shared database are listed as `main`. The runner manages PostgreSQL databases for `persistent` and `ephemeral` Git profiles. Database details may be unavailable for workers launched by older versions.

Branch runs use the runner's `worktrees` directory under its state directory. Each worktree is removed when its run ends. Turbo continues to reuse the main checkout's `.turbo/cache` across worktrees. `pl backend clear-cache` removes that shared local build cache on request. Use `--instance <name>` when profiles use multiple repositories. Stop managed Git runs for that repository and finish any builds started outside the runner before clearing the cache. A custom `TURBO_CACHE_DIR` can be managed separately.

Lifecycle and log commands accept `--instance <name>`. Without it, the CLI selects the target only when exactly one profile is eligible; otherwise it lists the names and asks for an explicit selector. Add `--json` for automation. Attached start commands stream only that run's logs; Ctrl+C detaches without stopping PrairieLearn.

## Dashboard

Each profile has a tab with its configuration and live log tail. The last tab shows `(settings)` when inactive and `[settings]` when selected. Click a tab to open it. When no radio group is highlighted, Left/Right cycle through the tabs, wrapping at either end. Use `:tab <name>` to jump directly to a profile or `:settings` to open Settings.

- Press `:` to preview commands and short descriptions. Type to filter and use Up/Down to select a completion. Enter runs the typed command or the completion you selected. Tab inserts a completion into the prompt for further editing. Space after `:backend` or `:tab` shows its argument completions.
- Brackets in command names mark one-letter shortcuts. Type `:r` for `:run`, `:s` for `:stop`, `:l` for `:logs`, `:t` for `:tab`, `:n` for `:new`, `:b` for `:backend`, or `:h` for `:help`. Press Enter to run the command or Tab to expand it. Shortcuts accept the same arguments as the full commands, such as `:n docker`.
- Profile fields are grouped under Profile, Runtime, and Source. Use Up/Down to select a field and Enter to edit it. When Mode, Postgres DB, or Git updates is highlighted, Left and Right apply the previous or next option and wrap at either end. Space advances to the next option or toggles a setting shown as ✓ or ✗. Postgres DB offers Shared, Isolated, and Ephemeral. Switching between Git and Docker carries shared fields such as the port and restores the target mode’s saved settings. Use `:w` or `:revert` before switching if you have unsaved mode-specific edits. Use Up/Down to select a path or ref suggestion and Tab to insert it for further editing. Enter applies the current edit. Escape cancels the edit.
- In a Git profile, choose Current checkout to run in the configured repository directory. Pick a branch by name or type a Git ref to run in a separate worktree. Git updates offers Watch (pull at startup and watch upstream), Pull once (pull at startup), and Local only (use the local checkout or local refs). Offline, the editor locks Git updates to Local only. The saved choice applies again when the connection returns. Active runs show a one-line config summary above the full-width logs. The Git summary shows database isolation in yellow and a blue `⊙` before `git` for Watch.
- When the panes are stacked, the config gets the space it needs first. Live logs use the remaining rows. Use Home, PageUp/PageDown, or the mouse wheel over the logs to scroll. End resumes following. `:logs` opens a plain-text snapshot of the selected run’s full retained log in `$VISUAL`, `$EDITOR`, or `vi`. The snapshot is removed when the editor command returns. For editors that open a separate window, use a waiting command such as `VISUAL='code --wait'`.
- `:new` creates a Git profile with the next free name and port. `:new docker` creates a Docker profile.
- `:run`, `:stop`, and `:restart` control the selected instance. Use `:w` or `:revert` before running a profile with unsaved changes. `:delete` asks before removing a stopped profile and its logs.
- In Settings, use Up/Down to select a control and Enter to activate it. Space also toggles **Auto-save**. Auto-save is on by default and writes each applied profile edit. Turn it off to edit locally, then use `:w` to write the selected profile. Tabs with pending edits show `+`. Turning Auto-save back on attempts to write all pending edits.
- `:w` or `:retry-save` retries a failed write. `:revert` discards all unsaved changes to the selected profile.
- **Linked databases** lists the database details directly below **UI**. Select a linked Git database and press Enter to open an interactive `psql` session. Type `\q` to return to Settings. For a recorded run, the session uses its saved PrairieLearn connection settings. A shared profile with no run uses the config from its checkout. `:backend` and `:backend databases` open Settings at this section. Use PageUp/PageDown when the list spans multiple pages.
- **Drop leftover ephemeral databases** lists the exact databases from finished runs in the confirmation, including leftovers from previous runs. You can use it while other runs are active. The backend uses each run’s saved connection settings and reports failures by database name.
- **Linked build caches** lists each repository’s default Turbo cache by profile name or cache path. Profiles that use the same cache appear together as `shared: profile1, profile2`. Select an entry and press Enter to confirm clearing its cache. PageUp/PageDown moves through a long list. The `:backend clear-cache` shortcut targets the current Git profile.
- The **Backend** section shows connection status, process details, and dependencies. **Restart** and **Force-kill** leave managed runs active. **Clean stop** stops runs and exits the dashboard. The `:backend restart`, `:backend kill`, and `:backend clean-stop` commands activate the same rows. Use `:back` to return to the profiles.
- Deleting a profile, choosing **Clean stop** or **Drop leftover ephemeral databases**, or clearing a build cache asks for confirmation with `[y/N]`. Press `y` to proceed, or press `n`, Enter, or Esc to cancel.
- `:help` lists commands. `:q` and `:qa` exit the dashboard and leave instances running once all profiles are saved. Ctrl+C and Esc from the main view use the same guard. Esc also dismisses an open prompt, field edit, confirmation, or help. Use `:q!` or `:qa!` to discard every unsaved draft and exit.

The default runtime socket serves one backend, which can run several profiles concurrently. For separate backends, launch each set of `pl` commands with its own `PRAIRIELEARN_RUNTIME_DIR` for sockets and PID files and `PRAIRIELEARN_STATE_DIR` for profiles and run data. Active runs still need distinct host ports. Host services and build caches for the same repository can be shared across backends.

By default, configuration and run data live below `$XDG_STATE_HOME/prairielearn` (or `~/.local/state/prairielearn`). State schema v4 migrates v3 profiles in place at the historical `state-v3.json` path, so older builds reject v4 before reading the migrated isolation setting. It also migrates v2 state and imports a valid legacy `last-config.yaml` without deleting either source. Previous boolean isolation settings migrate from `false` to `main` mode and `true` to `persistent`. Saved profiles and JSON output encode `main` as `off` for compatibility. Logs retain the active run and five completed runs per profile, with a 10 MiB cap per run. Deleting a profile does not delete its persistent PostgreSQL database.

Ephemeral mode requires `psql`, `createdb`, and `dropdb` from PostgreSQL client tools 13 or newer and a PostgreSQL server 13 or newer. It verifies both versions and checks that the run-specific name is unused, then records cleanup before attempting creation, so an uncertain or timed-out create still gets a drop attempt. Drop failures and cleanup-status save failures are logged separately without changing the run's exit result or skipping worktree removal. Killing the worker with SIGKILL or shutting down the host can leave an ephemeral database behind; orphan databases are not collected automatically.

Each Git worker checks its PrairieLearn config sources for changes once a second, including in Local only mode. It merges `~/.config/prairielearn/config.json`, `config.json` at the root of the active checkout, and `apps/prairielearn/config.json` in that order. For a branch profile, those last two paths are in the temporary worktree. To share settings across worktrees, use the global file or set `PL_CONFIG_PATH` to an absolute file path. Setting `PL_CONFIG_PATH` selects that file as the sole source, with relative paths resolved from the active checkout.

When effective settings change, the worker restarts `make dev` within the same run and keeps the assigned port, worktree, and database. A missing optional file must stay absent across checks before the worker removes its settings. If a source becomes unreadable or contains malformed JSON, the worker logs a warning and keeps the last good settings until the file is fixed. If `make dev` exits with an error after a config reload, the worker waits for another config edit. For an isolated database, use `pl restart` to apply PostgreSQL connection changes. Other settings still reload while those connection changes are pending.

In Watch mode, the worker fetches upstream changes and fast-forwards the active checkout before rebuilding. If Git refuses the fast-forward, the worker logs the reason and relaunches from the current checkout.

Explicit `postgresqlHost`, `postgresqlPort`, `postgresqlUser`, and `postgresqlPassword` settings from the merged PrairieLearn config are forwarded as `PGHOST`, `PGPORT`, `PGUSER`, and `PGPASSWORD` only to PostgreSQL commands when isolation is enabled. The `main` mode leaves connection validation and interpretation to PrairieLearn and does not inject these overrides into `make dev`. PostgreSQL commands use a non-empty configured user or `postgres`, regardless of the shell's `PGUSER`. Other unspecified connection settings retain their environment fallbacks; the runner does not infer PrairieLearn version-specific defaults. PostgreSQL commands have a 10-second kill deadline and default to a 5-second connection timeout. A timed-out drop is logged as failed, allowing worktree cleanup and terminal-state reporting to continue. Stop, restart, and clean-stop waits allow 60 seconds for process shutdown and cleanup. A timeout reports `STOP_TIMEOUT` and leaves the existing run and backend available for retry. The supervisor continues serving other requests while a restart waits for cleanup. The restart budget includes queue time, and an expired request cannot start a late replacement. Database polling clears only its own errors; failures from backend actions remain visible until dismissed or another action is attempted.

See [docs/architecture.md](docs/architecture.md) for the process, protocol, recovery, and security model.

## Development

```console
pnpm install
pnpm run typecheck
pnpm test
pnpm build
```

Tests use isolated runtime/state directories and fake host commands; they do not require a real PrairieLearn checkout or Docker daemon.

CI runs a single Linux job on Node.js 22 for pull requests and pushes to `main`. To run the same checks on macOS, manually dispatch **CI** and select `macos-latest`.

## Releasing

From a clean branch, choose the version component to advance:

```console
make publish patch
```

`minor` and `major` are also supported. The command builds first, then `npm version` updates `package.json` and `package-lock.json` and creates the version commit and tag. It atomically pushes `main` and the tag before publishing with pnpm. If the version was bumped and committed separately, or a publish needs to be retried after the refs were pushed, use `make publish current` to publish it without another bump.
