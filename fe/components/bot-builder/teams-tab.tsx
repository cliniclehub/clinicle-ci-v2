"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import { Badge } from "@/components/ui/badge"
import { listBuilderBots, listBuilderTeams } from "@/lib/actions/bot-builder/bot-builder-actions"
import { EmptyRow, LoadingRow, TabHeader, type BotSummary } from "./builder-shared"

type Team = { id: string; name: string; description?: string | null; memberCount: number; bots: string[] }

export function TeamsTab() {
  const teams = useMountOnceList<Team>(() => listBuilderTeams<Team>(), "teams")
  const bots = useMountOnceList<BotSummary>(() => listBuilderBots<BotSummary>(), "bots")
  const botName = (id: string) => bots.rows.find((b) => b.id === id)?.name ?? "Unknown bot"

  return (
    <div className="space-y-4">
      <TabHeader
        title="Teams"
        description="Teams and the bots they can use. Membership is managed in Teams; bot access is granted from the bot's sharing settings."
      />
      {teams.loading ? (
        <LoadingRow />
      ) : teams.rows.length === 0 ? (
        <EmptyRow>No teams yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="builder-teams">
          {teams.rows.map((team) => (
            <li key={team.id} className="space-y-2 p-4">
              <div className="flex items-center gap-2">
                <span className="font-medium">{team.name}</span>
                <Badge variant="outline">{team.memberCount} member(s)</Badge>
              </div>
              {team.description ? <p className="text-sm text-muted-foreground">{team.description}</p> : null}
              <div className="flex flex-wrap gap-1">
                {team.bots.length === 0 ? (
                  <span className="text-xs text-muted-foreground">No bots assigned</span>
                ) : (
                  team.bots.map((id) => (
                    <Badge key={id} variant="secondary">
                      {botName(id)}
                    </Badge>
                  ))
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
