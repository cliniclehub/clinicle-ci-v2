import { getAccessToken } from "@/lib/utils/auth-server-helper"
import { createServerLogger } from "@/lib/utils/logger-server"
import { NextRequest, NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const logger = createServerLogger("ComputerArtifactDownload")

function backendBase(): string {
  const raw = process.env.NEXT_PUBLIC_BACKEND_API_URL || "http://localhost:8000"
  return raw.includes("/api/v1") ? raw : `${raw}/api/v1`
}

function contentDispositionAttachment(filename: string): string {
  const safe = filename.replace(/["\r\n]/g, "_")
  const encoded = encodeURIComponent(filename)
  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`
}

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ sessionId: string; artifactId: string }> }
) {
  const { sessionId, artifactId } = await context.params
  if (!sessionId || !artifactId) {
    return NextResponse.json({ message: "sessionId and artifactId are required" }, { status: 400 })
  }

  try {
    const token = await getAccessToken()
    if (!token) {
      return NextResponse.json({ message: "Sign in required to download artifacts." }, { status: 401 })
    }

    const url = `${backendBase()}/computer/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/content`
    const upstream = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    })

    if (!upstream.ok) {
      const message =
        upstream.status === 404
          ? "Artifact not found"
          : upstream.status === 403
            ? "Access denied"
            : "Failed to download artifact"
      return NextResponse.json({ message }, { status: upstream.status })
    }

    const buffer = await upstream.arrayBuffer()
    const contentType = upstream.headers.get("content-type") || "application/octet-stream"
    const disposition = upstream.headers.get("content-disposition")
    const filenameMatch = disposition?.match(/filename="([^"]+)"/)
    const filename = filenameMatch?.[1] || `artifact-${artifactId}`

    return new NextResponse(buffer, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": contentDispositionAttachment(filename),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch (error) {
    logger.error("Artifact download failed", error as Error, { sessionId, artifactId })
    return NextResponse.json({ message: "Failed to download artifact" }, { status: 500 })
  }
}
