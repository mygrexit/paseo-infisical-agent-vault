import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import fc from "fast-check";
import {
  checkProgram,
  REFUSAL,
  cannotBeChecked,
  type FileFacts,
  type PartFacts,
  type ProgramCheck,
} from "../server/program-check";
import { propertyOptions } from "./property";

/*
 * Invariant B26: the rule of server/program-check.ts, over a file system kept in memory, for what a test user cannot
 * make on disk (another owner, root, a sticky folder, a stat error, no user ID). Through the box command's runs on
 * disk: test/box-source.test.ts and test/box-actions.test.ts; a stop during the check: test/child-run.test.ts.
 */

const params = propertyOptions({ seed: 20261219, numRuns: 300 });

const ME = 1000;
const OTHER = 1001;

/** One entry of the file system in memory; `error` makes every stat of it fail with that code. */
type Node =
  | { type: "file" | "directory" | "other"; uid: number; mode: number }
  | { type: "symlink"; uid: number; target: string }
  | { error: string };

/** A file system in memory: absolute path to entry; the folders above an entry have to be there too. */
type Tree = Record<string, Node>;

const dir = (uid = 0, mode = 0o755): Node => ({ type: "directory", uid, mode });
const file = (uid = ME, mode = 0o755): Node => ({ type: "file", uid, mode });
const link = (target: string, uid = ME): Node => ({ type: "symlink", uid, target });

/** The file facts of `tree`, as the disk reader gives them: stat follows symlinks, lstat not in the last part. */
function memoryFacts(tree: Tree): FileFacts {
  type Walk = { ok: true; path: string; node: Node } | { ok: false; code: string };
  const walk = (path: string, followLast: boolean): Walk => {
    let hops = 0;
    let parts = path.split("/").filter(Boolean);
    let at = "/";
    for (let i = 0; i < parts.length; i++) {
      const next = posix.join(at, parts[i]!);
      const node = tree[next];
      if (!node) return { ok: false, code: "ENOENT" };
      if ("error" in node) return { ok: false, code: node.error };
      const last = i === parts.length - 1;
      if (node.type === "symlink" && (!last || followLast)) {
        if (++hops > 40) return { ok: false, code: "ELOOP" };
        const target = posix.resolve(at, node.target);
        parts = [...target.split("/").filter(Boolean), ...parts.slice(i + 1)];
        at = "/";
        i = -1;
        continue;
      }
      if (!last && node.type !== "directory") return { ok: false, code: "ENOTDIR" };
      at = next;
    }
    const node = tree[at] ?? dir();
    return { ok: true, path: at, node };
  };
  const facts = (w: Walk): PartFacts =>
    !w.ok
      ? { ok: false, code: w.code }
      : "error" in w.node
        ? { ok: false, code: w.node.error }
        : w.node.type === "symlink"
          ? { ok: true, type: "symlink", uid: w.node.uid, mode: 0o777 }
          : { ok: true, type: w.node.type, uid: w.node.uid, mode: w.node.mode };
  return {
    stat: (path) => Promise.resolve(facts(walk(path, true))),
    lstat: (path) => Promise.resolve(facts(walk(path, false))),
    realpath: (path) => {
      const w = walk(path, true);
      return Promise.resolve(w.ok ? { ok: true, path: w.path } : { ok: false, code: w.code });
    },
    executable: (path) => {
      const w = walk(path, true);
      return Promise.resolve(w.ok && !("error" in w.node) && w.node.type === "file" && (w.node.mode & 0o111) !== 0);
    },
  };
}

/** A tree with `/`, `/opt` and the box command `/opt/box`, all safe for `ME`, with `changes` over it. */
const optTree = (changes: Tree = {}): Tree => ({ "/opt": dir(), "/opt/box": file(), ...changes });

const check = (tree: Tree, program: string, uid: number = ME, pathValue?: string) =>
  checkProgram({ program, uid, ...(pathValue === undefined ? {} : { pathValue }) }, memoryFacts(tree));

const refused = (path: string, reason: string): ProgramCheck => ({ ok: false, kind: "refused", path, reason });
/** Started at `path`, with `found` (the path as written or as found on PATH, by default `path`) as its argv[0]. */
const started = (path: string, found = path): ProgramCheck => ({ ok: true, path, found });

test("B26: a box command owned by the daemon's user or root, in folders of root or that user nobody else may write, is started at its path", async () => {
  assert.deepEqual(await check(optTree(), "/opt/box"), started("/opt/box"));
  assert.deepEqual(await check(optTree({ "/opt/box": file(0) }), "/opt/box"), started("/opt/box"));
  assert.deepEqual(await check(optTree({ "/opt": dir(ME, 0o700) }), "/opt/box"), started("/opt/box"));
  // A folder of root that others may write, with the sticky bit, such as /tmp.
  assert.deepEqual(await check({ "/tmp": dir(0, 0o1777), "/tmp/box": file() }, "/tmp/box"), started("/tmp/box"));
});

test("B26: another owner, a part group or others may write, or no regular file is refused, naming the part", async () => {
  const cases: Array<[Tree, ProgramCheck]> = [
    [optTree({ "/opt/box": file(OTHER) }), refused("/opt/box", REFUSAL.otherUser)],
    [optTree({ "/opt": dir(OTHER) }), refused("/opt", REFUSAL.otherUser)],
    [optTree({ "/opt/box": file(ME, 0o775) }), refused("/opt/box", REFUSAL.writable)],
    [optTree({ "/opt/box": file(ME, 0o757) }), refused("/opt/box", REFUSAL.writable)],
    [optTree({ "/opt": dir(0, 0o775) }), refused("/opt", REFUSAL.writable)],
    [optTree({ "/opt": dir(0, 0o777) }), refused("/opt", REFUSAL.writable)],
    // The sticky bit counts only on a folder of root.
    [optTree({ "/opt": dir(ME, 0o1777) }), refused("/opt", REFUSAL.writable)],
    [optTree({ "/opt": dir(OTHER, 0o1777) }), refused("/opt", REFUSAL.otherUser)],
    [optTree({ "/opt/box": dir(ME) }), refused("/opt/box", REFUSAL.notRegular)],
    [optTree({ "/opt/box": { type: "other", uid: ME, mode: 0o755 } }), refused("/opt/box", REFUSAL.notRegular)],
    [optTree({ "/opt": { error: "EACCES" } }), refused("/opt", cannotBeChecked("EACCES"))],
    [optTree({ "/opt/box": { error: "EIO" } }), refused("/opt/box", cannotBeChecked("EIO"))],
  ];
  for (const [tree, expected] of cases) assert.deepEqual(await check(tree, "/opt/box"), expected, JSON.stringify(tree));
});

test("B26: without the daemon's user ID every program is refused", async () => {
  const facts = memoryFacts(optTree());
  for (const uid of [undefined, -1, 1.5, Number.NaN])
    assert.deepEqual(
      await checkProgram({ program: "/opt/box", uid }, facts),
      refused("/opt/box", REFUSAL.ownerUnknown),
    );
  assert.deepEqual(
    await checkProgram({ program: "paseo", pathValue: "/opt", uid: undefined }, facts),
    refused("paseo", REFUSAL.ownerUnknown),
  );
});

test("B26: a symlink is checked along the path as written and along the file it points to, and the file it points to is started", async () => {
  const base: Tree = { "/opt": dir(), "/srv": dir(), "/srv/real": file() };
  // The resolved path is started, the one checked: no link is followed again between the check and the start.
  assert.deepEqual(
    await check({ ...base, "/opt/box": link("/srv/real") }, "/opt/box"),
    started("/srv/real", "/opt/box"),
  );
  assert.deepEqual(
    await check({ ...base, "/opt/box": link("../srv/real", 0) }, "/opt/box"),
    started("/srv/real", "/opt/box"),
  );
  // A folder of the path as written that is a link in someone else's hands, even in root's sticky folder.
  assert.deepEqual(
    await check({ ...base, "/tmp": dir(0, 0o1777), "/tmp/l": link("/srv", OTHER) }, "/tmp/l/real"),
    refused("/tmp/l", REFUSAL.otherUser),
  );
  assert.deepEqual(
    await check({ ...base, "/tmp": dir(0, 0o1777), "/tmp/l": link("/srv") }, "/tmp/l/real"),
    started("/srv/real", "/tmp/l/real"),
  );
  // The link itself in someone else's hands, or in a folder others may write.
  assert.deepEqual(
    await check({ ...base, "/opt/box": link("/srv/real", OTHER) }, "/opt/box"),
    refused("/opt/box", REFUSAL.otherUser),
  );
  assert.deepEqual(
    await check({ ...base, "/opt": dir(0, 0o777), "/opt/box": link("/srv/real") }, "/opt/box"),
    refused("/opt", REFUSAL.writable),
  );
  // What it points to, or a folder on the way there.
  assert.deepEqual(
    await check({ ...base, "/srv/real": file(ME, 0o777), "/opt/box": link("/srv/real") }, "/opt/box"),
    refused("/srv/real", REFUSAL.writable),
  );
  assert.deepEqual(
    await check({ ...base, "/srv": dir(OTHER), "/opt/box": link("/srv/real") }, "/opt/box"),
    refused("/srv", REFUSAL.otherUser),
  );
  // A folder of the path that is a symlink: the folder it points to and the folders above that.
  assert.deepEqual(
    await check(
      { "/home": dir(0, 0o777), "/home/x": dir(), "/home/x/box": file(), "/opt": link("/home/x", 0) },
      "/opt/box",
    ),
    refused("/home", REFUSAL.writable),
  );
  // A link that points nowhere is a program that is not there.
  assert.deepEqual(await check({ ...base, "/opt/box": link("/srv/gone") }, "/opt/box"), {
    ok: false,
    kind: "notFound",
    code: "ENOENT",
  });
  assert.deepEqual(
    await check({ ...base, "/opt/box": link("/opt/box") }, "/opt/box"),
    refused("/opt/box", cannotBeChecked("ELOOP")),
  );
});

test("B26: a program that is not there is no refusal but a program that cannot start", async () => {
  assert.deepEqual(await check(optTree(), "/opt/none"), { ok: false, kind: "notFound", code: "ENOENT" });
  assert.deepEqual(await check(optTree(), "/srv/none"), { ok: false, kind: "notFound", code: "ENOENT" });
  assert.deepEqual(await check(optTree(), "/opt/box/x"), { ok: false, kind: "notFound", code: "ENOTDIR" });
  // An unsafe folder above it is still a refusal.
  assert.deepEqual(await check(optTree({ "/opt": dir(0, 0o777) }), "/opt/none"), refused("/opt", REFUSAL.writable));
});

const pathTree: Tree = {
  "/a": dir(),
  "/b": dir(),
  "/b/paseo": file(),
  "/c": dir(),
  "/c/paseo": file(),
  "/bad": dir(0, 0o777),
  "/badp": dir(0, 0o777),
  "/badp/paseo": file(),
  "/n": dir(),
  "/n/paseo": file(ME, 0o644),
};

test("B26: a bare name is looked up on PATH like execvp, and every PATH folder is checked", async () => {
  assert.deepEqual(await check(pathTree, "paseo", ME, "/a:/b:/c"), started("/b/paseo"));
  // A file that is not executable is passed over, as execvp does; a folder that is not there holds nothing.
  assert.deepEqual(await check(pathTree, "paseo", ME, "/n:/gone:/c"), started("/c/paseo"));
  // An empty or relative entry anywhere, before the match or after it: the program gets the whole PATH.
  assert.deepEqual(await check(pathTree, "paseo", ME, "/a::/b"), refused("", REFUSAL.notAbsoluteEntry));
  assert.deepEqual(await check(pathTree, "paseo", ME, "bin:/b"), refused("bin", REFUSAL.notAbsoluteEntry));
  assert.deepEqual(await check(pathTree, "paseo", ME, "/b:bin"), refused("bin", REFUSAL.notAbsoluteEntry));
  assert.deepEqual(await check(pathTree, "paseo", ME, "/b:"), refused("", REFUSAL.notAbsoluteEntry));
  // A match in a later folder after a bad one, a bad folder with a paseo in it, and a bad folder after the match,
  // where `#!/usr/bin/env node` would look for node.
  assert.deepEqual(await check(pathTree, "paseo", ME, "/bad:/b"), refused("/bad", REFUSAL.writable));
  assert.deepEqual(await check(pathTree, "paseo", ME, "/badp:/b"), refused("/badp", REFUSAL.writable));
  assert.deepEqual(await check(pathTree, "paseo", ME, "/b:/bad"), refused("/bad", REFUSAL.writable));
  assert.deepEqual(await check(pathTree, "paseo", ME, "/b:/c:/badp"), refused("/badp", REFUSAL.writable));
  // Found nowhere: no refusal, the program cannot start.
  assert.deepEqual(await check(pathTree, "paseo", ME, "/a"), { ok: false, kind: "notFound", code: "ENOENT" });
  assert.deepEqual(await check(pathTree, "paseo", ME), { ok: false, kind: "notFound", code: "ENOENT" });
  // A folder of root that others may write, with the sticky bit, may come before the match.
  assert.deepEqual(await check({ ...pathTree, "/tmp": dir(0, 0o1777) }, "paseo", ME, "/tmp:/b"), started("/b/paseo"));
});

test("B26: a box command (an absolute path) is started only when every folder of the PATH it gets is safe", async () => {
  const tree = { ...pathTree, ...optTree() };
  // No PATH: nothing to look a name up on, nothing more to check.
  assert.deepEqual(await check(tree, "/opt/box"), started("/opt/box"));
  assert.deepEqual(await check(tree, "/opt/box", ME, "/a:/b:/gone"), started("/opt/box"));
  assert.deepEqual(await check(tree, "/opt/box", ME, "/a:/bad"), refused("/bad", REFUSAL.writable));
  assert.deepEqual(await check(tree, "/opt/box", ME, "/a:rel"), refused("rel", REFUSAL.notAbsoluteEntry));
  assert.deepEqual(await check(tree, "/opt/box", ME, "/a:"), refused("", REFUSAL.notAbsoluteEntry));
  // An empty PATH is one empty entry, as execvp reads it.
  assert.deepEqual(await check(tree, "/opt/box", ME, ""), refused("", REFUSAL.notAbsoluteEntry));
  // A PATH folder behind a symlink is judged by the folder it points to, naming the entry.
  const linked = { ...tree, "/l": link("/bad", 0) };
  assert.deepEqual(await check(linked, "/opt/box", ME, "/l"), refused("/l", REFUSAL.writable));
});

/** A part's owner and mode, safe or not. */
const partArb = fc.record({
  uid: fc.constantFrom(0, ME, OTHER),
  mode: fc.constantFrom(0o700, 0o755, 0o775, 0o757, 0o777, 0o1777, 0o1755),
});

/** Whether a folder with these facts is safe for `ME`, as the rule says in words. */
const folderSafe = ({ uid, mode }: { uid: number; mode: number }) =>
  (uid === 0 || uid === ME) && ((mode & 0o022) === 0 || ((mode & 0o1000) !== 0 && uid === 0));

test("B26: for any owners and modes along /x/y/box, the program starts exactly when every part is safe, else the first unsafe part from the top is named", async () => {
  await fc.assert(
    fc.asyncProperty(partArb, partArb, partArb, async (x, y, box) => {
      const tree: Tree = { "/x": dir(x.uid, x.mode), "/x/y": dir(y.uid, y.mode), "/x/y/box": file(box.uid, box.mode) };
      const result = await check(tree, "/x/y/box");
      const parts: Array<[string, { uid: number; mode: number }, boolean]> = [
        ["/x", x, true],
        ["/x/y", y, true],
        ["/x/y/box", box, false],
      ];
      for (const [path, facts, folder] of parts) {
        const owner = facts.uid === 0 || facts.uid === ME;
        const safe = folder ? folderSafe(facts) : owner && (facts.mode & 0o022) === 0;
        if (safe) continue;
        assert.deepEqual(result, refused(path, owner ? REFUSAL.writable : REFUSAL.otherUser));
        return;
      }
      assert.deepEqual(result, started("/x/y/box"));
    }),
    params,
  );
});

test("B26: for any PATH, the match is started exactly when no entry of it is empty, relative or unsafe, else the first such entry is named", async () => {
  const entries = ["/a", "/b", "/c", "/bad", "/badp", "/n", "/gone", "", "rel"] as const;
  await fc.assert(
    fc.asyncProperty(fc.array(fc.constantFrom(...entries), { maxLength: 6 }), async (list) => {
      const result = await check(pathTree, "paseo", ME, list.join(":"));
      // An empty PATH is one empty entry, as execvp reads it.
      const all = list.join(":").split(":");
      for (const entry of all) {
        if (entry === "" || entry === "rel") return assert.deepEqual(result, refused(entry, REFUSAL.notAbsoluteEntry));
        if (entry === "/bad" || entry === "/badp") return assert.deepEqual(result, refused(entry, REFUSAL.writable));
      }
      const match = all.find((entry) => entry === "/b" || entry === "/c");
      assert.deepEqual(result, match ? started(`${match}/paseo`) : { ok: false, kind: "notFound", code: "ENOENT" });
    }),
    params,
  );
});

test("B26: the refusals are the documented fixed words", () => {
  // B26's page in docs/invariants/ lists the reasons, each in quotes, as the one place the docs give them.
  const folder = join(import.meta.dirname, "..", "docs", "invariants");
  const pages = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"));
  const doc = pages.find((page) => page.includes("\n### B26\n")) ?? "";
  const b26 = doc.slice(doc.indexOf("### B26"), doc.indexOf("**Test:**", doc.indexOf("### B26")));
  const listed = [...b26.replace(/\s+/g, " ").matchAll(/"([^"]+)"|`(cannot be checked \(<code>\))`/g)].map(
    (m) => m[1] ?? m[2],
  );
  assert.deepEqual([...listed].sort(), [...Object.values(REFUSAL), "cannot be checked (<code>)"].sort());
  assert.equal(cannotBeChecked("EACCES"), "cannot be checked (EACCES)");
  // A code that is no plain word never reaches the log as it is.
  assert.equal(cannotBeChecked("a\nb"), "cannot be checked (unknown)");
});
