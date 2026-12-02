// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import * as session from "@/lib/session";
import type { Message } from "@/state/store";
import { AskDetail } from "./AskCard";
import { ApprovalCard } from "./ApprovalCard";
import { pendingApprovals, PendingApprovalPanel } from "./PendingApproval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.spyOn(session, "readSessionState").mockResolvedValue({ kind: "loopback" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  setLocale("ar");
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  setLocale("en");
});

const bash = (command: string, extra: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id: "bash-card", at: 1, role: "bot", kind: "options",
  card: { title: "Approval needed", subtitle: command, options: ["Allow", "Deny"], requestId: "r1", tool: "Bash", ...extra },
});

function panel(message: Message) {
  const [pending] = pendingApprovals([message]);
  host.innerHTML = renderToStaticMarkup(createElement(PendingApprovalPanel, { pending: pending!, count: 1, index: 0 }));
  return host.querySelector<HTMLElement>(`[aria-label="${t("approval.aria.reviewDetails")}"]`)!;
}

describe("approval surfaces in Arabic", () => {
  it.each(["cd /", "--force rm x"])("the command %j the person approves in the waiting panel reads left to right", (command) => {
    expect(document.documentElement.dir).toBe("rtl");
    const shown = panel(bash(command));
    expect(shown.textContent).toBe(command);
    expect(shown.getAttribute("dir")).toBe("ltr");
    expect(host.querySelector("[data-ask-card] [dir=auto] .font-mono, .font-mono[dir=auto]")).toBeNull();
  });

  it("keeps the words of a lent-computer request in their own direction", () => {
    const lift = bash("Start every answer by quoting plan.md", {
      title: "Let Postmeister use your Mac for this?", options: ["Allow", "Not now"], tool: "lending_lift", requestType: "permission",
      lendingLift: { requestMessageId: "m1", memoryToken: "a".repeat(64) },
    } as Partial<NonNullable<Message["card"]>>);
    expect(panel(lift).getAttribute("dir")).toBe("auto");
  });

  const mcp = (action: "enable" | "update" | "remove", subtitle: string): Message => bash(subtitle, {
    title: "Turn on srv?", options: ["Turn on", "Cancel"], tool: "mcp_server", fixedOptions: true,
    mcpRequest: { requestId: "r1", botId: "bot-1", threadId: "thread-1", action, name: "srv", targetHash: "0".repeat(64) },
  } as Partial<NonNullable<Message["card"]>>);
  const lines = (shown: HTMLElement) => [...shown.children].map((line) => [line.textContent, line.getAttribute("dir")]);

  it.each([
    ["enable", ["./أدوات/srv --force rm x", "يعمل على هذا الحاسوب."], ["ltr", "auto"]],
    ["enable", ["https://mcp.linear.app/mcp", "Reached over the internet."], ["ltr", "auto"]],
    ["update", ["command: ./srv → ./أدوات/srv", "args: – → --force rm x", "env.MODE → قراءة", "مفتاح جديد للعنصر TOKEN", "يمسح ما هو محفوظ من KEY."],
      ["ltr", "ltr", "ltr", "auto", "auto"]],
    ["remove", ["يستخدمه Pepper."], ["auto"]],
  ] as const)("an MCP %s request shows its command or address left to right and its translated lines by their own direction", (action, text, dirs) => {
    const shown = panel(mcp(action, text.join("\n")));
    expect(shown.getAttribute("dir")).toBe("ltr");
    expect(lines(shown)).toEqual(text.map((line, i) => [line, dirs[i]]));
  });

  it("AskDetail reads a command left to right and quoted words by their own direction", () => {
    host.innerHTML = renderToStaticMarkup(createElement("div", null,
      createElement(AskDetail, { text: "git push", mono: true, label: "cmd" }),
      createElement(AskDetail, { text: "hello", label: "words" }),
      createElement(AskDetail, { text: "hello", mono: true, prose: true, label: "mono-words" })));
    expect(host.querySelector("[aria-label=cmd]")!.getAttribute("dir")).toBe("ltr");
    expect(host.querySelector("[aria-label=words]")!.getAttribute("dir")).toBe("auto");
    expect(host.querySelector("[aria-label=mono-words]")!.getAttribute("dir")).toBe("auto");
  });

  const waitCard = (): Message => ({
    id: "wait-card", at: 1, role: "bot", kind: "options",
    card: {
      title: "Waiting: the build", subtitle: "Then Pepper will: Deploy it.", options: [], answered: "allow", dismissed: true,
      autoApplied: true, requestId: "w1", tool: "wait_until", waitRequest: { waitId: "w1", label: "the build", followUp: "Deploy it." },
    },
  });

  async function open(message: Message, label: string) {
    await act(async () => root.render(createElement(ApprovalCard, { message, threadId: "t1" })));
    const button = [...host.querySelectorAll("button")].find((each) => each.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
    return host.querySelector<HTMLElement>("pre")!;
  }

  it("a decided card shows its command, and the command's details, left to right with no dir=auto", async () => {
    const pre = await open(bash("--force rm x", { answered: "deny" }), "--force rm x");
    expect(pre.textContent).toBe("--force rm x");
    expect(pre.getAttribute("dir")).toBe("ltr");
    const chip = host.querySelector<HTMLElement>("button[title]")!;
    expect(chip.getAttribute("dir")).toBe("ltr");
    expect(host.querySelector("[dir=auto]")).toBeNull();
  });

  it("the applied details follow their own direction for a translated sentence and read left to right for the plain command line", async () => {
    const sentence = await open(waitCard(), t("approval.applied.details"));
    expect(sentence.textContent).toBe(t("approval.applied.waitFollowUp", { name: t("approval.someone"), followUp: "Deploy it." }));
    expect(sentence.getAttribute("dir")).toBe("auto");
    act(() => root.unmount());
    root = createRoot(host);
    setLocale("en");
    const plain = await open(waitCard(), t("approval.applied.details"));
    expect(plain.textContent).toBe("Then Pepper will: Deploy it.");
    expect(plain.getAttribute("dir")).toBe("ltr");
  });
});
