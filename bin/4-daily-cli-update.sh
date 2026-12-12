#!/usr/bin/env bash
# Daily check for newer Codex / Claude / Copilot / Freebuff CLIs on npm. When there is one, runs bin/3-oc-deploy.sh,
# which pins the new versions, bumps the AJMCP patch version, commits, pushes, rebuilds and deploys.
#
#   ./bin/4-daily-cli-update.sh install     run it automatically on this Mac, once a day
#   ./bin/4-daily-cli-update.sh uninstall   stop doing that (the LaunchAgent goes to the Trash)
#   ./bin/4-daily-cli-update.sh status      installed? last result?
#   ./bin/4-daily-cli-update.sh check       say what it would do now; changes nothing
#   ./bin/4-daily-cli-update.sh run         check and deploy now
#
# launchd starts "auto" every hour; it stops at once when today's check is already done. Hourly, so a Mac that was
# asleep, offline or not logged in to OpenShift catches up the same day.
# Never deploys unfinished work: it only runs on a clean main branch with nothing unreleased.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# launchd does not load nvm: when the node on PATH is missing or does not start, use the newest nvm one that does.
if ! (node --version) >/dev/null 2>&1; then
  for dir in $(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -rV); do
    if "$dir/node" --version >/dev/null 2>&1; then export PATH="$dir:$PATH"; break; fi
  done
fi

LABEL="com.ajmcp.daily-cli-update"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/Library/Logs/ajmcp-cli-update"
LOG="$STATE/update.log"        # one line per result
DEPLOY_LOG="$STATE/deploy.log" # full output of the last deploy
TODAY="$(date +%Y-%m-%d)"
MODE="${1:-}"

say() {
  echo "$1"
  [[ "$MODE" == "check" ]] || echo "$(date '+%Y-%m-%d %H:%M')  $1" >> "$LOG"
}
# A Mac notification, at most once a day per kind when started by launchd.
notify() { # kind text
  say "$2"
  [[ "$MODE" == "check" ]] && return 0
  [[ "$MODE" == "auto" && "$(cat "$STATE/notified-$1" 2>/dev/null)" == "$TODAY" ]] && return 0
  echo "$TODAY" > "$STATE/notified-$1"
  osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title "AJMCP CLI updates"' -e 'end run' "$2" >/dev/null 2>&1 || true
}
done_today() { [[ "$MODE" == "check" ]] || echo "$TODAY" > "$STATE/last-check"; }

update() {
  [[ "$MODE" == "auto" && "$(cat "$STATE/last-check" 2>/dev/null)" == "$TODAY" ]] && return 0

  local updates names others unreleased marker
  if ! updates="$(node scripts/refresh-tool-versions.mjs --dry-run 2>&1)"; then
    say "Could not check npm: $(tail -1 <<<"$updates")"; return 1
  fi
  updates="$(sed -n 's/^Would update //p' <<<"$updates")"
  # A deploy that failed has already pinned (maybe committed) the versions, so npm alone would report nothing to do.
  if [[ -z "$updates" && ! -f "$STATE/retry" && -z "$(git status --porcelain -- tool-versions.json)" ]]; then
    say "All CLIs are current."; done_today; return 0
  fi
  names="$(paste -sd, - <<<"${updates:-retrying the last deploy}" | sed 's/,/, /g')"

  # Everything in the checkout ships with a deploy, so leave it to the user when there is other work in it.
  others="$(git status --porcelain | grep -v ' tool-versions\.json$')"
  marker="$(git log -1 --format=%H --extended-regexp --grep='^chore: (bump AJMCP to|update AJMCP)')"
  unreleased="$(git rev-list --count "${marker:+$marker..}HEAD")"
  if [[ "$(git branch --show-current)" != "main" || -n "$others" || "$unreleased" != "0" ]]; then
    notify work "Updates available ($names), not deployed: ajmcp-server has unreleased work. Run ./release-all.sh when ready."
    return 0
  fi
  if pgrep -f 'release-all\.sh|bin/3-oc-deploy\.sh' >/dev/null 2>&1; then say "A release is already running; trying again later."; return 0; fi
  if ! oc whoami --request-timeout=15s >/dev/null 2>&1; then
    notify login "Updates available ($names). Log in with oc login and they deploy within the hour."
    return 0
  fi
  if [[ "$MODE" == "check" ]]; then echo "Would deploy: $names"; return 0; fi

  say "Deploying: $names"
  touch "$STATE/retry"
  done_today # a failed deploy is retried tomorrow, not every hour
  if AJMCP_BUMP=patch ./bin/3-oc-deploy.sh </dev/null >"$DEPLOY_LOG" 2>&1; then
    mv -f "$STATE/retry" "$STATE/last-deploy"
    notify deployed "Deployed: $names"
  else
    notify failed "Deploy failed ($names). See $DEPLOY_LOG"
    return 1
  fi
}

trash() { osascript -e 'on run argv' -e 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)' -e 'end run' "$1" >/dev/null; }

case "$MODE" in
  install)
    mkdir -p "$STATE" "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<PLIST_END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$ROOT/bin/4-daily-cli-update.sh</string><string>auto</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$STATE/launchd.err</string>
</dict>
</plist>
PLIST_END
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
    launchctl bootstrap "gui/$(id -u)" "$PLIST" || { echo "ERROR: launchd did not accept $PLIST" >&2; exit 1; }
    echo "Installed. First check within the hour, then once a day. Log: $LOG" ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
    [[ -f "$PLIST" ]] && trash "$PLIST"
    echo "Uninstalled." ;;
  status)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then echo "Installed."; else echo "Not installed."; fi
    tail -5 "$LOG" 2>/dev/null || echo "No runs yet." ;;
  check) update ;;
  run|auto) mkdir -p "$STATE"; update ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
