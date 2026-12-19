import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, posix } from "node:path";

/*
 * The one module that decides whether the plugin may start a program (invariant B26). `server/child-run.ts` asks it
 * before each start; nothing else judges a program's rights. The rule: the program file and every folder above it
 * belong to root or the daemon's user and are not writable by group or others; a folder others may write counts only
 * with the sticky bit and owned by root (such as /tmp). It holds along the path as written (a symlink in the last part
 * not followed: its owner counts, its mode means nothing) and along the path after resolving symlinks, the file
 * included, which has to be a regular file; a symlink among the folders as written has to belong to root or the
 * daemon's user too. The answer is the resolved path, the one checked, so the start follows no link again. Every
 * folder of the PATH the program gets is checked as a folder first, for an absolute path and a bare name alike: the
 * program searches the whole PATH itself (`#!/usr/bin/env node`, a box command that starts `podman`), so what it can
 * find there lies in checked folders; an empty or relative entry anywhere is refused. A bare name the plugin then looks
 * up on that PATH itself like execvp (the first entry with an executable regular file of that name). Anything a stat
 * call refuses is a refusal with its error code; only a program that is not there is no refusal, it cannot start as
 * before.
 */

/** Why a program is refused, in the fixed words the daemon log gives after the path. */
export const REFUSAL = Object.freeze({
  otherUser: "belongs to another user",
  writable: "is writable by group or others",
  notRegular: "is not a regular file",
  notAbsoluteEntry: "is not an absolute PATH entry",
  ownerUnknown: "owner cannot be checked on this system",
} as const);

/** The refusal of a part a stat call refused, with its error code when that is a plain word. */
export function cannotBeChecked(code: string): string {
  return `cannot be checked (${/^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "unknown"})`;
}

/** What is to be started: an absolute path, or a bare name looked up on `pathValue`. */
export interface ProgramRequest {
  program: string;
  /** The PATH a bare name is looked up on; unset, a bare name is found nowhere. */
  pathValue?: string;
  /** The daemon's user ID (`process.getuid()`); without one every program is refused. */
  uid: number | undefined;
}

/**
 * The answer: the absolute path to start (`path`, the checked file) with the path as written or, for a bare name, as
 * found on PATH (`found`, the program's argv[0]); a refusal naming the part and why; or a program that is not there.
 */
export type ProgramCheck =
  | { ok: true; path: string; found: string }
  | { ok: false; kind: "refused"; path: string; reason: string }
  | { ok: false; kind: "notFound"; code: string };

/** The facts of one path part, or the code its stat call failed with. */
export type PartFacts =
  | { ok: true; type: "file" | "directory" | "symlink" | "other"; uid: number; mode: number }
  | { ok: false; code: string };

/** Where the facts come from: the disk (`diskFacts`), or a file system in memory in tests. */
export interface FileFacts {
  /** The facts of `path`, symlinks followed. */
  stat(path: string): Promise<PartFacts>;
  /** The facts of `path`, a symlink in its last part not followed. */
  lstat(path: string): Promise<PartFacts>;
  realpath(path: string): Promise<{ ok: true; path: string } | { ok: false; code: string }>;
  /** Whether the daemon may execute `path` (execvp's test). */
  executable(path: string): Promise<boolean>;
}

/** Refused, or ok to go on. */
type Verdict = { ok: true } | { ok: false; check: ProgramCheck };

const OK: Verdict = { ok: true };
const refused = (path: string, reason: string): ProgramCheck => ({ ok: false, kind: "refused", path, reason });
const refuse = (path: string, reason: string): Verdict => ({
  ok: false,
  check: { ok: false, kind: "refused", path, reason },
});
const notFound = (code: string): Verdict => ({ ok: false, check: { ok: false, kind: "notFound", code } });
/** A code that says the part is not there (or a part above it is no folder): nothing there to start. */
const absent = (code: string) => code === "ENOENT" || code === "ENOTDIR";

/** A part a stat call failed on: not there (a program that cannot start), else a refusal with the code. */
const partFailed = (path: string, code: string): ProgramCheck =>
  absent(code) ? { ok: false, kind: "notFound", code } : refused(path, cannotBeChecked(code));

/** Whether `uid` may own a part: root or the daemon's user. */
const ownerOk = (owner: number, uid: number) => owner === 0 || owner === uid;

/** The rule for one folder: owner, and no write for group or others unless sticky and root's. */
function judgeFolder(path: string, facts: Extract<PartFacts, { ok: true }>, uid: number): Verdict {
  if (!ownerOk(facts.uid, uid)) return refuse(path, REFUSAL.otherUser);
  if ((facts.mode & 0o022) !== 0 && !((facts.mode & 0o1000) !== 0 && facts.uid === 0))
    return refuse(path, REFUSAL.writable);
  return OK;
}

/** The rule for the program file: a regular file, its owner, and no write for group or others. */
function judgeFile(path: string, facts: Extract<PartFacts, { ok: true }>, uid: number): Verdict {
  if (facts.type !== "file") return refuse(path, REFUSAL.notRegular);
  if (!ownerOk(facts.uid, uid)) return refuse(path, REFUSAL.otherUser);
  if ((facts.mode & 0o022) !== 0) return refuse(path, REFUSAL.writable);
  return OK;
}

/** `/`, `/a`, `/a/b` for `/a/b`, top-down. */
function prefixes(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return ["/", ...parts.map((_, i) => `/${parts.slice(0, i + 1).join("/")}`)];
}

/**
 * Every folder in `folders` (top-down) by the folder rule; one that is a symlink has to belong to root or the
 * daemon's user too (whoever owns a link can point it elsewhere), and is judged by the folder it points to. A folder
 * that is not there ends the walk as `missing` gives it: no folder below it can be there either.
 */
async function checkFolders(
  folders: readonly string[],
  uid: number,
  facts: FileFacts,
  missing: (code: string) => Verdict,
) {
  for (const folder of folders) {
    const own = await facts.lstat(folder);
    if (!own.ok) return absent(own.code) ? missing(own.code) : refuse(folder, cannotBeChecked(own.code));
    if (own.type === "symlink" && !ownerOk(own.uid, uid)) return refuse(folder, REFUSAL.otherUser);
    const part = own.type === "symlink" ? await facts.stat(folder) : own;
    if (!part.ok) return absent(part.code) ? missing(part.code) : refuse(folder, cannotBeChecked(part.code));
    if (part.type !== "directory") return missing("ENOTDIR");
    const verdict = judgeFolder(folder, part, uid);
    if (!verdict.ok) return verdict;
  }
  return OK;
}

/**
 * A PATH entry: absolute, and its folders as written and after resolving symlinks safe. One that is not there holds
 * nothing to start, and its folders above it were safe, so nobody else can make it.
 */
async function checkPathEntry(folder: string, uid: number, facts: FileFacts): Promise<Verdict> {
  if (!isAbsolute(folder)) return refuse(folder, REFUSAL.notAbsoluteEntry);
  const written = await checkFolders(prefixes(folder), uid, facts, () => OK);
  if (!written.ok) return written;
  const real = await facts.realpath(folder);
  if (!real.ok) return absent(real.code) ? OK : refuse(folder, cannotBeChecked(real.code));
  return checkFolders(prefixes(real.path), uid, facts, () => OK);
}

/**
 * The program at the absolute `path`: its folders and its last part as written, then every part resolved. Answers
 * the resolved path, the one checked, so the start follows no link again (a link between two links on the way is
 * never looked at, and need not be).
 */
async function checkFile(path: string, uid: number, facts: FileFacts): Promise<ProgramCheck> {
  const folders = await checkFolders(prefixes(path).slice(0, -1), uid, facts, notFound);
  if (!folders.ok) return folders.check;
  const last = await facts.lstat(path);
  if (!last.ok) return partFailed(path, last.code);
  // A symlink's own mode means nothing; who owns it can still replace it in a sticky folder.
  if (last.type === "symlink" && !ownerOk(last.uid, uid)) return refused(path, REFUSAL.otherUser);
  const real = await facts.realpath(path);
  if (!real.ok) return partFailed(path, real.code);
  const realFolders = await checkFolders(prefixes(real.path).slice(0, -1), uid, facts, notFound);
  if (!realFolders.ok) return realFolders.check;
  const file = await facts.lstat(real.path);
  if (!file.ok) return partFailed(real.path, file.code);
  const judged = judgeFile(real.path, file, uid);
  return judged.ok ? { ok: true, path: real.path, found: path } : judged.check;
}

/** Whether `name` names a program on PATH: no folder, not empty. */
const bareName = (name: string) => name !== "" && !name.includes("/") && name !== "." && name !== "..";

/**
 * Decides whether `request.program` may be started, and which absolute path to start: the file it resolves to (for a
 * bare name, the one the lookup found resolves to; never the name). Never throws: a failing fact reader is a refusal or a program that is not there.
 */
export async function checkProgram(request: ProgramRequest, facts: FileFacts = diskFacts): Promise<ProgramCheck> {
  const { program, uid } = request;
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0)
    return { ok: false, kind: "refused", path: program, reason: REFUSAL.ownerUnknown };
  // An empty PATH is one empty entry, as execvp reads it.
  const entries = request.pathValue === undefined ? [] : request.pathValue.split(":");
  for (const entry of entries) {
    const verdict = await checkPathEntry(entry, uid, facts);
    if (!verdict.ok) return verdict.check;
  }
  if (isAbsolute(program)) return checkFile(program, uid, facts);
  if (!bareName(program)) return { ok: false, kind: "notFound", code: "ENOENT" };
  for (const entry of entries) {
    const candidate = posix.join(entry, program);
    const found = await facts.stat(candidate);
    if (found.ok && found.type === "file" && (await facts.executable(candidate))) {
      return checkFile(candidate, uid, facts);
    }
  }
  return { ok: false, kind: "notFound", code: "ENOENT" };
}

/** The code of a failed fs call, or `unknown`. */
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
};

const typeOf = (s: import("node:fs").Stats): Extract<PartFacts, { ok: true }>["type"] =>
  s.isFile() ? "file" : s.isDirectory() ? "directory" : s.isSymbolicLink() ? "symlink" : "other";

const partFacts = async (read: () => Promise<import("node:fs").Stats>): Promise<PartFacts> => {
  try {
    const s = await read();
    return { ok: true, type: typeOf(s), uid: s.uid, mode: s.mode & 0o7777 };
  } catch (error) {
    return { ok: false, code: codeOf(error) };
  }
};

/** The facts on the disk, by stat calls; never throws. */
export const diskFacts: FileFacts = {
  stat: (path) => partFacts(() => stat(path)),
  lstat: (path) => partFacts(() => lstat(path)),
  realpath: async (path) => {
    try {
      return { ok: true, path: await realpath(path) };
    } catch (error) {
      return { ok: false, code: codeOf(error) };
    }
  },
  executable: async (path) => {
    try {
      await access(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};
