// Builds the plugin with Paseo's own compiler, as the daemon does at install, and fails when a
// bundle is missing. The compiler comes from @getpaseo/server at the version of @getpaseo/plugin in
// package.json, installed once into its own folder (PASEO_COMPILER_DIR, default
// ~/.cache/paseo-compiler/<version>) so it never enters this package's dependencies.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.devDependencies["@getpaseo/plugin"];
const dir = process.env.PASEO_COMPILER_DIR || join(homedir(), ".cache", "paseo-compiler", version);
const compiler = join(dir, "node_modules/@getpaseo/server/dist/server/server/plugins/compiler-build.js");

if (!existsSync(compiler)) {
  console.log(`installing @getpaseo/server@${version} into ${dir}`);
  execFileSync(
    "npm",
    ["install", "--prefix", dir, "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", `@getpaseo/server@${version}`],
    { stdio: "inherit" },
  );
}

const { compileDirectoryPlugin } = await import(pathToFileURL(compiler).href);
const result = await compileDirectoryPlugin(root, version);
const client = result.clientBundle?.length ?? 0;
const server = result.serverBundle?.length ?? 0;
console.log(`client bundle ${client} bytes, server bundle ${server} bytes`);
if (client === 0 || server === 0) {
  console.error("a bundle is missing");
  process.exit(1);
}
