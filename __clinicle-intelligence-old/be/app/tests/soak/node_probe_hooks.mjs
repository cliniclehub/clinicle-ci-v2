// The probe's one load hook (registered by node_probe.mjs): when the server loads python-app/shadow.ts, its
// createShadow is wrapped so that
// - the shadow's own counts (compared, differed, dropped, failed, skipped per library) are readable as
//   globalThis.__soakShadowCounts, and
// - one call in twenty to the shadow hook records where it came from (the first frames outside the shadow's own
//   files), in globalThis.__soakShadowCallers, so the soak can say which code paths feed each library.
// The hook it installs calls the shadow's own hook with the same arguments and returns what it returns, after the
// library has already computed its answer, so no library's answer or stack depth changes. Nothing else in the file or
// the server is touched, and the file on disk is never written. If the source no longer has the line this looks for,
// it is loaded as it is and the probe records no counts.
const TARGET = /[\\/]be[\\/]ai[\\/]server[\\/]python-app[\\/]shadow\.ts$/;
const DECLARATION = "export function createShadow(";
const WRAPPER = `
export function createShadow(options) {
  const made = __soakCreateShadow(options);
  globalThis.__soakShadowCounts = made.counts;
  const callers = globalThis.__soakShadowCallers = new Map();
  const inner = made.hook;
  const hook = (library, input, output) => {
    if (Math.random() < 0.05) {
      const frames = String(new Error().stack).split("\\n").slice(1).map((line) => line.trim())
        .filter((line) => !/shadow-hook\\.ts|python-app[\\\\/]shadow\\.ts|^Error/.test(line)).slice(0, 3)
        .map((line) => line.replace(/^at /, "").replace(/file:\\/\\/\\S*?[\\\\/]be[\\\\/]ai[\\\\/]/, "").replace(/:\\d+\\)?$/, ""));
      const key = library + " <- " + frames.join(" <- ");
      callers.set(key, (callers.get(key) ?? 0) + 1);
    }
    return inner(library, input, output);
  };
  hook.wants = inner.wants;
  hook.skipped = inner.skipped;
  made.hook = hook;
  return made;
}
`;

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!TARGET.test(new URL(url).pathname) || loaded.source == null) return loaded;
  const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
  if (!source.includes(DECLARATION)) return loaded;
  return { ...loaded, source: source.replace(DECLARATION, "function __soakCreateShadow(") + WRAPPER };
}
