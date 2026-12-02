import { useState } from "react";
import { BookOpenText } from "lucide-react";

import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";
import type { KnowledgeSource } from "../../../../be/ai/shared/knowledge-base";
import { KnowledgeAnswerParts } from "./bot-settings/KnowledgeAnswerParts";
import { KnowledgeSourceDialog } from "./bot-settings/KnowledgeSourceDialog";


export function KnowledgeAnswerChip({ message }: { message: Message }) {
  const [open, setOpen] = useState<KnowledgeSource | null>(null);
  const result = message.knowledgeAnswer;
  if (!result?.answer.parts.length) return null;
  const path = `/api/bots/${encodeURIComponent(result.botId)}/knowledge`;
  return (
    <div data-knowledge-answer className="w-full max-w-[min(var(--chat-prose-max),var(--chat-card-pct))] overflow-hidden rounded-xl border border-hairline/40 bg-panel text-sm">
      <div className="flex items-center gap-2 px-3.5 pt-2.5 text-[12px] font-medium text-ink-secondary">
        <BookOpenText size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
        <span>{t(result.retrieved ? "dataRoom.chatSources" : "knowledgeBase.chatSources")}</span>
      </div>
      <KnowledgeAnswerParts answer={result.answer} retrieved={result.retrieved === true} onOpen={setOpen} />
      {open && <KnowledgeSourceDialog path={path} source={open} showExcerpt={result.retrieved === true} onClose={() => setOpen(null)} />}
    </div>
  );
}
