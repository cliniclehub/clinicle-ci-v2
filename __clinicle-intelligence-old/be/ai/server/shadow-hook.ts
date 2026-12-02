// A seam for comparing a library's answers with another implementation's (the Python app's, in shadow: Slice 3 of
// devops/docs/system_docs/python-backend-migration-analysis.md). The library's own answer is always the one used: the
// hook only sees it, after the fact, and nothing it does or throws reaches the caller. With no hook set it costs one
// check.

export type ShadowLibrary = "deidentify" | "redact" | "route" | "chunk" | "rank" | "schedule" | "due" | "answer" | "tick" | "analytics" | "sql" | "grants" | "policy" | "admit";

/** Why a library did not show a call: `held` when its input hides a held secret, or what it returned cannot cross as
 * JSON; `budget` when its held check had no time left, so the input was not checked; `large` when its input passes
 * SHADOW_STRUCTURED_MAX; `room` when asking for room failed; `stopped` when the hook was taken away before a call it
 * gave room was shown (shadowLater); `planning-failed` when a call its planning made failed in a way the port is not
 * shown; `compile-failed` when its compiler failed other than by refusing; `call-failed` when a call it made failed, or
 * it failed before it had anything to show. `large`, `room` and `stopped` are counted dropped; the rest are counted
 * skipped. */
export type ShadowSkip = "held" | "budget" | "large" | "room" | "stopped" | "planning-failed" | "compile-failed" | "call-failed";

/** Whether a skip of this kind is counted dropped rather than skipped. */
export function skipDrops(reason: ShadowSkip): boolean {
  return reason === "large" || reason === "room" || reason === "stopped";
}

/** Whether a library's input hides a held secret no scrub of its texts would find, answered for `sent`: the input as
 * the hook sends it, read back from its JSON by a hook that may ask after the call returned (a comparison queued while
 * the Python app starts). A check reads `sent`, never the library's own objects, which may have changed since.
 * "budget" refuses the call too, unchecked: the check had no time left. */
export type HeldCheck = (sent: unknown) => boolean | "budget";

/** Sees a library's input and its answer. `wants` says which libraries it compares: a library that must gather more
 * to be compared (the router keeps its model's replies) asks first, so it gathers nothing otherwise. */
export interface ShadowHook {
  /** `held`, when given, says whether the input hides a held secret no scrub of its texts would find. A hook that
   * answers `room` asks it itself, last, once it would otherwise send the comparison, and counts the call skipped if it
   * says yes; any other hook is shown the call only once `held` has said no (shadowed). */
  (library: ShadowLibrary, input: unknown, output: unknown, held?: HeldCheck): void;
  wants?(library: ShadowLibrary): boolean;
  /** Whether one more call of `library` could be compared now (the app is ready, or starting with room to queue it, and
   * a slot is free); a call it has no room for is counted dropped. Asked before work that costs more than the asking: a
   * library's recording, or a walk of its input. */
  room?(library: ShadowLibrary): boolean;
  /** A call the library would have shown but did not. */
  skipped?(library: ShadowLibrary, reason?: ShadowSkip): void;
}

/** The most a structured input may hold, in bytes of JSON (python-app/shadow.ts drops more). Its strings' UTF-16 units
 * are a lower bound, so a library whose text alone passes it is dropped before any work is done on it. */
export const SHADOW_STRUCTURED_MAX = 8 * 1024 * 1024;

let hook: ShadowHook | null = null;
/** The calls the hook gave room whose showing waits for the next turn (shadowLater). */
const waiting = new Set<{ library: ShadowLibrary }>();

/** Sets the hook. Calls still waiting to be shown to the one before it are never shown: that one counts them. */
export function setShadowHook(next: ShadowHook | null): void {
  if (next !== hook) {
    for (const { library } of waiting) shadowSkipped(library, "stopped");
    waiting.clear();
  }
  hook = next;
}

/** Runs `show` on the next turn of the event loop, for a call the hook gave room, unless the hook is replaced or taken
 * away first (the app stopping): then the call is counted dropped. Nothing `show` throws reaches anyone. */
export function shadowLater(library: ShadowLibrary, show: () => void): void {
  const call = { library };
  waiting.add(call);
  setImmediate(() => {
    if (!waiting.delete(call)) return;
    try {
      show();
    } catch {
      // The answer it shows was given long ago.
    }
  });
}

/** Whether a hook compares `library` now. */
export function shadowing(library: ShadowLibrary): boolean {
  if (!hook) return false;
  try {
    return hook.wants?.(library) ?? true;
  } catch {
    return false;
  }
}

/** Whether a hook compares `library` and has room for one more call of it now (ShadowHook.room). A room that throws
 * has none, and the call is counted dropped. */
export function shadowRoom(library: ShadowLibrary): boolean {
  if (!hook || !shadowing(library)) return false;
  try {
    return hook.room?.(library) ?? true;
  } catch {
    shadowSkipped(library, "room");
    return false;
  }
}

/** Tells the hook a call was not shown, so it is counted. */
export function shadowSkipped(library: ShadowLibrary, reason: ShadowSkip = "held"): void {
  try {
    hook?.skipped?.(library, reason);
  } catch {
    // The answer stands whatever the hook does.
  }
}

/** Whether `held` says `sent` hides a held secret; one that throws says it does. */
export function holds(held: HeldCheck, sent: unknown): boolean | "budget" {
  try {
    return held(sent);
  } catch {
    return true;
  }
}

/** Shows the hook a library's input and its answer, then returns the answer unchanged. With `held` (ShadowHook), a
 * call whose input hides a held secret is counted skipped instead. */
export function shadowed<T>(library: ShadowLibrary, input: unknown, output: T, held?: HeldCheck): T {
  if (hook) {
    try {
      if (!held) hook(library, input, output);
      else if (hook.room) hook(library, input, output, (sent) => holds(held, sent));
      else {
        const refused = holds((value) => held(JSON.parse(JSON.stringify(value)) as unknown), input);
        if (refused) shadowSkipped(library, refused === "budget" ? "budget" : "held");
        else hook(library, input, output);
      }
    } catch {
      // The answer stands whatever the hook does.
    }
  }
  return output;
}
