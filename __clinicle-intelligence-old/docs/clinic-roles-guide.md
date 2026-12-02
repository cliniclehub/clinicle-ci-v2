# Clinic roles: a plain guide

This guide shows you how to try the clinic roles with demo accounts, and what each role can do that the one below it cannot. It is for you, not for developers. The technical version is in [Clinic accounts and roles](../devops/docs/agent-app/self-hosting.md#clinic-accounts-and-roles).

These are the roles a clinic starts with. The owner and admins can change them in Settings → Roles (see "Changing what a role or a person may do"). Where a step can also be done on the server's command line, it says so.

## The five roles

- **Platform admin**: Clinicle support. Looks after the installation, never the clinic's content.
- **Owner**: the clinic's one owner. Exactly one.
- **Admin**: runs people, departments, bots and settings.
- **Head of department**: a staff member who runs one department.
- **Staff**: everyone else.

Each role is a starting point: a set of permissions that the clinic can change. The platform admin is the exception. Its limits are fixed.

## 1. Start the demo safely

Use a new, empty folder. Never use your real data folder.

```sh
pnpm omb demo seed --data-dir ~/clinicle-demo
pnpm omb serve --data-dir ~/clinicle-demo --port 8890
```

Then open <http://127.0.0.1:8890> in your browser.

Two rules:

- **Never run the demo on `~/.openmausbot`.** That is the real data folder. The seed command refuses it. It also refuses the folder in `OMB_DATA_DIR` and any folder that is not new and empty.
- **Never use `pnpm dev` for the demo.** It talks to a different server (port 8799), not the demo.

The seed makes the five accounts and one department, Nursing. It does not make any bots. Add a bot or two yourself (see "Make someone a head" and "Connect the clinic database and give it to a bot" below).

To start again, stop the server and delete `~/clinicle-demo`. Then run the seed again.

The server logs a warning every time it starts with demo accounts. That is on purpose.

## 2. Sign in as each role

Open the sign-in page and choose the Password tab. Enter the email and password. These are the demo passwords that the README publishes.

| Role | Email | Password |
|---|---|---|
| Platform admin | `sara@clinicle.example` | `Demo-Support-2026!` |
| Owner | `owner@allure-clinics.example` | `Demo-Owner-2026!` |
| Admin | `admin@allure-clinics.example` | `Demo-Admin-2026!` |
| Head of department (Nursing) | `head@allure-clinics.example` | `Demo-Head-2026!` |
| Staff (Nursing) | `staff@allure-clinics.example` | `Demo-Staff-2026!` |

Demo accounts do not ask for a new password at first sign-in. Real accounts do:

1. When you make an account, you get a temporary password. It is shown once.
2. The person signs in with it.
3. The app shows "Choose a new password". They type the new one twice (at least 12 characters) and they are in.
4. The temporary password stops working after 7 days. If it ran out, reset it and give them the new one.

To try another role, sign out (Settings → Account) and sign in again, or use a private window for each role at the same time.

## 3. What each role sees first

| Role | First screen | Settings pages |
|---|---|---|
| Platform admin | One page, "Clinicle support", with tabs: Overview (version, counts, the owner and admins, the activity log), Health, Bots, Engines, People, Traces and Updates. No chat. | None. |
| Owner | The app, with every bot. | All of them, including Data, Import & export and Vault. People shows "Clinic rules" and "Accounts". |
| Admin | The app, with every bot. | The same, but no Import & export, and no "Clinic rules" in People. |
| Head of department | The app, with the bots of their departments and the clinic-wide (General) bots. | Overview, Phone & devices, People (their departments only), Knowledge Bases, Account, This app, Appearance. |
| Staff | The app, with the bots of their departments and the General bots. | Overview, Phone & devices, Account, This app, Appearance. |

If the clinic has no owner yet, owner-level pages show a notice at the top of People. Set an owner first (see "Transfer ownership").

## 4. What differs, one step at a time

The sign-in lists no longer decide who may do what. Accounts and roles do.

### Platform admin vs owner

| | Platform admin | Owner |
|---|---|---|
| Sees health, version, counts and the activity log | Yes, on its own page | The activity log, in Settings → Data → Activity |
| Sees what support did here | No: support cannot read or change the log | Yes, in Settings → Data → Support log |
| Opens conversations, files or Knowledge Bases | Never | Not other people's |
| Uses bots, chats and settings | No | Yes |
| Makes accounts | No | Yes |
| Resets passwords | The owner's and admins' | Staff and admins (not their own: they change that in Settings → Account) |
| Hands ownership to an admin | No | Yes |
| Assigns a new owner | Yes, from the active admins | No |
| Is made | Only on the server's command line | With `openmausbot people owner`, or by a handover |

Every time the platform admin resets a password or names an owner, it must write why. The owner and every admin then see a card at the top of the app, "Clinicle support made changes", with what was done, by whom, when and the reason. Each of them clears it with "Got it"; "Open activity" shows the full log.

### Support log

Every sign-in by Clinicle support, every page it opens and every change it makes is written to the support log before it happens. The only exceptions are the app's routine background checks (that support is still signed in, the server's health, its edition and its branding), which show nothing of the clinic. If the log cannot be written, support is stopped and nothing is done. Only the owner reads it, in Settings → Data → Support log (an admin can too while the clinic has no owner). Each row shows when, who, what, on which bot or person, the result and, for a password reset or a new owner, the reason. Rows are grouped by sign-in. Support cannot change or delete the log, and no one else can either.

The log keeps names of what was touched and which fields a change named, never what was typed, the query, the answer, an address or a device. It keeps rows for 365 days. The owner can choose 30 to 3,650 days on the same page. A support account added, removed or reset on the server's command line appears there too.

Plain words: the platform admin keeps the lights on and can help when the owner is locked out. It cannot read anything. The app enforces this. Someone with a shell on the server can still read the data files.

### Owner vs admin

| | Owner | Admin |
|---|---|---|
| Makes admin accounts, makes staff into admins and back | Yes | No |
| Disables or enables an admin | Yes | No |
| Resets an admin's password | Yes | No |
| Hands ownership over | Yes | No |
| Sets "Clinic rules" (approval default and highest approval) | Yes | No |
| Backups and data export (Settings → Import & export) | Yes | No |
| Makes staff accounts, disables staff, resets staff passwords | Yes | Yes |
| Runs departments, bots and settings | Yes | Yes |
| Adds database connections (Settings → Databases), gives them to bots (Settings → Bot Builder) | Yes | Yes |
| Sees the Conversations list (who started what, no text) | Yes | Yes |
| Reads other people's conversations | No | No |

If no owner is set, an admin acts as the owner for most of this, and the app warns them. Set an owner first.

### Admin vs head of department

| | Admin | Head of department |
|---|---|---|
| Which departments | All | Only the ones they head |
| Makes staff accounts | Yes, any | Yes, only into departments they head ("New account…" in their department) |
| Disables staff or resets their passwords | Yes | No |
| Adds or removes department members | Yes | Yes, in their departments |
| Adds or removes heads, sets the department's access level | Yes | No |
| Makes and sets up bots ("New bot") | Any bot | Bots of their departments only. Cannot move one out. |
| Approval for a bot's conversations | Up to the clinic's highest approval | Up to Auto, or the highest approval if lower. Never Full access. |
| Looks after Knowledge Bases | Yes | Yes, in their departments |
| Approves a bot's request for a new profile, model or skill | Yes, any | Only for a bot of their department |
| Settings → Data (Conversations, Activity) and Settings → Databases | Yes | No |
| Gives database data to a bot (Bot Builder) | Yes | No |
| Sees every bot | Yes | Their departments and General |

### Head of department vs staff

| | Head of department | Staff |
|---|---|---|
| Makes staff accounts for their department | Yes | No |
| Adds or removes department members | Yes | No |
| Makes and sets up department bots | Yes | No |
| Raises how much freedom a conversation has | Up to Auto (or the highest approval), on their department's bots | Never. They can lower it. |
| Approves a bot's request for a new profile, model or skill | Yes, for their department's bots | No. They can decline one in their own conversation. |
| Sees bots | Their departments and General | Their departments and General |
| Chats, shares conversations, uses their own memory | Yes | Yes |

## Things that are the same for every role

- Each conversation is private to the person who started it. Nobody else can read it, not the owner, not an admin, not the platform admin.
- The starter can share a conversation with named colleagues (up to 20). They can read it, write in it and answer its approval cards. The starter can remove them.
- The owner and admins can see that a conversation exists, which bot, who started it and when (Settings → Data → Conversations). They cannot see its title or text.
- Memory is per person. Team-shared memory is off on a clinic server.
- Workflow goals and approval requests belong to the person who started them. The owner and admins see their own, and only counts and statuses for everyone else's.
- New conversations start at Ask, and nothing runs above Auto unless the owner raises the highest approval.
- Every sign-in, account change, password reset, handover, export and delete is written to the activity log, by person.

### Clinic data, in plain words

- Finance and restricted data are only for people in the bot's department.
- The owner and admins reach it only by joining that department. Being the owner or an admin is not enough.
- Each conversation has its own copy of the data.
- Database data copied into a conversation's Data is removed after 7 days, and a copy holds at most 200,000 rows. The chat keeps what was said.
- Finance and restricted mapping sets need a second admin to approve them when the clinic has two or more admins.
- The SQL Agent panel follows the same rule: someone outside the bot's department who asks for finance or restricted data is told so, and gets nothing.
- A conversation that used restricted or finance data cannot be shared outside that department.
- We recommend three read-only database accounts: general, finance and restricted.

## 5. Changing what a role or a person may do

The five roles above are where a clinic starts. A role is a template: a list of permissions. Everything in this part is in Settings → Roles and in People → the person → Permissions. You need the "Roles and permissions" permission for it. Admins have it, and the owner always does.

- **Roles.** Settings → Roles lists the roles that run the app (Owner, Admin, Head of department, Staff) and the clinic roles you add. Open one to see its permissions in a table: one row for each area, one box for each action (View, Create, Edit, Delete, Export, Print, Approve, Use). Changing a role changes it for everyone who has it. A banner says how many people that is. Personal changes stay as they are.
- **Add a clinic role.** In Settings → Roles choose "New role", or "Duplicate" on an existing one. Give it a name, such as Reception or Nurse. Tick what it allows. Add its people in the People tab. A person can have several roles and gets everything they allow, together. A clinic role only adds permissions; it cannot take any away.
- **Owner.** The owner has every permission. That role cannot be changed.
- **Give or remove one permission for one person.** Go to Settings → People, open the person and choose "Permissions". Each box is in one of five states: "From their roles", "Given to NAME only", "Removed for NAME only", "Not allowed" and "Owner only". Choose a box to give it to this person only, to remove it for this person only, or to go back to their roles. Nothing is saved until you save. "Back to their roles" removes all of a person's personal changes.
- **Bulk edit.** In Settings → People → Accounts, tick several people and choose "Change permissions…". You can add or remove a role, give or remove a permission, or send a permission back to their roles. A preview shows who changes, who is already so, and who cannot be changed. If one person cannot be changed, nobody is changed.
- **Everything is in Activity.** Every change to a role, a role's people or a person's permissions is written to Settings → Data → Activity, under People. A role's History tab lists its changes, and "See in Activity" opens the log.
- **Your own permissions.** Every signed-in person can see theirs in Settings → Account, under "What you can do". They cannot change them.

### Admins only for now

A few permissions show "Admins only for now". Only admins and the owner can have them. A person who is not an admin cannot be given one, by a role or by a personal change, and the app refuses it. The reason: they can hand over someone's account or run code on the server. The list:

- People: Edit (it includes resetting a password, which hands over the account).
- Bot tools, computer and connections.
- AI engines and voice. New bot defaults and library. Desktops, browser and phones. Connections and vault. Server. Data and storage.
- Bot Builder.
- Data sources and API tools.
- Access Map.
- Devices and sign-in: Create and Delete (pairing codes and signing devices out). Viewing is not limited.

You can still take one of these away from one admin or from the Admin role. Only the owner can do that.

### What the platform admin can and cannot do

The platform admin is not one of the clinic's people. It has a fixed role, "Clinicle support", shown in Settings → Roles under Owner. Nobody can change it, copy it, give it people or grant it anything, and it has no People tab. Each Clinicle person has their own account, made on the server's command line with `--name`.

It can:

- see the version, health, counts and the activity log, and update the server;
- see the bots (names, departments, engines), the engines, and the clinic's people with their departments and roles;
- change which engine a bot uses, within the clinic's AI policy;
- read the roles and one person's effective access, and the Access Map, without changing any of them;
- read traces: timings, tools, and an error class such as "timeout" or "rate limited". It never sees the text of a question, an answer, a tool's input or an error;
- open the Health tab: whether each service answers (the app, the Python app, Knowledge search, documents, the code sandbox, speech, the AI engines, embeddings and server monitoring), the AI model's queue and speed where the engine reports them, today's turns and failed turns by type and, where server monitoring is set up, the server's processor, memory, fullest disk and graphics cards and the alerts firing (by their fixed names only). It is read when opened and on Refresh only, and shows no message, answer or error text;
- name a new owner from the active admins, and reset the owner's or an admin's password, each with a written reason;
- change its own password and sign out.

Everything it does is in the support log (see above). Every other request from a platform session is refused. It cannot use bots, open settings or read conversations, files, Knowledge Base contents or patient data.

### Who may change a shared routine

A routine belongs to the person who made it. These people may change or delete it:

- the person who made it;
- the head of the bot's department, for a bot in a department they head;
- anyone who may edit that bot;
- an admin.

Anyone who can see the bot can see its routines.

### Clinic roles from the management system

A clinic role is a name, such as Reception or Finance, that can hold data. A role can open a Knowledge Base or a clinic data set (a mapping set) for everyone who holds it. The open data is in addition to what the item's own audience allows. The role cannot remove anything.

You can add these roles by hand, or import them from a role mapping file. The file lists the management system's roles, the data areas their screens imply, and the Knowledge Bases, data sets and API tools each area opens. A first draft is made outside the app and is reviewed before it is imported.

1. Sign in as an admin or the owner. Go to Settings → Roles and choose "Import roles".
2. Pick the .json file. It is read in your browser.
3. Review the table of roles and areas. Each cell is Approve, Reject or Proposed. For each area, choose what it opens.
4. Choose "Check". It shows how many roles are new, how many are updated, how many grants are added, and the words for each refusal. Nothing is saved yet.
5. Choose "Import". "Download this mapping" saves the file again with the decisions you made.

What the import does:

- **Only approved areas count.** A Proposed or Rejected cell adds nothing. A draft imported as it is adds no grant.
- **Roles are matched by name**, ignoring case and extra spaces. A new name makes a new role. A name that exists is only added to: it is never renamed, its description is kept and nothing is removed. Importing again is safe.
- **The names Owner, Admin, Head and Staff are refused**, because the app already has those roles.
- **All or nothing.** If one role is refused, nothing is saved. The refusals are the same ones as when you edit by hand: you cannot give more than you hold, and so on.
- **Finance and restricted data open to a role only by the owner.** An admin's import that binds such a data set is refused as a whole. The owner runs it, or binds those sets afterwards.
- **Medical records wait for the PHI review.** An area marked as patient data, or named in `clinic.access.heldAreas` (it starts as `medical-records`, and only the owner changes it), cannot be approved or hold items. The import is refused with "waits for the PHI review". Editing the file's flag does not get round it.
- **A file over 1,000,000 bytes is refused.**
- **Aliases (file version 2).** A staff-list role name with no sheet of its own can stand for several of the file's roles, for example `"aliases": {"Store Manager": ["Store Manager Inventory", "Store Manager Pharmacy"]}` with `"version": 2`. An alias may name only roles defined in the same file, each once; it may not be named like one of the file's roles, an app role or another alias, so aliases do not nest. At most 50, each for 1 to 20 roles. A file that breaks a rule is refused with the alias it is about. A version-1 file cannot have aliases and imports as it always has.
- **The import saves the aliases** with the roles, all or nothing, and they replace the saved ones (`"aliases": {}` clears them). A file without `aliases` leaves the saved ones as they are. An alias named like a clinic role the file does not hold is refused like that role. "Check" shows how many aliases the file has and whether they replace the saved ones.
- The import is written in Settings → Data → Activity as one `role.import` row, with a `role.create` or `role.update` row for each role. It holds no data values and no names of people. A file with aliases adds their count to the `role.import` row.

Who holds a role is set separately, in the People tab of the role or on the person. The role mapping file does not add people. The staff-list check (below) matches role names against these roles, so import them first.

Not built yet: boxes for a Knowledge Base or data set on a clinic role's page in Settings → Roles. Grants come from the import for now.

### APIs checked by role

An API tool is a task tool, a custom MCP server or one tool of one. When it is registered, only people who hold "Use" on it through a role, or on their own, can use it. A person who does not hold it does not get the server in their chat at all.

- A registered tool nobody holds works for admins and the owner only.
- **New connections are checked from the first day.** On a clinic, a custom MCP server you add or a task tool you create is registered at once, and only admins and the owner can use it until you give it to a role. Existing ones are not changed. The owner can turn this off with `clinic.access.checkNewApiTools`.
- A tool that is registered but gone stays registered and stays blocked.
- **A group chat (a room), a routine and a webhook never get a registered tool**, even when a role or a person holds it: their turns answer for nobody in particular, and a room's answer is seen by everyone in it. Because new connections are registered at once (above), a custom MCP server or task tool added on a clinic is out of reach of routines and webhooks from the day it is added. For a routine that needs one, unregister it (`DELETE /api/access/api-tools/ID`), which opens it to everyone again.
- People can register at most `clinic.access.apiToolsMax` tools (100; 1 to 200). The server's own registration of a new connection is not held back by this limit, so the list can grow past it; while it is over, an admin cannot register another until some are removed.
- Only an admin adds or removes a registered tool (`PUT` and `DELETE /api/access/api-tools/ID`). Anyone who can see access settings lists them (`GET /api/access/api-tools`). Each add or remove is in Activity as `api-tool.register` or `api-tool.unregister`.
- A role mapping file can bind an API tool to an area, so the import gives it to the role.

Not built yet: a screen for the list in Settings → Roles. Use the routes above.

What this cannot cover: a bot with a shell, computer or browser tool can reach any web API whose password it is given. Keep the clinic API's password only in the Vault, in a task tool or in a custom MCP server's settings. Do not put it in a skill, a bot folder or a shell. Those tools stay admins only.

### Rows by department or role

A clinic data set can show each person only some rows of a view. Today it can filter by the installation (workspace) or by the person's own email. It can now also filter by the person's departments or by their clinic roles.

1. Open Bot Builder, the mapping set, and its form. Pick an object and, in "Rows each person may see", pick the column.
2. Choose the source: "Their departments" or "Their clinic roles".
3. For each department or role, type the values it may see, separated by commas. At most 50 different values in all, and 200 departments or roles.
4. Tick "Sees every row" for any department or role that is not fenced.

How it works:

- A person sees the rows whose column matches any value of any of their departments or roles.
- **The owner sees every row.** While there is no owner, admins do. Admins are not exempt otherwise: give them a department or role, or tick "Sees every row".
- A person none of whose departments or roles has values is refused, in words that give no values and no other department's name. An admin changes it in the mapping set.
- A group chat's answer is seen by everyone in it, so a view filtered this way is refused there.
- The profile of such a view keeps its structure only. Its values are never kept for the name search, so one department's values do not reach another's questions.

**Conversations that hold role data.** When a conversation loads role-granted data, uses a view filtered by department or role, or calls a registered API tool, it is marked as holding that person's data. If it is later shared, or someone else is behind it, its data tools are off for it: "This conversation holds data that not everyone who can read it may see, so its data tools are off here." A child conversation that handed back a result gives its mark to the parent. Messages written before a share stay as they were.

## 6. How to

Use the demo folder to try these. Names in quotes are the words on the screen.

### Add a person

1. Sign in as the owner or an admin.
2. Go to Settings → People → Accounts and choose "New account".
3. Type the name and email, choose the role (Staff, or Admin if you are the owner) and the departments.
4. Choose "Create account". A temporary password is shown once. Give it to the person in person or by phone, not by email or chat.

A head does the same from Settings → People → Departments, with "New account…" on their department. It always makes a staff account in that department.

On the server's command line: `openmausbot people add person@clinic.example --name "Dana Dev"`. Add `--admin` for an admin, or `--department Nursing` (the server must be stopped for that). There is no email yet, because SMTP is not set up.

### Check a staff list before importing

Importing the clinic's staff list waits for username sign-in. You can check a list now. In Settings → People, an admin chooses "Check a staff list" and picks the .xlsx file. The check shows counts and problems, never a name or a phone number, and saves nothing: no account, no setting, no activity row. The same check runs on the server's command line: `openmausbot people import FILE --dry-run`.

- **What it reads.** The header row is found in the first 10 rows by its names. It reads `# Sl`, `User name`, `User role`, `Department` and `Status`. It never reads `Mobile number` or `Created date`.
- **Repeated rows.** Rows identical in every column it reads count as one person, and the check says which rows repeated. The same name on rows that differ in anything else is a problem to fix in the sheet, because those people would need different usernames.
- **Roles.** A role string such as `Reception SupervisorReception` is split only if the whole string is covered by known role names: the clinic's roles (Settings → Roles) and the admin role names you type in. A string that cannot be covered, or can be covered in more than one way, is listed with its rows, and those people get no data roles from it. Make the role in Roles and check again. Import the role mapping file before checking, so the roles exist.
- **Aliases.** The aliases saved by the role mapping import are known names too, so `Store ManagerSecretary` splits into the alias and Secretary, and the alias gives each role it stands for. The check shows how many people each alias covers. An alias whose role was deleted, or whose name a clinic role now has, gives nothing and is a problem to fix: import the role mapping again. An alias that is an admin role name you typed, or stands for one, stops the check, so an alias never makes an admin.
- **Owner and admins.** Type the row of the person who runs the clinic. The import makes that person an admin, never an owner; the current owner hands over ownership in People afterwards. Everyone whose role is one of the admin role names you typed becomes an admin.
- **The pilot.** Tick the departments that start active. People in other departments would be imported switched off and switched on by department later. The owner row and the admins are always active.
- **Departments.** A department already in the clinic is matched ignoring case and extra spaces; a new one would be created. A name longer than 60 characters, or more than 500 people in one department, is a problem to fix.
- **Nothing is saved.** The file stays in the page until you close the dialog. The Import button stays off until people can sign in with a username.

### Make someone a head

1. Make sure they have an account and are staff.
2. Sign in as an admin or the owner. Go to Settings → People → Departments.
3. Find the department and choose "Add a head…". Pick the person.

A head is always a member too. To take them out, an admin first stops them heading it ("Stop … heading …"). Only an admin adds or removes heads.

A head's additions to a department wait for an admin. The head asks, the request shows under Settings → People → "Requests from heads of department", and the person joins when an admin chooses "Approve". The head can withdraw a request. An admin who adds someone does not wait.

### Share a conversation

1. Open your own conversation.
2. Open its more (…) menu and choose "Share with…".
3. Type the colleague's email and add them. They need an account and must be able to use that bot.
4. To stop, choose "Stop sharing with" next to their name.

The people it is shared with can read it, write in it and answer its cards, but they cannot share it again. If the conversation used finance or restricted data, you can share it only with people in that department.

### Connect the clinic database and give it to a bot

The clinic's systems (Weller and the ERP) run on Microsoft SQL Server. There is one list of database connections for the whole app.

1. Sign in as the owner or an admin.
2. Go to Settings → Databases and choose "Add connection". Fill in the server, database, read-only login and password. The password goes into the Vault; nobody can read it back, bots included.
3. Choose the kind of data: General, Finance or Restricted (personal). Finance and restricted data are only for people in the bot's department.
4. Save. The app runs its checks (it can sign in, it is read-only, it can read the views).
5. Go to Settings → Bot Builder. Propose a mapping set on the connection: the views, their columns and, if you want, row filters. Another admin approves it (for Finance and Restricted, when the clinic has two or more admins).
6. Still in Bot Builder, give the approved mapping set to a bot and publish it.

For Finance or Restricted, the bot must be in a department, and it gets only that one connection. Use a separate read-only database login for each kind of data.

People then ask the bot in a chat, or in the SQL Agent panel. The data is copied into that conversation only, and removed after 7 days.

### Transfer ownership

1. The current owner signs in and goes to Settings → People → Accounts.
2. On the row of an active admin, choose "Make owner…" and confirm.
3. That admin becomes the owner. The old owner becomes an admin. The owner cannot undo this alone.

If there is no owner, or the owner cannot sign in: the platform admin signs in, finds the admin on its page and chooses "Make owner…". Or run `openmausbot people owner EMAIL` on the server.

### Reset a password

1. Owner or admin: Settings → People → Accounts, then "Reset password" on the person's row. Admins can reset staff only. The owner can reset staff and admins.
2. Confirm. The old password stops working and the person is signed out everywhere.
3. A temporary password is shown once. Give it to the person. They choose a new one when they sign in.

The platform admin resets the owner's or an admin's password from its own page, and must give a reason. The owner and admins are told in the app. On the server's command line: `openmausbot people reset-password EMAIL`.

To change your own password: Settings → Account → "Change password".

## 7. What nobody can do

- **The platform admin never reads conversations, files, Knowledge Bases or patient data.** It also cannot use bots or open settings, and it cannot change or hide what the support log says about it.
- **The owner and admins never read other people's conversations.** They see only that a conversation exists, which bot, who started it and when.
- Nobody deletes other people's conversations.
- Nobody sees a password. Temporary passwords are shown once and are never written to the log.
- A head cannot move a bot out of their departments, give a bot Full access, or change clinic-wide settings.
- Staff cannot give a conversation more freedom. They can only lower it.
- Accounts are never deleted. They are disabled.
- **Nobody gives more than they have.** You can give only permissions you hold yourself. You cannot change your own permissions or roles, and you cannot change a role you hold.
- **The owner's powers stay with the owner.** Backups and export, hosted AI, "Clinic rules" and handing over ownership cannot be given to anyone, by a role or a personal change. The owner's role and the owner's own permissions cannot be changed.
- **Only the owner changes an admin's permissions.** That covers the Admin role, an admin's personal changes and a clinic role that an admin holds, when the change gives something. While the clinic has no owner, an admin may do it.
- **Data that a role opens stays with the people who hold the role.** A conversation that used it does not give it to someone else who joins by a share or a group chat.
- **No permission reads another person's private conversation.** There is none to give. A person's own conversations stay private, whatever roles they have.
- **The clinic cannot lock itself out.** While there is no owner, a change that would leave nobody able to edit permissions is refused.

Everything above is enforced by the app. Anyone with a shell on the server can still read the data files.

## Moving a clinic that already uses the app

Do not start with the demo. Read the steps in [Moving an existing install to accounts](../devops/docs/agent-app/self-hosting.md#moving-an-existing-install-to-accounts) first. The short version: back up the data folder, set the owner, optionally run `openmausbot people claim-conversations OWNER_EMAIL` so old conversations belong to the owner, then add people.

Going back to the old version after real staff used the new one is not safe. The old version ignores accounts and everything becomes visible to its one local owner.
