import { useEffect, useRef, useState, type FormEvent } from "react";
import { Database } from "lucide-react";
import type { AnalyticsAnswer, SqlAgentSummary } from "../../../../be/ai/shared/agent-platform";
import { ApiError } from "@/state/api";
import { randomUuid } from "@/lib/random-uuid";
import { t } from "@/lib/i18n";
import { serverErrorText } from "@/lib/server-error";
import { useCaptionChrome } from "./DesktopCapabilities";
import { AnalyticsAnswerView } from "./bot-builder/AnalyticsAnswerView";
import { platformApi } from "./bot-builder/api";
import { buttonCls, inputCls, primaryCls } from "./bot-builder/ui";

/** A reader's question screen for one published SQL agent (the sidebar's Database rows open it; lib/sql-agents.ts lists
 * them). Answers come from POST /api/agent-platform/analytics/ask, which leaves out the SQL and provenance for readers. */
export function SqlAgentPanel({ agent, onAccessChanged }: { agent?: SqlAgentSummary; onAccessChanged: () => void }) {
  const { dragProps } = useCaptionChrome();
  return (
    <main data-sql-agent-panel="" className="flex min-h-0 min-w-0 flex-1 flex-col bg-app text-ink">
      <header {...dragProps} className="flex shrink-0 items-center gap-3 border-b border-hairline px-4 py-3 max-md:ps-14 sm:px-6">
        <Database className="shrink-0 text-accent-text" size={24} aria-hidden />
        <div className="min-w-0">
          <h1 className="truncate text-base font-semibold">{agent?.name ?? t("sqlAgent.title")}</h1>
          <p className="text-[12px] text-ink-secondary">{t("sqlAgent.readOnly")}</p>
        </div>
      </header>
      {agent ? <SqlConversation agent={agent} onAccessChanged={onAccessChanged} /> : (
        <p role="status" className="m-auto px-5 text-center text-sm text-ink-secondary">{t("sqlAgent.unavailable")}</p>
      )}
    </main>
  );
}

function SqlConversation({ agent, onAccessChanged }: { agent: SqlAgentSummary; onAccessChanged: () => void }) {
  const [conversation, setConversation] = useState(randomUuid);
  const [question, setQuestion] = useState("");
  const [answers, setAnswers] = useState<{ question: string; answer: AnalyticsAnswer }[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [department, setDepartment] = useState("");
  const request = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  // Braces: Chromium's scrollIntoView now returns a Promise, which React would take for a clean-up and call on unmount.
  useEffect(() => { end.current?.scrollIntoView?.({ block: "nearest" }); }, [answers.length]);

  async function ask(value: string) {
    const text = value.trim();
    if (!text || request.current) return;
    const cancel = new AbortController();
    request.current = cancel;
    setPending(true);
    setError("");
    setDepartment("");
    try {
      const answer = await platformApi.ask(agent.id, text, conversation, cancel.signal);
      if (cancel.signal.aborted) return;
      setAnswers((current) => [...current, { question: text, answer }]);
      setQuestion("");
    } catch (cause) {
      if (cancel.signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setAnswers([]);
        setQuestion("");
        setError(t("sqlAgent.unavailable"));
        onAccessChanged();
      } else if (cause instanceof ApiError && cause.status === 409 && cause.body?.code === "data_department") {
        // The department rule: calm, in the app's words (the server's errorKey), and the agent stays available.
        setDepartment(serverErrorText(cause.body, t("sqlAgent.department")));
      } else setError(t("sqlAgent.failed"));
    } finally {
      if (!cancel.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  const submit = (event: FormEvent) => { event.preventDefault(); void ask(question); };
  return <>
    <div role="log" aria-label={t("botBuilder.catalog.askTitle")} className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 py-5">
        {!answers.length && agent.description && <p className="text-sm text-ink-secondary">{agent.description}</p>}
        {answers.map((entry, index) => (
          <article key={index} className="space-y-2 text-[14px]">
            <p className="ms-auto w-fit max-w-full break-words rounded-2xl bg-raised px-4 py-2 font-medium">{entry.question}</p>
            <div className="rounded-2xl border border-hairline bg-panel p-4">
              <AnalyticsAnswerView answer={entry.answer} onPick={(option) => { void ask(`${entry.question} (${option})`); }} />
            </div>
          </article>
        ))}
        {pending && <p role="status" className="text-sm text-ink-secondary">{t("sqlAgent.working")}</p>}
        {department && <p role="status" data-sql-agent-department="" className="rounded-xl bg-inset px-4 py-3 text-sm text-ink-secondary">{department}</p>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div ref={end} />
      </div>
    </div>
    <div className="shrink-0 border-t border-hairline px-4 py-3 sm:px-6">
      <div className="mx-auto max-w-3xl space-y-2">
        <form className="flex gap-2" onSubmit={submit}>
          <input aria-label={t("botBuilder.catalog.askTitle")} placeholder={t("botBuilder.catalog.askPlaceholder")}
            className={`${inputCls} min-w-0 flex-1`} maxLength={1000} value={question} onChange={(event) => setQuestion(event.target.value)} />
          <button type="submit" className={primaryCls} disabled={pending || !question.trim()}>{t("botBuilder.catalog.ask")}</button>
        </form>
        <button type="button" className={buttonCls} disabled={pending} onClick={() => {
          setConversation(randomUuid()); setAnswers([]); setQuestion(""); setError(""); setDepartment("");
        }}>{t("botBuilder.catalog.newConversation")}</button>
      </div>
    </div>
  </>;
}
