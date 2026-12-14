#!/usr/bin/env bash
# Updates the app on the VM to the latest commit of the current branch, with
# checks before and after, and goes back if the new version does not start.
#
#   sudo bash provision/update.sh                    update
#   sudo bash provision/update.sh --allow-migrations update, when the release changes the database
#                                                    (needed when there is no keyboard to confirm)
#   sudo bash provision/update.sh --rollback         go back to the previous release
#   bash provision/update.sh --check-only            health check alone
#
# What protects you:
#   - refuses if the uploads share is not mounted, the disk is nearly full, the
#     checkout has local changes or local commits, or another update is running;
#   - the NEW version is built while the OLD one keeps serving. If the build
#     fails nothing has changed;
#   - the OLD image is kept (tag dtr-ats-rollback:<commit>), so going back needs no rebuild;
#   - a release that adds database migrations needs your confirmation first,
#     because migrations are applied at start-up and cannot be undone by code;
#   - after starting, the app must answer. If it does not, and the release had
#     no migrations, it is rolled back automatically. If it HAD migrations it
#     is NOT rolled back automatically (old code on a changed database can do
#     damage): you are told the time to restore the database to instead;
#   - a commit that was rolled back is never deployed again until a newer one exists.
#
# Every run is logged to /var/log/dtr-ats-deploy.log. State lives in /var/lib/dtr-ats.
# setup-vm.sh calls this once, with --check-only, at the end of the first setup.
#
# Stop at the first error (-e), on unset variables (-u), and on a failure
# inside a pipe (pipefail).
set -euo pipefail

# Move to the repository root (the folder above provision/), wherever the script is
# started from, so .env and docker-compose.yml are found.
cd "$(dirname "$0")/.."

die() { echo "ABORT: $*" >&2; exit 1; }

# Print a setting's value from .env (last occurrence wins; quotes and Windows
# carriage returns removed; empty when absent).
env_value() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | tr -d "\"'\r" || true; }

# ---------- Options ----------
MODE=update
ALLOW_MIGRATIONS=0
for arg in "$@"; do
  case "$arg" in
    --check-only)       MODE=check ;;
    --rollback)         MODE=rollback ;;
    --allow-migrations) ALLOW_MIGRATIONS=1 ;;
    *) die "Unknown option '$arg'. Use: --check-only | --rollback | --allow-migrations" ;;
  esac
done

STATE_DIR=/var/lib/dtr-ats
STATE="$STATE_DIR/deploy.state"
LOG=/var/log/dtr-ats-deploy.log

# ---------- Helpers ----------

# Health check: up to 60 tries, 5 seconds apart (5 minutes), loading the login
# page from inside the VM (bypassing nginx and DNS). Returns 0 when it answers.
wait_healthy() {
  local _
  for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null http://127.0.0.1:3000/login; then return 0; fi
    sleep 5
  done
  return 1
}

# Run git as the repository's owner, so root does not trip git's ownership check.
as_owner() { sudo -u "$(stat -c %U .)" "$@"; }

# Read / write one KEY=value line of the state file.
state_get() { grep -E "^$1=" "$STATE" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
state_set() {
  mkdir -p "$STATE_DIR"; touch "$STATE"
  if grep -qE "^$1=" "$STATE"; then sed -i "s|^$1=.*|$1=$2|" "$STATE"; else echo "$1=$2" >> "$STATE"; fi
}

# True if any database migration file differs between two commits.
has_migrations() { [ -n "$(as_owner git diff --name-only "$1" "$2" -- prisma/migrations)" ]; }

# Ask for a typed "yes" at the keyboard; without a keyboard only --allow-migrations passes.
confirm_migrations() {
  [ "$ALLOW_MIGRATIONS" = 1 ] && return 0
  [ -t 0 ] || die "This release changes the database and there is no keyboard to confirm. Re-run with --allow-migrations if you are sure."
  read -r -p "Type yes to continue: " ok
  [ "$ok" = "yes" ] || die "Not confirmed. Nothing changed."
}

# ---------- Health check only ----------
if [ "$MODE" = check ]; then
  wait_healthy || { echo "The app did not answer within 5 minutes. Check: docker compose logs app --tail 80"; exit 1; }
  echo "App is answering."
  # First run after setup-vm.sh: remember which commit is running.
  if [ "$(id -u)" = 0 ] && [ -z "$(state_get CURRENT_SHA)" ]; then state_set CURRENT_SHA "$(as_owner git rev-parse HEAD)"; fi
  exit 0
fi

# ---------- Checks before touching anything ----------
[ "$(id -u)" = 0 ] || die "Run with sudo."
[ -f .env ] || die ".env is missing."

# One update at a time. The lock is released when the script ends.
exec 9>/var/lock/dtr-ats-deploy.lock
flock -n 9 || die "Another update is already running."

# Log everything from here on, with the time and who asked.
exec > >(tee -a "$LOG") 2>&1
echo "=== $(date -u +%FT%TZ) update.sh $* (by ${SUDO_USER:-root}) ==="

# The CV share must be mounted, or new uploads would land on the VM's own disk.
UPLOADS_PATH="$(env_value UPLOADS_PATH)"
if [[ "$UPLOADS_PATH" = /* ]] && ! mountpoint -q "$UPLOADS_PATH"; then die "$UPLOADS_PATH is not mounted."; fi

# Building needs room: stop below 5 GB free where Docker keeps its images.
FREE_KB="$(df --output=avail -k /var/lib/docker | tail -1 | tr -d ' ')"
[ "$FREE_KB" -ge 5242880 ] || die "Less than 5 GB free for Docker ($((FREE_KB / 1024)) MB). Free space first (docker image prune)."

# The checkout must be on a branch, clean, and have no commits of its own.
# (A detached HEAD usually means someone ran `git checkout <commit>` by hand; use --rollback instead.)
BRANCH="$(as_owner git symbolic-ref --short -q HEAD)" || die "The checkout is on a detached HEAD. Run: git switch <branch>, or use --rollback."
[ -z "$(as_owner git status --porcelain --untracked-files=no)" ] || die "There are uncommitted changes in the checkout. Resolve them first."
as_owner git fetch --quiet
UPSTREAM="$(as_owner git rev-parse --abbrev-ref '@{u}')" || die "Branch $BRANCH has no upstream."
[ -z "$(as_owner git rev-list "$UPSTREAM..HEAD")" ] || die "Branch $BRANCH has local commits that are not on $UPSTREAM."

CURRENT="$(as_owner git rev-parse HEAD)"
APP_CONTAINER="$(docker compose ps -q app 2>/dev/null || true)"

# Put the previous release's image back and start it (used by rollback paths).
# $1 = commit to return to, $2 = commit being abandoned.
go_back() {
  local back="$1" bad="$2" img
  img="$(state_get APP_IMAGE)"
  docker image inspect "dtr-ats-rollback:$back" >/dev/null 2>&1 || die "No saved image for ${back:0:8}; cannot go back without a rebuild."
  [ -n "$img" ] || die "The app's image name was not recorded; cannot go back."
  as_owner git reset --hard --quiet "$back"
  docker tag "dtr-ats-rollback:$back" "$img"
  docker compose up -d --no-build
  wait_healthy || { docker compose logs --tail 80 app || true; die "The previous release did not start either. Check the logs."; }
  state_set BAD_SHA "$bad"; state_set CURRENT_SHA "$back"; state_set PREVIOUS_SHA ""
  echo "Back on ${back:0:8}. ${bad:0:8} will not be deployed again until a newer commit exists."
}

# ---------- Manual rollback ----------
if [ "$MODE" = rollback ]; then
  PREV="$(state_get PREVIOUS_SHA)"
  [ -n "$PREV" ] || die "No previous release is recorded."
  echo "Going back from ${CURRENT:0:8} to ${PREV:0:8}."
  if has_migrations "$PREV" "$CURRENT"; then
    echo "WARNING: the release you are leaving CHANGED THE DATABASE. The old code will run on the new schema,"
    echo "which is only safe if the changes were additive. If in doubt restore the database to a point before"
    echo "that release (Azure portal > the server > Restore) and point .env at the restored copy."
    confirm_migrations
  fi
  go_back "$PREV" "$CURRENT"
  exit 0
fi

# ---------- Update ----------
TARGET="$(as_owner git rev-parse "$UPSTREAM")"
if [ "$TARGET" = "$CURRENT" ]; then
  echo "Already on the latest commit (${CURRENT:0:8})."
  wait_healthy && echo "App is answering." && exit 0
  die "Up to date, but the app is not answering. Check: docker compose logs app --tail 80"
fi
[ "$TARGET" != "$(state_get BAD_SHA)" ] || die "${TARGET:0:8} was rolled back earlier and is still the newest commit. Push a fix first."

echo "Changes to deploy:"; as_owner git log --oneline "$CURRENT..$TARGET"
NEW_MIGRATIONS=0
if has_migrations "$CURRENT" "$TARGET"; then
  NEW_MIGRATIONS=1
  echo
  echo "THIS RELEASE CHANGES THE DATABASE:"; as_owner git diff --name-only "$CURRENT" "$TARGET" -- prisma/migrations | sed 's/^/  /'
  echo "Migrations run when the app starts and cannot be undone by going back to the old code."
  echo "Database restore point, if you need one later: just before the swap (printed again below), using Azure point-in-time restore."
  confirm_migrations
fi

# Keep the running image so we can go back without rebuilding. The name it runs
# under is recorded once, because rolling back re-tags the old image to that name.
if [ -n "$APP_CONTAINER" ]; then
  state_set APP_IMAGE "$(docker inspect --format '{{.Config.Image}}' "$APP_CONTAINER")"
  docker tag "$(docker inspect --format '{{.Image}}' "$APP_CONTAINER")" "dtr-ats-rollback:$CURRENT"
fi

# Bring in the new code, then build it while the old version keeps serving.
as_owner git merge --ff-only --quiet "$UPSTREAM"
if ! docker compose build; then
  as_owner git reset --hard --quiet "$CURRENT"
  die "The build failed. Nothing changed: ${CURRENT:0:8} is still running."
fi

# Swap to the new version. STARTED is the point in time a database restore would target.
STARTED="$(date -u +%FT%TZ)"
docker compose up -d --remove-orphans

if wait_healthy; then
  state_set PREVIOUS_SHA "$CURRENT"; state_set CURRENT_SHA "$TARGET"; state_set BAD_SHA ""
  # Keep only the rollback image for the release we just left.
  docker images --format '{{.Repository}}:{{.Tag}}' dtr-ats-rollback | grep -v ":$CURRENT$" | xargs -r docker rmi >/dev/null 2>&1 || true
  echo "Updated ${CURRENT:0:8} -> ${TARGET:0:8}. App is answering."
  exit 0
fi

# ---------- The new version did not start ----------
docker compose logs --tail 80 app || true
echo
if [ "$NEW_MIGRATIONS" = 0 ] && [ -n "$APP_CONTAINER" ]; then
  echo "The new version did not answer. It had no database changes, so going back automatically."
  go_back "$CURRENT" "$TARGET"
  exit 1
fi
echo "The new version did not answer and the database may already have changed, so it was NOT rolled back automatically."
echo "Options: fix forward and push a new commit; or restore the database to just before $STARTED"
echo "and then run: sudo bash provision/update.sh --rollback --allow-migrations"
exit 1
