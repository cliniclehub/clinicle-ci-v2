# Arabic, right to left

Launch the real app entry and server with only an offline provider, free
fixture ports and a disposable data directory:

```sh
OMB_TEST_PORTS=19900-19999 node --experimental-strip-types devops/scripts/agent-app/verify-arabic-rtl.ts
```

It refuses a port range holding 8799 or 8800 (the live app's ports). It prints
the fixture's `url`, `previewUrl` (the app in the browser's stored language) and
`arabicUrl` (the same page after `localStorage["omb-language"] = "ar"`). Open
`arabicUrl`, or `previewUrl` and switch with E/ع. Never use a tab on the live
app.

The fixture seeds:

- Probe (an English name) with an Arabic folder, an English folder and twelve
  threads titled in Arabic and English, eight of them in the folders. Its main
  thread holds an Arabic reply (heading, list, table, inline code, a fenced
  command) and an English one, each after one tool call.
- مساعد الاستقبال, in Ask mode, whose thread "موافقة على أمر" holds an approval
  for `cd /tmp/x/`. The approval waits on a person; Claude's approval deadline
  ends it after 15 minutes, so relaunch for a fresh one.
- Both bots unread, and one hourly routine for Probe, starting in an hour.

For the left-to-right diff, a base checkout mounts its own UI on this
fixture: run the same script there with `--fixture <url>`, the `url` printed
above. It mounts only, accepts only a 127.0.0.1 fixture server holding Probe
and مساعد الاستقبال, and refuses 8799 and 8800.

## Check the real UI (Arabic; 1440×900, then 390×844)

1. Sign-in page (signed out) and the pair page.
2. Main window: rail at the right edge, sidebar beside it; header with the E/ع
   switch; sections, folders, pinned circles (drag one: indicator on the correct
   side), thread rows (unread, hover actions, truncation with Arabic descenders
   not clipped), search, the new chat panel on the inline end of the sidebar.
3. A thread: bubbles, composer, attachments, queued messages, reply quote
   arrow, tool activity disclosure, code block (left to right, copy/wrap
   buttons), the approval card's command (left to right), ask/question cards
   (arrow keys), the Arabic reply and the English one, jump-to-latest centred.
4. Menus: bot context menu and its flyout (opens left), thread row right-click
   (opens left of the pointer), folder and team menus, composer plus menu
   (scales from bottom-right), model picker, voice picker.
5. Side panels slide in from the left: notifications, activity, inspector (tabs
   with arrows), computer panel (dragging its edge right widens; arrow keys; tab
   row wheel), inbox.
6. Settings: nav rail and its edge, rows (chevrons point left), fold rows
   (closed left, open down), switches (knob and its animation), the Language
   row, selects, the Data card grid (columns right to left).
7. Team map (canvas unchanged, toolbar mirrored), routines calendar (event
   cards, quick dialog), usage trace waterfall (labels right, time left to
   right), Files/Knowledge views.
8. Onboarding tour (spotlight beside a sidebar item opens to its left), What's
   New (prev/next), cloud setup card and notice toasts at the bottom-right.
9. Phone width: the drawer slides in from the right; the back chevron points
   right; no horizontal page scroll.
10. `/desktop-viewer`: controls strip on the right, slides right when hidden,
    screen not mirrored.
11. Keyboard: Tab order runs right to left along rows; tablists and radio rows
    follow the arrows visually.
12. Letter spacing: an uppercase-tracked section label and a Clinicle h1 in
    Arabic show joined letters.
13. Switch, redraw and digits:
    - With the chat and the approval card open, click E/ع in the sidebar
      header. The sidebar, chat, composer and approval card change language in
      the same frame as `<html dir>`, with no English left behind.
    - The knob keeps E on the left and ع on the right, and Settings > Language
      shows the same state.
    - The Digits row appears only in Arabic.
    - Arabic-Indic digits change times and counts, not message text, text typed
      in the composer, a query result's cells or the "Cloud 2" default name.
    - The approval command `cd /tmp/x/` reads in that order.

Also confirm by hand: `<html lang="ar" dir="rtl">`; the sidebar's right edge is
the viewport's (±1 px); `scrollWidth ≤ clientWidth` on the chat, Settings and
routines pages; a code block and the approval command have computed
`direction: ltr`; `document.fonts` has `omb-arabic` loaded; the open disclosure
chevron's computed `rotate` is `90deg`.

The Electron shell (native rail, traffic lights, caption buttons) is not in
this repo: its rail and window frame are covered by unit tests only.

## Permanent regression checks

```sh
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . devops/scripts/agent-app/verify-arabic-rtl.test.ts fe/desktop/src/components/logical-sides.test.ts
```

Stop the foreground launcher with Ctrl-C. It closes only its own UI and server
and deletes its disposable home; the printed server log remains available.
