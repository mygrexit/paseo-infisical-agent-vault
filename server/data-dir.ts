import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/**
 * The plugin's own folder. Paseo has no data folder API for plugins, so this sits next to
 * Paseo's plugin settings: `$PASEO_HOME/plugin-data/agent-vault`.
 */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "agent-vault");
}

/**
 * Creates `dir` (and its parents) and makes sure it is a real folder of this user that only this
 * user can open. Refuses a symlink or a folder of another user rather than writing into it.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`${dir} belongs to another user (uid ${st.uid}); the daemon runs as uid ${uid}`);
  }
  if ((st.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

/**
 * Writes `content` to a temporary file next to `path` and returns a function that moves it into
 * place. Lets callers prepare several files and swap them in right after one another.
 */
export async function prepareFile(path: string, content: string, mode: number): Promise<{
  commit(): Promise<void>;
  discard(): Promise<void>;
}> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, "wx", mode);
  try {
    await handle.chmod(mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  return {
    commit: async () => {
      try {
        await rename(temp, path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
    discard: () => rm(temp, { force: true }),
  };
}

/**
 * Writes a file through a temporary file in the same folder and a rename, so readers see the old
 * or the new content, never a half-written file. The mode is set before any content is written.
 */
export async function writeFileAtomic(path: string, content: string, mode: number): Promise<void> {
  await (await prepareFile(path, content, mode)).commit();
}
