// The documents tools. No server imports: scripts/bundle-server.mjs inlines this file into the agents proxy.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const DOCUMENT_TOOL_NAMES: ReadonlySet<string> = new Set(["create_file", "plan_presentation", "design_presentation", "get_file_spec"]);
/** run_python needs the sandbox's switch as well as the documents one. */
export const SANDBOX_TOOL_NAMES: ReadonlySet<string> = new Set(["run_python"]);

const ROUTES: Record<string, string> = { create_file: "create-file", plan_presentation: "plan", design_presentation: "design", get_file_spec: "spec", run_python: "run" };

export async function callDocumentTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, status, body } = await context.client.apiResponse(`/api/internal/documents/${ROUTES[name]}`, { method: "POST", body: JSON.stringify(args) });
  if (!ok) return { text: String(body.error ?? `HTTP ${status}`), isError: true };
  if (Array.isArray(body.content)) return { text: "", passthrough: { content: body.content, isError: false } };
  return { text: String(body.text ?? "") };
}

/** An installation's own wording (`documents.toolText`, as OMB_DOCUMENTS_TOOL_TEXT) replaces a documents tool's
 * description and nothing else; bad JSON means none. */
export function documentsToolText(env: string | undefined): Record<string, string> {
  let parsed: unknown;
  try { parsed = JSON.parse(env ?? "{}"); } catch { return {}; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter(([name, text]) =>
    (DOCUMENT_TOOL_NAMES.has(name) || SANDBOX_TOOL_NAMES.has(name)) && typeof text === "string" && text !== ""));
}

export function withToolText<T extends { name: string; description: string }>(tools: T[], toolText: Record<string, string> | undefined): T[] {
  return tools.map((tool) => (toolText?.[tool.name] === undefined ? tool : { ...tool, description: toolText[tool.name]! }));
}

export const DOCUMENT_TOOL_DEFINITIONS = [
  {
    name: "create_file",
    description: "Make a Word document (.docx), a PDF, an Excel workbook (.xlsx) or a plain PowerPoint (.pptx) from a JSON spec, as the documents, spreadsheets or presentations skill describes. The file is attached to your reply when the turn ends; do not link it or repeat its content. Read the result: if it has errors, fix those fields and call again; if it has problems, fix them as its hint says. For a designed deck use plan_presentation and design_presentation instead.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["document", "pdf", "workbook", "presentation"], description: "document = Word, pdf = PDF, workbook = Excel, presentation = a plain PowerPoint." },
        spec: { type: "object", description: "The file's title and content (sections, tables, sheets or slides) as the skill describes, in the user's language." },
        template: { type: "string", description: "Optional: the path of a .docx, .xlsx or .pptx of the same kind that the person attached or you made in this conversation, whose look to use instead of the theme." },
      },
      required: ["kind", "spec"],
    },
  },
  {
    name: "plan_presentation",
    description: "Plan a designed deck before design_presentation: every slide's title and the key points it must show, taken from the request and the sources (keep every number, dose, price, date, name and step). After each design, every planned point missing from the slides comes back as a problem.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string" },
        slides: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" } } },
            required: ["title", "points"],
          },
        },
      },
      required: ["title", "slides"],
    },
  },
  {
    name: "design_presentation",
    description: "Make a designed PowerPoint (.pptx) from HTML and CSS slides on a 1280x720 px canvas, as the presentations skill describes; call plan_presentation first. The result lists the problems measured on the slides and, when you can see images, shows the rendered slides to check. The file is attached to your reply when the turn ends.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "Plain words; the file name comes from it." },
        direction: { type: "string", enum: ["ltr", "rtl"], description: "rtl for Arabic." },
        css: { type: "string", description: "Shared by all slides." },
        slides: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              html: { type: "string", description: "The slide's body, starting with <div class='slide'>." },
              notes: { type: "string", description: "What the speaker says." },
            },
            required: ["html"],
          },
        },
      },
      required: ["title", "slides"],
    },
  },
  {
    name: "get_file_spec",
    description: "Get the exact spec of a document or deck you made earlier in this conversation, to edit it and change only what the user asked.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string", description: "The file's name as the conversation shows it, e.g. clinic-opening-hours.docx." } },
      required: ["name"],
    },
  },
  {
    name: "run_python",
    description: "Run Python code in a sandbox (no network, no installs) to make a Word, Excel, PowerPoint or PDF file that create_file cannot make, as the code-documents skill describes. Save the files for the person in /work/out; only .docx, .xlsx, .pptx and .pdf reach them, attached to your reply when the turn ends; use /work/tmp (or TMPDIR) for scratch files. Files named in inputs are at /work/in/<name>, read-only.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        code: { type: "string" },
        purpose: { type: "string", description: "One short sentence: what the code makes." },
        inputs: { type: "array", items: { type: "string" }, description: "Paths of files the person attached or you made in this conversation that the code reads." },
      },
      required: ["code", "purpose"],
    },
  },
];
