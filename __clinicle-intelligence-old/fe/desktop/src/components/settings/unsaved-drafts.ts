import { useEffect } from "react";

let held = 0;

/** A Settings page with unsaved permission drafts says how many while it shows; the window asks before leaving them. */
export function useUnsavedDrafts(count: number): void {
  useEffect(() => {
    held = count;
    return () => { held = 0; };
  }, [count]);
}

export const unsavedDrafts = (): number => held;
