"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { FormFooter } from "@/components/ui/form-footer"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  listTeamMembers,
  listTeams,
  updateTeam,
} from "@/lib/actions/intelligence-teams/intelligence-teams-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2, UserPlus, Users } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("TeamsPage")

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type TeamRow = {
  id: string
  name: string
  description?: string | null
  memberCount?: number
}

type MemberRow = {
  id: number
  teamId: string
  userId: string
  roleLabel: string
  createdAt: string
}

export function TeamsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<TeamRow>(
    () => listTeams<TeamRow>(),
    "teams"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")

  const [membersFor, setMembersFor] = useState<TeamRow | null>(null)
  const [members, setMembers] = useState<MemberRow[]>([])
  const [membersLoading, setMembersLoading] = useState(false)
  const [userId, setUserId] = useState("")
  const [roleLabel, setRoleLabel] = useState("member")
  const [addingMember, setAddingMember] = useState(false)

  function openCreate() {
    setEditingId(null)
    setName("")
    setDescription("")
    setOpen(true)
  }

  function openEdit(row: TeamRow) {
    setEditingId(row.id)
    setName(row.name)
    setDescription(row.description ?? "")
    setOpen(true)
  }

  const isValid = Boolean(name.trim())

  async function onSave() {
    if (!isValid) {
      toast.error("Name is required")
      return
    }
    setSaving(true)
    try {
      // PATCH ignores null, so send "" on edit to allow clearing the field.
      const payload = {
        name: name.trim(),
        description: editingId ? description.trim() : description.trim() || null,
      }
      const response = editingId
        ? await updateTeam(editingId, payload)
        : await createTeam(payload)
      if (handleApiErrorResponse(response, "Failed to save team")) return
      toast.success(editingId ? "Team updated" : "Team created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteTeam(id)
      if (handleApiErrorResponse(response, "Failed to delete team")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  async function loadMembers(team: TeamRow) {
    setMembersLoading(true)
    try {
      const response = await listTeamMembers<MemberRow>(team.id)
      if (handleApiErrorResponse(response, "Failed to load members")) return
      if (response.status === "success") setMembers(response.data || [])
    } catch (error) {
      logger.forMethod("loadMembers").error("Members failed", error as Error)
      toast.error("Failed to load members")
    } finally {
      setMembersLoading(false)
    }
  }

  async function onShowMembers(team: TeamRow) {
    setMembersFor(team)
    setMembers([])
    setUserId("")
    setRoleLabel("member")
    await loadMembers(team)
  }

  const memberValid = UUID_PATTERN.test(userId.trim()) && Boolean(roleLabel.trim())

  async function onAddMember() {
    if (!membersFor) return
    if (!memberValid) {
      toast.error("A valid user ID (UUID) and role label are required")
      return
    }
    setAddingMember(true)
    try {
      const response = await addTeamMember(membersFor.id, {
        userId: userId.trim(),
        roleLabel: roleLabel.trim(),
      })
      if (handleApiErrorResponse(response, "Failed to add member")) return
      toast.success("Member added")
      setUserId("")
      await loadMembers(membersFor)
      await refresh()
    } catch (error) {
      logger.forMethod("onAddMember").error("Add member failed", error as Error)
      toast.error("Failed to add member")
    } finally {
      setAddingMember(false)
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Teams</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Intelligence teams and membership records.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New team
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No teams yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <Badge variant="secondary">Members: {row.memberCount ?? 0}</Badge>
                </div>
                {row.description ? (
                  <div className="text-sm text-muted-foreground line-clamp-2">
                    {row.description}
                  </div>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Members of ${row.name}`}
                  onClick={() => void onShowMembers(row)}
                >
                  <Users className="h-4 w-4" />
                </Button>
                {canWrite ? (
                  <>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Edit ${row.name}`}
                      onClick={() => openEdit(row)}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${row.name}`}
                      onClick={() => void onDelete(row.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit team" : "New team"}</DialogTitle>
            <DialogDescription>Add members after the team is created.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="team-name">Name</Label>
              <Input
                id="team-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="team-description">Description</Label>
              <Textarea
                id="team-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel={editingId ? "Save" : "Create"}
              isSaving={saving}
              isDirty={isValid}
              isValid={isValid}
            />
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={membersFor !== null} onOpenChange={(next) => !next && setMembersFor(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Members{membersFor ? ` — ${membersFor.name}` : ""}</DialogTitle>
            <DialogDescription>Users assigned to this intelligence team.</DialogDescription>
          </DialogHeader>
          {membersLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading…
            </div>
          ) : members.length === 0 ? (
            <p className="text-sm text-muted-foreground">No members yet.</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {members.map((member) => (
                <li key={member.id} className="flex items-center justify-between gap-2 p-3">
                  <span className="font-mono text-xs break-all">{member.userId}</span>
                  <Badge variant="secondary">{member.roleLabel}</Badge>
                </li>
              ))}
            </ul>
          )}
          {canWrite ? (
            <div className="space-y-3 border-t pt-4">
              <div className="space-y-2">
                <Label htmlFor="member-user-id">User ID</Label>
                <Input
                  id="member-user-id"
                  value={userId}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  onChange={(event) => setUserId(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="member-role">Role label</Label>
                <Input
                  id="member-role"
                  value={roleLabel}
                  maxLength={64}
                  onChange={(event) => setRoleLabel(event.target.value)}
                />
              </div>
              <Button
                onClick={() => void onAddMember()}
                disabled={addingMember || !memberValid}
              >
                {addingMember ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <UserPlus className="mr-2 h-4 w-4" />
                )}
                Add member
              </Button>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}
