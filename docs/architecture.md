# TUI/backend architecture

Status: current multi-instance architecture.

## Boundaries

```text
Ink TUI ─┐                  socket transport ─→ supervisor service ─┬→ durable workers → process groups
CLI ─────┴→ typed client ─→ (protocol/framing)      │               ├→ host inspection
                                                    │               └→ port/process control
                                              profiles/run state
```

- The TUI and CLI render state and submit intent. They do not inspect Git, Docker, dependencies, the network, or managed processes.
- The typed client maps every operation to its payload and result while retaining backend startup and legacy-protocol handoff.
- The socket backend owns framing, subscriptions, protocol errors, and shutdown. It delegates validated operations to one application-level supervisor service.
- The supervisor service owns profile and run behavior. One state queue serializes both worker refreshes and mutations so concurrent requests cannot overwrite newer state.
- Persistence, worker control, and host operations are injected service gateways with production implementations backed by the state store and local processes.
- One detached worker owns each run. Workers perform preparation, own child process groups, capture output, and remain alive if the supervisor exits. Git workers watch PrairieLearn config sources and can also watch upstream Git state.
- Git workers start shared PostgreSQL and Redis services from the stable source checkout before creating a branch worktree under the runner's persistent state directory. They require local Redis persistence and writes to be healthy before launch. Branch worktrees link s3rver storage back to the stable checkout and are removed during worker cleanup.
- Named profiles have unique host ports and independent current runs and histories. Any number can be active concurrently. A run contains an immutable profile snapshot.

## Source layout

- `src/entrypoints`: executable entry modules for the CLI, backend, and worker processes.
- `src/cli`: command parsing, the typed backend client, and the Ink terminal interface.
- `src/backend`: socket handling, supervisor behavior, and persisted supervisor state.
- `src/worker`: durable worker behavior, run preparation, Docker launches, and event logs.
- `src/core`: shared domain types, instance rules, and protocol contracts.
- `src/system`: operating-system adapters and cross-cutting filesystem, process, path, and formatting utilities.

## Protocol

Supervisor protocol v5 uses newline-delimited JSON on a permission-restricted Unix-domain socket. Every request contains `protocol`, `id`, `type`, and `payload`; every response repeats the ID and contains either `result` or a structured `error`. Long-lived log connections bind to an instance and immutable run ID before receiving sequenced `log` events.

The supervisor supports handshake/capabilities, aggregate status, profile create/update/delete, host inspection, profile-scoped start/stop/restart, run-scoped log tail/subscription, approved Docker-daemon startup, shared build cache clearing, and backend status/shutdown. The internal worker protocol remains v1 and supports status and stop so a v5 supervisor can recover workers launched before an upgrade. Workers optionally report linked database metadata in their state; older workers may omit it.

The envelope and operation-specific payloads are runtime-validated from the same operation map used for client-side TypeScript inference. A new client gracefully shuts down a legacy v1 through v4 supervisor, leaves its workers running, starts v5 on the same socket, migrates state when needed, and reconnects to those workers. Existing workers move to the new worktree location on their next managed run.

## Lifecycle and recovery

The lifecycle is `stopped → preparing → starting → running → stopping → stopped`, with `failed` as the terminal error state. A clean natural exit is `stopped`; preparation errors and nonzero exits are `failed`.

An explicit instance stop sends SIGINT to the active process group, SIGTERM after 10 seconds, and SIGKILL after 15 seconds. Closing a TUI or attached CLI only disconnects that client. Stopping or force-killing only the supervisor leaves the worker and PrairieLearn running. The backend manager's clean-stop action stops every active instance, waits for its worker and process group to exit, shuts down the supervisor, and exits the manager so a different runner version can start without inheriting managed processes.

Terminal-state waits allow 60 seconds for shutdown, database removal, and worktree cleanup. Restart requests stop the old run under the state queue, wait outside it, then reacquire the queue and revalidate before starting a replacement. Status and other instance operations remain responsive during that wait. Concurrent starts/restarts for the same instance report a conflict; a later explicit stop, configuration change, deletion, or backend shutdown cancels the pending replacement. Restart RPCs have a longer transport deadline so the supervisor can report a structured `STOP_TIMEOUT` if the old run remains active. The restart deadline starts at request arrival and is checked after queue waits and before worker startup, preventing a late replacement after a client timeout. Clean stop leaves the backend running when a run fails to finish in time.

Workers write state atomically and append sequenced lifecycle/stdout/stderr events. A restarted supervisor reconciles every current record from worker state files and control sockets. Missing worker state for a previously active run becomes a typed recovery failure for that profile without affecting others. A host restart never automatically relaunches profiles.

Git workers write a private effective PrairieLearn config into the run directory and atomically replace it when effective settings change. It preserves PrairieLearn's normal config-source precedence and overrides `serverPort`. The worker keeps the original PostgreSQL connection fields for isolated databases until the next run. The `isolated_database` setting accepts `main` (default), `persistent`, or `ephemeral`. The protocol and state store encode `main` as `off` for compatibility. Existing boolean values migrate to `main` or `persistent`, including v3 profile and run snapshots. Persistent isolation creates and reuses a stable profile-specific PostgreSQL database. Ephemeral isolation creates a fresh database named from the run ID, reuses it across upstream and config reloads within that run, and drops it with `dropdb --if-exists --force` during final cleanup, before worktree removal and terminal state publication. Both naming schemes retain the `prairielearn_` prefix for bulk cleanup compatibility. The worker overlays `postgresqlDatabase` for either isolated mode and persists the linked database name and lifetime for backend recovery. Ephemeral preparation verifies client-tool and server compatibility and checks that the run-specific name is unused, then persists the database identity and registers cleanup before sending the create command. A failed or uncertain create still gets a drop attempt; drop failures and cleanup-status save failures are logged separately without masking the original run result or skipping worktree cleanup. Database details are available through `pl backend databases` (including selectors and JSON) and the dashboard backend controls without querying PostgreSQL. Docker workers map the configured host port to container port 3000.

## Storage and security

- Runtime directories are mode `0700`; sockets and state files are mode `0600`.
- Stale sockets are removed only when they are sockets owned by the current UID.
- The v4 JSON state store uses atomic rename, upgrades v3 records in place at the historical `state-v3.json` path, and leaves v2 JSON and legacy YAML sources untouched after migration. Keeping the path makes older builds reject schema v4 instead of misreading enum values as booleans.
- Unknown isolation values in saved state produce a warning and default to `main`. Runs with missing or invalid configurations are discarded with a warning while their profiles and healthy runs are preserved.
- Before replacing a run, the supervisor retains any ephemeral database with failed or unknown cleanup in the profile’s `unresolvedDatabases` list. These records survive run-log pruning and remain visible in CLI and dashboard output until profile deletion.
- The event log sanitizes ANSI/OSC and other terminal control sequences before persistence.
- Logs retain each profile's active run and five completed runs, bounded to 10 MiB per run. Profile deletion removes those run directories but does not delete persistent databases.
- Turbo handles local build cache sharing across worktrees. The clear-cache operation resolves Git's main worktree and deletes its default `.turbo/cache` under the same supervisor queue used to start runs. It refuses while a managed Git run for that repository is active.
- There is no network listener, remote client, cross-user access, elevation, or arbitrary shell-command endpoint.

For isolated runs, the runner forwards explicit PostgreSQL connection fields from the merged config only to PostgreSQL commands using standard `PG*` environment variables, including for cleanup. The `main` mode skips this interpretation, and `make dev` keeps its original environment without injected connection overrides. Ephemeral mode requires PostgreSQL client tools and server 13 or newer, checked before creation using `dropdb --version` and `SHOW server_version_num`. PostgreSQL tools select the non-empty configured user or `postgres`, independent of inherited `PGUSER`; other omitted settings retain their environment fallbacks. The runner does not load PrairieLearn implementation modules or infer runtime-version defaults. PostgreSQL commands have a 10-second deadline that kills their process group, plus a default 5-second `PGCONNECT_TIMEOUT`. A failed or timed-out drop is recorded as `drop_failed`, while successful cleanup records `dropped`; this metadata is persisted before the terminal worker state. Invalid effective connection configuration reports `INVALID_CONFIG`.

The backend database panel continues polling after transient failures and restores its connected state when a request succeeds. Poll errors have separate state from backend-action errors; successful polls clear only poll errors. A deliberate backend kill pauses polling until the user restarts the backend or returns to the dashboard.

## Deliberate exclusions

Windows, remote management, public protocol compatibility, orphan-database collection after worker SIGKILL or host failure, OS login services, application-level health probes, and automatic post-reboot restart remain out of scope.
