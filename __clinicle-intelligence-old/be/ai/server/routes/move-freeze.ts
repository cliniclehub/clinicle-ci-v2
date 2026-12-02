// /api/move/freeze: the desktop app freezes this computer's copy at the move's quiet moment (POST), lifts it when the
// move can't finish or My Cloud ended (DELETE; `{ automations: "off" }` when another computer is home now), and asks who
// is still busy (GET); POST /api/move/forget deletes the frozen copy once the move is long done. Every other change a
// frozen server refuses here, before any other route, and a phone still paired with it hears where the bots went on every route.
import { z } from "zod";

import { type MoveFreeze, phoneMovedRefusal } from "../move-freeze.ts";
import type { MoveWait } from "../move-waits.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface MoveFreezeRouteDeps {
  freeze: MoveFreeze;
  /** What the move still waits for (move-waits.ts): `busy` is its name, "" when it has none, and `what` says what it
   * is; null when nothing holds the move. */
  busy(): MoveWait | null;
  /** Starts this server again, as a restored workspace does. */
  restart(): void;
  /** Switches off every automation here (move-freeze.ts `switchAutomationsOff`). */
  automationsOff?(): Promise<unknown>;
  platform?: NodeJS.Platform;
  /** Who writes the Knowledge Base (python-app/index.ts knowledgeWriterFor): while the Python app does, it is held
   * still (`quiesceKnowledge`) before this copy is frozen or deleted, and let go when the freeze lifts; deleting this
   * copy is refused when it cannot be held, as it would remove files under a writer this server does not hold. */
  knowledgeWriter?: "here" | "app";
  /** python-app/index.ts quiesceKnowledge. */
  quiesceKnowledge?(hold: boolean): Promise<boolean>;
}

const freezeBody = z.object({ cloud: z.string().url().max(300).optional(), place: z.string().trim().min(1).max(120).optional() });
const thawBody = z.object({ automations: z.literal("off").optional() });

const KNOWLEDGE_SAVING = "The Knowledge Base is still saving a change. Try again in a moment.";

export function createMoveFreezeRoutes({ freeze, busy, restart, automationsOff, platform = process.platform, knowledgeWriter = "here", quiesceKnowledge }: MoveFreezeRouteDeps): RouteHandler {
  /** The Python app held still, while it writes the Knowledge Base: every write it began finished, later ones refused. */
  const holdKnowledge = async () => knowledgeWriter !== "app" || (await quiesceKnowledge?.(true)) === true;
  // Freezes still waiting on their hold: one that failed lets the app go only when no other still needs it.
  let freezing = 0;
  const letKnowledgeGo = () => { if (knowledgeWriter === "app" && freezing === 0) void quiesceKnowledge?.(false); };
  return async ({ req, res, path, method, auth, json, readBody }) => {
    // Health still answers: without it the companion tells the phone OpenMausBot isn't ready here, and the phone keeps
    // trying instead of reading the reason.
    if (auth.kind === "loopback" && auth.companionDevice && freeze.frozen() && freeze.lifts() && !(method === "GET" && path === "/api/health")) {
      const place = freeze.place();
      return json(res, 410, { error: phoneMovedRefusal(place, platform), code: "home_moved", ...(place ? { place } : {}) });
    }
    if (path === "/api/move/forget") {
      if (auth.kind !== "loopback") return json(res, 403, { error: "Only Clinicle Intelligence on this computer can do this." });
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (knowledgeWriter === "app" && !(await holdKnowledge())) {
        letKnowledgeGo();
        return json(res, 409, { error: "This copy can't be deleted while the Python app writes its Knowledge Base. Restart without it, then try again." });
      }
      if (!freeze.forget()) {
        letKnowledgeGo();
        return json(res, 409, { error: "Only a computer whose bots moved to My Cloud deletes its copy." });
      }
      json(res, 200, { forgot: true });
      restart();
      return;
    }
    if (path === "/api/move/freeze") {
      if (auth.kind !== "loopback") return json(res, 403, { error: "Only Clinicle Intelligence on this computer can do this." });
      if (method === "GET") {
        const who = busy();
        const cloud = freeze.cloud(), place = freeze.place();
        return json(res, 200, { frozen: freeze.frozen(), ...(freeze.frozen() && cloud ? { cloud } : {}), ...(freeze.frozen() && place ? { place } : {}), ...(who === null ? {} : { busy: who.name, what: who.what }) });
      }
      if (method === "POST") {
        const body = freezeBody.safeParse(await readBody(req, 4096));
        if (!body.success) return json(res, 400, { error: "send { cloud, place? }: the home's address, and its name when it is a server of the person's own" });
        if (!freeze.frozen()) {
          const who = busy();
          if (who !== null) return json(res, 409, { error: "A bot is still working.", busy: who.name, what: who.what });
          if (knowledgeWriter === "app") {
            freezing++;
            let held: boolean;
            try { held = await holdKnowledge(); } finally { freezing--; }
            if (!held) {
              // A hold the app did not confirm may still have taken: let it go.
              letKnowledgeGo();
              return json(res, 409, { error: KNOWLEDGE_SAVING });
            }
            if (freeze.frozen()) return json(res, 200, { frozen: true });
            // Something may have started while the app finished its writes.
            const now = busy();
            if (now !== null) {
              letKnowledgeGo();
              return json(res, 409, { error: "A bot is still working.", busy: now.name, what: now.what });
            }
          }
          try {
            freeze.freeze(body.data.cloud ?? null, body.data.place ?? null);
          } catch (error) {
            letKnowledgeGo();
            throw error;
          }
        }
        return json(res, 200, { frozen: true });
      }
      if (method === "DELETE") {
        const body = thawBody.safeParse(await readBody(req, 4096));
        if (!body.success) return json(res, 400, { error: 'send {}, or { automations: "off" } to lift it with every automation off' });
        if (!freeze.lifts()) return json(res, 409, { error: freeze.refusal() });
        if (body.data.automations === "off") {
          if (!automationsOff) return json(res, 409, { error: "This server can't switch its automations off." });
          await automationsOff();
        }
        if (!freeze.unfreeze()) return json(res, 409, { error: freeze.refusal() });
        letKnowledgeGo();
        return json(res, 200, { frozen: false });
      }
      return json(res, 405, { error: "method not allowed" });
    }
    const refused = freeze.refuses(method, path);
    return refused ? json(res, 409, { error: refused, code: "moved" }) : PASS;
  };
}
