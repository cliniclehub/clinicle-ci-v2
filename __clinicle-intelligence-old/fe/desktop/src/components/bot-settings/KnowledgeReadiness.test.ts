import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { KnowledgeReadiness } from "../../../../../be/ai/shared/knowledge-base";
import { documentDetail, KnowledgeReadinessNote, readinessLines } from "./KnowledgeReadiness";

const ready: KnowledgeReadiness = { answers: { ready: true }, meaning: { ready: true, model: "qwen3-embedding:0.6b" } };
const wordsOnly = (reason: Extract<KnowledgeReadiness["meaning"], { ready: false }>["reason"]): KnowledgeReadiness =>
  ({ answers: { ready: true }, meaning: { ready: false, model: "qwen3-embedding:0.6b", reason } });

describe("Knowledge Base readiness", () => {
  it("says the files are ready when Ask answers and finds passages by meaning too", () => {
    expect(readinessLines(ready)).toEqual([{ text: "Ready: Ask answers from these files and finds their passages by words and by meaning." }]);
  });

  it("says passages are found by words only, why, and what helps", () => {
    expect(readinessLines(wordsOnly("model-not-pulled"))).toEqual([
      { text: expect.stringContaining("by their words only") },
      { text: "To find passages by meaning too, pull the embedding model in Ollama:", command: "ollama pull qwen3-embedding:0.6b" },
    ]);
    expect(readinessLines(wordsOnly("ollama-not-running"))[1]?.text).toContain("Ollama isn’t running");
    expect(readinessLines(wordsOnly("not-local-ollama"))[1]?.text).toContain("needs this agent to use Ollama on this computer");
    expect(readinessLines(wordsOnly("unreachable"))[1]?.text).toContain("Ollama didn’t answer");
  });

  it("warns first when Ask can't answer at all, and leaves a refused model to the Ask card", () => {
    expect(readinessLines({ ...ready, answers: { ready: false, reason: "no-model" } })).toEqual([
      { tone: "warn", text: expect.stringContaining("needs a connected model") },
      { text: "Passages are found by words and by meaning." },
    ]);
    expect(readinessLines({ ...ready, answers: { ready: false, reason: "model-not-allowed" } })).toEqual([{ text: "Passages are found by words and by meaning." }]);
  });

  it("shows the fix as one line to copy", () => {
    const markup = renderToStaticMarkup(createElement(KnowledgeReadinessNote, { readiness: wordsOnly("model-not-pulled") }));
    expect(markup).toContain('data-knowledge-readiness="words-only"');
    expect(markup).toContain(">ollama pull qwen3-embedding:0.6b</code>");
  });

  it("gives each file its passages and the newer edition Ask answers from", () => {
    expect(documentDetail({ id: "a", name: "Leave.md", passages: 1 })).toBe("1 passage");
    expect(documentDetail({ id: "a", name: "Leave v1.md", passages: 4, supersededBy: "Leave v2.md" }))
      .toBe("4 passages · Older edition: Ask answers from ⁨Leave v2.md⁩ unless a question names this edition.");
  });
});
