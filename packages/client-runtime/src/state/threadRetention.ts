import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadStatus } from "./threadState.ts";

export const THREAD_SNAPSHOT_IDLE_TTL_MS = 5 * 60_000;

const RECENT_THREAD_LIMIT = 3;
const RECENT_THREAD_IDLE_MS = 60_000;

/**
 * Only a displayed chat may keep its existing subscription. Watching the status keeps
 * the state atom mounted without retaining the screen, its selectors or its visit tracker.
 */
export function createRecentThreadSubscriptions(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly statusAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStatus>;
  readonly isForeground: () => boolean;
  readonly onSuspend: (release: () => void) => () => void;
}) {
  const recent = new Map<string, () => void>();

  return (ref: ScopedThreadRef) => {
    const key = threadKey(ref);
    const status = input.statusAtom(ref);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWatching: (() => void) | undefined;
    const unsubscribe = input.registry.subscribe(status, (next) => {
      if (timer !== undefined && next !== "live") release();
    });
    function release() {
      if (recent.get(key) !== release) return;
      recent.delete(key);
      clearTimeout(timer);
      stopWatching?.();
      unsubscribe();
    }

    // Take over before releasing the old reader, including on a fast back navigation.
    recent.get(key)?.();
    recent.set(key, release);
    if (recent.size > RECENT_THREAD_LIMIT) recent.values().next().value?.();
    return () => {
      if (recent.get(key) !== release) return;
      if (!input.isForeground() || input.registry.get(status) !== "live") {
        release();
        return;
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime.
      timer = setTimeout(release, RECENT_THREAD_IDLE_MS);
      stopWatching = input.onSuspend(release);
    };
  };
}
