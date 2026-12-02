// @vitest-environment happy-dom
// Every form that saves a password warns about an ordinary word, and saves it all the same (DECISIONS 111). Every value
// is made up.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { bots: [] }, dispatch: () => {} }),
}));

import { EmailConnectForm } from "./EmailCard";
import { OutgoingServerInputs } from "./EmailMailbox";
import { LoginForm } from "./LoginForm";
import { SecretRequestCard } from "./SecretRequestCard";
import { EnvImportForm, SecretForm } from "./VaultSecretForms";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.api.mockReset().mockResolvedValue({ choices: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const render = (element: ReactElement) => act(async () => root.render(element));
async function type(selector: string, value: string) {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  expect(field, selector).toBeTruthy();
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const note = () => host.querySelector("[data-ordinary-word]");
const submit = () => act(async () => { host.querySelector("form")!.requestSubmit(); await new Promise((resolve) => setTimeout(resolve, 0)); });
const secretCard = (secret: Record<string, unknown>) => ({
  id: "card-1", role: "bot", kind: "secret", at: 1, text: "Securely provide it.",
  secret: { label: "Stripe key", description: "For charges.", placeholder: "", helpUrl: "", requestKey: "request-1", ...secret },
}) as unknown as Message;

describe("the warning that a password looks like an ordinary word", () => {
  // Masking matches a value as written, so the warning must not promise other capitals (DECISIONS 111).
  it("says the word may be hidden elsewhere, and nothing about capitals", async () => {
    await render(createElement(LoginForm, { submitLabel: "Save", onSubmit: async () => {} }));
    await type('input[name="password"]', "Marigold");
    expect(note()!.textContent).toBe("This looks like an ordinary word. The app may hide that word in other text too. You can still save it, but a longer, less common one is safer.");
    await render(createElement(EnvImportForm, { bots: [], onCancel: () => {}, onSaved: async () => {} }));
    await type('textarea[name="envText"]', "DOOR=Marigold");
    expect(note()!.textContent).toBe("Each of these looks like an ordinary word: DOOR. The app may hide such a word in other text too. You can still save them, but longer, less common ones are safer.");
  });

  it("a login: while one is typed, and it is still saved", async () => {
    const onSubmit = vi.fn(async () => {});
    await render(createElement(LoginForm, { submitLabel: "Save", onSubmit }));
    expect(note()).toBeNull();
    await type('input[name="password"]', "Marigold");
    expect(note()!.textContent).toContain("looks like an ordinary word");
    expect(note()!.getAttribute("role")).toBe("status");
    expect(note()!.textContent).not.toContain("Marigold");
    await type('input[name="password"]', "Marigold-42");
    expect(note()).toBeNull();
    await type('input[name="password"]', "Marigold");
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({ username: "", password: "Marigold", totp: "" });
  });

  it("a Vault secret, and it is still saved", async () => {
    await render(createElement(SecretForm, { bots: [], onCancel: () => {}, onSaved: async () => {} }));
    await type('input[name="secretName"]', "Door key");
    await type('input[name="secretValue"]', "sk_test_fake-9");
    expect(note()).toBeNull();
    await type('input[name="secretValue"]', "Marigold");
    expect(note()!.textContent).toContain("looks like an ordinary word");
    fixture.api.mockResolvedValueOnce({ secret: {} });
    await submit();
    expect(fixture.api).toHaveBeenCalledWith("/api/vault/secrets", { method: "POST", body: JSON.stringify({ name: "Door key", value: "Marigold", bots: "all" }) });
  });

  it("a pasted .env file: names the lines, never their values", async () => {
    await render(createElement(EnvImportForm, { bots: [], onCancel: () => {}, onSaved: async () => {} }));
    await type('textarea[name="envText"]', "A_KEY=sk_test_fake-9");
    expect(note()).toBeNull();
    await type('textarea[name="envText"]', "A_KEY=sk_test_fake-9\nDOOR=Marigold\nexport GATE=\"harbour\"");
    expect(note()!.textContent).toContain("DOOR, GATE");
    expect(note()!.textContent).toContain("ordinary word");
    expect(note()!.textContent).not.toMatch(/Marigold|harbour|A_KEY/u);
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  });

  it("a bot's card for a secret, never for an AI provider's key", async () => {
    await render(createElement(SecretRequestCard, { botId: "bot-1", threadId: "t1", message: secretCard({ target: "customSecret", delivery: "ref" }) }));
    await type('input[type="password"]', "Marigold");
    expect(note()!.textContent).toContain("looks like an ordinary word");
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    await render(createElement(SecretRequestCard, { botId: "bot-1", threadId: "t1", message: secretCard({ target: "openaiApiKey" }), key: "provider" }));
    await type('input[type="password"]', "Marigold");
    expect(note()).toBeNull();
  });

  it("a mailbox's password, and its sending password", async () => {
    await render(createElement(EmailConnectForm, { initialAddress: "me@shop.example", submit: async () => null }));
    await type('input[type="password"]', "Marigold");
    expect(note()!.textContent).toContain("looks like an ordinary word");
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    await render(createElement(OutgoingServerInputs, { value: { smtpPassword: "fake-pass-9" }, onChange: () => {} }));
    expect(note()).toBeNull();
    await render(createElement(OutgoingServerInputs, { value: { smtpPassword: "Marigold" }, onChange: () => {} }));
    expect(note()!.textContent).toContain("looks like an ordinary word");
  });
});
