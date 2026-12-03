import {
  ORG_CONVERSATIONS_WRITE,
} from "@/lib/types/permission-schema"
import { getAccessToken, userHasPermission } from "@/lib/utils/auth-server-helper"
import { getDomain } from "@/lib/utils/domain-name-helper-server"
import { createServerLogger } from "@/lib/utils/logger-server"
import { NextRequest, NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const logger = createServerLogger("ConversationStreamAPI")
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function backendApiBase(): string {
  const base = process.env.NEXT_PUBLIC_BACKEND_API_URL || "http://localhost:8000"
  return (base.includes("/api/v1") ? base : `${base}/api/v1`).replace(/\/$/, "")
}

/**
 * SSE proxy for POST /conversations/{id}/messages/stream.
 * Server actions cannot stream, so the browser calls this route handler, which
 * attaches the httpOnly access token and tenant domain and pipes the event stream.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const token = await getAccessToken()
  if (!token) {
    return NextResponse.json({ message: "Sign in required" }, { status: 401 })
  }
  if (!(await userHasPermission(ORG_CONVERSATIONS_WRITE))) {
    return NextResponse.json({ message: "Forbidden" }, { status: 403 })
  }

  const { id } = await context.params
  if (!UUID_PATTERN.test(id)) {
    return NextResponse.json({ message: "Invalid conversation id" }, { status: 400 })
  }

  let body: { content?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ message: "Invalid JSON body" }, { status: 400 })
  }
  const content = typeof body.content === "string" ? body.content.trim() : ""
  if (!content) {
    return NextResponse.json({ message: "content is required" }, { status: 400 })
  }

  try {
    const backendRes = await fetch(`${backendApiBase()}/conversations/${id}/messages/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${token}`,
        "X-Organization-Domain": (await getDomain()) || "",
      },
      body: JSON.stringify({ content }),
      cache: "no-store",
      signal: request.signal,
    })

    if (!backendRes.ok || !backendRes.body) {
      const text = await backendRes.text()
      return new NextResponse(text, {
        status: backendRes.status,
        headers: { "Content-Type": backendRes.headers.get("Content-Type") || "application/json" },
      })
    }

    return new NextResponse(backendRes.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    })
  } catch (error) {
    logger.error("Conversation stream proxy failed", error as Error, { conversationId: id })
    return NextResponse.json({ message: "Failed to reach the assistant" }, { status: 502 })
  }
}
