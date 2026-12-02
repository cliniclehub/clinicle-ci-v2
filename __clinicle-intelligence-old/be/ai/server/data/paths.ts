// Path checks shared by the engine (which folders DuckDB may touch) and the tools (which local sources a load may name).
import { closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

import { decodeAttachmentAttribute } from "../../../../fe/desktop/src/lib/composer-attachments.ts";

/** Under the bot folder, the only parts its database needs: DuckDB reaches its own database file and WAL without them. */
export const DATA_TMP_DIR = "data-tmp";
/** The server's loads and exports pass through here on their way in or out. */
export const DATA_STAGE_DIR = "data-stage";

const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
export const isUnder = (child: string, root: string) => same(child, root) || (process.platform === "win32" ? child.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`) : child.startsWith(`${root}${sep}`));

/** Resolves symlinks, so a link inside an allowed folder cannot lead the file out of it. */
export function realIntent(path: string): string {
  let dir = path;
  const rest: string[] = [];
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return path;
    rest.unshift(basename(dir));
    dir = parent;
  }
  return join(realpathSync.native(dir), ...rest);
}

/** An absolute path is resolved by the file system, never on paper: `link/..` is the link's parent, as the kernel sees it. */
export function realPath(path: string): string {
  return realIntent(isAbsolute(path) ? path : resolve(path));
}

/** True when `path`, symlinks and `..` resolved as the file system does, is inside one of the absolute `roots`. */
export function insideRoots(path: string, roots: readonly string[]): boolean {
  const intent = realPath(path);
  return roots.some((root) => isAbsolute(root) && isUnder(intent, realIntent(resolve(root))));
}

/**
 * The folders a bot's own SQL may read and write: the spill and staging folders in its bot folder (never the folder itself,
 * which holds its persona, history and sheet), its workspace and its task folders.
 * Its working folder joins them unless it overlaps the data folder: one holding the data folder would open every bot's files and
 * every conversation, and one inside it is either covered already or another bot's.
 */
export function botDataRoots(botId: string, folder: string, dataDir: string, cwd?: string): string[] {
  // The layout of workspace.ts (WORKSPACES_DIR, TASK_WORKSPACES_DIR), under this engine's data folder.
  const roots = [join(folder, DATA_TMP_DIR), join(folder, DATA_STAGE_DIR), join(dataDir, "workspaces", botId), join(dataDir, "task-workspaces", botId)];
  if (cwd && isAbsolute(cwd)) {
    const data = realIntent(resolve(dataDir));
    const working = realIntent(resolve(cwd));
    if (!isUnder(data, working) && !isUnder(working, data)) roots.push(cwd);
  }
  return [...new Set(roots.map((root) => realIntent(resolve(root))))];
}

/** A conversation's folder for its own Data database and sheet, under the bot folder (clinic servers). */
export const CONVERSATIONS_DIR = "conversations";
/** A conversation id that is a plain folder name. */
export const CONVERSATION_ID = /^[\w-]{1,128}$/;

/**
 * On a clinic server a conversation's database reaches only its own spill and staging folders and its own task folder:
 * never the bot workspace, the bot's working folder or another conversation's task folder, which every conversation of
 * the bot would otherwise share (uploads still come in through conversationAttachment).
 */
export function conversationDataRoots(botId: string, threadId: string, folder: string, dataDir: string): string[] {
  const roots = [join(folder, DATA_TMP_DIR), join(folder, DATA_STAGE_DIR), join(dataDir, "task-workspaces", botId, threadId)];
  return roots.map((root) => realIntent(resolve(root)));
}

const UPLOAD_TAG =/<attached-(?:file|image)[\t ]+path="([^"\r\n]*)"/g;

/**
 * The uploads a conversation's people sent: the structured attachments of any message, and the `<attached-file>` and
 * `<attached-image>` tags a person's message carries (how a chat upload reaches the bot). A bot's own words never count.
 */
export function uploadPathsIn(messages: ReadonlyArray<{ role?: string; text?: string; attachments?: ReadonlyArray<{ path: string }> }>): string[] {
  const paths: string[] = [];
  for (const message of messages) {
    for (const file of message.attachments ?? []) paths.push(file.path);
    if (message.role !== "user" || !message.text?.includes("<attached-")) continue;
    for (const match of message.text.matchAll(UPLOAD_TAG)) paths.push(decodeAttachmentAttribute(match[1]!));
  }
  return paths;
}

/**
 * True for a regular file (not a link) directly in `attachmentsDir` that one of `named` (the conversation's uploads) names,
 * or directly in `ownFolder` (the conversation's own box-uploads folder, which the server fills with them). The attachments
 * folder holds every bot's and person's uploads, so only exact files pass there, never the folder.
 */
export function conversationAttachment(path: string, options: { attachmentsDir: string; named: readonly string[]; ownFolder?: string }): boolean {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) return false;
  const wanted = resolve(path);
  try {
    if (!lstatSync(wanted).isFile()) return false;
  } catch {
    return false;
  }
  const parent = realIntent(dirname(wanted));
  if (options.ownFolder && parent === realIntent(resolve(options.ownFolder))) return true;
  if (parent !== realIntent(resolve(options.attachmentsDir))) return false;
  const real = realIntent(wanted);
  return options.named.some((candidate) => isAbsolute(candidate) && !candidate.split(/[\\/]/).includes("..") && realIntent(resolve(candidate)) === real);
}

/**
 * Copies `path` to `to` through one descriptor, then checks that the file it opened is the one its name resolves to now,
 * inside `roots` or one of `files`: a link swapped between a check and the read fails the inode comparison.
 */
export async function copyConfined(path: string, roots: readonly string[], files: readonly string[], to: string): Promise<boolean> {
  // A FIFO or device would block the open, and with it the event loop: only a regular file is opened, and non-blocking,
  // so one swapped in after this stat opens at once and fails the fstat below.
  try {
    if (!statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    const real = realpathSync.native(path);
    const named = statSync(real);
    const allowed = insideRoots(real, roots) || files.some((file) => realIntent(resolve(file)) === real);
    if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev || !allowed) return false;
    await pipeline(createReadStream("", { fd, autoClose: false }), createWriteStream(to, { flags: "wx", mode: 0o600 }));
    return true;
  } finally {
    closeSync(fd);
  }
}
