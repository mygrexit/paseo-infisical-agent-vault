import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import fc from "fast-check";
import {
  asArgument,
  CLI_LIMITS,
  PaseoCli,
  paseoCliEnv,
  SCHEDULE_ID,
  scheduleCreateArgv,
  scheduleDeleteArgv,
  scheduleListArgv,
  type CliLimits,
  type CliResult,
  type ScheduleCreateInput,
} from "../server/paseo-cli";
import { type GroupRunEnd, type GroupRunner, type GroupRunSpec } from "../server/child-run";
import { Lifetime } from "../server/lifetime";
import { paseoFixture } from "./box-fixtures";
import { PROCESS_START_MS, until, waitAsLongAgain, alive } from "./harness";
import ts from "typescript";
import { initializers, nodesIn, objectOf, parseSource, printed } from "./source-code";
import { shippedSources } from "./sources";
import { propertyOptions } from "./property";

/*
 * Invariants PC1 to PC7 of the runner for Paseo's CLI (docs/invariants.md): the three argv builders,
 * the environment, the time limit, the output cap, the stop, and that no output reaches a failure.
 * The program is `paseo` from the PATH the runner hands on; the tests put test/fixtures/paseo-cli.mjs
 * there under that name. It behaves as the file `behavior` in its PASEO_HOME says. The seed is fixed
 * so a run is reproducible; set FC_SEED and FC_RUNS to explore further.
 */

const params = propertyOptions({ seed: 20261213, numRuns: 400 });

const MARKER = "PASEO-OUTPUT-MARKER-7d2a";
const NODE_DIR = dirname(process.execPath);

/** A folder with `bin/paseo` (the fixture) and a PASEO_HOME the fixture writes to, behaving as `behavior` says. */
function host(behavior = "echo") {
  const dir = mkdtempSync(join(tmpdir(), "av-paseo-cli-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  mkdirSync(bin, { mode: 0o755 });
  mkdirSync(home);
  paseoFixture(bin);
  writeFileSync(join(home, "behavior"), behavior);
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:${NODE_DIR}:/usr/bin:/bin`, HOME: dir, PASEO_HOME: home };
  return { dir, home, env };
}

/** The runs the fixture noted: the arguments of each start. */
function runs(home: string): string[][] {
  const file = join(home, "runs");
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n");
  lines.pop();
  return lines.map((line) => JSON.parse(line) as string[]);
}

function cli(env: NodeJS.ProcessEnv, runner?: GroupRunner) {
  const stop = new Lifetime();
  return { stop, cli: new PaseoCli({ lifetime: stop, env, ...(runner ? { runner } : {}) }) };
}

/** A run that has ended as `end` says, at once. */
const ended = (end: GroupRunEnd) => ({ result: Promise.resolve(end), cancel: () => undefined });

/** A program's exit with `code` and both outputs. */
const exit = (code: number | null, stdout: string, stderr = "", signal: NodeJS.Signals | null = null): GroupRunEnd => ({
  kind: "exit",
  code,
  signal,
  stdout,
  stderr,
});

const limits = (over: Partial<CliLimits> = {}): CliLimits => ({ ...CLI_LIMITS, cliMs: PROCESS_START_MS, ...over });

const VALID: ScheduleCreateInput = {
  cwd: "/home/user/web-shop",
  cron: "0 9 * * 1-5",
  timeZone: "Etc/GMT-1",
  provider: "claude",
  mode: "default",
  expiryMs: 7 * 24 * 3600 * 1000,
  name: "Switchboard: Daily build check #prj_0123456789abcdef.0123456789abcdef.1767000000000.0123456789abcdef",
  prompt: "Check the build.",
};

// --- PC1: the argv builders ------------------------------------------------------------------------

/** An option value the builder takes: a string that is not empty, starts with no `-` and holds no NUL byte. */
const takesAsOption = (value: unknown): value is string =>
  typeof value === "string" && asArgument(value) !== "" && !asArgument(value).startsWith("-") && !value.includes("\0");

/** Whether `input` is one the builder must accept, decided apart from it. */
function acceptable(input: ScheduleCreateInput): boolean {
  const { cwd, cron, timeZone, provider, mode, name, prompt, expiryMs } = input as unknown as Record<string, unknown>;
  if (
    !takesAsOption(cwd) ||
    !isAbsolute(cwd) ||
    !takesAsOption(cron) ||
    !takesAsOption(provider) ||
    !takesAsOption(mode) ||
    !takesAsOption(name)
  )
    return false;
  if (timeZone !== null && !takesAsOption(timeZone)) return false;
  if (typeof prompt !== "string" || prompt.includes("\0")) return false;
  return (
    typeof expiryMs === "number" &&
    Number.isFinite(expiryMs) &&
    Math.round(expiryMs / 1000) >= 1 &&
    Number.isSafeInteger(Math.round(expiryMs / 1000))
  );
}

/** Which of the three shapes `argv` has, checked to the last argument; throws for any other argv. */
function shapeOf(argv: readonly string[]): "list" | "create" | "delete" {
  assert.ok(Object.isFrozen(argv), "the argv is frozen");
  if (argv[1] === "ls") {
    assert.deepEqual([...argv], ["schedule", "ls", "--json"]);
    return "list";
  }
  if (argv[1] === "delete") {
    assert.equal(argv.length, 4);
    assert.deepEqual([argv[0], argv[1], argv[3]], ["schedule", "delete", "--json"]);
    assert.match(argv[2]!, SCHEDULE_ID);
    return "delete";
  }
  assert.deepEqual([argv[0], argv[1]], ["schedule", "create"]);
  const zone = argv[6] === "--timezone" ? 2 : 0;
  const flags = ["--cwd", "--cron", ...(zone ? ["--timezone"] : []), "--provider", "--mode", "--expires-in"];
  assert.equal(argv.length, 2 + flags.length * 2 + 6);
  flags.forEach((flag, i) => {
    assert.equal(argv[2 + i * 2], flag);
    const value = argv[3 + i * 2]!;
    assert.ok(
      value !== "" && !value.startsWith("-") && !value.includes("\0"),
      `the value of ${flag}: ${JSON.stringify(value)}`,
    );
  });
  const rest = 2 + flags.length * 2;
  assert.match(argv[rest - 1]!, /^[1-9][0-9]*s$/);
  assert.ok(isAbsolute(argv[3]!));
  assert.deepEqual(
    [argv[rest], argv[rest + 1], argv[rest + 3], argv[rest + 4]],
    ["--no-archive-on-finish", "--name", "--json", "--"],
  );
  const name = argv[rest + 2]!;
  assert.ok(name !== "" && !name.startsWith("-") && !name.includes("\0"));
  assert.equal(argv.indexOf("--"), argv.length - 2, "the first -- is the one before the prompt");
  assert.ok(!argv.at(-1)!.includes("\0"));
  return "create";
}

const tricky = [
  "-x",
  "--json",
  "--",
  "--cwd=/etc",
  "",
  " ",
  "-",
  "a\0b",
  "\uD800",
  "\uDFFFx",
  "web-shop",
  "/",
  "/home/user/web-shop",
  "relative/path",
  "-/abs",
];
const textArb = fc.oneof(
  fc.constantFrom(...tricky),
  fc.string(),
  fc.string({ unit: "binary" }),
  fc.constant("/").chain((s) => fc.string().map((t) => s + t)),
);
const fieldArb = fc.oneof(
  { weight: 6, arbitrary: textArb },
  { weight: 1, arbitrary: fc.constantFrom<unknown>(null, undefined, 5, ["x"], {}) },
);
const expiryArb = fc.oneof(
  fc.integer({ min: -10_000, max: 10 ** 12 }),
  fc.double(),
  fc.constantFrom<unknown>(Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 499, 500, 1000, 1e300, "1000", null),
);
const createArb = fc.record({
  cwd: fieldArb,
  cron: fieldArb,
  timeZone: fc.oneof(fc.constant(null), fieldArb),
  provider: fieldArb,
  mode: fieldArb,
  expiryMs: expiryArb,
  name: fieldArb,
  prompt: fieldArb,
}) as unknown as fc.Arbitrary<ScheduleCreateInput>;

test("PC1: the argv builders give only the list, create and delete shapes, with no option value but the prompt starting with -", () => {
  assert.equal(shapeOf(scheduleListArgv()), "list");
  assert.equal(scheduleListArgv(), scheduleListArgv());
  fc.assert(
    fc.property(createArb, (input) => {
      const argv = scheduleCreateArgv(input);
      assert.equal(argv !== null, acceptable(input), "accepted exactly when every value fits");
      if (argv === null) return;
      assert.equal(shapeOf(argv), "create");
      const values = [
        input.cwd,
        input.cron,
        ...(input.timeZone === null ? [] : [input.timeZone]),
        input.provider,
        input.mode,
      ];
      values.forEach((value, i) => assert.equal(argv[3 + i * 2], asArgument(value)));
      assert.equal(argv.at(-4), asArgument(input.name));
      assert.equal(argv.at(-1), asArgument(input.prompt), "the prompt, whatever it starts with, is the last argument");
    }),
    params,
  );
  fc.assert(
    fc.property(fc.oneof(fc.stringMatching(SCHEDULE_ID), textArb), (id) => {
      const argv = scheduleDeleteArgv(id);
      assert.equal(argv !== null, SCHEDULE_ID.test(id));
      if (argv !== null) assert.deepEqual([shapeOf(argv), argv[2]], ["delete", id]);
    }),
    params,
  );
});

test("PC1: examples: Switchboard's create, with and without a time zone; a prompt that looks like options stays the last argument", () => {
  assert.deepEqual(
    [...scheduleCreateArgv(VALID)!],
    [
      "schedule",
      "create",
      "--cwd",
      "/home/user/web-shop",
      "--cron",
      "0 9 * * 1-5",
      "--timezone",
      "Etc/GMT-1",
      "--provider",
      "claude",
      "--mode",
      "default",
      "--expires-in",
      "604800s",
      "--no-archive-on-finish",
      "--name",
      VALID.name,
      "--json",
      "--",
      "Check the build.",
    ],
  );
  const noZone = scheduleCreateArgv({ ...VALID, timeZone: null })!;
  assert.deepEqual(noZone.slice(4, 8), ["--cron", "0 9 * * 1-5", "--provider", "claude"]);
  for (const prompt of ["-rf /", "--cwd=/etc", "--", "--json", "line one\nline two\r\n--name evil", "$(touch x)"]) {
    const argv = scheduleCreateArgv({ ...VALID, prompt })!;
    assert.equal(argv.at(-1), prompt);
    assert.equal(argv.indexOf("--"), argv.length - 2);
  }
  // An unpaired surrogate is passed as Node would pass it: U+FFFD.
  assert.equal(scheduleCreateArgv({ ...VALID, prompt: "a\uD800b" })!.at(-1), "a�b");
  for (const refused of [
    { cwd: "web-shop" },
    { cwd: "-/x" },
    { provider: "--provider" },
    { mode: "" },
    { name: "-Switchboard" },
    { timeZone: "-03:00" },
    { cron: "a\0b" },
    { prompt: "a\0b" },
    { expiryMs: 400 },
    { expiryMs: Number.NaN },
  ]) {
    assert.equal(scheduleCreateArgv({ ...VALID, ...refused }), null, JSON.stringify(refused));
  }
  assert.deepEqual([...scheduleDeleteArgv("a0000001")!], ["schedule", "delete", "a0000001", "--json"]);
  for (const id of ["-a", "--json", "", "a/b", "a b", "a".repeat(65), "../x"])
    assert.equal(scheduleDeleteArgv(id), null, id);
});

// --- PC2: program, arguments, environment ----------------------------------------------------------

test("PC2: the CLI's environment holds only the allowed variables, and only those set", () => {
  assert.deepEqual(
    paseoCliEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/home/user",
      PASEO_HOME: "/home/user/.paseo",
      PASEO_HOST: "192.0.2.10:6767",
      PASEO_PASSWORD: "p",
      PASEO_AGENT_ID: "agent-1",
      PASEO_WORKSPACE_ID: "ws-1",
      AV_TOKEN: "t",
      AGENT_VAULT_PROXY: "https://proxy.example.com:17324",
      AGENT_VAULT_BOX_COMMAND: "/usr/local/bin/box",
      HTTPS_PROXY: "http://proxy.example.com:3128",
      SWITCHBOARD_BADGE: "b",
      LANG: "C.UTF-8",
      NODE_OPTIONS: "--require /tmp/x.js",
    }),
    { PATH: "/usr/bin:/bin", HOME: "/home/user", PASEO_HOME: "/home/user/.paseo" },
  );
  const partial = paseoCliEnv({ PATH: "/bin", HOME: undefined, PASEO_AGENT_ID: "agent-1" });
  assert.deepEqual(Object.keys(partial), ["PATH"]);
  assert.deepEqual(paseoCliEnv({}), {});
});

test("PC2: a run starts paseo from the PATH with exactly the builder's argv, no shell, in /, with only the allowed variables", async () => {
  const { home, env } = host("echo");
  const { cli: runner } = cli({
    ...env,
    PASEO_AGENT_ID: "agent-1",
    PASEO_WORKSPACE_ID: "ws-1",
    PASEO_HOST: "192.0.2.10:6767",
    AV_TOKEN: "t",
  });
  const prompt = `$(touch ${join(home, "pwned")}); echo | cat > ${join(home, "pwned")}`;
  const argv = scheduleCreateArgv({ ...VALID, cwd: home, prompt })!;
  const result = await runner.run(argv, limits());
  assert.deepEqual(result, { ok: true, output: { id: "a0000001", status: "deleted" } });
  const seen = JSON.parse(readFileSync(join(home, "seen.json"), "utf8")) as {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
  };
  assert.deepEqual(seen.argv, [...argv]);
  assert.equal(seen.cwd, "/");
  assert.deepEqual(seen.env, paseoCliEnv(env));
  assert.ok(!existsSync(join(home, "pwned")), "no shell ran the prompt");
  assert.deepEqual(await runner.run(scheduleListArgv(), limits()), {
    ok: true,
    output: { id: "a0000001", status: "deleted" },
  });
  assert.deepEqual(runs(home).at(-1), ["schedule", "ls", "--json"]);
});

test("PC2: a process runner put in its place gets the program paseo, the argv, the allowed variables and the limits; its ends are read as the real runner's", async () => {
  const specs: GroupRunSpec[] = [];
  const ends: GroupRunEnd[] = [
    exit(0, '[{"id":"a1"}]'),
    exit(1, MARKER, JSON.stringify({ error: { code: "SCHEDULE_FAILED", message: MARKER } })),
    exit(null, MARKER, MARKER, "SIGTERM"),
    { kind: "timeout" },
    { kind: "tooMuchOutput" },
    { kind: "cannotStart", code: "ENOENT" },
    exit(0, MARKER, MARKER),
  ];
  const runner: GroupRunner = (spec) => {
    specs.push(spec);
    return ended(ends[specs.length - 1]!);
  };
  const { cli: paseo } = cli({ PATH: "/usr/bin", PASEO_AGENT_ID: "agent-1" }, runner);
  const results: CliResult[] = [];
  for (let i = 0; i < ends.length; i++) results.push(await paseo.run(scheduleListArgv(), limits({ cliMs: 1234 })));
  assert.deepEqual(results, [
    { ok: true, output: [{ id: "a1" }] },
    { ok: false, why: { kind: "exit", code: 1, signal: null, error: "SCHEDULE_FAILED" } },
    { ok: false, why: { kind: "exit", code: null, signal: "SIGTERM", error: null } },
    { ok: false, why: { kind: "timed-out", ms: 1234 } },
    { ok: false, why: { kind: "too-much-output" } },
    { ok: false, why: { kind: "not-started", code: "ENOENT" } },
    { ok: false, why: { kind: "not-json" } },
  ]);
  for (const spec of specs) {
    const { deadline, daemonEnv, ...rest } = spec;
    assert.deepEqual(rest, {
      program: "paseo",
      argv: scheduleListArgv(),
      allowedEnv: ["PATH", "HOME", "PASEO_HOME"],
      stderr: true,
      maxBytes: CLI_LIMITS.cliMaxBufferBytes,
      whenOver: "fail",
      killGroup: "always",
    });
    // Only the allowed variables the daemon has set, never PASEO_AGENT_ID.
    assert.deepEqual(daemonEnv, { PATH: "/usr/bin" });
    // The run's one limit, started with the same time.
    assert.ok(deadline.ms === 1234 && deadline.left() > 0 && deadline.left() <= 1234);
  }
});

test("PC2: a program that cannot start fails with its error code only", async () => {
  const { env } = host("echo");
  const { cli: runner } = cli({ ...env, PATH: "/nonexistent" });
  assert.deepEqual(await runner.run(scheduleListArgv(), limits()), {
    ok: false,
    why: { kind: "not-started", code: "ENOENT" },
  });
});

// --- PC8: the program check --------------------------------------------------------------------------

/** One `paseo schedule ls` through the real runner on `env`: its result, the lines the runner logged, the starts. */
async function checkedRun(env: NodeJS.ProcessEnv, home: string) {
  const lines: string[] = [];
  const runner = new PaseoCli({ lifetime: new Lifetime(), env, log: (line) => void lines.push(line) });
  const before = runs(home).length;
  const result = await runner.run(scheduleListArgv(), limits());
  return { result, lines, started: runs(home).length - before };
}

const UNSAFE: CliResult = { ok: false, why: { kind: "not-started", code: "UNSAFE" } };
const ANSWER: CliResult = { ok: true, output: { id: "a0000001", status: "deleted" } };
/** The file the fixture's last start ran as, as it noted it. */
const ranAs = (home: string) =>
  (JSON.parse(readFileSync(join(home, "seen.json"), "utf8")) as { program: string }).program;

test("PC8: a paseo in a folder group may write, or with a folder on the PATH group or others may write (before it, with or without a paseo in it, or after it), is not started: a fixed failure, the path only in the log; once repaired the run starts the path the lookup found", async () => {
  const layouts: Array<{
    what: string;
    env: NodeJS.ProcessEnv;
    home: string;
    part: string;
    found: string;
    repair(): void;
  }> = [];
  {
    const { dir, home, env } = host("echo");
    const bin = join(dir, "bin");
    chmodSync(bin, 0o775);
    layouts.push({
      what: "its folder group may write",
      env,
      home,
      part: bin,
      found: join(bin, "paseo"),
      repair: () => chmodSync(bin, 0o755),
    });
  }
  for (const withPaseo of [false, true]) {
    const { dir, home, env } = host("echo");
    const early = join(dir, "early");
    mkdirSync(early, { mode: 0o755 });
    if (withPaseo) paseoFixture(early);
    chmodSync(early, 0o777);
    layouts.push({
      what: `a folder others may write earlier on the PATH, ${withPaseo ? "with" : "without"} a paseo in it`,
      env: { ...env, PATH: `${early}:${env.PATH}` },
      home,
      part: early,
      found: join(withPaseo ? early : join(dir, "bin"), "paseo"),
      repair: () => chmodSync(early, 0o755),
    });
  }
  {
    // After the match: `#!/usr/bin/env node` looks node up on the whole PATH, so a node of another user there runs.
    const { dir, home, env } = host("echo");
    const late = join(dir, "late");
    mkdirSync(late, { mode: 0o755 });
    chmodSync(late, 0o777);
    layouts.push({
      what: "a folder others may write later on the PATH, after paseo",
      env: { ...env, PATH: `${env.PATH}:${late}` },
      home,
      part: late,
      found: join(dir, "bin", "paseo"),
      repair: () => chmodSync(late, 0o755),
    });
  }
  for (const { what, env, home, part, found, repair } of layouts) {
    const refused = await checkedRun(env, home);
    assert.deepEqual(refused.result, UNSAFE, what);
    assert.equal(refused.started, 0, `${what}: nothing started`);
    assert.deepEqual(refused.lines, [`paseo cli: ${part} is writable by group or others`], `${what}: one log line`);
    assert.ok(!JSON.stringify(refused.result).includes(part), `${what}: no path in the result`);
    repair();
    const repaired = await checkedRun(env, home);
    assert.deepEqual(repaired.result, ANSWER, `${what}: repaired, it runs`);
    assert.equal(repaired.started, 1, what);
    assert.deepEqual(repaired.lines, [], `${what}: nothing logged`);
    assert.equal(ranAs(home), found, `${what}: the file the lookup found is started`);
  }
});

test("PC8: an empty or relative PATH entry before or after paseo is refused, and nothing starts", async () => {
  for (const [entry, shown, after] of [
    ["", "", false],
    ["bin", "bin", false],
    [".", ".", false],
    ["", "", true],
    ["bin", "bin", true],
  ] as const) {
    const { home, env } = host("echo");
    const PATH = after ? `${env.PATH}:${entry}` : `${entry}:${env.PATH}`;
    const refused = await checkedRun({ ...env, PATH }, home);
    assert.deepEqual(refused.result, UNSAFE, JSON.stringify(entry));
    assert.equal(refused.started, 0, JSON.stringify(entry));
    assert.deepEqual(refused.lines, [`paseo cli: ${shown} is not an absolute PATH entry`], JSON.stringify(entry));
  }
});

test("PC8: a paseo found nowhere on the PATH is no refusal: it cannot start (ENOENT), and nothing is logged", async () => {
  const { dir, home, env } = host("echo");
  const empty = join(dir, "empty");
  mkdirSync(empty, { mode: 0o755 });
  for (const PATH of [empty, `${empty}:/nonexistent`]) {
    const missing = await checkedRun({ ...env, PATH }, home);
    assert.deepEqual(missing.result, { ok: false, why: { kind: "not-started", code: "ENOENT" } }, PATH);
    assert.deepEqual(missing.lines, [], PATH);
    assert.equal(missing.started, 0, PATH);
  }
  const withoutPath = { ...env };
  delete withoutPath.PATH;
  const missing = await checkedRun(withoutPath, home);
  assert.deepEqual(missing.result, { ok: false, why: { kind: "not-started", code: "ENOENT" } }, "no PATH");
  assert.deepEqual(missing.lines, [], "no PATH");
});

// --- PC3: the time limit ---------------------------------------------------------------------------

test("PC3: a program left holding the output open cannot hold up the answer: at the time limit its whole group is killed", async () => {
  const { home, env } = host("grandchild");
  const { cli: runner } = cli(env);
  // The program is to start its own before the limit: a limit its start does not reach.
  const cliMs = PROCESS_START_MS;
  const started = Date.now();
  const result = await runner.run(scheduleListArgv(), limits({ cliMs }));
  const took = Date.now() - started;
  assert.deepEqual(result, { ok: false, why: { kind: "timed-out", ms: cliMs } });
  assert.ok(took >= cliMs - 50 && took < cliMs + 2000, `answered after ${took} ms`);
  const pid = Number(readFileSync(join(home, "grandchild.pid"), "utf8"));
  assert.ok(pid > 0);
  await until(() => !alive(pid), `the program ${pid} it started is killed`);
});

test("PC3: a program that never ends is killed at the time limit", async () => {
  const { home, env } = host("hang");
  const { cli: runner } = cli(env);
  // The program is to note its pid before the limit: a limit its start does not reach.
  const cliMs = PROCESS_START_MS;
  const result = await runner.run(scheduleListArgv(), limits({ cliMs }));
  assert.deepEqual(result, { ok: false, why: { kind: "timed-out", ms: cliMs } });
  const pid = Number(readFileSync(join(home, "pid"), "utf8"));
  await until(() => !alive(pid), `the program ${pid} is killed`);
});

test("PC3: what the program started is killed with its group also when the program ends first: with an answer, an exit, output that is not JSON", async () => {
  for (const [behavior, kind] of [
    ["orphan-ok", "ok"],
    ["orphan-exit", "exit"],
    ["orphan-not-json", "not-json"],
  ] as const) {
    const { home, env } = host(behavior);
    const { cli: runner } = cli(env);
    const result = await runner.run(scheduleListArgv(), limits({ cliMs: 60_000 }));
    assert.equal(result.ok ? "ok" : result.why.kind, kind, behavior);
    const pid = Number(readFileSync(join(home, "grandchild.pid"), "utf8"));
    assert.ok(pid > 0);
    await until(() => !alive(pid), `${behavior}: the program ${pid} it started is killed`);
  }
});

// --- PC4: the output cap ---------------------------------------------------------------------------

test("PC4: more output than the cap on either stream fails the run at once and kills its group", async () => {
  for (const behavior of ["big-stdout", "big-stderr"]) {
    const { home, env } = host(behavior);
    const { cli: runner } = cli(env);
    const result = await runner.run(scheduleListArgv(), limits({ cliMs: 60_000 }));
    assert.deepEqual(result, { ok: false, why: { kind: "too-much-output" } }, behavior);
    for (const file of ["pid", "grandchild.pid"]) {
      const pid = Number(readFileSync(join(home, file), "utf8"));
      await until(() => !alive(pid), `${behavior}: the program ${pid} (${file}) is killed`);
    }
  }
});

test("PC4: output up to the cap is read whole", async () => {
  const output = JSON.stringify([{ id: "a1", name: "x".repeat(1000) }]);
  const runner: GroupRunner = (spec) => {
    assert.equal(spec.maxBytes, Buffer.byteLength(output));
    return ended(exit(0, output));
  };
  const { cli: paseo } = cli({}, runner);
  const result = await paseo.run(scheduleListArgv(), limits({ cliMaxBufferBytes: Buffer.byteLength(output) }));
  assert.deepEqual(result, { ok: true, output: JSON.parse(output) });
});

// --- PC5: the stop ---------------------------------------------------------------------------------

test("PC5: a stop that begins kills the runs under way at once, with what they started", async () => {
  const hang = host("hang");
  const left = host("grandchild");
  const { stop, cli: runner } = cli(hang.env);
  const first = runner.run(scheduleListArgv(), limits({ cliMs: 60_000 }));
  await until(() => runs(hang.home).length === 1, "the program started");
  const started = Date.now();
  stop.begin();
  assert.deepEqual(await first, { ok: false, why: { kind: "stopped" } });
  assert.ok(Date.now() - started < 1000);
  const pid = Number(readFileSync(join(hang.home, "pid"), "utf8"));
  await until(() => !alive(pid), `the program ${pid} is killed`);
  // Another runner's stop, with a program that left one of its own holding the output.
  const otherStop = new Lifetime();
  const second = new PaseoCli({ lifetime: otherStop, env: left.env }).run(
    scheduleListArgv(),
    limits({ cliMs: 60_000 }),
  );
  await until(() => existsSync(join(left.home, "grandchild.pid")), "the program started its own");
  otherStop.begin();
  assert.deepEqual(await second, { ok: false, why: { kind: "stopped" } });
  const grandchild = Number(readFileSync(join(left.home, "grandchild.pid"), "utf8"));
  await until(() => !alive(grandchild), `the program ${grandchild} it started is killed`);
});

test("PC5: once the stop has begun no run starts, also with a runner made after it", async () => {
  let starts = 0;
  const runner: GroupRunner = () => {
    starts++;
    return ended(exit(0, "[]"));
  };
  const { stop, cli: paseo } = cli({}, runner);
  assert.deepEqual(await paseo.run(scheduleListArgv(), limits()), { ok: true, output: [] });
  stop.begin();
  for (const argv of [scheduleListArgv(), scheduleDeleteArgv("a1")!, scheduleCreateArgv(VALID)!]) {
    assert.deepEqual(await paseo.run(argv, limits()), { ok: false, why: { kind: "stopped" } });
  }
  const late = new PaseoCli({ lifetime: stop, env: {}, runner });
  assert.deepEqual(await late.run(scheduleListArgv(), limits()), { ok: false, why: { kind: "stopped" } });
  assert.equal(starts, 1, "nothing ran after the stop began");

  // The same with the real program: a run asked for after the stop starts nothing.
  const { home, env } = host("echo");
  const real = cli(env);
  const before = Date.now();
  assert.equal((await real.cli.run(scheduleListArgv(), limits())).ok, true);
  const tookToStart = Date.now() - before;
  real.stop.begin();
  assert.deepEqual(await real.cli.run(scheduleListArgv(), limits()), { ok: false, why: { kind: "stopped" } });
  await waitAsLongAgain(tookToStart, { times: 2 });
  assert.equal(runs(home).length, 1, "a run after the stop started the program");
});

// --- PC6: no output in a failure -------------------------------------------------------------------

test("PC6: neither output reaches a failure: an exit, a signal, output that is not JSON, too much output, the time limit", async () => {
  // A short time limit only for the program that never ends; the others keep a limit a program's start on a loaded
  // machine does not reach.
  const hangMs = 1000;
  const cases: Array<[string, CliResult]> = [
    ["fail", { ok: false, why: { kind: "exit", code: 1, signal: null, error: "SCHEDULE_FAILED" } }],
    ["fail-odd-code", { ok: false, why: { kind: "exit", code: 3, signal: null, error: null } }],
    ["signal", { ok: false, why: { kind: "exit", code: null, signal: "SIGTERM", error: null } }],
    ["not-json", { ok: false, why: { kind: "not-json" } }],
    ["big-stdout", { ok: false, why: { kind: "too-much-output" } }],
    ["hang", { ok: false, why: { kind: "timed-out", ms: hangMs } }],
  ];
  const logged: unknown[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...args: unknown[]) => void logged.push(args);
  try {
    for (const [behavior, expected] of cases) {
      const { env } = host(behavior);
      const { cli: runner } = cli(env);
      const result = await runner.run(scheduleListArgv(), behavior === "hang" ? limits({ cliMs: hangMs }) : limits());
      assert.deepEqual(result, expected, behavior);
      assert.ok(!JSON.stringify(result).includes(MARKER.slice(0, 12)), behavior);
    }
  } finally {
    Object.assign(console, original);
  }
  assert.deepEqual(logged, [], "the runner logs nothing");
});

// --- PC7: one module ----------------------------------------------------------------------------------

test("PC7: one module starts paseo, names the program and makes its argv", () => {
  const files = shippedSources();
  const where = (pattern: RegExp) =>
    files
      .filter(([, text]) => pattern.test(text))
      .map(([file]) => file)
      .sort();
  // A runner per program: the box command's and this one, the only users of server/child-run.ts, where every
  // program starts (LG3's check of the shipped code in test/plugin.test.ts, the one home of that rule).
  assert.deepEqual(where(/\bPASEO_PROGRAM\b/), ["server/paseo-cli.ts"]);
  // The argv type is made only by the builders, with one cast.
  assert.deepEqual(where(/as (unknown as )?PaseoArgv/), ["server/paseo-cli.ts"]);
  const own = files.find(([file]) => file === "server/paseo-cli.ts")![1];
  assert.equal(own.match(/as unknown as PaseoArgv/g)?.length, 1);
  // One run, of the real runner or the one put in its place, on one spec: the program is the constant, the argv the
  // builder's, the environment only the allowed variables. Read as the compiler parses it.
  const code = parseSource("server/paseo-cli.ts", own);
  const runs = nodesIn(code).filter(
    (n): n is ts.CallExpression =>
      ts.isCallExpression(n) && /^(runInGroup|this\.options\.runner)$/.test(printed(n.expression)),
  );
  assert.deepEqual(runs.map(printed), ["this.options.runner(spec)", "runInGroup(spec)"]);
  const specs = initializers(code, "spec");
  assert.equal(specs.length, 1);
  const spec = objectOf(specs[0]);
  assert.deepEqual(
    [spec.get("program"), spec.get("argv"), spec.get("daemonEnv"), spec.get("allowedEnv")],
    ["PASEO_PROGRAM", "argv", "paseoCliEnv(this.options.env)", "ALLOWED_ENV"],
  );
});
