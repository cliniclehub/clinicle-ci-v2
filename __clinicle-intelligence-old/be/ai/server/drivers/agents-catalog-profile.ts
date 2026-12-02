// The OMB_* switches the harness gives the agents proxy, read into the profile agents-catalog.ts lists tools for.
import { documentsToolText } from "./agents-documents-tools.ts";

/** Which tools a conversation is shown, the same on every one of its turns. Presentation only: the server still
 * authenticates and scopes every call. */
export interface CatalogProfile {
  skillAuthoring: boolean;
  sharedComputers: boolean;
  voiceNotes: boolean;
  /** A treg key or a Cloud plan's research credential is held and this bot's research switch is on: x_search is mounted.
   * Absent means off. */
  xResearch?: boolean;
  /** As xResearch, and research works for that credential (the person's treg key, or a plan whose relay has research
   * on): research_search, research_endpoint and research_call are mounted too. Absent means off. */
  research?: boolean;
  cloudHome: boolean;
  memoryEnabled?: boolean;
  /** The section's Chief of Staff; the server refuses Chief-only tools to every other bot. */
  chief: boolean;
  /** Only for Watcher's own tool. Never written into a schema: a list that names its bot can't share a prompt cache with other bots. */
  botId: string;
  /** A Team Cloud: message_person is mounted. */
  team?: boolean;
  /** The person's MausBot with a Chief's powers: its notification tools are mounted. */
  mausbot?: boolean;
  /** A direct chat whose bot may pick where it works (Works on is not Off and no team computer is its own): select_computer
   * is mounted, and the harness refuses a pick on any turn but a person's own message. */
  computerSelection?: boolean;
  /** A room's thread: the wait tools are not mounted, since a room holds no wait. */
  room?: boolean;
  imageGeneration?: boolean;
  /** A cloud computer can be had here (Boat): the meeting tools and reset_cloud_computer are mounted. */
  meetings?: boolean;
  /** The plan's included app hosting reaches this server: publish_app is mounted. */
  appHosting?: boolean;
  /** This agent was given the Data Room and the data-protection policy lets its engine read it: knowledge_search is mounted. */
  knowledge?: boolean;
  /** This agent's own Knowledge Base is on and holds files, and the data-protection policy lets its engine read it:
   * knowledge_base is mounted. */
  knowledgeBase?: boolean;
  /** A goal lead's own turn: goal_decide is mounted, and in a room coordinate_bots and assignment_status are not, since
   * the decision is that turn's one hand-off. Only that turn's env carries it, so every other turn lists what it did. */
  goalDecide?: boolean;
  /** The documents service is set up and this bot's switch is on: create_file, plan_presentation, design_presentation and get_file_spec are mounted. */
  documents?: boolean;
  /** As documents, and the sandbox may run code (config.json and the administrator's file): run_python is mounted too. */
  documentsSandbox?: boolean;
  /** The installation's own description for a documents tool, by name. */
  toolText?: Record<string, string>;
  /** A clinic server's department walls (host/handoff-walls.ts): a bot reaches only the bots the person it works for can
   * use, and list_bots, list_room_targets and manage_room say so. Only a walled clinic's env carries it. */
  departmentWalls?: boolean;
}

/** Everything is off unless the harness says "1". */
export function catalogProfileFromEnv(env: NodeJS.ProcessEnv): CatalogProfile {
  return {
    skillAuthoring: env.OMB_SKILL_AUTHORING_ENABLED === "1",
    sharedComputers: env.OMB_SHARED_COMPUTERS_ENABLED === "1",
    voiceNotes: env.OMB_VOICE_NOTES === "1",
    xResearch: env.OMB_X_RESEARCH === "1",
    research: env.OMB_RESEARCH === "1",
    cloudHome: env.OMB_CLOUD_HOME === "1",
    memoryEnabled: env.OMB_MEMORY_ENABLED !== "0",
    chief: env.OMB_CHIEF_OF_STAFF === "1",
    botId: env.OMB_BOT_ID ?? "",
    team: env.OMB_TEAM_PEOPLE === "1",
    mausbot: env.OMB_MAUSBOT === "1",
    computerSelection: env.OMB_COMPUTER_SELECTION === "1",
    room: env.OMB_ROOM === "1",
    imageGeneration: env.OMB_IMAGE_GENERATION === "1",
    meetings: env.OMB_MEETINGS === "1",
    appHosting: env.OMB_APP_HOSTING === "1",
    knowledge: env.OMB_KNOWLEDGE === "1",
    knowledgeBase: env.OMB_KNOWLEDGE_BASE === "1",
    documents: env.OMB_DOCUMENTS === "1",
    documentsSandbox: env.OMB_DOCUMENTS_SANDBOX === "1",
    toolText: documentsToolText(env.OMB_DOCUMENTS_TOOL_TEXT),
    ...(env.OMB_GOAL_DECIDE === "1" ? { goalDecide: true } : {}),
    ...(env.OMB_DEPARTMENT_WALLS === "1" ? { departmentWalls: true } : {}),
  };
}

/** On a walled clinic (host/handoff-walls.ts) these tools gather only the bots the person a bot works for can use, and say
 * so; off one every description stays as it was. */
const WALLED_WORDS: Readonly<Record<string, readonly [string, string]>> = {
  list_bots: [", in every department,", " (those the person you work for can use),"],
  list_room_targets: [", in every department,", " (those the person you work for can use),"],
  manage_room: ["from list_bots in any department;", "from list_bots that the person you work for can use;"],
};
export function walledTools<T extends { name: string; description: string }>(tools: T[], profile: CatalogProfile): T[] {
  if (profile.departmentWalls !== true) return tools;
  return tools.map((tool) => {
    const words = WALLED_WORDS[tool.name];
    return words ? { ...tool, description: tool.description.replace(words[0], words[1]) } : tool;
  });
}
