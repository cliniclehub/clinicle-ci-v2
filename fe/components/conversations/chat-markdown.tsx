"use client"

import { Fragment, type ReactNode } from "react"

/** Minimal safe markdown for chat: escape HTML, render common inline/block patterns. */
export function ChatMarkdown({ text }: { text: string }) {
  if (!text) return null
  const blocks = splitBlocks(text)
  return (
    <div className="chat-markdown space-y-2 text-sm leading-relaxed">
      {blocks.map((block, index) => (
        <Fragment key={index}>{renderBlock(block)}</Fragment>
      ))}
    </div>
  )
}

type Block =
  | { type: "code"; lang: string; body: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "p"; body: string }
  | { type: "h"; level: 1 | 2 | 3; body: string }
  | { type: "quote"; body: string }

function splitBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n")
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ""
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim()
      const body: string[] = []
      i += 1
      while (i < lines.length && !(lines[i] ?? "").startsWith("```")) {
        body.push(lines[i] ?? "")
        i += 1
      }
      blocks.push({ type: "code", lang, body: body.join("\n") })
      i += 1
      continue
    }
    if (/^#{1,3}\s+/.test(line)) {
      const level = (line.match(/^#+/)?.[0].length ?? 1) as 1 | 2 | 3
      blocks.push({ type: "h", level: Math.min(level, 3) as 1 | 2 | 3, body: line.replace(/^#{1,3}\s+/, "") })
      i += 1
      continue
    }
    if (line.startsWith("> ")) {
      const body: string[] = []
      while (i < lines.length && (lines[i] ?? "").startsWith("> ")) {
        body.push((lines[i] ?? "").slice(2))
        i += 1
      }
      blocks.push({ type: "quote", body: body.join("\n") })
      continue
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""))
        i += 1
      }
      blocks.push({ type: "ul", items })
      continue
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""))
        i += 1
      }
      blocks.push({ type: "ol", items })
      continue
    }
    if (!line.trim()) {
      i += 1
      continue
    }
    const body: string[] = []
    while (i < lines.length && (lines[i] ?? "").trim() && !isBlockStart(lines[i] ?? "")) {
      body.push(lines[i] ?? "")
      i += 1
    }
    blocks.push({ type: "p", body: body.join("\n") })
  }
  return blocks
}

function isBlockStart(line: string): boolean {
  return (
    line.startsWith("```") ||
    /^#{1,3}\s+/.test(line) ||
    line.startsWith("> ") ||
    /^\s*[-*]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line)
  )
}

function renderBlock(block: Block): ReactNode {
  switch (block.type) {
    case "code":
      return (
        <pre className="overflow-x-auto rounded-md bg-muted/70 p-2 text-xs font-mono">
          <code>{block.body}</code>
        </pre>
      )
    case "ul":
      return (
        <ul className="list-disc space-y-1 pl-5">
          {block.items.map((item, i) => (
            <li key={i}>{renderInline(item)}</li>
          ))}
        </ul>
      )
    case "ol":
      return (
        <ol className="list-decimal space-y-1 pl-5">
          {block.items.map((item, i) => (
            <li key={i}>{renderInline(item)}</li>
          ))}
        </ol>
      )
    case "h": {
      const className =
        block.level === 1 ? "text-base font-semibold" : block.level === 2 ? "text-sm font-semibold" : "text-sm font-medium"
      return <div className={className}>{renderInline(block.body)}</div>
    }
    case "quote":
      return (
        <blockquote className="border-l-2 border-muted-foreground/40 pl-3 text-muted-foreground">
          {renderInline(block.body)}
        </blockquote>
      )
    default:
      return <p className="whitespace-pre-wrap">{renderInline(block.body)}</p>
  }
}

const INLINE_RE =
  /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_|\[[^\]]+\]\([^)]+\))/g

function renderInline(text: string): ReactNode {
  const parts = text.split(INLINE_RE)
  return parts.map((part, index) => {
    if (!part) return null
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">
          {part.slice(1, -1)}
        </code>
      )
    }
    if ((part.startsWith("**") && part.endsWith("**")) || (part.startsWith("__") && part.endsWith("__"))) {
      return <strong key={index}>{part.slice(2, -2)}</strong>
    }
    if ((part.startsWith("*") && part.endsWith("*")) || (part.startsWith("_") && part.endsWith("_"))) {
      return <em key={index}>{part.slice(1, -1)}</em>
    }
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
    if (link) {
      const href = sanitizeHref(link[2] ?? "")
      if (!href) return <span key={index}>{link[1]}</span>
      return (
        <a
          key={index}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2"
        >
          {link[1]}
        </a>
      )
    }
    return <Fragment key={index}>{part}</Fragment>
  })
}

function sanitizeHref(href: string): string | null {
  const trimmed = href.trim()
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("mailto:")) return trimmed
  return null
}
