// The stored `stt` and `documents` sections of config.json, each read on its own. A section the schema refuses (an older
// build's key, a bound) is dropped alone, so it goes back to its defaults and the rest of the file stays. The warning
// names the field, never its value; a save still checks it strictly.
import { z } from "zod";

import { documentsConfigSchema } from "./documents-config.ts";
import { schemaIssue } from "./schema.ts";
import { sttConfigSchema } from "./stt-config.ts";

const ownSection = <T extends z.ZodType>(name: string, schema: T) => schema.optional().catch(({ error }) => {
  console.warn(`config: ignoring the ${name} section of config.json: ${schemaIssue(new z.ZodError(error.issues), "invalid")}`);
  return undefined;
});

export const OWN_STORED_SECTIONS = { stt: ownSection("stt", sttConfigSchema), documents: ownSection("documents", documentsConfigSchema) };
