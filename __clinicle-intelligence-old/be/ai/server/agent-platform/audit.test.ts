import { describe, expect, it } from "vitest";

import { createAudit } from "./audit.ts";
import { openPlatformDb } from "./db.ts";

const DAY = 86_400_000;

describe("the platform audit's retention", () => {
  it("drops events older than the window and keeps the rest", () => {
    const platform = openPlatformDb(":memory:", { workspaceId: "ws" });
    let at = 0;
    const audit = createAudit(platform, () => at);
    for (const day of [0, 100, 179, 181, 200]) {
      at = day * DAY;
      audit.record({ actor: "owner", action: "sql.query", targetKind: "connector", targetId: `day-${day}`, outcome: "allowed" });
    }
    expect(audit.prune(180, 360 * DAY)).toBe(3);
    expect(audit.list().map(({ targetId }) => targetId)).toEqual(["day-200", "day-181"]);
    expect(audit.prune(0, 360 * DAY)).toBe(0);
    expect(audit.prune(Number.NaN, 360 * DAY)).toBe(0);
    expect(audit.list()).toHaveLength(2);
    platform.db.close();
  });
});
