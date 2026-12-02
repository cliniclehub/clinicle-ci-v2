import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";

/** The one dialog shell of the clinic's account screens: a portalled card that Escape and a click outside close. `wide`: 560 px. */
export function ClinicModal({ label, onClose, width, children }: { label: string; onClose: () => void; width?: "wide"; children: ReactNode }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose);
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialog} role="dialog" tabIndex={-1} aria-modal="true" aria-label={label}
        className={cn("max-h-full w-full overflow-y-auto rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl", width === "wide" ? "max-w-[560px]" : "max-w-[440px]")}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
