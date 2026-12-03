/** Minimal SSE parsing for fetch() streaming bodies (event:/data: frames). */

export type SseFrame = { event: string; data: unknown }

/**
 * Splits a buffer into complete SSE frames. Returns parsed frames and the
 * unconsumed remainder (an incomplete trailing frame).
 */
export function parseSseBuffer(buffer: string): { frames: SseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n")
  const chunks = normalized.split("\n\n")
  const rest = chunks.pop() ?? ""
  const frames: SseFrame[] = []

  for (const chunk of chunks) {
    let event = "message"
    const dataLines: string[] = []
    for (const line of chunk.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) continue
    const raw = dataLines.join("\n")
    let data: unknown = raw
    try {
      data = JSON.parse(raw)
    } catch {
      // keep the raw string payload
    }
    frames.push({ event, data })
  }
  return { frames, rest }
}

/** Reads a fetch Response body as SSE and invokes onFrame per event. */
export async function readSseStream(
  response: Response,
  onFrame: (frame: SseFrame) => void
): Promise<void> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const { frames, rest } = parseSseBuffer(buffer)
    buffer = rest
    frames.forEach((frame) => onFrame(frame))
  }
  buffer += decoder.decode()
  if (buffer.trim()) {
    parseSseBuffer(`${buffer}\n\n`).frames.forEach((frame) => onFrame(frame))
  }
}
