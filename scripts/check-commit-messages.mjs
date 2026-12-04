// Commit messages describe the change only: no attribution lines and no mention of the tools
// used to write it. Checks one message file (commit-msg hook) or a range of commits (--range A..B).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FORBIDDEN = /co-authored-by|generated with|claude|anthropic/i;

function problems(message) {
  return message
    .split("\n")
    .filter((line) => !line.startsWith("#") && FORBIDDEN.test(line));
}

let failed = false;
const rangeAt = process.argv.indexOf("--range");
if (rangeAt >= 0) {
  const range = process.argv[rangeAt + 1];
  const shas = execFileSync("git", ["rev-list", "--no-merges", range], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const sha of shas) {
    const bad = problems(execFileSync("git", ["log", "-1", "--format=%B", sha], { encoding: "utf8" }));
    if (bad.length > 0) {
      failed = true;
      console.error(`${sha.slice(0, 7)}: ${bad.join(" | ")}`);
    }
  }
  console.log(`checked ${shas.length} commit(s)`);
} else {
  const bad = problems(readFileSync(process.argv[2], "utf8"));
  if (bad.length > 0) {
    failed = true;
    console.error(`commit message: ${bad.join(" | ")}`);
  }
}
if (failed) {
  console.error("Commit messages describe the change only; remove the lines above.");
  process.exit(1);
}
