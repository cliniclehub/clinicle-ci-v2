import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ApprovalModeSelector,
  approvalModeOptions,
  approvalModeOptionsFor,
  approvalModeSelectionRequiresLocalDesktop,
} from "./ApprovalModeSelector";
import type { ApprovalMode } from "../../../../be/ai/shared/approval-mode";
import { approvalCeilingFor } from "@/lib/clinic-rules";

describe("approval mode selector", () => {
  it("lists the approval levels with their plain-language copy", () => {
    expect(approvalModeOptions().map(({ mode, label, description }) => ({ mode, label, description }))).toEqual([
      {
        mode: "ask",
        label: "Ask for approval",
        description: "Requests approval for commands and file changes",
      },
      {
        mode: "edits",
        label: "Auto-accept edits",
        description: "Approves file edits automatically; other actions can still require approval",
      },
      {
        mode: "auto",
        label: "Approve for me",
        description: "Uses the provider's automatic review to approve routine actions and ask about others. Web search is allowed without asking.",
      },
      {
        mode: "full",
        label: "Full access",
        description: "Full computer access (elevated risk)",
      },
      {
        mode: "custom",
        label: "Custom (config.toml)",
        description: "Uses permissions defined in config.toml",
      },
    ]);
  });

  it("offers provider-supported Full access but keeps config.toml Codex-only", () => {
    expect(approvalModeOptionsFor("codex").map((option) => option.mode)).toEqual([
      "ask",
      "auto",
      "full",
      "custom",
    ]);
    expect(approvalModeOptionsFor("claudeAgent").map((option) => option.mode)).toEqual([
      "ask",
      "edits",
      "auto",
      "full",
    ]);
  });

  it.each(["cursorAgent", "opencodeGo"])("offers Full access for %s, and no Edits level it cannot map", (kind) => {
    expect(approvalModeOptionsFor(kind).map((option) => option.mode)).toEqual(["ask", "auto", "full"]);
    expect(approvalModeOptionsFor(kind, false).map((option) => option.mode)).toEqual(["ask", "auto", "full"]);
  });

  it("offers Grok its native acceptEdits as Auto-accept edits", () => {
    expect(approvalModeOptionsFor("grokAgent").map((option) => option.mode)).toEqual(["ask", "edits", "auto", "full"]);
    expect(approvalModeOptionsFor("grokAgent", false).map((option) => option.mode)).toEqual(["ask", "edits", "auto", "full"]);
  });

  it("offers Antigravity Auto as the explicit full-access grant, not native review", () => {
    const options = approvalModeOptionsFor("antigravityAgent");
    expect(options.map(({ mode, label }) => ({ mode, label }))).toEqual([
      { mode: "ask", label: "Ask for approval" },
      { mode: "edits", label: "Auto-accept edits" },
      { mode: "full", label: "Auto (full access)" },
    ]);
    expect(options[2].chip).toBe("Auto");
    expect(options[2].description).toContain("Automatically approve tool requests");
    expect(approvalModeOptionsFor("antigravityAgent", false).map((option) => option.mode)).toEqual(["ask", "edits", "full"]);
  });

  it("shows the effective Antigravity mode without upgrading saved Auto settings", () => {
    const render = (mode: "ask" | "auto" | "full" | undefined, autoApprove = false, trustedModesAvailable = true) => renderToStaticMarkup(createElement(ApprovalModeSelector, {
      approvalMode: mode, autoApprove, trustedModesAvailable,
      providerName: "Antigravity", driverKind: "antigravityAgent", onSelect: () => {},
    }));
    for (const html of [render("ask"), render("auto"), render(undefined, true)]) {
      expect(html).toContain('aria-label="Ask for approval for Antigravity"');
      expect(html).not.toContain('aria-label="Auto (full access)');
    }
    expect(render("full")).toContain('aria-label="Auto (full access) for Antigravity"');
    expect(render("full", false, false)).toContain('aria-label="Auto (full access) for Antigravity"');
  });

  it("explains Auto fallbacks and offers Full, the default level, on every provider", () => {
    expect(approvalModeOptionsFor("grokAgent").find((option) => option.mode === "auto")?.description).toContain("automatic review to approve routine actions");
    expect(approvalModeOptionsFor("customAgent").find((option) => option.mode === "auto")?.description).toContain("behaves like Ask");
    expect(approvalModeOptionsFor("customAgent").map((option) => option.mode)).toEqual(["ask", "auto", "full"]);
  });

  it("offers Full without the packaged desktop bridge and hides only Custom", () => {
    expect(approvalModeOptionsFor("codex", false).map((option) => option.mode)).toEqual([
      "ask",
      "auto",
      "full",
    ]);
    expect(approvalModeOptionsFor("claudeAgent", false).map((option) => option.mode)).toEqual(["ask", "edits", "auto", "full"]);
  });

  it("keeps the composer trigger icon-only and the settings trigger labeled", () => {
    const compact = renderToStaticMarkup(createElement(ApprovalModeSelector, {
      approvalMode: "full", providerName: "Grok", driverKind: "grokAgent", onSelect: () => {},
    }));
    expect(compact).toContain('aria-label="Full access for Grok"');
    expect(compact).toContain('title="Full access"');
    expect(compact).not.toMatch(/<span class="truncate">Full access<\/span>/);
    const settings = renderToStaticMarkup(createElement(ApprovalModeSelector, {
      approvalMode: "full", providerName: "Grok", driverKind: "grokAgent", onSelect: () => {}, wide: true,
    }));
    expect(settings).toMatch(/<span class="truncate">Full access<\/span>/);
  });

  it("locks an existing Custom bot to the local packaged desktop", () => {
    expect(approvalModeSelectionRequiresLocalDesktop("custom", false)).toBe(true);
    expect(approvalModeSelectionRequiresLocalDesktop("ask", false)).toBe(false);
    expect(approvalModeSelectionRequiresLocalDesktop("custom", true)).toBe(false);
    const html = renderToStaticMarkup(createElement(ApprovalModeSelector, {
      approvalMode: "custom", trustedModesAvailable: false,
      providerName: "Missing provider", driverKind: "", onSelect: () => {},
    }));
    expect(html).toContain('aria-label="Custom (config.toml) for Missing provider"');
  });
});

// Spec D tests 6 and 24: the options a viewer's cap leaves, as the selector, the plus menu and the thread control all take them.
describe("approval options under a clinic cap", () => {
  const clinic = { shared: true, approvalDefault: "ask", approvalCeiling: "full", ownerSet: true } as const;
  const person = (role: "owner" | "admin" | "staff", heads: string[] = []) => ({
    kind: "person", clinic, person: { id: "u_1", email: "a@clinic.example", name: "A", role, heads, departments: heads },
  }) as const;
  const offered = (viewer: Parameters<typeof approvalCeilingFor>[0], bot: { section?: string }, current: ApprovalMode, driver = "claudeAgent") => {
    const limit = approvalCeilingFor(viewer, bot, current);
    return approvalModeOptionsFor(driver, true, limit ? { limit, current } : undefined).map((option) => option.mode);
  };

  it("staff on an Ask conversation see only Ask; on Auto they see Ask, Edits and Auto", () => {
    expect(offered(person("staff"), { section: "Nursing" }, "ask")).toEqual(["ask"]);
    expect(offered(person("staff"), { section: "Nursing" }, "auto")).toEqual(["ask", "edits", "auto"]);
    expect(offered(person("staff"), { section: "Nursing" }, "auto", "codex")).toEqual(["ask", "auto"]);
  });

  it("a head never sees Full access on their department's bot, even where it is the current level", () => {
    expect(offered(person("staff", ["Nursing"]), { section: "Nursing" }, "ask")).toEqual(["ask", "edits", "auto"]);
    expect(offered(person("staff", ["Nursing"]), { section: "Nursing" }, "full")).toEqual(["ask", "edits", "auto"]);
    expect(offered(person("staff", ["Nursing"]), { section: "Billing" }, "ask")).toEqual(["ask"]);
  });

  it("an admin sees up to the policy's ceiling, the owner too; none of it where nothing caps", () => {
    expect(offered(person("admin"), {}, "ask")).toEqual(["ask", "edits", "auto", "full"]);
    expect(offered({ ...person("admin"), clinic: { ...clinic, approvalCeiling: "auto" } }, {}, "ask")).toEqual(["ask", "edits", "auto"]);
    expect(offered({ kind: "local" }, {}, "ask", "codex")).toEqual(["ask", "auto", "full", "custom"]);
  });

  it("Custom is offered only while it is the current level, and lowering from it goes to Ask only", () => {
    expect(offered(person("staff"), {}, "custom", "codex")).toEqual(["ask", "custom"]);
    expect(offered({ ...person("admin"), clinic: { ...clinic, approvalCeiling: "auto" } }, {}, "ask", "codex")).toEqual(["ask", "auto"]);
  });
});
