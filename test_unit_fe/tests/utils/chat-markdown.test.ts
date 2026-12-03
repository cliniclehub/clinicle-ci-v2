import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"

import { ChatMarkdown } from "@/components/conversations/chat-markdown"

describe("ChatMarkdown", () => {
  it("renders bold, code, and lists without raw HTML", () => {
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "**Hello** `world`\n\n- one\n- two\n\n<script>x</script>",
      })
    )
    expect(html).toContain("<strong>Hello</strong>")
    expect(html).toContain("<code")
    expect(html).toContain("<li>")
    expect(html).toContain("&lt;script&gt;")
  })

  it("only allows http(s) and mailto links", () => {
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "[safe](https://example.com) [bad](javascript:alert(1))",
      })
    )
    expect(html).toContain('href="https://example.com"')
    expect(html).not.toContain("javascript:")
  })
})
