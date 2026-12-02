// What a Vault entry the agent platform keeps is for: a SQL connection (its id and where and as whom it signs in) or a
// task tool (its id and its webhook's URL). While the Python app writes agent-platform.db, this server reads an entry
// only for the row it was kept for (host/platform-ledger.ts), so whoever writes the store can neither point a row at
// another entry nor send an entry to another server. While this server writes the store, the owner is not looked at.

export type SecretOwner =
  | { kind: "sql"; owner: string; host: string; port: number; database: string; username: string; encrypt: boolean; trustServerCertificate: boolean }
  | { kind: "tool"; owner: string; url: string | null };

export function sqlSecretOwner(connection: {
  id: string; host: string; port: number; database: string; username: string; encrypt: boolean; trustServerCertificate: boolean;
}): SecretOwner {
  return {
    kind: "sql", owner: connection.id, host: connection.host, port: connection.port, database: connection.database, username: connection.username,
    encrypt: connection.encrypt, trustServerCertificate: connection.trustServerCertificate,
  };
}

export function toolSecretOwner(tool: { id: string; url?: string | null | undefined }): SecretOwner {
  return { kind: "tool", owner: tool.id, url: tool.url ?? null };
}

/** Every field the same, read in a fixed order (an owner read back from a file may hold its keys in any order). */
export function sameSecretOwner(a: SecretOwner | null | undefined, b: SecretOwner | null | undefined): boolean {
  if (!a || !b || a.kind !== b.kind || a.owner !== b.owner) return false;
  if (a.kind === "tool" || b.kind === "tool") return a.kind === "tool" && b.kind === "tool" && a.url === b.url;
  return a.host === b.host && a.port === b.port && a.database === b.database && a.username === b.username && a.encrypt === b.encrypt &&
    a.trustServerCertificate === b.trustServerCertificate;
}
