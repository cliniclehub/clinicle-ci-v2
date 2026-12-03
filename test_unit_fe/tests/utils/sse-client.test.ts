import { describe, expect, it, vi } from "vitest"

import { parseSseBuffer, readSseStream } from "@/lib/utils/sse-client"

describe("sse-client", () => {
  it("parses complete frames and keeps the partial remainder", () => {
    const { frames, rest } = parseSseBuffer(
      'event: tool_call\ndata: {"name":"echo"}\n\nevent: assistant_delta\ndata: {"content":"he'
    )
    expect(frames).toEqual([{ event: "tool_call", data: { name: "echo" } }])
    expect(rest).toBe('event: assistant_delta\ndata: {"content":"he')
  })

  it("normalizes CRLF, defaults the event name, and tolerates non-JSON data", () => {
    const { frames } = parseSseBuffer("data: plain text\r\n\r\nevent: done\r\ndata: {\"ok\":true}\r\n\r\n")
    expect(frames).toEqual([
      { event: "message", data: "plain text" },
      { event: "done", data: { ok: true } },
    ])
  })

  it("streams frames across chunk boundaries", async () => {
    const encoder = new TextEncoder()
    const chunks = [
      'event: user_message\ndata: {"id":1}\n',
      '\nevent: assistant_delta\nda',
      'ta: {"content":"hi"}\n\nevent: done\ndata: {"ok":true}\n\n',
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)))
        controller.close()
      },
    })
    const onFrame = vi.fn()
    await readSseStream(new Response(body), onFrame)
    expect(onFrame.mock.calls.map(([frame]) => frame.event)).toEqual([
      "user_message",
      "assistant_delta",
      "done",
    ])
    expect(onFrame.mock.calls[1][0].data).toEqual({ content: "hi" })
  })

  it("flushes a final frame that lacks a trailing blank line", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: done\ndata: {"ok":true}'))
        controller.close()
      },
    })
    const onFrame = vi.fn()
    await readSseStream(new Response(body), onFrame)
    expect(onFrame).toHaveBeenCalledWith({ event: "done", data: { ok: true } })
  })
})
