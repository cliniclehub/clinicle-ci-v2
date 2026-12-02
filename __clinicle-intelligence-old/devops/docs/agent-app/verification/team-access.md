# Chief authority over additional departments

Every bot reaches every other bot, in any department, with nothing to set up:
departments are folders, not walls. What a department decides is authority. A
Chief's own department is always its own; in its profile, open **Permissions →
Also in charge of**, select named departments and choose **Save departments**
to put it in charge of them too: it supervises their bots, gets their incidents,
retries their threads and proposes setup changes there.
Selection alone changes nothing before Save. Specialists do not inherit their
Chief's authority or permissions. Persisted empty departments are selectable
too, as is General. A new grant must name an existing department exactly.
Renaming or deleting an empty department revokes its old grants; recreating
its name never restores them. A no-op rename preserves them. A Chief in charge
of every department (General and every other one selected) gets each new
department added to its list as it is made; one in charge of only some does
not, and a department unselected later stays unselected while no bot joins it.
When a bot is made in, or moved to, a department that has no Chief of its own
and that no Chief is in charge of (from the Team Map, the sidebar or the bot's
settings), the main Chief (the one in General, or else the only Chief) is put
in charge of it, says so in its own chat, and the change is recorded in the
admin activity log; unselect it in the Chief's settings to undo it. A Chief
someone owns on a Team Cloud never gets one either way. On the Team Map,
General's **Move bots to General** dialog also offers **New Bot**.

Run these checks against disposable fixtures only:

```sh
pnpm exec vitest run be/ai/server/peer-roster.test.ts be/ai/server/peer-roster-owners.test.ts be/ai/server/chief-of-staff.test.ts be/ai/server/runtime-coordinator.test.ts be/ai/server/bot-overview.test.ts be/ai/server/store.test.ts fe/desktop/src/components/bot-settings/PermissionsSection.test.ts fe/desktop/src/components/TeamDialog.dom.test.ts --maxWorkers=2
pnpm exec vitest run be/ai/server/room-coordination.e2e.test.ts be/ai/server/direct-coordination.e2e.test.ts be/ai/server/cloud-team-open-reach.e2e.test.ts --maxWorkers=2
OMB_UI_E2E=1 pnpm exec vitest run devops/scripts/agent-app/testing/team-access-ui.e2e.test.ts --maxWorkers=1
```

The real settings UI check creates Clive in Office and three separate
departments. It selects Engineering, Research and a persisted empty
department, proves nothing changed before Save, then checks the saved grants
and revokes Engineering. Renaming the empty department updates the open
selector and revokes its old grant; a recreated name appears unselected. The
screenshot and before/after JSON are retained beside the fixture's server log
(`.team-access.png` and `.team-access.json`). The launcher removes only its own
disposable data.

The server checks prove a bot asking a bot in another department directly on a
desktop and on a Team Cloud (from a member's private chat, with the answer
coming back there and the work staying private to that member), a room mixing
departments, no specialist authority
inheritance, demotion revoking a Chief's grants, and a Team Cloud Chief keeping
authority over exactly its person's bots. An active bot cannot give itself new
department authority through an unpaired loopback request, even with a forged
Origin header; a paired owner or packaged desktop is required.

These fixtures use scripted providers, not live model judgment. Nested
coordination is covered in `be/ai/server/direct-coordination.e2e.test.ts`; a grant
does not lift the job runtime's depth limit (docs/runtime-contract.md §6).
