"use client"

import { AgentSettingsPage } from "@/components/agents/agent-settings-page"
import { use } from "react"

export default function AgentDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params)
  return <AgentSettingsPage agentId={id} />
}
