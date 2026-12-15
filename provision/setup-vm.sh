#!/usr/bin/env bash
# Prepares an Ubuntu 24.04 VM (any cloud) and starts the app. Run on the VM,
# from the cloned repository, with the settings file (vm.env) that azure.sh wrote
# on your machine and you copied to the VM (azure.sh prints the exact commands):
#   sudo bash openats.ai/provision/setup-vm.sh ~/vm.env
#
# The file holds only what the VM needs: site name, certificate email, sign-up
# on/off, the file share and its key, and the app's settings. The app's .env is
# built from its second half (the previous .env is kept as .env.bak-<time>).
# To change a setting: edit config.env on your machine, run azure.sh again,
# copy the new vm.env, then run this script again. Safe to run again.
#   ALLOW_SIGNUP=1 leaves /signup open (to create the first admin); 0 blocks it.
#   Before changing anything it checks the settings, the repository files, the network paths
#   (database, storage, Let's Encrypt) and DNS, and lists every problem at once.
#   FILES_MOUNT=skip (another cloud): mount your storage at UPLOADS_PATH yourself.
#
# What it does, in order: builds .env, installs Docker/nginx/certbot, mounts the
# CV file share, configures nginx, starts the app, gets the HTTPS certificate,
# and finally checks the app answers.
#
# Stop at the first error (-e), on unset variables (-u), and on a failure
# inside a pipe (pipefail).
set -euo pipefail

# ---------- Inputs ----------

# Must run as root (via sudo): it installs packages and edits system files.
[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }

# The settings file: the first argument, or provision/vm.env. Made absolute
# before we change folder.
VM_ENV="$(realpath -m "${1:-$(dirname "$0")/vm.env}")"
[ -f "$VM_ENV" ] || { echo "Settings file not found: $VM_ENV (run azure.sh on your machine to make it, then scp it here)."; exit 1; }

# Move to the repository root (the folder above provision/), wherever it is run from.
cd "$(dirname "$0")/.."

# The file has two parts, split at the "APP SETTINGS" line: settings for this
# script (above) and the app's own settings (below). Nothing in it is executed.
APP_MARKER="# ===== APP SETTINGS"
VM_LINES="$(sed "/^$APP_MARKER/,\$d" "$VM_ENV" | tr -d '\r' | grep -E '^[A-Z][A-Z0-9_]*=' || true)"
APP_LINES="$(sed -n "/^$APP_MARKER/,\$p" "$VM_ENV" | tr -d '\r' | grep -E '^[A-Z][A-Z0-9_]*=' || true)"
# A missing key gives an empty value (never an error: with set -e that would stop the script silently).
vm_get()  { printf '%s\n' "$VM_LINES"  | { grep -E "^$1=" || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
app_get() { printf '%s\n' "$APP_LINES" | { grep -E "^$1=" || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }

DOMAIN="$(vm_get DOMAIN)"
CERT_EMAIL="$(vm_get CERT_EMAIL)"
# 1 = leave /signup open (first admin); anything else = block it.
ALLOW_SIGNUP="$(vm_get ALLOW_SIGNUP)"
# The company website (an app setting): when set, the hosted job pages redirect there.
WEBSITE_URL="$(app_get WEBSITE_URL)"
# File share settings (Azure Files unless FILES_MOUNT=skip).
FILES_MOUNT="$(vm_get FILES_MOUNT)"; FILES_MOUNT="${FILES_MOUNT:-azure}"
FILES_ACCOUNT="$(vm_get FILES_ACCOUNT)"
FILES_SHARE="$(vm_get FILES_SHARE)"
FILES_KEY="$(vm_get FILES_KEY)"

# ---------- Preflight: check everything BEFORE changing anything ----------
# Every check below is something that would otherwise fail halfway (after packages
# are installed, or when the app starts). All problems are collected and listed
# together, so you fix them in one go. Nothing on this machine is changed here.

PROBLEMS=()
problem() { PROBLEMS+=("$1"); }
tcp_ok() { timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }

# The machine and the files.
. /etc/os-release 2>/dev/null || true
[ "${ID:-}" = ubuntu ] || problem "This script is written for Ubuntu (found: ${PRETTY_NAME:-unknown})."
[ "$(stat -c %a "$VM_ENV")" = 600 ] || problem "$VM_ENV must be mode 600 (it holds secrets): chmod 600 $VM_ENV"
for f in docker-compose.yml Dockerfile package.json provision/nginx.conf provision/update.sh; do
  [ -f "$f" ] || problem "Repository file missing: $f (is this a complete clone of the repository?)"
done
case ",$(app_get COMPOSE_PROFILES)," in *,openai,*) [ -f ai-adapter/Dockerfile ] || problem "Repository file missing: ai-adapter/Dockerfile" ;; esac
command -v curl >/dev/null || problem "curl is not installed."
FREE_GB=$(( $(df --output=avail -k / | tail -1 | tr -d ' ') / 1024 / 1024 ))
[ "$FREE_GB" -ge 10 ] || problem "Only ${FREE_GB} GB free on /; the images and the build need about 10 GB."

# Settings the script itself needs.
[ -n "$DOMAIN" ]     || problem "DOMAIN is missing from $VM_ENV."
[ -n "$CERT_EMAIL" ] || problem "CERT_EMAIL is missing from $VM_ENV."
if [ "$FILES_MOUNT" = azure ]; then
  for v in FILES_ACCOUNT FILES_SHARE FILES_KEY; do [ -n "${!v}" ] || problem "$v is missing from $VM_ENV (needed to mount the CV file share)."; done
fi

# The app's settings. Empty secrets are a security hole, so they are refused too.
for k in AUTH_SECRET CRON_SECRET AUTH_URL DATABASE_URL DIRECT_URL APP_BIND UPLOADS_PATH; do
  [ -n "$(app_get "$k")" ] || problem "$k is empty in the app settings of $VM_ENV."
done
if [ "$(app_get AI_PROVIDER)" = external ]; then
  for k in OPENAI_API_KEY AI_SERVICE_TOKEN; do [ -n "$(app_get "$k")" ] || problem "AI_PROVIDER is external but $k is empty."; done
  case ",$(app_get COMPOSE_PROFILES)," in *,openai,*) ;; *) problem "AI_PROVIDER is external but COMPOSE_PROFILES does not include openai (the ai-adapter would not start)." ;; esac
fi
# Production uses the managed database, never a local database container.
case ",$(app_get COMPOSE_PROFILES)," in *,localdb,*) problem "COMPOSE_PROFILES must not contain localdb in production." ;; esac
# The app must listen only on this machine's own address, so the only way in
# from the internet is through nginx (HTTPS), never straight to port 3000.
[ "$(app_get APP_BIND)" = "127.0.0.1:3000" ] || problem "APP_BIND must be 127.0.0.1:3000 (found: $(app_get APP_BIND))."
# WEBSITE_URL goes into nginx.conf through sed, so only a plain https address is accepted.
[ -z "$WEBSITE_URL" ] || [[ "$WEBSITE_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] \
  || problem "WEBSITE_URL must look like https://www.example.com (no path, no trailing slash; found: $WEBSITE_URL)."
# Turning the hosted apply form off needs the website to send people to, or visitors reach a dead end
# (and the hosted job pages stay open, because the redirect only switches on with WEBSITE_URL).
[ "$(app_get HOSTED_APPLY)" != 0 ] || [ -n "$WEBSITE_URL" ] \
  || problem "HOSTED_APPLY=0 closes the hosted apply form, but WEBSITE_URL is empty: visitors would have nowhere to go and the hosted job pages would stay open."
# Turning the hosted apply form off needs the apply API's secret, or nobody can apply.
[ "$(app_get HOSTED_APPLY)" != 0 ] || [ -n "$(app_get CAREERS_APPLY_SECRET)" ] \
  || problem "HOSTED_APPLY=0 closes the hosted apply form, but CAREERS_APPLY_SECRET is empty, so the apply API refuses everyone."
# The public address must match the domain, or sign-in redirects and links in
# emails and the job feed would point to the wrong place.
[ "$(app_get AUTH_URL)" = "https://$DOMAIN" ] || problem "AUTH_URL must be https://$DOMAIN (found: $(app_get AUTH_URL))."
UPLOADS_PATH="$(app_get UPLOADS_PATH)"
[[ "$UPLOADS_PATH" = /* ]] || problem "UPLOADS_PATH must be an absolute path (found: $UPLOADS_PATH)."
DB_URL="$(app_get DATABASE_URL)"
[[ "$DB_URL" == *sslmode=require* ]] || problem "DATABASE_URL must end with ?sslmode=require."
[[ "$DB_URL" != *@db:* ]]            || problem "DATABASE_URL points at the local db container; production uses the Azure database."

# Can this machine reach what it will need? (Run on the VM, inside the network.)
DB_HOST="$(printf '%s' "$DB_URL" | sed -nE 's#^[a-z]+://[^@]+@([^:/?]+).*#\1#p')"
DB_PORT="$(printf '%s' "$DB_URL" | sed -nE 's#^[a-z]+://[^@]+@[^:/?]+:([0-9]+).*#\1#p')"; DB_PORT="${DB_PORT:-5432}"
if [ -n "$DB_HOST" ]; then
  if ! getent hosts "$DB_HOST" >/dev/null; then problem "The database host $DB_HOST does not resolve (is this VM in the same network as the database, with its private DNS zone?)."
  elif ! tcp_ok "$DB_HOST" "$DB_PORT"; then problem "Cannot connect to the database at $DB_HOST:$DB_PORT (network or firewall)."; fi
fi
if [ "$FILES_MOUNT" = azure ] && [ -n "$FILES_ACCOUNT" ]; then
  SA_HOST="$FILES_ACCOUNT.file.core.windows.net"
  if ! getent hosts "$SA_HOST" >/dev/null; then problem "The storage host $SA_HOST does not resolve (check FILES_ACCOUNT)."
  elif ! tcp_ok "$SA_HOST" 445; then problem "Cannot reach $SA_HOST on port 445 (the storage firewall only allows the app subnet, and some networks block 445)."; fi
fi
# Certificate: outbound access to Let's Encrypt, and the domain must already point here.
curl -fsS -m 8 -o /dev/null https://acme-v02.api.letsencrypt.org/directory 2>/dev/null || problem "Cannot reach Let's Encrypt (acme-v02.api.letsencrypt.org) on port 443, so no certificate can be issued."
if [ -n "$DOMAIN" ]; then
  SERVER_IP="$(curl -fsS -m 3 -H Metadata:true 'http://169.254.169.254/metadata/instance/network/interface/0/ipv4/ipAddress/0/publicIpAddress?api-version=2021-02-01&format=text' 2>/dev/null || true)"
  DNS_IPS="$({ getent ahostsv4 "$DOMAIN" 2>/dev/null || true; } | awk '{print $1}' | sort -u | tr '\n' ' ')"
  if [ -z "$DNS_IPS" ]; then
    problem "DNS: $DOMAIN does not resolve yet. Add the A record ${SERVER_IP:+to $SERVER_IP }(DNS only / grey cloud in Cloudflare), wait a minute, run again."
  elif [ -n "$SERVER_IP" ] && [[ " $DNS_IPS" != *" $SERVER_IP "* ]]; then
    problem "DNS: $DOMAIN points to ${DNS_IPS% } but this VM's public IP is $SERVER_IP. Fix the A record (grey cloud)."
  fi
fi

if [ "${#PROBLEMS[@]}" -gt 0 ]; then
  echo "Preflight FAILED. Nothing was changed. Fix these and run again:" >&2
  printf '  - %s\n' "${PROBLEMS[@]}" >&2
  exit 1
fi
echo "Preflight OK: settings, repository files, database, storage, certificate access and DNS all check out."

# ---------- Build .env from the app settings ----------

NEW_ENV="$(mktemp)"
{ echo "# GENERATED by provision/setup-vm.sh from $VM_ENV. Change config.env on your machine instead."
  printf '%s\n' "$APP_LINES"; } > "$NEW_ENV"
# Keep the old file if it differs, then put the new one in place (owner-only).
if [ -f .env ] && ! cmp -s .env "$NEW_ENV"; then cp -p .env ".env.bak-$(date +%s)"; fi
install -m 600 "$NEW_ENV" .env
rm -f "$NEW_ENV"

# ---------- Install software ----------

# Refresh the package list.
apt-get update

# Install without asking questions: Docker and its compose/build plugins, nginx,
# certbot (free HTTPS certificates) with its nginx plugin, cifs-utils (needed to
# mount an Azure file share), curl (health check), and unattended-upgrades
# (installs security updates automatically).
DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2 docker-buildx \
  nginx certbot python3-certbot-nginx cifs-utils curl unattended-upgrades

# ---------- Mount the CV file share ----------

# Create the (empty) folder the share will be mounted on.
mkdir -p "$UPLOADS_PATH"

# Only for Azure Files (FILES_MOUNT=azure, the default): set up the mount.
if [ "${FILES_MOUNT:-azure}" = azure ]; then
  # The storage account and share azure.sh created (from the settings file).
  [ -n "$FILES_ACCOUNT" ] && [ -n "$FILES_SHARE" ] || { echo "FILES_ACCOUNT / FILES_SHARE missing from $VM_ENV"; exit 1; }

  # File that will hold the storage account's login for the mount.
  CRED=/etc/smbcredentials/dtr-uploads.cred

  # Ask for the storage key only the first time.
  if [ ! -f "$CRED" ]; then
    # The key comes from the settings file (azure.sh read it from Azure).
    [ -n "$FILES_KEY" ] || { echo "FILES_KEY missing from $VM_ENV"; exit 1; }

    # Folder for credential files.
    mkdir -p /etc/smbcredentials

    # umask 077 makes the new file readable by root only; it stores the account name and key.
    (umask 077; printf 'username=%s\npassword=%s\n' "$FILES_ACCOUNT" "$FILES_KEY" > "$CRED")
  fi

  # Add the mount to /etc/fstab (the list of drives mounted at boot), but only
  # if it is not already there, so re-running does not add duplicates.
  if ! grep -qs " $UPLOADS_PATH cifs " /etc/fstab; then
    # Mount options: _netdev = needs the network; nofail = do not hang the boot
    # if unavailable; vers=3.1.1 and seal = SMB 3.1.1 with encryption;
    # credentials = the file above; serverino/nosharesock/actimeo=30 = stability
    # and caching settings Microsoft recommends for Azure Files; uid/gid=0 with
    # dir_mode=0700 and file_mode=0600 = owned by root, private to root.
    echo "//$FILES_ACCOUNT.file.core.windows.net/$FILES_SHARE $UPLOADS_PATH cifs _netdev,nofail,vers=3.1.1,seal,credentials=$CRED,serverino,nosharesock,actimeo=30,uid=0,gid=0,dir_mode=0700,file_mode=0600 0 0" >> /etc/fstab
  fi

  # Make the system re-read /etc/fstab.
  systemctl daemon-reload

  # Mount it now unless it is already mounted.
  mountpoint -q "$UPLOADS_PATH" || mount "$UPLOADS_PATH"
fi

# Whatever the cloud, the path must now be a real mounted share. If not, stop:
# starting the app would save CVs on the VM's own disk.
mountpoint -q "$UPLOADS_PATH" || { echo "$UPLOADS_PATH is not a mounted share; stopping."; exit 1; }

# Docker must not start without the share, or uploads would land on the VM disk.
# A systemd drop-in file makes the Docker service wait for the mount at boot,
# and refuse to start if the mount is missing.
mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nRequiresMountsFor=%s\n' "$UPLOADS_PATH" > /etc/systemd/system/docker.service.d/uploads.conf

# Re-read the service files, then start Docker now and on every boot.
systemctl daemon-reload
systemctl enable --now docker

# ---------- Configure nginx ----------

# Fill the template: put the domain into provision/nginx.conf and save the result
# as nginx's site file for this app.
sed -e "s|__DOMAIN__|$DOMAIN|g" -e "s|__WEBSITE_URL__|$WEBSITE_URL|g" provision/nginx.conf > /etc/nginx/sites-available/dtr-ats

# Unless ALLOW_SIGNUP=1, close the sign-up page: remove the leading "# " from the
# commented rule in the template, so visitors are sent to the login page (302).
if [ "$ALLOW_SIGNUP" != 1 ]; then
  sed -i 's|^\([[:space:]]*\)# \(location \^~ /signup .*\)$|\1\2|' /etc/nginx/sites-available/dtr-ats
  # Fail loudly if the rule was not uncommented (e.g. the template comment was edited),
  # because sign-up would otherwise stay open without any error.
  grep -Eq '^[[:space:]]*location \^~ /signup ' /etc/nginx/sites-available/dtr-ats \
    || { echo "ERROR: could not enable the /signup block in nginx.conf; check the commented rule in provision/nginx.conf" >&2; exit 1; }
fi

# When WEBSITE_URL is set, switch on the careers redirect: remove the leading "#WEBSITE# "
# from its rules in the template, so the hosted job list and job pages send visitors to the website.
if [ -n "$WEBSITE_URL" ]; then
  sed -i 's|^\([[:space:]]*\)#WEBSITE# |\1|' /etc/nginx/sites-available/dtr-ats
  # Fail loudly if the redirect was not switched on (e.g. the template was edited),
  # because the hosted job pages would otherwise stay open without any error.
  grep -Eq "^[[:space:]]*location ~ \^/careers/.*return 301 $WEBSITE_URL/careers" /etc/nginx/sites-available/dtr-ats \
    || { echo "ERROR: could not enable the careers redirect in nginx.conf; check the #WEBSITE# rules in provision/nginx.conf" >&2; exit 1; }
fi

# Enable the site by linking it into the folder of active sites (-f replaces an old link).
ln -sf /etc/nginx/sites-available/dtr-ats /etc/nginx/sites-enabled/dtr-ats

# Remove nginx's default welcome site, which would otherwise answer on port 80.
rm -f /etc/nginx/sites-enabled/default

# Test the configuration; with `set -e` a mistake stops the script before nginx reloads.
nginx -t

# Apply the new configuration without dropping connections.
systemctl reload nginx

# ---------- Start the app ----------

# Build the images and start the containers in the background.
docker compose up -d --build

# ---------- HTTPS certificate ----------

# Adds HTTPS to the config above; needs DNS already pointing here.
# --nginx edits the site file above; -d the domain; -m the expiry-warning email;
# --agree-tos accepts Let's Encrypt's terms; --non-interactive never prompts;
# --redirect sends HTTP visitors to HTTPS; --keep-until-expiring makes re-runs
# keep the current certificate instead of requesting a new one each time.
# Renewal then happens automatically through a timer certbot installs.
certbot --nginx -d "$DOMAIN" -m "$CERT_EMAIL" --agree-tos --non-interactive --redirect --keep-until-expiring

# ---------- Final check ----------

# Wait until the app answers on its login page (no update/pull this time).
bash provision/update.sh --check-only

# Success message with the site address.
echo "Ready: https://$DOMAIN"
