#!/bin/sh
# Collects what changed upstream since the last run, for the upstream-watch skill:
#   Paseo     getpaseo/paseo tags vX.Y.Z (baseline: @getpaseo/plugin in package.json)
#   Infisical Infisical/infisical tags vX.Y.Z (backend and docs of Agent Vault)
#   Infisical-CLI Infisical/cli tags vX.Y.Z (the Agent Vault proxy, packages/agentvault)
# and builds the plugin in a throwaway copy against the newest @getpaseo/plugin (install, typecheck,
# check:rules when present, tests, build check, `npm audit --omit=dev`), each step `GREEN <step>` or
# `RED <step>`. An upstream that cannot be read prints `<UPSTREAM> ERROR` (PASEO, INFISICAL,
# INFISICAL-CLI); a failure of the copy itself prints `BUILD ERROR`.
#
# Usage: collect.sh [update]. Monthly runs start each upstream at its tag in state.json; `update` (before
# raising the Paseo version) starts Paseo at the @getpaseo/plugin version in package.json instead.
#
# Runs nothing from the upstream sources it fetches. The exceptions are the newest @getpaseo/plugin
# and the matching @getpaseo/server compiler from npm, installed with --ignore-scripts into the throwaway
# copy and tmp/upstream-watch/compiler, which the plugin's own tests and build check load, as a user's
# Paseo would. Writes only to tmp/upstream-watch/ of the main checkout (git-ignored): the
# bare clones, copy/, compiler/ and run/. It never writes state.json; the skill does that at the end of a run.
#
# Network: github.com, api.github.com (unauthenticated) and registry.npmjs.org, directly, not through
# the Agent Vault proxy (its GitHub service does not allow repositories outside mygrexit).
set -u
mode=${1:-monthly}

# Releases out when the watch was set up; docs/infisical-api.md was checked in the same month.
INFISICAL_BASELINE=v0.167.23
CLI_BASELINE=v0.45.19

main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
work="$main/tmp/upstream-watch"
run="$work/run"
mkdir -p "$work"
rm -rf "$run"
mkdir -p "$run"

state() { # key
  [ -f "$work/state.json" ] || return 0
  node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'))[process.argv[2]] || ''" "$work/state.json" "$1"
}
paseo_baseline=$(node -p "require(process.argv[1]).devDependencies['@getpaseo/plugin']" "$main/package.json")

# new_tags name url from -> sets $repo, writes $run/<name>-new.txt (stable tags after $from, oldest first)
new_tags() {
  repo="$work/$1.git"
  if [ ! -d "$repo" ]; then
    git clone --quiet --bare --filter=blob:none "$2" "$repo" || return 1
  fi
  git -C "$repo" fetch --quiet --force --tags origin || return 1
  git -C "$repo" tag -l 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V > "$run/$1-tags.txt"
  grep -qx "$3" "$run/$1-tags.txt" || { echo "ERROR: tag $3 not found in $2"; return 1; }
  sed -n "/^$(printf '%s' "$3" | sed 's/\./\\./g')\$/,\$p" "$run/$1-tags.txt" | sed 1d > "$run/$1-new.txt"
}

# diff_to name from to out paths... (tests left out)
diff_to() {
  r="$work/$1.git"; from=$2; to=$3; out=$4; shift 4
  git -C "$r" diff "$from" "$to" -- "$@" ':(exclude)*.test.ts' ':(exclude)*.spec.ts' ':(exclude)*_test.go' \
    > "$run/$out" || return 1
  printf '  %-24s %6s lines\n' "$out" "$(wc -l < "$run/$out")"
  git -C "$r" diff --stat=160 "$from" "$to" -- "$@" ':(exclude)*.test.ts' ':(exclude)*.spec.ts' \
    ':(exclude)*_test.go' | sed 's/^/    /'
}

# hits any removed diffs... -> changed lines as "file: +line", cut to 220 characters: added or removed
# lines matching $any, and removed lines matching $removed (names too common to follow every addition).
hits() {
  any=$1; removed=$2; shift 2
  awk -v any="$any" -v removed="$removed" '
    /^\+\+\+ b\// { file = substr($0, 7); next }
    /^--- / { next }
    /^[+-]/ && ($0 ~ any || (/^-/ && $0 ~ removed)) { print file ": " substr($0, 1, 220) }
  ' "$@"
}

# notes owner/repo newtags out -> tag, date and the lines of each new release note that match $NOTE_RE
NOTE_RE='agent.?vault|universal.?auth|machine.?identit|proxy|plugin|hook|breaking|security|deprecat|remov'
notes() {
  curl -fsS --max-time 30 "https://api.github.com/repos/$1/releases?per_page=100" > "$run/$3.json" \
    || { echo "  WARN: release notes of $1 not read (api.github.com)"; return 0; }
  node -e '
    const fs = require("fs");
    const [file, tagsFile, re] = process.argv.slice(1);
    const tags = new Set(fs.readFileSync(tagsFile, "utf8").split("\n").filter(Boolean));
    const rx = new RegExp(re, "i");
    for (const r of JSON.parse(fs.readFileSync(file, "utf8"))) {
      if (!tags.has(r.tag_name)) continue;
      console.log(`## ${r.tag_name} ${r.published_at}`);
      for (const l of (r.body || "").split("\n")) if (rx.test(l)) console.log(l.slice(0, 300));
    }' "$run/$3.json" "$2" "$NOTE_RE" > "$run/$3.txt"
  printf '  %-24s %6s lines\n' "$3.txt" "$(wc -l < "$run/$3.txt")"
}

# What the plugin uses from Paseo (server/plugin.ts, index.*, shared/, client/; see SKILL.md step 2).
PASEO_ANY='addHook|agent\.open\.before|terminal\.create\.before|command\.run\.before|workspace\.create\.after|agent\.close\.after|agent\.archive\.after|registerSettings|defineSettings|defineRpc|setMetadata|reload\(|untrusted|purpose|PASEO_HOME|plugin-?data|dataDir|SIGTERM|shutdown|useRpc|useSettings|useProjects?\b|useWorkspace|useToast|Settings(Action|Card|Row|Switch|Input)|WorkspaceRowBadge|PluginTheme|PluginSurfaceProps|PluginWorkspace|PluginServerContext|PluginHookContext|PluginClientContext|agent\.turn\.after|agent\.turn\.before|outcome|runtimeInfo|registerUsageSource|Usage(Report|Window|Detail|Account|Scope|Source)|runsOutAt|cacheTtlMs|notifications|addSettingsScreen|openSettings|SettingsSelect|scope: "device"'
PASEO_REMOVED='export |handle|workspaces|agents|env|stop'

# --- Paseo ---------------------------------------------------------------------------------------
paseo_side() {
  last=$(state paseo); from=${last:-v$paseo_baseline}
  [ "$mode" = update ] && from=v$paseo_baseline
  echo "PASEO baseline v$paseo_baseline (package.json), last checked: ${last:-none}, mode $mode, from $from"
  new_tags paseo https://github.com/getpaseo/paseo.git "$from" || return 1
  if [ ! -s "$run/paseo-new.txt" ]; then echo "PASEO new releases: none"; return 0; fi
  newest=$(tail -n 1 "$run/paseo-new.txt")
  echo "PASEO new releases: $(tr '\n' ' ' < "$run/paseo-new.txt")"
  echo "PASEO range $from..$newest, newest: $newest"
  diff_to paseo "$from" "$newest" paseo-plugin-api.diff packages/plugin/src || return 1
  diff_to paseo "$from" "$newest" paseo-protocol.diff packages/protocol/src || return 1
  diff_to paseo "$from" "$newest" paseo-host.diff packages/server/src/server/plugins || return 1
  hits "$PASEO_ANY" "$PASEO_REMOVED" "$run"/paseo-*.diff > "$run/paseo-hits.txt"
  printf '  %-24s %6s lines\n' paseo-hits.txt "$(wc -l < "$run/paseo-hits.txt")"
  notes getpaseo/paseo "$run/paseo-new.txt" paseo-notes
}

# The committed plugin, built in a throwaway copy against the newest @getpaseo/plugin. Each step prints
# `GREEN <step>` or `RED <step>`; skipped (except the audit) when the newest version is the one in package.json.
step() { # name file command...
  name=$1; file=$2; shift 2
  if (cd "$copy" && "$@") > "$run/$file" 2>&1; then echo "GREEN $name"
  else echo "RED $name (exit $?, $file)"; return 1; fi
}
build() {
  audit
  latest=$(npm view @getpaseo/plugin dist-tags.latest 2>/dev/null) || { echo "PASEO ERROR: npm view @getpaseo/plugin failed (registry.npmjs.org)"; return 0; }
  echo "BUILD @getpaseo/plugin newest on npm: $latest (package.json: $paseo_baseline)"
  if [ "$latest" = "$paseo_baseline" ]; then echo "BUILD skipped, same version"; return 0; fi
  copy="$work/copy"
  rm -rf "$copy"; mkdir -p "$copy"
  git -C "$main" archive HEAD | tar -x -C "$copy" || return 1
  if [ -d "$main/node_modules" ]; then cp -R "$main/node_modules" "$copy/node_modules"
  else (cd "$copy" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error) || return 1
  fi
  # --save-exact so the copy's package.json names the new version, which build:check compiles with.
  step install build-install.txt npm install --save-dev --save-exact --ignore-scripts --no-audit --no-fund \
    --loglevel=error "@getpaseo/plugin@$latest" || { rm -rf "$copy"; return 0; }
  step typecheck build-typecheck.txt npx tsc --noEmit || true
  if node -e 'process.exit(require("./package.json").scripts["check:rules"] ? 0 : 1)' 2>/dev/null; then
    step check:rules build-rules.txt npm run check:rules || true
  fi
  step tests build-test.txt npm test || true
  step build:check build-check.txt env PASEO_COMPILER_DIR="$work/compiler/$latest" npm run build:check || true
  rm -rf "$copy"
}

audit() {
  (cd "$main" && npm audit --omit=dev --audit-level=high --json) > "$run/audit.json" 2>/dev/null
  node -e '
    const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (!a.metadata) { console.log("BUILD ERROR: audit not read: " + JSON.stringify(a.error || a).slice(0, 200)); process.exit(0); }
    const v = a.metadata.vulnerabilities;
    console.log(`${v.high + v.critical ? "RED" : "GREEN"} audit (high ${v.high}, critical ${v.critical}, audit.json)`);' "$run/audit.json"
}

# --- Infisical backend and docs, and the proxy in the CLI -----------------------------------------
# What the plugin uses from Infisical and the proxy (docs/infisical-api.md; see SKILL.md step 2).
INFISICAL_ANY='url: "|universal-auth|/revoke|"mine"|totalCount|hostPattern|accessBundles|ServiceNotGranted|ServiceHostConflict|ProjectMembershipNotFound|ValidationFailure|RateLimit|rateLimit|writeLimit|x-agent-vault|X-Agent-Vault|session_invalid|host_not_allowed|brokered|passthrough|[Pp]oll[A-Z_ ]?[Ii]nterval|deprecat|BREAKING'
INFISICAL_REMOVED='metadata|ttl|label|expiresAt|token|projectId|offset|limit|status|scope|services|revoke|poll|blocked|certificate'
infisical_side() {
  last=$(state infisical); from=${last:-$INFISICAL_BASELINE}
  echo "INFISICAL baseline $INFISICAL_BASELINE, last checked: ${last:-none}"
  new_tags infisical https://github.com/Infisical/infisical.git "$from" || return 1
  if [ ! -s "$run/infisical-new.txt" ]; then echo "INFISICAL new releases: none"; return 0; fi
  newest=$(tail -n 1 "$run/infisical-new.txt")
  echo "INFISICAL new releases: $(wc -l < "$run/infisical-new.txt") ($(head -n 1 "$run/infisical-new.txt") .. $newest)"
  echo "INFISICAL range $from..$newest, newest: $newest"
  R=backend/src/ee/routes/v1/agent-vault-routers
  diff_to infisical "$from" "$newest" infisical-api.diff \
    $R/agent-vault-session-router.ts $R/agent-vault-service-router.ts $R/agent-vault-schemas.ts \
    $R/agent-vault-router-fns.ts backend/src/server/routes/v1/identity-universal-auth-router.ts \
    backend/src/ee/services/agent-vault-session/agent-vault-session-service.ts \
    backend/src/ee/services/agent-vault-session/agent-vault-session-types.ts \
    backend/src/server/config/rateLimiter.ts || return 1
  D=docs/documentation/platform/agent-vault
  diff_to infisical "$from" "$newest" infisical-docs.diff \
    $D/sessions.mdx $D/create-a-session.mdx $D/revoke-a-session.mdx $D/proxies.mdx $D/certificate-trust.mdx \
    $D/access-bundles.mdx $D/access-control.mdx $D/how-it-works.mdx \
    docs/api-reference/endpoints/agent-vault-sessions docs/api-reference/endpoints/agent-vault-services || return 1
  # Docs prose changes wording often: only the names in $INFISICAL_ANY count there.
  { hits "$INFISICAL_ANY" "$INFISICAL_REMOVED" "$run/infisical-api.diff"
    hits "$INFISICAL_ANY" 'a^' "$run/infisical-docs.diff"; } > "$run/infisical-hits.txt"
  printf '  %-24s %6s lines\n' infisical-hits.txt "$(wc -l < "$run/infisical-hits.txt")"
  notes Infisical/infisical "$run/infisical-new.txt" infisical-notes
}

cli_side() {
  last=$(state infisical-cli); from=${last:-$CLI_BASELINE}
  echo "INFISICAL-CLI baseline $CLI_BASELINE, last checked: ${last:-none}"
  new_tags infisical-cli https://github.com/Infisical/cli.git "$from" || return 1
  if [ ! -s "$run/infisical-cli-new.txt" ]; then echo "INFISICAL-CLI new releases: none"; return 0; fi
  newest=$(tail -n 1 "$run/infisical-cli-new.txt")
  echo "INFISICAL-CLI new releases: $(tr '\n' ' ' < "$run/infisical-cli-new.txt")"
  echo "INFISICAL-CLI range $from..$newest, newest: $newest"
  diff_to infisical-cli "$from" "$newest" infisical-cli-proxy.diff \
    packages/agentvault ':(exclude)packages/agentvault/llm_*' ':(exclude)packages/agentvault/mcp_*' \
    ':(exclude)packages/agentvault/skill*' ':(exclude)packages/agentvault/session_log*' \
    'packages/cmd/agent_vault*.go' || return 1
  hits "$INFISICAL_ANY" "$INFISICAL_REMOVED" "$run/infisical-cli-proxy.diff" > "$run/infisical-cli-hits.txt"
  printf '  %-24s %6s lines\n' infisical-cli-hits.txt "$(wc -l < "$run/infisical-cli-hits.txt")"
  notes Infisical/cli "$run/infisical-cli-new.txt" infisical-cli-notes
}

paseo_side || echo "PASEO ERROR: check not possible (see the lines above)"
infisical_side || echo "INFISICAL ERROR: check not possible (see the lines above)"
cli_side || echo "INFISICAL-CLI ERROR: check not possible (see the lines above)"
build || echo "BUILD ERROR: check not possible (see the lines above)"
echo "files in $run"
