import { z } from "zod";

import { CLINIC_APPROVAL_LEVELS } from "../shared/clinic.ts";

/** A clinic's approval policy (host/people-host.ts clinicApproval), its permission store's limits (`access`, replaced
 * whole; permissions/store.ts ACCESS_LIMITS when unset) and how long the support log is kept (support-log.ts); the
 * owner's alone (routes/config.ts). */
export const clinicConfigSchema = z.object({
  approvalDefault: z.enum(CLINIC_APPROVAL_LEVELS).optional(),
  approvalCeiling: z.enum(CLINIC_APPROVAL_LEVELS).optional(),
  access: z.object({
    rolesMax: z.number().int().min(10).max(2000).optional(),
    grantsPerSubjectMax: z.number().int().min(100).max(10_000).optional(),
    pendingRequestsMax: z.number().int().min(10).max(5000).optional(),
    /** SPEC-P34 P4 §3.9: the API tools checked by role, at most. */
    apiToolsMax: z.number().int().min(1).max(200).optional(),
    /** S34-2: a custom MCP server or task tool added on a clinic is checked by role from its first day (true when unset). */
    checkNewApiTools: z.boolean().optional(),
    /** S34-6: data areas a role import never opens, whatever the file's phi flag says (["medical-records"] when unset). */
    heldAreas: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(40).optional(),
  }).strict().optional(),
  supportLogRetentionDays: z.number().int().min(30).max(3650).optional(),
}).strict();
export const clinicPatchSchema = z.object({
  approvalDefault: clinicConfigSchema.shape.approvalDefault.unwrap().nullable().optional(),
  approvalCeiling: clinicConfigSchema.shape.approvalCeiling.unwrap().nullable().optional(),
  access: clinicConfigSchema.shape.access.unwrap().nullable().optional(),
  supportLogRetentionDays: clinicConfigSchema.shape.supportLogRetentionDays.unwrap().nullable().optional(),
}).strict();
