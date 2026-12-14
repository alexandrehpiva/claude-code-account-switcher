#!/usr/bin/env bash
# Smoke test of the BUILT PACKAGE in full isolation.
#
#   pnpm smoke                       # build, pack, install the tarball in a temp prefix, exercise the installed `cca`
#   SMOKE_KEEP=1 pnpm smoke          # keep the temp folder (inputs, outputs, logs) for inspection
#   SMOKE_OUT_DIR=/some/dir pnpm smoke   # write the captured outputs there (default: <temp>/out, removed at the end)
#
# Isolation: every `cca` call runs under `env -i` with HOME, CCA_HOME and CCA_USER_HOME inside the temp folder
# (CCA_USER_HOME is a sub-folder of HOME: `cca` treats a user home equal to the real home as the real account),
# CCA_KEYCHAIN_BACKEND=file (fake items in plain files, never the Keychain) and a PATH that holds only a node link,
# a fake `claude` and the system folders (there is no real `wa` or `claude`). Nothing is written to the real
# ~/.claude-accounts, ~/.claude or launchd; the script checks it at the end by comparing a read-only listing taken
# before and after, and it never runs install-schedule (only their --help, through the command tree). The router
# section starts `cca router serve` on a free loopback port against a local fake Anthropic (a node script) and runs
# `cca router install` / `uninstall` against the temp settings.json only; `launchctl` on the isolated PATH is a
# shim that records its arguments and does nothing, so the real launchd is never touched. On Linux the same holds for
# `systemctl` and `loginctl` (shims on the isolated PATH), so the real systemd user manager is never reached and the
# router checks look at the unit file in the temp home instead of the launchd plist.
#
# Accounts are fictitious (work-a, work-b, personal). Registering a real account needs a browser login, so the
# script writes the file-keychain items and ~/.claude.json files that a login would have produced and then uses the
# real CLI paths (`cca vault import`, `cca accounts`, ...). Usage meter input comes from the rate-limit header file
# that the meter reads (`<CCA_HOME>/meter-input/<account>.txt`).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
REAL_HOME="${HOME:?HOME is not set}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/cca-smoke.XXXXXX")"
TMP="$(cd "$TMP" && pwd -P)"
OUT="${SMOKE_OUT_DIR:-$TMP/out}"
mkdir -p "$OUT" "$TMP/bin" "$TMP/pack" "$TMP/prefix" "$TMP/tmp"
OUT="$(cd "$OUT" && pwd -P)"

PASS=0
FAIL=0
FAILED_CHECKS=()
KEYCHAIN_USER="$(id -un)"
SLOT_SERVICE="Claude Code-credentials"

cleanup() {
  local status=$?
  # Stop any background helper (the slot writer, runs that are still going).
  # shellcheck disable=SC2046
  kill $(jobs -p) 2>/dev/null || true
  # The router runs through a function call, so its job is a subshell: stop the node process itself.
  [[ -n "${ROUTER_NODE_PID:-}" ]] && kill "$ROUTER_NODE_PID" 2>/dev/null || true
  if [[ "${SMOKE_KEEP:-0}" == "1" || $status -ne 0 || $FAIL -ne 0 ]]; then
    echo "Temp folder kept: $TMP"
  else
    rm -rf "$TMP"
  fi
}
trap cleanup EXIT

log() { printf '\n== %s\n' "$*"; }
die() { printf 'smoke: %s\n' "$*" >&2; exit 1; }

check() { # check "description" command...
  local description="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    PASS=$((PASS + 1))
    printf '  ok   %s\n' "$description"
  else
    FAIL=$((FAIL + 1))
    FAILED_CHECKS+=("$description")
    printf '  FAIL %s\n' "$description"
  fi
}

inside_tmp() { case "$1" in "$TMP"/*) return 0 ;; *) return 1 ;; esac; }

# ---------------------------------------------------------------------------------------------------------------
# Real state snapshot (read-only): path, mtime and size of every file in ~/.claude-accounts, plus the launchd
# agents of cca. A scheduled `cca` job of your own machine would show up as a change, so stop it while this runs.
# ---------------------------------------------------------------------------------------------------------------
snapshot_real() {
  local root="$REAL_HOME/.claude-accounts"
  if [[ -e "$root" ]]; then
    if [[ "$(uname)" == "Darwin" ]]; then
      find "$root" -type f -exec stat -f '%N	%m	%z' {} + 2>/dev/null | sort
    else
      find "$root" -type f -exec stat -c '%n	%Y	%s' {} + 2>/dev/null | sort
    fi
  else
    echo "(no ~/.claude-accounts)"
  fi
  ls -1 "$REAL_HOME/Library/LaunchAgents" 2>/dev/null | grep -i 'claude-accounts' || echo "(no cca launch agents)"
  ls -1 "$REAL_HOME/.config/systemd/user" 2>/dev/null | grep -i '^cca-' || echo "(no cca systemd units)"
}

# ---------------------------------------------------------------------------------------------------------------
# Isolated environment
# ---------------------------------------------------------------------------------------------------------------
NODE_BIN="$(command -v node)" || die "node is required"
ln -s "$NODE_BIN" "$TMP/bin/node"
cat >"$TMP/bin/claude" <<'FAKE'
#!/bin/sh
# Fake Claude Code for the smoke test: answers --version and nothing else (usage comes from the header files).
case "$1" in
  --version) echo "2.1.332 (Claude Code)"; exit 0 ;;
  *) exit 1 ;;
esac
FAKE
chmod +x "$TMP/bin/claude"
cat >"$TMP/bin/launchctl" <<'SHIM'
#!/bin/sh
# launchctl shim for the smoke test: records the arguments and does nothing. The real launchd is never reached.
echo "$*" >>"${SMOKE_LAUNCHCTL_LOG:-/dev/null}"
exit 0
SHIM
chmod +x "$TMP/bin/launchctl"
cat >"$TMP/bin/systemctl" <<'SHIM'
#!/bin/sh
# systemctl shim for the smoke test (Linux): records the arguments and does nothing, so every call "works".
echo "$*" >>"${SMOKE_LAUNCHCTL_LOG:-/dev/null}"
exit 0
SHIM
cat >"$TMP/bin/loginctl" <<'SHIM'
#!/bin/sh
# loginctl shim for the smoke test (Linux): lingering is "on", so no warning is printed.
echo yes
SHIM
chmod +x "$TMP/bin/systemctl" "$TMP/bin/loginctl"
if [[ "$(uname)" == "Darwin" ]]; then
  SCHEDULER_SHIM="launchctl"
else
  SCHEDULER_SHIM="systemctl"
fi
SAFE_PATH="$TMP/bin:/usr/bin:/bin"

H=""
use_home() { # use_home <dir>: HOME of the next cca calls
  H="$1"
  inside_tmp "$H" || die "refusing to use a home outside the temp folder: $H"
  mkdir -p "$H"
}

cca_env() {
  [[ -n "$H" ]] || die "no home selected"
  inside_tmp "$H" || die "HOME is outside the temp folder: $H"
  inside_tmp "$H/.claude-accounts" || die "CCA_HOME is outside the temp folder"
  env -i HOME="$H" CCA_HOME="$H/.claude-accounts" CCA_USER_HOME="$H/user-home" CCA_KEYCHAIN_BACKEND=file \
    PATH="$SAFE_PATH" TMPDIR="$TMP/tmp" LANG=C SMOKE_LAUNCHCTL_LOG="${SMOKE_LAUNCHCTL_LOG:-}" "$@"
}
cca() { cca_env "$CCA" "$@"; }

# ---------------------------------------------------------------------------------------------------------------
# Fictitious accounts and the file keychain
# ---------------------------------------------------------------------------------------------------------------
sha256_hex() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1; else sha256sum | cut -d' ' -f1; fi
}

# Path of a file-keychain item: sha256(service NUL account), first 32 hex characters.
item_path() { # item_path <service> <account>
  local digest
  digest="$(printf '%s\0%s' "$1" "$2" | sha256_hex | cut -c1-32)"
  echo "$H/.claude-accounts/lab-keychain/$digest.item"
}

credential_json() { # credential_json <tag> <generation>
  printf '{"claudeAiOauth":{"accessToken":"FICT-ACCESS-%s-%s","refreshToken":"FICT-REFRESH-%s-%s","expiresAt":4102444800000,"scopes":["user:inference"],"subscriptionType":"pro"}}' "$1" "$2" "$1" "$2"
}

oauth_json() { # oauth_json <tag> <n>
  printf '{"accountUuid":"0000aaaa-0000-4000-8000-00000000000%s","emailAddress":"fictitious-%s@example.invalid","organizationUuid":"0000bbbb-0000-4000-8000-00000000000%s","organizationName":"Fictitious Org %s","organizationType":"claude_team","displayName":"Fictitious Name %s","hasExtraUsageEnabled":true}' "$2" "$1" "$2" "$1" "$1"
}

write_item() { # write_item <service> <secret>
  local file
  file="$(item_path "$1" "$KEYCHAIN_USER")"
  mkdir -p "$(dirname "$file")"
  printf '%s' "$2" >"$file.tmp"
  chmod 600 "$file.tmp"
  mv "$file.tmp" "$file"
}

# An account folder as `claude auth login` would leave it: .claude.json with the identity, credential in the keychain.
make_account_folder() { # make_account_folder <tag> <n>
  local dir="$H/acct-$1"
  mkdir -p "$dir"
  printf '{"oauthAccount":%s}\n' "$(oauth_json "$1" "$2")" >"$dir/.claude.json"
  local suffix
  suffix="$(printf '%s' "$dir" | sha256_hex | cut -c1-8)"
  write_item "$SLOT_SERVICE-$suffix" "$(credential_json "$1" 1)"
  echo "$dir"
}

# A little older than the strict recent-write window, so a plain swap is not refused by it.
age_slot() {
  local stamp
  if date -v-1H +%Y%m%d%H%M.%S >/dev/null 2>&1; then stamp="$(date -v-1H +%Y%m%d%H%M.%S)"; else stamp="$(date -d '1 hour ago' +%Y%m%d%H%M.%S)"; fi
  touch -t "$stamp" "$(item_path "$SLOT_SERVICE" "$KEYCHAIN_USER")" "$H/user-home/.claude.json"
}

# Provisions a home: work-a is the active account of the default slot, work-b and personal are stored in the vault.
provision_home() { # provision_home <dir>
  use_home "$1"
  mkdir -p "$H/.claude-accounts" "$H/user-home"
  write_item "$SLOT_SERVICE" "$(credential_json work-a 1)"
  printf '{"oauthAccount":%s,"numStartups":3}\n' "$(oauth_json work-a 1)" >"$H/user-home/.claude.json"
  cca vault import work-a --from slot --label "Work A" >"$OUT/$(basename "$H")-vault-import-work-a.txt"
  local folder
  for pair in "work-b:2" "personal:3"; do
    folder="$(make_account_folder "${pair%%:*}" "${pair##*:}")"
    cca vault import "${pair%%:*}" --from "$folder" --allow-shared-owner --label "${pair%%:*}" \
      >"$OUT/$(basename "$H")-vault-import-${pair%%:*}.txt" 2>&1
  done
  cca accounts set-class personal personal >/dev/null
  age_slot
}

seed_usage() { # seed_usage <account> <five-hour percent> [weekly percent]
  local id="$1" five="$2" week="${3:-20}" now
  now="$(date +%s)"
  mkdir -p "$H/.claude-accounts/meter-input"
  printf 'anthropic-ratelimit-unified-5h-utilization: %s\nanthropic-ratelimit-unified-5h-reset: %s\nanthropic-ratelimit-unified-7d-utilization: %s\nanthropic-ratelimit-unified-7d-reset: %s\n' \
    "$(awk -v p="$five" 'BEGIN { printf "%.2f", p / 100 }')" "$((now + 3 * 3600))" \
    "$(awk -v p="$week" 'BEGIN { printf "%.2f", p / 100 }')" "$((now + 3 * 86400))" \
    >"$H/.claude-accounts/meter-input/$id.txt"
}

slot_holds() { # slot_holds <tag>: does the default slot credential belong to that account?
  grep -q "FICT-ACCESS-$1-" "$(item_path "$SLOT_SERVICE" "$KEYCHAIN_USER")"
}

count_events() { # count_events <reason>
  grep -c "\"reason\":\"$1\"" "$H/.claude-accounts/events.jsonl" 2>/dev/null || true
}

# ---------------------------------------------------------------------------------------------------------------
log "0. Preflight"
inside_tmp "$OUT" || echo "  (outputs go to $OUT, outside the temp folder)"
check "the temp folder is not under the real home state" bash -c "[[ '$TMP' != '$REAL_HOME/.claude'* ]]"
check "$SCHEDULER_SHIM on the isolated PATH is the recording shim, not the real one" bash -c "[[ \"\$(PATH='$SAFE_PATH' command -v $SCHEDULER_SHIM)\" == '$TMP/bin/$SCHEDULER_SHIM' ]]"
check "no real wa or claude on the isolated PATH" bash -c "! PATH='$SAFE_PATH' command -v wa && [[ \"\$(PATH='$SAFE_PATH' command -v claude)\" == '$TMP/bin/claude' ]]"
echo "  temp folder: $TMP (HOME and CCA_HOME of every run live inside it; CCA_KEYCHAIN_BACKEND=file)"
snapshot_real | sort >"$TMP/real-before.txt"
echo "  real state snapshot: $(wc -l <"$TMP/real-before.txt" | tr -d ' ') entries (read only)"

# ---------------------------------------------------------------------------------------------------------------
log "1. Build, pack and install the tarball"
(cd "$ROOT" && pnpm build) >"$OUT/build.txt" 2>&1
TARBALL_NAME="$(cd "$ROOT" && npm pack --ignore-scripts --silent --pack-destination "$TMP/pack" 2>"$OUT/pack-errors.txt" | tail -n1)"
TARBALL="$TMP/pack/$TARBALL_NAME"
check "npm pack produced a tarball" test -f "$TARBALL"
tar -tzf "$TARBALL" >"$OUT/tarball-contents.txt"
check "the tarball has the CLI entry" grep -q 'package/dist/cli/main.js' "$OUT/tarball-contents.txt"
check "the tarball has no source maps, tests or local state" bash -c "! grep -E 'package/(tests|src)/|\\.claude-accounts|\\.env' '$OUT/tarball-contents.txt'"
npm_config_cache="$TMP/npm-cache" HOME="$TMP" npm install --prefix "$TMP/prefix" --no-audit --no-fund --silent "$TARBALL" \
  >"$OUT/npm-install.txt" 2>&1
CCA="$TMP/prefix/node_modules/.bin/cca"
check "the installed cca exists" test -x "$CCA"

# ---------------------------------------------------------------------------------------------------------------
log "2. Command tree (every --help, recursively)"
use_home "$TMP/home-help"
cca_env "$ROOT/scripts/command-tree.sh" "$CCA" "$OUT/help" >"$OUT/command-tree.txt"
echo "  $(grep -vc '^    option' "$OUT/command-tree.txt") commands, saved to command-tree.txt (help texts in help/)"
check "the tree lists the core commands" bash -c "grep -qx status '$OUT/command-tree.txt' && grep -qx 'auto simulate' '$OUT/command-tree.txt' && grep -qx 'vault import' '$OUT/command-tree.txt' && grep -qx 'guard check' '$OUT/command-tree.txt'"
check "the schedule commands are in the tree but only --help was run" grep -qx 'auto install-schedule' "$OUT/command-tree.txt"
check "the smart-swap flags are there" bash -c "grep -q -- '--swap-persist-min' '$OUT/command-tree.txt' && grep -q -- '--limit-hit' '$OUT/command-tree.txt' && grep -q -- '--wait <seconds>' '$OUT/command-tree.txt'"
check "the installed cca answers --help" cca_env "$CCA" --help

# ---------------------------------------------------------------------------------------------------------------
log "3. Accounts, status and the read-only commands"
provision_home "$TMP/home-main"
check "the slot credential is work-a" slot_holds work-a
cca vault list >"$OUT/vault-list.txt"
for id in work-a work-b personal; do check "vault list has $id" grep -q "$id" "$OUT/vault-list.txt"; done
cca accounts list >"$OUT/accounts-list.txt"
check "accounts list shows the personal class" grep -q personal "$OUT/accounts-list.txt"
seed_usage work-a 40
seed_usage work-b 15
seed_usage personal 10
cca status >"$OUT/status.txt"
cca status --json >"$OUT/status.json"
check "status shows the three accounts" bash -c "grep -q work-a '$OUT/status.txt' && grep -q work-b '$OUT/status.txt' && grep -q personal '$OUT/status.txt'"
check "status --json is valid JSON" node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$OUT/status.json"
cca policy init >"$OUT/policy-init.txt"
cca policy show >"$OUT/policy-show.txt"
cca choose "$H/project" >"$OUT/choose.txt"
cca reserve work-b --holder agent --reason smoke --minutes 5 >"$OUT/reserve.txt"
cca release work-b --holder agent >"$OUT/release.txt"
# Vault accounts have no config folder of their own: `env` explains how to use them instead of printing lines.
cca env work-b >"$OUT/env.txt" 2>&1 || true
check "env explains that a vault account is used through a swap" grep -q 'cca swap work-b' "$OUT/env.txt"
cca capabilities --json >"$OUT/capabilities.json"
check "capabilities --json lists the app protocol features" node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (c.version !== 1 || c.protocol !== 1 || !c.features.includes("app-confirm")) process.exit(1)' "$OUT/capabilities.json"
cca settings get thresholdPercent --json >"$OUT/settings-get.json"
check "settings get --json is valid JSON with the default" node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (s.settings[0].key !== "thresholdPercent") process.exit(1)' "$OUT/settings-get.json"
cca settings get nope --json >"$OUT/settings-error.json" 2>/dev/null || true
check "a failure with --json is the error envelope on stdout" node -e 'const e = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (e.error.code !== "unknown-setting") process.exit(1)' "$OUT/settings-error.json"
cca discover --default-slot --json >"$OUT/discover.json"
check "discover --json is valid JSON" node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$OUT/discover.json"
cca swap work-b --dry-run >"$OUT/swap-dry-run.txt"
check "the dry run swapped nothing" slot_holds work-a
cca swap-log >"$OUT/swap-log-empty.txt"
cca guard status >"$OUT/guard-status.txt"
cca run --account work-b -- /usr/bin/true >"$OUT/run.txt" 2>&1 || true

# ---------------------------------------------------------------------------------------------------------------
log "4. auto simulate, for every built-in scenario"
cca auto simulate >"$OUT/simulate-current.txt"
SCENARIOS="$(grep -o '"[a-z0-9-]*"' "$OUT/help/auto__simulate.txt" | tr -d '"' | grep -vx 'choices' | sort -u)"
echo "  scenarios: $(echo $SCENARIOS)"
for scenario in $SCENARIOS; do
  cca auto simulate --scenario "$scenario" >"$OUT/simulate-$scenario.txt"
  cca auto simulate --scenario "$scenario" --json >"$OUT/simulate-$scenario.json"
  check "scenario $scenario prints a decision" grep -qi 'swap\|keep\|wait' "$OUT/simulate-$scenario.txt"
  check "scenario $scenario --json is valid JSON" node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$OUT/simulate-$scenario.json"
done
check "at least the six built-in scenarios ran" test "$(echo $SCENARIOS | wc -w | tr -d ' ')" -ge 6

# ---------------------------------------------------------------------------------------------------------------
log "5. auto enable (against the temp home)"
cca auto --apply --unattended >"$OUT/auto-before-enable.txt" 2>&1 || true
check "an unattended run does nothing before auto is enabled" slot_holds work-a
cca auto enable --authorized-by smoke-test >"$OUT/auto-enable.txt"
cca auto config >"$OUT/auto-config.txt"
cca auto config --json >"$OUT/auto-config.json"
check "auto config shows it is enabled" grep -qi 'enabled\|authorized' "$OUT/auto-config.txt"

# ---------------------------------------------------------------------------------------------------------------
log "6. Unattended swap at 95% with other processes rewriting the slot every 2-3 s (persistent delivery)"
provision_home "$TMP/home-persist"
cca auto enable --authorized-by smoke-test >"$OUT/persist-enable.txt"
seed_usage work-a 95
seed_usage work-b 10
seed_usage personal 20
SLOT_ITEM="$(item_path "$SLOT_SERVICE" "$KEYCHAIN_USER")"
slot_writer() { # rewrites the slot credential with a refreshed token of work-a, every 2.1-2.9 s, while work-a is in the slot
  local n=1
  while grep -q 'FICT-ACCESS-work-a-' "$SLOT_ITEM" 2>/dev/null; do
    n=$((n + 1))
    credential_json work-a "$n" >"$H/.writer.tmp"
    mv "$H/.writer.tmp" "$SLOT_ITEM"
    echo "$(date +%s) write $n" >>"$OUT/persist-writer.log"
    sleep "2.$((RANDOM % 9 + 1))"
  done
  echo "$(date +%s) stopped: the slot no longer holds work-a" >>"$OUT/persist-writer.log"
}
: >"$OUT/persist-writer.log"
slot_writer &
WRITER_PID=$!
sleep 0.4
START="$(date +%s)"
cca auto --apply --unattended >"$OUT/persist-run.txt" 2>&1 || true
ELAPSED=$(($(date +%s) - START))
kill "$WRITER_PID" 2>/dev/null || true
wait "$WRITER_PID" 2>/dev/null || true
cat "$OUT/persist-run.txt"
echo "  the run took ${ELAPSED}s; the writer wrote $(grep -c ' write ' "$OUT/persist-writer.log") times"
check "the swap committed: the slot now holds work-b" slot_holds work-b
check "the swap was delivered before the 5-minute persistence deadline" test "$ELAPSED" -lt 300
check "events.jsonl has one committed swap" test "$(count_events swap-committed)" -eq 1
REFUSALS="$(count_events swap-refused-recent-write)"
echo "  attempts refused because of the rewrites before it committed: $REFUSALS"
check "the rewrites really collided with the first attempt (refused for a recent write)" test "$REFUSALS" -ge 1
cca swap-log >"$OUT/persist-swap-log.txt"
cp "$H/.claude-accounts/events.jsonl" "$OUT/persist-events.jsonl"
check "the swap journal has one committed entry" bash -c "grep -c committed '$OUT/persist-swap-log.txt' | grep -qx 1"

# ---------------------------------------------------------------------------------------------------------------
log "7. Single-flight: 10 simultaneous runs, exactly one committed swap"
provision_home "$TMP/home-flight"
cca auto enable --authorized-by smoke-test >"$OUT/flight-enable.txt"
seed_usage work-a 95
seed_usage work-b 10
seed_usage personal 20
mkdir -p "$OUT/flight"
PIDS=()
for n in 1 2 3 4 5 6 7 8 9 10; do
  if ((n % 2 == 0)); then extra="--limit-hit"; else extra="--scheduled"; fi
  cca auto --apply --unattended "$extra" >"$OUT/flight/run-$n.txt" 2>&1 &
  PIDS+=("$!")
done
for pid in "${PIDS[@]}"; do wait "$pid" || true; done
COMMITTED="$(count_events swap-committed)"
echo "  committed swap events: $COMMITTED; superseded/busy: $(count_events run-lock-superseded)/$(count_events run-lock-busy)"
check "exactly one committed swap among 10 simultaneous runs" test "$COMMITTED" -eq 1
check "the slot holds work-b" slot_holds work-b
cca swap-log >"$OUT/flight-swap-log.txt"
cp "$H/.claude-accounts/events.jsonl" "$OUT/flight-events.jsonl"
check "the journal has exactly one committed entry" bash -c "grep -c committed '$OUT/flight-swap-log.txt' | grep -qx 1"
check "no run lock is left behind" test ! -e "$H/.claude-accounts/auto-run.lock"
check "no secret reached the captured outputs" bash -c "! grep -rl 'FICT-ACCESS\\|FICT-REFRESH' '$OUT' --include='*.txt' --include='*.json' --include='*.jsonl' | grep -v 'persist-writer.log'"

# ---------------------------------------------------------------------------------------------------------------
log "8. Local router: passthrough, plan-limit attribution, refusals, install/uninstall (temp home, fake Anthropic)"
command -v curl >/dev/null 2>&1 || die "curl is required for the router section"
REAL_SETTINGS="$REAL_HOME/.claude/settings.json"
REAL_SETTINGS_BEFORE="$( (shasum -a 256 "$REAL_SETTINGS" 2>/dev/null || echo none) | cut -d' ' -f1)"
provision_home "$TMP/home-router"
ROUTER_HOME="$H"
RLOG="$H/.claude-accounts/router.log"
export SMOKE_LAUNCHCTL_LOG="$OUT/router-launchctl-calls.txt"
: >"$SMOKE_LAUNCHCTL_LOG"
FAKE_PORT_FILE="$TMP/fake-port"
FAKE_REQUESTS="$OUT/router-fake-requests.jsonl"
FAKE_RELEASE="$TMP/fake-release"
: >"$FAKE_REQUESTS"
node "$ROOT/scripts/smoke-fake-anthropic.mjs" "$FAKE_PORT_FILE" "$FAKE_REQUESTS" "$FAKE_RELEASE" &
FAKE_PID=$!
for _ in $(seq 1 50); do [[ -s "$FAKE_PORT_FILE" ]] && break; sleep 0.1; done
FAKE_PORT="$(cat "$FAKE_PORT_FILE")"
check "the fake Anthropic is listening on a loopback port" test -n "$FAKE_PORT"
ROUTER_PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
printf '{"version":1,"port":%s}\n' "$ROUTER_PORT" >"$H/.claude-accounts/router.json"

# The upstream override is only accepted on a loopback http address.
cca_env CCA_ROUTER_UPSTREAM_URL=https://evil.example "$CCA" router serve >"$OUT/router-serve-refused.txt" 2>&1 && REFUSED_RC=0 || REFUSED_RC=$?
check "serve refuses an upstream that is not loopback" bash -c "[[ $REFUSED_RC -ne 0 ]] && grep -q CCA_ROUTER_UPSTREAM_URL '$OUT/router-serve-refused.txt'"

cca_env CCA_ROUTER_UPSTREAM_URL="http://127.0.0.1:$FAKE_PORT" "$CCA" router serve >"$OUT/router-serve.txt" 2>&1 &
ROUTER_PID=$!
for _ in $(seq 1 50); do curl -fs "http://127.0.0.1:$ROUTER_PORT/_cca/health" >/dev/null 2>&1 && break; sleep 0.1; done
RBASE="http://127.0.0.1:$ROUTER_PORT"
ROUTER_NODE_PID="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid)' "$H/.claude-accounts/router-state.json")"
check "the router node process is running" kill -0 "$ROUTER_NODE_PID"

curl -s "$RBASE/_cca/health" >"$OUT/router-health.json"
check "the health path answers with the router service name" bash -c "grep -q '\"service\":\"cca-router\"' '$OUT/router-health.json'"
check "the router listens on loopback only" bash -c "lsof -nP -iTCP:$ROUTER_PORT -sTCP:LISTEN 2>/dev/null | grep -q '127.0.0.1:$ROUTER_PORT' || ! command -v lsof"

# Passthrough: the request reaches the fake with headers and body intact, the answer comes back unchanged.
BODY='{"model":"fictitious","messages":[{"role":"user","content":"hello"}]}'
BODY_SHA="$(printf '%s' "$BODY" | sha256_hex)"
curl -s -D "$OUT/router-pass-headers.txt" -o "$OUT/router-pass-body.txt" -X POST "$RBASE/v1/messages?beta=true" \
  -H 'authorization: Bearer FICT-ACCESS-router-1' -H 'anthropic-beta: smoke-beta-1' -H 'x-smoke-custom: kept' \
  -H 'content-type: application/json' --data-binary "$BODY"
check "the answer comes back unchanged (status, upstream header, body)" bash -c "head -1 '$OUT/router-pass-headers.txt' | grep -q ' 200' && grep -qi '^x-fake-upstream: 1' '$OUT/router-pass-headers.txt' && grep -q '\"receivedBytes\":${#BODY}' '$OUT/router-pass-body.txt'"
check "the fake saw the client's authorization, beta and custom headers and the exact body" bash -c "node -e '
const l=require(\"fs\").readFileSync(process.argv[1],\"utf8\").trim().split(\"\\n\").map(JSON.parse).at(-1);
process.exit(l.url===\"/v1/messages?beta=true\"&&l.authorization===\"Bearer FICT-ACCESS-router-1\"&&l.anthropicBeta===\"smoke-beta-1\"&&l.custom===\"kept\"&&l.bodySha256===process.argv[2]&&l.host===\"127.0.0.1:$FAKE_PORT\"?0:1)' '$FAKE_REQUESTS' '$BODY_SHA'"

# SSE streams through: the first chunk arrives long before the end (the fake sends one event every 300 ms, 4 events).
node "$ROOT/scripts/smoke-sse-client.mjs" "$ROUTER_PORT" /v1/messages >"$OUT/router-sse.txt"
echo "  $(cat "$OUT/router-sse.txt")"
check "the SSE response is streamed, not buffered (first chunk well before the end)" bash -c "
read -r first total chunks < <(sed -E 's/first=([0-9]+) total=([0-9]+) chunks=([0-9]+)/\1 \2 \3/' '$OUT/router-sse.txt')
[[ \$chunks -ge 4 && \$((total - first)) -ge 600 ]]"

# A burst 429 (no plan headers) is passed through as such.
curl -s -D "$OUT/router-burst-headers.txt" -o /dev/null -X POST "$RBASE/v1/messages" -H 'x-fake-mode: burst' --data-binary '{}'
check "a burst 429 passes through with its retry-after" bash -c "head -1 '$OUT/router-burst-headers.txt' | grep -q ' 429' && grep -qi '^retry-after: 2' '$OUT/router-burst-headers.txt'"

wait_decision() { # wait_decision <reason> <expected count>: waits for the router.log to hold that many lines with the reason
  for _ in $(seq 1 100); do
    [[ "$(grep -c "\"reason\":\"$1\"" "$RLOG" 2>/dev/null || true)" -ge "$2" ]] && return 0
    sleep 0.1
  done
  return 1
}
plan_limit_request() { # plan_limit_request <mode> <out-prefix>
  curl -s -D "$OUT/$2-headers.txt" -o "$OUT/$2-body.txt" -X POST "$RBASE/v1/messages" -H "x-fake-mode: $1" --data-binary '{}'
}
refresh_usage() { rm -f "$H/.claude-accounts/usage-cache.json"; cca status >/dev/null; } # re-measures every account (the meter-input files) and refills usage-cache.json

# Plan limit, nobody else has headroom: the 429 is passed through intact and the reason says there was no slack.
seed_usage work-a 100 100
seed_usage work-b 100 100
seed_usage personal 100 100
refresh_usage
plan_limit_request plan-limit router-limit-noslack
check "the plan-limit 429 reaches the client intact (status, claim header, body)" bash -c "head -1 '$OUT/router-limit-noslack-headers.txt' | grep -q ' 429' && grep -qi '^anthropic-ratelimit-unified-representative-claim: five_hour' '$OUT/router-limit-noslack-headers.txt' && grep -q 'usage limit reached' '$OUT/router-limit-noslack-body.txt'"
check "router.log records plan-limit-no-slack-passthrough when no account has headroom" wait_decision plan-limit-no-slack-passthrough 1

# Plan limit, another account has headroom: passed through, reason says slack was available.
seed_usage work-b 10 10
refresh_usage
plan_limit_request plan-limit router-limit-slack
check "router.log records plan-limit-slack-available when another account has headroom" wait_decision plan-limit-slack-available 1

# Attribution: the request leaves with work-a, the slot is swapped to work-b while it is in flight, then the 429 comes
# back. It belongs to work-a. Wrongly charged to the now-active work-b, there would be no headroom left (work-a and
# personal are full), and the reason would be no-slack; correctly attributed, work-b is fine: slack available.
rm -f "$FAKE_RELEASE"
curl -s -o "$OUT/router-attr-body.txt" -D "$OUT/router-attr-headers.txt" -X POST "$RBASE/v1/messages" -H 'x-fake-mode: hold' --data-binary '{}' &
HOLD_PID=$!
sleep 0.5
check "work-a is in the slot when the request leaves" slot_holds work-a
cca swap work-b >"$OUT/router-attr-swap.txt" 2>&1 || true
check "the slot was swapped to work-b while the request is in flight" slot_holds work-b
touch "$FAKE_RELEASE"
wait "$HOLD_PID" || true
check "the held 429 still reaches the client intact" bash -c "head -1 '$OUT/router-attr-headers.txt' | grep -q ' 429'"
check "the 429 was charged to the account that sent it (slack available, not no-slack)" wait_decision plan-limit-slack-available 2
check "no extra no-slack decision was recorded for the swapped account" test "$(grep -c '"reason":"plan-limit-no-slack-passthrough"' "$RLOG")" -eq 1

# Refusals.
check "a foreign Origin is refused (403)" bash -c "[[ \"\$(curl -s -o /dev/null -w '%{http_code}' -H 'Origin: https://evil.example' '$RBASE/v1/models')\" == 403 ]]"
check "a foreign Host is refused (403)" bash -c "[[ \"\$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' '$RBASE/v1/models')\" == 403 ]]"
check "an absolute-form request target is refused" bash -c "[[ \"\$(curl -s -o /dev/null -w '%{http_code}' --request-target 'http://evil.example/v1/models' '$RBASE')\" == 400 ]]"
check "the refused requests never reached the fake upstream" bash -c "! grep -q 'evil.example' '$FAKE_REQUESTS'"

# router status against the running router.
cca router status >"$OUT/router-status.txt" || true
cca router status --json >"$OUT/router-status.json" || true
check "router status says the router is up and shows the last decision" bash -c "grep -q 'UP on port $ROUTER_PORT' '$OUT/router-status.txt' && grep -q 'reason plan-limit' '$OUT/router-status.txt'"
check "router status --json is valid and up" node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j.up===true&&j.installedInSettings===false?0:1)' "$OUT/router-status.json"

# install / uninstall against the temp settings.json only.
mkdir -p "$H/user-home/.claude"
printf '{"hooks":{"Stop":[]},"env":{"FOO":"bar"}}\n' >"$H/user-home/.claude/settings.json"
cp "$H/user-home/.claude/settings.json" "$OUT/router-settings-original.json"
cca router install >"$OUT/router-install.txt" 2>&1
cca router status >"$OUT/router-status-installed.txt" || true
check "install points the temp settings.json at the router with the first-party flag, keeping the rest" node -e '
const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
process.exit(s.env.ANTHROPIC_BASE_URL==="http://127.0.0.1:"+process.argv[2]&&s.env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL==="1"&&s.env.FOO==="bar"&&Array.isArray(s.hooks.Stop)?0:1)' "$H/user-home/.claude/settings.json" "$ROUTER_PORT"
if [[ "$SCHEDULER_SHIM" == "launchctl" ]]; then
check "install wrote the launchd plist inside the temp home" test -f "$H/user-home/Library/LaunchAgents/com.claude-accounts.router.plist"
check "the plist carries no upstream override and no token" bash -c "! grep -qE 'CCA_ROUTER_UPSTREAM_URL|FICT-|sk-ant' '$H/user-home/Library/LaunchAgents/com.claude-accounts.router.plist'"
check "launchctl was only ever the shim (bootstrap recorded)" grep -q 'bootstrap' "$SMOKE_LAUNCHCTL_LOG"
check "router status reports installed and scheduled" bash -c "grep -q 'Installed in settings.json: yes' '$OUT/router-status-installed.txt' && grep -q 'launchd schedule: installed' '$OUT/router-status-installed.txt'"
else
ROUTER_UNIT="$H/user-home/.config/systemd/user/cca-router.service"
check "install wrote the systemd user unit inside the temp home" test -f "$ROUTER_UNIT"
check "the unit restarts the router and carries no upstream override and no token" bash -c "grep -q 'Restart=always' '$ROUTER_UNIT' && ! grep -qE 'CCA_ROUTER_UPSTREAM_URL|FICT-|sk-ant' '$ROUTER_UNIT'"
check "systemctl was only ever the shim (enable recorded)" grep -q 'enable cca-router.service' "$SMOKE_LAUNCHCTL_LOG"
check "router status reports installed and scheduled" bash -c "grep -q 'Installed in settings.json: yes' '$OUT/router-status-installed.txt' && grep -q 'systemd schedule: installed' '$OUT/router-status-installed.txt'"
fi
cca router uninstall >"$OUT/router-uninstall.txt" 2>&1
check "uninstall gives the temp settings.json back (same content as before the install)" node -e '
const fs=require("fs");const same=JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1],"utf8")))===JSON.stringify(JSON.parse(fs.readFileSync(process.argv[2],"utf8")));process.exit(same?0:1)' "$OUT/router-settings-original.json" "$H/user-home/.claude/settings.json"
if [[ "$SCHEDULER_SHIM" == "launchctl" ]]; then
check "uninstall removed the plist and recorded a bootout" bash -c "[[ ! -e '$H/user-home/Library/LaunchAgents/com.claude-accounts.router.plist' ]] && grep -q bootout '$SMOKE_LAUNCHCTL_LOG'"
else
check "uninstall removed the unit and recorded a disable" bash -c "[[ ! -e '$ROUTER_UNIT' ]] && grep -q 'disable --now cca-router.service' '$SMOKE_LAUNCHCTL_LOG'"
fi
REAL_SETTINGS_AFTER="$( (shasum -a 256 "$REAL_SETTINGS" 2>/dev/null || echo none) | cut -d' ' -f1)"
check "the real ~/.claude/settings.json is untouched" test "$REAL_SETTINGS_BEFORE" = "$REAL_SETTINGS_AFTER"

# Upstream down: a clear error in Anthropic's format, recorded as upstream-error.
kill "$FAKE_PID" 2>/dev/null || true
wait "$FAKE_PID" 2>/dev/null || true
curl -s -o "$OUT/router-down-body.txt" -w '%{http_code}' -X POST "$RBASE/v1/messages" --data-binary '{}' >"$OUT/router-down-status.txt"
check "an unreachable upstream gives a clear 502 in Anthropic's error format" bash -c "[[ \"\$(cat '$OUT/router-down-status.txt')\" == 502 ]] && grep -q 'The cca router could not reach Anthropic' '$OUT/router-down-body.txt' && grep -q '\"type\":\"error\"' '$OUT/router-down-body.txt'"
check "router.log records upstream-error" wait_decision upstream-error 1

# Logs: events only, private file, no credential anywhere.
kill "$ROUTER_NODE_PID" 2>/dev/null || true
wait "$ROUTER_PID" 2>/dev/null || true
for _ in $(seq 1 50); do kill -0 "$ROUTER_NODE_PID" 2>/dev/null || break; sleep 0.1; done
check "the router stopped on SIGTERM" bash -c "! kill -0 $ROUTER_NODE_PID 2>/dev/null"
ROUTER_NODE_PID=""
cp "$RLOG" "$OUT/router.log"
cp "$H/.claude-accounts/router-state.json" "$OUT/router-state.json"
check "router.log holds no credential, header value or body" bash -c "! grep -qE 'FICT-ACCESS|Bearer|smoke-beta|hello' '$OUT/router.log' '$OUT/router-state.json'"
check "router.log is private (0600) and every line is valid JSON" bash -c "[[ \"\$(stat -c %a '$RLOG' 2>/dev/null || stat -f %Lp '$RLOG')\" == 600 ]] && node -e 'require(\"fs\").readFileSync(process.argv[1],\"utf8\").trim().split(\"\\n\").forEach(l=>JSON.parse(l))' '$RLOG'"

# ---------------------------------------------------------------------------------------------------------------
log "9. The real state was not touched"
snapshot_real | sort >"$TMP/real-after.txt"
# Files that differ between the two snapshots. A change in a file that no isolated run of this script ever creates
# (for example the log of an unrelated service that lives in the same folder) is reported but is not ours; a change
# in a file with the same relative name as one the isolated runs write (accounts.json, auto-state.json, ...) fails.
comm -3 "$TMP/real-before.txt" "$TMP/real-after.txt" | sed 's/^[[:space:]]*//' | cut -f1 | sort -u >"$OUT/real-state-changed.txt"
(cd "$TMP" && find home-*/.claude-accounts -type f | sed 's|^home-[^/]*/\.claude-accounts/||' | sort -u) >"$TMP/our-names.txt"
CONFLICTS=0
# Every router this script started is gone by now. One that is still running belongs to the machine's own setup
# and keeps writing its router.log and router-state.json in the real folder.
if pgrep -f 'router serve' >/dev/null 2>&1; then LIVE_ROUTER=1; else LIVE_ROUTER=0; fi
while IFS= read -r changed; do
  [[ -z "$changed" ]] && continue
  relative="${changed#"$REAL_HOME"/.claude-accounts/}"
  if [[ "$LIVE_ROUTER" == 1 && ( "$relative" == router.log || "$relative" == router-state.json ) ]]; then
    echo "  changed by a router process that is running on this machine (not started by this script): $changed"
  elif grep -Fxq -- "$relative" "$TMP/our-names.txt" || [[ "$relative" == "$changed" ]]; then
    echo "  CHANGED, same name as a file the smoke test writes: $changed"
    CONFLICTS=$((CONFLICTS + 1))
  else
    echo "  changed, not a file this script ever creates (another process of yours): $changed"
  fi
done <"$OUT/real-state-changed.txt"
check "no file the smoke test writes changed in the real ~/.claude-accounts, and no cca launch agent changed" test "$CONFLICTS" -eq 0

printf '\nsmoke: %d checks passed, %d failed. Outputs: %s\n' "$PASS" "$FAIL" "$OUT"
if ((FAIL > 0)); then
  printf 'failed:\n'
  printf '  - %s\n' "${FAILED_CHECKS[@]}"
  exit 1
fi
