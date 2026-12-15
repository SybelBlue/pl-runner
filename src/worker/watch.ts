import { setTimeout as delay } from "node:timers/promises";
import { commitAgeSeconds, git, revision, upstreamRef } from "../system/git.js";
import { formatRelativeTime } from "../system/format.js";
import type { Logger } from "../core/types.js";
import { CONFIG_POLL_INTERVAL_MS } from "./prairielearn-config.js";

export async function waitForConfigChange(
  refresh: (signal: AbortSignal) => Promise<boolean>,
  signal: AbortSignal,
  shouldStop?: () => boolean,
): Promise<boolean> {
  while (
    !shouldStop?.() &&
    (await pollDelay(CONFIG_POLL_INTERVAL_MS, signal))
  ) {
    if (shouldStop?.()) return false;
    if (await refresh(signal)) return true;
  }
  return false;
}

export function startConfigWatch(
  refresh: (signal: AbortSignal) => Promise<boolean>,
  restart: () => void,
): () => Promise<boolean> {
  const abort = new AbortController();
  const { signal } = abort;
  const finished = waitForConfigChange(refresh, signal).then((changed) => {
    if (changed && !signal.aborted) restart();
    return changed;
  });
  return async () => {
    abort.abort();
    return finished;
  };
}

export async function startUpstreamWatch(
  cwd: string,
  logger: Logger,
  onRevision: (revision: string) => void,
  intervalMs = 30_000,
): Promise<(() => Promise<void>) | null> {
  const upstream = await upstreamRef(cwd);
  if (!upstream) {
    logger.warn(
      "upstream watch disabled: current branch has no configured upstream.",
    );
    return null;
  }

  const age = await commitAgeSeconds(cwd, upstream.tracking);
  logger.info(
    age === null
      ? `watching upstream ${upstream.tracking}`
      : `watching upstream ${upstream.tracking} (${formatRelativeTime(age)})`,
  );

  const abort = new AbortController();
  const { signal } = abort;
  const finished = (async () => {
    let lastRevision: string | null = null;
    while (await pollDelay(intervalMs, signal)) {
      const fetch = await git(
        cwd,
        ["fetch", upstream.remote, upstream.merge],
        15_000,
      );
      if (signal.aborted || fetch.status !== 0) continue;
      const upstreamRevision = await revision(cwd, upstream.tracking);
      if (!upstreamRevision || upstreamRevision === lastRevision) continue;
      const ancestor = await git(cwd, [
        "merge-base",
        "--is-ancestor",
        upstreamRevision,
        "HEAD",
      ]);
      if (signal.aborted || ancestor.status > 1) continue;
      lastRevision = upstreamRevision;
      if (ancestor.status === 1) {
        logger.info(`upstream revision changed: ${upstream.tracking}`);
        onRevision(upstreamRevision);
      }
    }
  })();
  return async () => {
    abort.abort();
    await finished;
  };
}

function pollDelay(intervalMs: number, signal: AbortSignal): Promise<boolean> {
  return delay(intervalMs, true, { signal }).catch(() => false);
}
