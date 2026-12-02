import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(join(SRC, "components", file), "utf8");

/** The opening of the nearest tag before the marker, which is where a `dir` goes. */
function tagBefore(source: string, marker: string): string {
  const at = source.indexOf(marker);
  expect(at, `${marker} is in the file`).toBeGreaterThan(-1);
  const head = source.slice(0, at);
  return source.slice(Math.max(head.lastIndexOf("<input"), head.lastIndexOf("<textarea")), at);
}

describe("the fields that hold machine values or the words people write, by their markup", () => {
  it.each([
    ["ltr", "McpServerEditor.tsx", ['placeholder="https://mcp.example.com/mcp"', "value={draft.oauthClientId}", "value={draft.oauthClientSecret}", "value={draft.oauthScopes}", "value={draft.command}", "value={draft.args}", "value={each.url}", 'placeholder="github"', "onChange={(event) => paste(event.target.value)}"]],
    ["ltr", "OpenAiCompatServers.tsx", ['placeholder="https://api.example.com/v1"', "value={key}", "value={models}", "value={editText}", "value={port}", "value={token}"]],
    ["ltr", "ClaudeBedrock.tsx", ['placeholder="default"', 'placeholder="us-east-1"', 'placeholder="global.anthropic.claude-sonnet-5-5"', "{...field(tier)}"]],
    ["ltr", "McpSecretRows.tsx", ['type="password"', "value={row.name}"]],
    ["ltr", "EngineAccounts.tsx", ["value={folder}"]],
    ["ltr", "EnginesSettings.tsx", ["value={manual}"]],
    ["ltr", "ClaudeSignIn.tsx", ["value={code}"]],
    ["ltr", "GroupView.tsx", ["value={folder}"]],
    ["ltr", "RoomWorkingFolder.tsx", ['aria-label={t("room.folder.title")}']],
    ["ltr", "CommandAllowlistDialog.tsx", ["value={command}", "value={cwd}"]],
    ["ltr", "PhoneSetupFlow.tsx", ["value={c.email}", "value={c.code}"]],
    ["ltr", "RemoteComputerSection.tsx", ["value={serverLink}", "value={endpoint}", "value={code}"]],
    ["ltr", "PlaceAddSheet.tsx", ["value={address}", "value={code}"]],
    ["auto", "TeamMapPage.tsx", ["value={text}"]],
    ["auto", "NewBotDialog.tsx", ['aria-label={t("memory.contents")}']],
    ["auto", "SkillsSection.tsx", ["value={importText}"]],
  ] as const)("%s: %s", (direction, file, markers) => {
    const source = read(file);
    for (const marker of markers) expect(tagBefore(source, marker), marker).toMatch(new RegExp(`^<(input|textarea) dir="${direction}"`));
  });

  it("the advanced soul is prose people write in mono, the simple one claims no direction, and the routine line is words", () => {
    expect(read("SoulField.tsx")).toContain('dir={simple ? undefined : "auto"}');
    expect(read("ActivityPanel.tsx")).toMatch(/<span dir="auto" className="[^"]*font-mono[^"]*">\{routineLineText\(/);
  });
});

describe("machine values shown as text (emails, URLs, hosts, paths, model ids) read left to right", () => {
  it.each([
    ["ModelPickerFull.tsx", "{model}"], ["OrganizationSettings.tsx", "{connection.email}"], ["WorkspacesSection.tsx", "{workspace.host}"],
    ["CustomDomainSettings.tsx", "{status.publicUrl}"], ["bot-access/AccessOverview.tsx", "{person.email}"], ["bot-access/ShareBotDialog.tsx", "{person.email}"],
    ["ProfileSettings.tsx", "{email}"], ["OpenAiCompatServers.tsx", "{server.url}"], ["OpenAiCompatServers.tsx", "{url}"], ["TeamOwner.tsx", "{person.email}"],
    ["ComputerSharingSettings.tsx", "{folder.path}"], ["bot-panel/LibraryTab.tsx", "{page.url}"], ["app/PageTools.tsx", "{share.url}"],
    ["PublishedPageCard.tsx", "{card.url}"], ["bot-settings/KnowledgeBatchUpload.tsx", "{row.path}"],
  ])("%s shows %s in an LTR element", (file, expr) => {
    const source = read(file);
    const at = source.indexOf(`>${expr}<`);
    expect(at, `${expr} is rendered as text`).toBeGreaterThan(-1);
    // Every element that renders it (a file may show one value twice) has dir="ltr" in its start tag.
    for (let from = source.indexOf(`>${expr}<`); from > -1; from = source.indexOf(`>${expr}<`, from + 1)) {
      const open = source.lastIndexOf("<", from - 1);
      expect(source.slice(open, from)).toContain('dir="ltr"');
    }
  });
});
