# A department's people and heads

A named Team Map department (a bot's `section`) is a full team: it holds its bots, and on a place where several people
sign in it also holds people. General is not a team: it is where every bot without a department lives, a Team Cloud
member's private bots included, so it has no people, managers or access level of its own. Each department has **members**, one or more **heads** (the code, files and routes still call them `managers`), and an
**access level** for its people. The app calls them departments, because "team" already names the organization a Team
Cloud belongs to ([team-cloud.md](team-cloud.md)).

| Who | What they can do |
|---|---|
| Owner, super admin and admins | Everything, on every department: its members, its heads and its access level |
| A department's head | Add and remove that department's members, and look after the Knowledge Bases of its bots ([data-protection.md](data-protection.md#who-looks-after-a-knowledge-base)). Its heads and access level stay an admin's. On a shared clinic server a head also makes staff accounts for the departments they head and makes and sets up those departments' bots (see below) |
| Anyone else | Nothing here: they are not shown any department's people |

A head is always a member too. A head stays in the department while they head it: to take them out, an admin
first stops them heading it.

## Where it shows

- **Settings → People → Departments.** An admin sees every named department; a head sees only the
  departments they head (People shows for them too, with this section alone). The pickers offer the people this place
  knows. Every change saves at once.
- **The Team Map.** A department's card shows how many people it has and who heads it, for an admin and for the
  department's own heads.
- **Settings → Data → Activity** records each change ("Changed a department's people") with who made it and the
  numbers of members and managers before and after, never the addresses (a shared clinic server records the addresses added and removed).

It shows only where several people sign in: a Team Cloud, or a self-hosted server with a list of people
(Settings → People). This computer's own app and a personal Cloud have no departments' people.

## Access level

`view`, `chat` (the default) or `edit`: what being in the department gives its people on the department's bots, with at
least `chat` for a manager (`teamLevelFor` in `be/ai/server/team-roles.ts`).

It is folded into each bot's own sharing (`be/ai/server/team-access.ts`), the same write the share dialog makes
([Who can use a bot](team-cloud.md#who-can-use-a-bot)), so who sees the bot, which rooms it may join and whose chats it
may recall follow that sharing exactly as they do for someone added by hand:

- **A person joins the department, or a bot moves into it:** each person who has less on the bot gets the department's
  level. Someone who already has as much (by name, or because the bot is shared with everyone) gets nothing more.
- **A person leaves the department, the bot leaves it, or the level changes:** what the department gave is taken back,
  and a level the person had by name before comes back. A level someone changed by hand since stays as they set it.
- **Never:** a bot in General, a person's own default bot, the bot's owner, or an admin (who edits every bot already).
- **Off a Team Cloud** (a self-hosted server with a list of people) a bot has no levels: everyone who sees it chats with
  it. The department's people are added to a bot that only some people see; a bot everyone sees is unchanged.

What each department gave is remembered per bot in `<data dir>/team-access.json` (owner-only), so taking it back is
exact after a restart too. Bots are written only after the change that caused it is saved (a department's rename tells
its people before its bots have moved).

**A bot's Knowledge Base in chat.** Anyone a bot's sharing lets chat with it gets its answers from its own Knowledge
Base in that chat, with the quotes and citations ([data-protection.md](data-protection.md#an-agents-own-knowledge-base-in-chat)).
Opening a cited PDF still needs the right to ask that Knowledge Base: `chat` or `edit` on the bot on a Team Cloud, an
admin (or the department's manager) on a self-hosted server. The Chief of Staff, or any bot, may hand a question to a
bot and get its Knowledge Base answer back only while its own model is allowed Knowledge Base text.

## Who counts as someone this place knows

- **On a Team Cloud:** the members the Admin paired here and who have not left (`team-people.json`).
- **On a self-hosted server:** every address on the sign-in list, and whoever signed in through one of its `@domain`
  entries. An `@domain` entry itself names nobody and cannot be added.

Every address in a change must be one of them, or the change is refused.

## Keeping it true

- **A department is renamed:** its people go with it.
- **A department is deleted:** its people are dropped. A new department never inherits people, even under a name a
  deleted one had.
- **A person leaves:** on a Team Cloud, when the Admin says they left; on a self-hosted server, when the sign-in list no
  longer lets them in. They are taken out of every department, as member and as manager.

## Clinic roles on a shared server

When several people sign in to a self-hosted clinic server (see [Clinic accounts and roles](self-hosting.md#clinic-accounts-and-roles)), departments become walls.

- **Walls.** A person sees the bots of their own departments and General, which is clinic-wide. A person may be in several departments. Admins and the owner see every bot. A bot of a department you are not in is not in your list.
- **Delegation crosses walls.** The Chief of Staff and bots handing work to bots still work across departments. Each person sees the results only in their own conversations: work done for you in another department comes back into your conversation, and you keep seeing it there if you later leave the department.
- **What a head does.** Inside the departments they head: add and remove members, make and set up the department's bots (profile, model, skills, projects), look after its Knowledge Bases, and make staff accounts for it. A head cannot move a bot out of their departments, give a bot Full access or more than the clinic's ceiling, touch a General bot, a Chief of Staff or someone's own bot, or change clinic-wide settings.
- **Setup approval.** Setup requests a bot asks for in a conversation (a new profile, model or skill) are approved by an admin or by the head of that bot's department. Webhook, team-setup and tool-server requests are admin-only. Staff may decline a setup card in their own conversation, never approve it.
- **Edits are one address at a time.** `PATCH /api/teams/<segment>/people` with `{ add?: { members?, managers? }, remove?: { members?, managers? } }` changes one person at a time, so two people editing at once do not overwrite each other. The whole-list `PUT` still exists for Team Cloud; on a clinic server the app uses `PATCH`. A head may add or remove members; adding or removing heads, and the access level, stay with admins.
- **Where a head works.** Settings → People shows a head only the Departments group, with just the departments they head: add or remove members, and "New account…" to make a staff account straight into that department. An admin also sees "Add a head…" and the access level. In the sidebar a head's "New bot" opens a dialog limited to their departments (profile, department and approval level only). In a bot's settings a head sets approval up to Auto, or the clinic's ceiling if lower; never Full access. A head also finds Knowledge Bases in Settings, even in Simple mode.
- **Clinic data stays in its department.** On a clinic server the owner and admins save database connections with a tier in Settings → Databases and give them to bots in Settings → Bot Builder. A bot reaching finance or restricted data is locked to its department and answers only people in it; the owner and admins reach it only by joining the department. Each conversation has its own copy, removed after 7 days (the chat keeps what was said), and a conversation that used it can be shared only inside that department. Heads do not grant connections. Details: [Clinic data connections](self-hosting.md#clinic-data-connections).
- **Activity rows.** Each change is recorded with the addresses added and removed (not only counts) on a clinic server.

## Storage and routes

`<data dir>/team-roles.json` (owner-only, written atomically): `{ version: 1, teams: [{ department, members, managers,
access }] }`, addresses lowercased. A department holds at most 500 people and 50 managers. A department with nobody and
the default access is not kept.

- `GET /api/teams/people` answers `{ admin, teams: [{ department, members, managers, access }], people: [{ email, name? }] }`:
  every department for an admin, only the ones they manage for a manager, 403 for anyone else, and 404 where nobody but
  the owner signs in.
- `PUT /api/teams/<segment>/people` with any of `{ members, managers, access }` (a field left out stays as it is)
  answers `{ team }`. `<segment>` is the department's name through `encodeURIComponent`; General's segment `@general`, which
  no department's name can arrive as because `encodeURIComponent` always escapes `@` (`teamPeoplePath` in
  `be/ai/shared/team-roles.ts`), answers 404 like an unknown department. A manager sending `managers` or `access` gets
  403; an address this place does not know 400.
- Both are client-scoped (`CLIENT_ALLOW` in `be/ai/server/request-auth.ts`), so a manager's own session reaches them;
  the handler (`be/ai/server/routes/team-roles.ts`) is the gate. Each change sends a `team.roles` frame, and the app
  reads its departments again.
