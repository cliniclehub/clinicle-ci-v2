export interface Destination {
  kind: "local" | "hosted";
  engine: string;
  origin?: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const SENDS_TO_CONFIGURED_URL = new Set(["openai-compat", "speech-local"]);
const CLOUD_SERVED_MODEL = /(?:^|[:-])cloud$/iu;

function urlOf(config: unknown): string | undefined {
  if (!config || typeof config !== "object") return undefined;
  const { url, baseUrl } = config as { url?: unknown; baseUrl?: unknown };
  return typeof url === "string" ? url : typeof baseUrl === "string" ? baseUrl : undefined;
}

function isLoopback(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && LOOPBACK.has(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function destinationOf(entry: { driver?: unknown; displayName?: unknown; config?: unknown } | undefined, model?: string): Destination {
  const engine = typeof entry?.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim()
    : typeof entry?.driver === "string" ? entry.driver : "unknown engine";
  const url = urlOf(entry?.config);
  let origin: string | undefined;
  try {
    origin = url ? new URL(url).origin : undefined;
  } catch {
    origin = undefined;
  }
  const local = typeof entry?.driver === "string" && SENDS_TO_CONFIGURED_URL.has(entry.driver) && isLoopback(url) && !(model && CLOUD_SERVED_MODEL.test(model));
  return { kind: local ? "local" : "hosted", engine, ...(origin ? { origin } : {}) };
}
