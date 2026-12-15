#!/usr/bin/env bash
# Creates the Azure resources for one production deployment. Run it from your
# own machine or Azure Cloud Shell, after `az login`:
#   bash provision/azure.sh                 create what is missing, then write provision/vm.env
#
# It builds the infrastructure and writes provision/vm.env: a small file with
# ONLY the settings the VM needs, taken from config.env (site name, certificate
# email, sign-up on/off, file share and its key, the app's settings with the
# database address filled in). Your subscription, SSH and size settings are not
# in it. The script shows the values (secrets hidden) for you to check, and prints
# the scp and ssh commands; it never copies anything itself. It does NOT install
# the app: you copy vm.env, clone the repository on the VM and run
# provision/setup-vm.sh there (see provision/README.md).
# To take the deployment down again, use provision/azure-down.sh (never this file).
#
# All settings (group name, base name, region, VM size, SSH access, database
# password ...) live in ONE file, provision/config.env (copy config.env.example).
# Any of them can also be set for one run, and then wins over the file:
#   RG=dtr-ats-trial BASE_NAME=dtr-trial bash provision/azure.sh
#
# Safe to run again: every resource and every setting is looked up first and
# created only if missing. Nothing that exists is changed, including firewall
# rules you may have tightened by hand. A setting that is found in an unexpected
# state is reported with a WARNING, never overwritten.
# It creates resources that cost money, and asks before it starts.
#
# Stop at the first error (-e), on use of an unset variable (-u), and when any
# command inside a pipe fails (pipefail), so a half-failed run never carries on.
set -euo pipefail

# ---------- Load settings and helpers ----------

# Folder this script lives in (provision/), however it was started.
DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Settings block, die/azq helpers, and the name calculation.
source "$DEPLOY_DIR/azure-config.sh"

# ---------- Checks before anything is created ----------

# Stop early if the Azure CLI is missing or you are not logged in.
require_az_login
# Stop if the SSH public key file is missing, and say how to create one.
# The key that lets you log in to the VM. Created here if it does not exist yet:
# the matching private key is reused if only the .pub file is missing, otherwise a
# new ed25519 pair (no passphrase; add one later with: ssh-keygen -p -f <private key>).
SSH_PRIVATE_KEY="${SSH_KEY%.pub}"
if [ ! -f "$SSH_KEY" ]; then
  command -v ssh-keygen >/dev/null || die "ssh-keygen is not installed, so no SSH key can be created. Install OpenSSH or set SSH_KEY in $CONFIG."
  mkdir -p "$(dirname "$SSH_KEY")"; chmod 700 "$(dirname "$SSH_KEY")" 2>/dev/null || true
  if [ -f "$SSH_PRIVATE_KEY" ]; then
    ssh-keygen -y -f "$SSH_PRIVATE_KEY" > "$SSH_KEY" || { rm -f "$SSH_KEY"; die "Could not read your private key $SSH_PRIVATE_KEY."; }
    echo "Created $SSH_KEY from your existing private key."
  else
    ssh-keygen -q -t ed25519 -N "" -C "dtr-ats-$(id -un)@$(hostname)" -f "$SSH_PRIVATE_KEY"
    echo "Created a new SSH key pair: $SSH_PRIVATE_KEY (private, keep it safe) and $SSH_KEY (goes on the VM)."
  fi
fi
grep -q '^ssh-' "$SSH_KEY" || die "$SSH_KEY is not an SSH public key (it must start with ssh-). Never point SSH_KEY at a private key."
# Let you confirm/change the group and base name, then validate them.
ask_names
# Work out every resource name (they depend on the group and base name).
derive_names

# ---------- Secrets: generated once, saved into config.env ----------

# Put KEY=VALUE into config.env: over the empty "KEY=" line, else over the commented
# example "# KEY=", else (no such line) before the APP SETTINGS line ("above") or at the
# end of the file ("app"). Only ever called for a key that is empty, never to overwrite
# a value you set. Values are hex, so they need no escaping anywhere.
config_set() {
  local k="$1" v="$2" where="${3:-app}" tmp
  tmp="$(mktemp)"
  if grep -qE "^$k=" "$CONFIG"; then
    awk -v k="$k" -v v="$v" 'BEGIN{d=0} !d && index($0,k"=")==1 {print k"="v; d=1; next} {print}' "$CONFIG" > "$tmp"
  elif grep -qE "^# $k=" "$CONFIG"; then
    awk -v k="$k" -v v="$v" 'BEGIN{d=0} !d && index($0,"# "k"=")==1 {print k"="v; d=1; next} {print}' "$CONFIG" > "$tmp"
  elif [ "$where" = above ]; then
    awk -v k="$k" -v v="$v" -v m="$APP_MARKER" 'BEGIN{d=0} !d && index($0,m)==1 {print k"="v; d=1} {print}' "$CONFIG" > "$tmp"
  else
    { cat "$CONFIG"; echo "$k=$v"; } > "$tmp"
  fi
  cat "$tmp" > "$CONFIG"    # same file, same permissions
  rm -f "$tmp"
}

# Is KEY filled in (non-empty) in the app part of config.env?
app_block_has() { sed -n "/^$APP_MARKER/,\$p" "$CONFIG" | tr -d '\r' | grep -qE "^$1=."; }

# Everything marked [FILL IN] in config.env must have a value. Checked first, before
# anything is generated or created, and all missing ones are listed at once.
# (The AI group is only needed when AI_PROVIDER is external.)
app_block_get() { sed -n "/^$APP_MARKER/,\$p" "$CONFIG" | tr -d '\r' | grep -E "^$1=" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
MISSING=""
for key in SUBSCRIPTION_ID DOMAIN CERT_EMAIL EMAIL_FROM PG_PASSWORD; do [ -n "${!key:-}" ] || MISSING="$MISSING $key"; done
[ "${PG_PASSWORD,,}" != auto ] || MISSING="$MISSING PG_PASSWORD(still 'auto')"
for key in SMTP_HOST SMTP_USER SMTP_PASSWORD; do [ -n "${!key:-}" ] || MISSING="$MISSING $key"; done
if [ "$(app_block_get AI_PROVIDER)" = external ]; then
  for key in OPENAI_API_KEY OPENAI_MODEL; do app_block_has "$key" || MISSING="$MISSING $key"; done
fi
for key in RESUME_PARSER_BASE_URL RESUME_PARSER_API_KEY RESUME_PARSER_MODEL; do app_block_has "$key" || MISSING="$MISSING $key"; done
[ -z "$MISSING" ] || die "These must be filled in $CONFIG:$MISSING"
# SMTP_URL is always built from the SMTP_* settings; a hand-written one would silently disagree with them.
! app_block_has SMTP_URL || die "Remove SMTP_URL from $CONFIG: it is built from SMTP_HOST, SMTP_USER, SMTP_PASSWORD and SMTP_PORT."

# A value is "auto" (or left empty) when it should be generated.
app_block_needs_gen() { local v; v="$(app_block_get "$1")"; [ -z "$v" ] || [ "${v,,}" = auto ]; }

GENERATED=""
# App secrets: AUTH_SECRET signs sessions, CRON_SECRET protects the cron routes,
# AI_SERVICE_TOKEN is the shared secret between the app and the ai-adapter,
# CAREERS_APPLY_SECRET is the one a company website sends to the apply API.
# Generated only when empty or missing (a config.env made before a secret existed
# gets the line added); once saved they are reused on every later run (a new
# AUTH_SECRET would log everyone out).
for key in AUTH_SECRET CRON_SECRET AI_SERVICE_TOKEN CAREERS_APPLY_SECRET; do
  if app_block_needs_gen "$key"; then
    command -v openssl >/dev/null || die "openssl is needed to generate $key (or set it in $CONFIG)."
    config_set "$key" "$(openssl rand -hex 32)" app
    GENERATED="$GENERATED $key"
  fi
done

[ -z "$GENERATED" ] || echo "Generated and saved into $CONFIG (keep a copy of that file):$GENERATED"

# The settings the VM will need (read from config.env now, so a mistake is found
# before anything is created). The app's own settings are every KEY=value line
# below the "APP SETTINGS" marker.
APP_LINES="$(sed -n "/^$APP_MARKER/,\$p" "$CONFIG" | tr -d '\r' | grep -E '^[A-Z][A-Z0-9_]*=' || true)"
app_has() { printf '%s\n' "$APP_LINES" | grep -qE "^$1=."; }
app_get() { printf '%s\n' "$APP_LINES" | grep -E "^$1=" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
# Print KEY="value" unless the app block sets that key itself.
default_line() { app_has "$1" || printf '%s="%s"\n' "$1" "$2"; }

[ -n "${DOMAIN:-}" ]     || die "DOMAIN is empty in $CONFIG."
[ -n "${CERT_EMAIL:-}" ] || die "CERT_EMAIL is empty in $CONFIG."
for key in AUTH_SECRET CRON_SECRET; do
  app_has "$key" || die "$key is empty in $CONFIG (generate one: openssl rand -base64 32)."
done
[[ "$(app_get AUTH_SECRET)" != change-me* ]] || die "AUTH_SECRET is still the placeholder."
FILES_MOUNT="${FILES_MOUNT:-azure}"
# Production uses the managed database: a local database container must not be started.
case ",$(app_get COMPOSE_PROFILES)," in *,localdb,*) die "COMPOSE_PROFILES in $CONFIG contains 'localdb'; production uses the Azure database." ;; esac

# Email: the app takes ONE url, smtp://user:password@host:port. Build it from the
# separate SMTP_* settings, percent-encoding the user and password (a password
# with @ / : # or % would otherwise break the URL). Port 465 means implicit TLS
# (smtps); any other port uses STARTTLS and REQUIRES it, so the login is never
# sent in plain text.
urlencode() {
  local LC_ALL=C str="$1" i c out=""
  for ((i = 0; i < ${#str}; i++)); do
    c="${str:i:1}"
    case "$c" in [A-Za-z0-9._~-]) out+="$c" ;; *) out+="$(printf '%%%02X' "'$c")" ;; esac
  done
  printf '%s' "$out"
}
SMTP_PORT="${SMTP_PORT:-587}"
[[ "$SMTP_PORT" =~ ^[0-9]{1,5}$ ]] || die "SMTP_PORT in $CONFIG must be a number."
if [ "$SMTP_PORT" = 465 ]; then scheme="smtps"; query=""; else scheme="smtp"; query="?requireTLS=true"; fi
SMTP_URL_BUILT="$scheme://$(urlencode "$SMTP_USER"):$(urlencode "$SMTP_PASSWORD")@$SMTP_HOST:$SMTP_PORT$query"

# A new database server needs its password from config.env. It goes inside a
# database URL, so only letters and digits are allowed (symbols like @ or /
# would break the URL). Checked now so a mistake does not leave a half-built system.
# Azure needs 8+ characters with at least 3 of: upper case, lower case, digits, symbols.
# Only letters and digits are allowed here (it goes inside a URL), so all three kinds are required.
[[ "${PG_PASSWORD:-}" =~ ^[A-Za-z0-9]{8,}$ && "$PG_PASSWORD" =~ [a-z] && "$PG_PASSWORD" =~ [A-Z] && "$PG_PASSWORD" =~ [0-9] ]] \
  || die "PG_PASSWORD in $CONFIG must be 8+ characters, letters and digits only, with at least one lower case, one upper case and one digit."

# Decide whether the resource group is new or already exists.
if [ "$(azq group exists -n "$RG")" = "true" ]; then
  # An existing group may only be reused if THIS script created it (it carries
  # our marker). Otherwise we would be mixing into someone else's resources, and
  # azure-down.sh could later delete them.
  [ "$(azq group show -n "$RG" --query "tags.$TAG_KEY" -o tsv)" = "$TAG_VALUE" ] || \
    die "Resource group '$RG' already exists but was not created by this script. Choose another name."
  GROUP_NOTE="exists, will be reused"
else
  GROUP_NOTE="will be created"
fi

# Write provision/vm.env and show it for checking. Needs the storage account to
# exist (it reads the share's key from Azure unless FILES_KEY is in config.env).
write_vm_env() {
  local out="$DEPLOY_DIR/vm.env" tmp key_from="the config file" db_url=""
  app_has DATABASE_URL || {
    [ -n "${PG_PASSWORD:-}" ] || die "PG_PASSWORD is empty in $CONFIG (and DATABASE_URL is not set)."
    db_url="postgresql://$ADMIN_USER:$PG_PASSWORD@$PG_SERVER.postgres.database.azure.com:5432/openats?sslmode=require"
  }
  if [ "$FILES_MOUNT" = azure ] && { [ -z "${FILES_KEY:-}" ] || [ "${FILES_KEY,,}" = auto ]; }; then
    FILES_KEY="$(azq storage account keys list -g "$RG" -n "$STORAGE" --query "[0].value" -o tsv 2>/dev/null)" \
      || die "Could not read the key of storage account $STORAGE."
    key_from="Azure"
  fi

  # Written owner-only; the file holds secrets.
  tmp="$(umask 077; mktemp)"
  {
    echo "# Generated by provision/azure.sh for the VM. Do not edit; change config.env and run azure.sh again."
    echo "# ===== VM SETTINGS (read by setup-vm.sh only)"
    echo "DOMAIN=$DOMAIN"
    echo "CERT_EMAIL=$CERT_EMAIL"
    echo "ALLOW_SIGNUP=${ALLOW_SIGNUP:-0}"
    echo "FILES_MOUNT=$FILES_MOUNT"
    if [ "$FILES_MOUNT" = azure ]; then
      echo "FILES_ACCOUNT=$STORAGE"
      echo "FILES_SHARE=$SHARE"
      echo "FILES_KEY=$FILES_KEY"
    fi
    echo "$APP_MARKER (becomes the app's .env)"
    default_line COMPOSE_PROFILES openai
    default_line APP_BIND 127.0.0.1:3000
    default_line UPLOADS_PATH "$UPLOADS_PATH"
    default_line AUTH_URL "https://$DOMAIN"
    default_line APP_TIMEZONE Australia/Melbourne   # always Melbourne unless config.env says otherwise
    app_has DATABASE_URL || default_line DATABASE_URL "$db_url"
    app_has DIRECT_URL   || default_line DIRECT_URL "${db_url:-$(app_get DATABASE_URL)}"
    printf 'SMTP_URL="%s"\n' "$SMTP_URL_BUILT"
    [ -z "${EMAIL_FROM:-}" ] || default_line EMAIL_FROM "$EMAIL_FROM"
    printf '%s\n' "$APP_LINES"
  } > "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$out"

  # Show every value for checking: secrets hidden, and the password inside URLs.
  local line k v
  echo
  echo "Wrote $out  (mode 600, gitignored, contains secrets). Storage key from: $key_from"
  echo "CHECK THESE VALUES BEFORE COPYING IT TO THE VM:"
  while IFS= read -r line; do
    case "$line" in
      "# ===== VM"*)  echo; echo "--- For setup-vm.sh ---" ;;
      "$APP_MARKER"*) echo; echo "--- App settings (become .env on the VM) ---" ;;
      \#*|"")         ;;
      *) k="${line%%=*}"; v="${line#*=}"; v="${v#\"}"; v="${v%\"}"
         if [ -z "$v" ]; then echo "  $k = (empty)"
         else case "$k" in
           *SECRET*|*PASSWORD*|*KEY|*TOKEN*) echo "  $k = **** (${#v} characters)" ;;
           *) echo "  $k = $(printf '%s' "$v" | sed -E 's#(://[^:/@]+:)[^@]*@#\1****@#')" ;;
         esac; fi ;;
    esac
  done < "$out"
  echo
  # Things that are easy to forget and matter in production.
  :
  [ "${ALLOW_SIGNUP:-0}" = 1 ] && echo "NOTE: ALLOW_SIGNUP=1 leaves /signup OPEN. Set it to 0 after you create your admin account."
  local f
  [ -n "${EMAIL_FROM:-}" ] || app_has EMAIL_FROM || echo "WARNING: EMAIL_FROM is empty: emails will go out from the default sender."
  [ "$SMTP_PORT" = 25 ] && echo "WARNING: SMTP_PORT=25 is usually blocked on Azure VMs; use 587."

  if [ "$(app_get AI_PROVIDER)" = external ]; then
    for f in OPENAI_API_KEY AI_SERVICE_TOKEN; do app_has "$f" || echo "WARNING: AI_PROVIDER=external but $f is empty."; done
  else
    echo "WARNING: AI_PROVIDER is not 'external': the built-in mock AI will be used."
  fi
  if [ "$(app_get AI_PROVIDER)" = external ] && ! app_has OPENAI_MODEL; then echo "NOTE: OPENAI_MODEL is empty: the AI features will ask for the model 'gpt-6-luna'. With LiteLLM set it to your alias."; fi
  # A value written as ${OTHER} is filled in from OTHER when the app starts; if OTHER is empty the value is empty too.
  local ref
  while IFS= read -r line; do
    ref="$(printf '%s' "${line#*=}" | sed -nE 's/^"?\$\{([A-Z0-9_]+)\}"?$/\1/p')"
    [ -z "$ref" ] || app_has "$ref" || echo "WARNING: ${line%%=*} is ${line#*=} but $ref is empty, so it ends up empty."
  done <<< "$APP_LINES"
  if { app_has RESUME_PARSER_BASE_URL || app_has RESUME_PARSER_API_KEY; } && ! app_has RESUME_PARSER_MODEL; then echo "WARNING: resume parsing is configured but RESUME_PARSER_MODEL is empty (required unless the host is Groq)."; fi
  app_has RESUME_PARSER_API_KEY && ! app_has RESUME_PARSER_BASE_URL && echo "WARNING: RESUME_PARSER_API_KEY is set without RESUME_PARSER_BASE_URL: the key would go to Groq."
  app_has RESUME_PARSER_API_KEY || echo "WARNING: resume parsing is off (RESUME_PARSER_API_KEY is empty)."
  return 0
}

# ---------- Show the plan and ask for confirmation ----------

# Print a summary of what is about to be created. The $( ... ) in the VM line
# prints "anywhere" when ADMIN_IP is "*", otherwise the address that is allowed.
cat <<PLAN

Config       : $CONFIG
Subscription : $SUB_NAME
Region       : $LOCATION
Group        : $RG ($GROUP_NOTE)
Base name    : $BASE_NAME
VM           : $VM ($VM_SIZE), static IP, SSH from $( [ "$ADMIN_IP" = "*" ] && echo anywhere || echo "$ADMIN_IP only" )
Database     : $PG_SERVER (PostgreSQL 16, $PG_SKU, private, ${PG_BACKUP_DAYS}-day backups)
File share   : $STORAGE/$SHARE (zone redundant, soft delete)

PLAN
# Ask for a typed "yes"; anything else (or no keyboard at all) creates nothing.
[ -t 0 ] || die "This script asks for confirmation and needs a keyboard. Nothing created."
read -r -p "These cost money. Type yes to create them: " ok
[ "$ok" = "yes" ] || { echo "Nothing created."; exit 0; }

# Helper: run a command silently and report only whether it succeeded.
# Used as `exists az ... show || az ... create` so a resource is created only
# if the "show" lookup fails (meaning it is not there yet).
exists() { "$@" >/dev/null 2>&1; }

# ---------- Resource group ----------

# Create the group (if new) with the marker that lets azure-down.sh recognise it.
exists az group show -n "$RG" || az group create -n "$RG" -l "$LOCATION" --tags "$TAG_KEY=$TAG_VALUE" "basename=$BASE_NAME" -o none

# ---------- Firewall (network security group, NSG) ----------

# Create the firewall if it does not exist yet.
exists az network nsg show -g "$RG" -n "$NSG" || az network nsg create -g "$RG" -n "$NSG" -o none

# Rule "web": allow the whole internet to reach ports 80 (HTTP) and 443 (HTTPS).
# Lower priority numbers are checked first. Created only if missing: `rule create`
# would otherwise overwrite a rule that was changed on purpose.
exists az network nsg rule show -g "$RG" --nsg-name "$NSG" -n web || \
az network nsg rule create -g "$RG" --nsg-name "$NSG" -n web --priority 100 \
  --access Allow --protocol Tcp --destination-port-ranges 80 443 -o none

# Rule "ssh-admin": allow port 22 (SSH) only from ADMIN_IP ("*" means anywhere).
# Everything not allowed by a rule is blocked by Azure's default rules.
exists az network nsg rule show -g "$RG" --nsg-name "$NSG" -n ssh-admin || \
az network nsg rule create -g "$RG" --nsg-name "$NSG" -n ssh-admin --priority 110 \
  --access Allow --protocol Tcp --source-address-prefixes "$ADMIN_IP" --destination-port-ranges 22 -o none

# ---------- Virtual network ----------

# Create the private network (10.20.x.x) that the VM and database live in.
exists az network vnet show -g "$RG" -n "$VNET" || az network vnet create -g "$RG" -n "$VNET" \
  --address-prefixes 10.20.0.0/16 -o none

# Subnet "app" for the VM. It carries the firewall above, and a storage "service
# endpoint" so the storage account can recognise traffic coming from this subnet.
exists az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n app || \
  az network vnet subnet create -g "$RG" --vnet-name "$VNET" -n app --address-prefixes 10.20.1.0/24 \
    --network-security-group "$NSG" --service-endpoints Microsoft.Storage -o none

# Subnet "db" reserved for the database. "Delegated" means only the Azure
# PostgreSQL service may place its server here, which gives it a private address.
exists az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n db || \
  az network vnet subnet create -g "$RG" --vnet-name "$VNET" -n db --address-prefixes 10.20.2.0/24 \
    --delegations Microsoft.DBforPostgreSQL/flexibleServers -o none

# Private DNS zone so the database's name resolves to its private address.
exists az network private-dns zone show -g "$RG" -n "$PG_DNS" || \
  az network private-dns zone create -g "$RG" -n "$PG_DNS" -o none

# ---------- Public IP ----------

# Static public IP for the VM. "Static" means it never changes, so the DNS
# record you create for your domain keeps working after restarts.
exists az network public-ip show -g "$RG" -n "$IP" || \
  az network public-ip create -g "$RG" -n "$IP" --sku Standard --allocation-method Static -o none

# ---------- Virtual machine ----------

# Create the VM: Ubuntu 24.04, SSH-key login only (no passwords), placed in the
# "app" subnet, using the static IP above and a 64 GB disk. --nsg "" stops Azure
# adding its own firewall, because the subnet already has ours.
exists az vm show -g "$RG" -n "$VM" || az vm create -g "$RG" -n "$VM" --image Ubuntu2404 --size "$VM_SIZE" \
  --admin-username "$ADMIN_USER" --ssh-key-values "$SSH_KEY" --authentication-type ssh \
  --vnet-name "$VNET" --subnet app --public-ip-address "$IP" --nsg "" --os-disk-size-gb 64 -o none

# ---------- Database (PostgreSQL) ----------

# Only create the database server if it does not exist, because creating it
# needs a password and we must not ask for (or change) it on later runs.
if ! exists az postgres flexible-server show -g "$RG" -n "$PG_SERVER"; then
  # PG_PASSWORD comes from config.env (already checked before the plan was shown).
  [ -n "${PG_PASSWORD:-}" ] || die "PG_PASSWORD in config.env is empty."

  # Create PostgreSQL 16: Burstable tier, 32 GB disk, automatic backups, placed
  # in the private "db" subnet with no public address (reachable only from the VNet).
  az postgres flexible-server create -g "$RG" -n "$PG_SERVER" -l "$LOCATION" --version 16 \
    --tier Burstable --sku-name "$PG_SKU" --storage-size 32 --backup-retention "$PG_BACKUP_DAYS" \
    --admin-user "$ADMIN_USER" --admin-password "$PG_PASSWORD" \
    --vnet "$VNET" --subnet db --private-dns-zone "$PG_DNS" --yes -o none
fi

# Link the private DNS zone to the VNet, so the VM (inside the VNet) can resolve the
# database name to its private address. Azure does not add this link when the zone was
# created beforehand, and without it the app cannot find the database by name.
# Checked on every run, so a server created without the link is repaired.
if [ -z "$(azq network private-dns link vnet list -g "$RG" -z "$PG_DNS" --query "[?virtualNetwork.id!=null].name" -o tsv)" ]; then
  az network private-dns link vnet create -g "$RG" -z "$PG_DNS" -n "link-$VNET" \
    --virtual-network "$VNET" --registration-enabled false -o none
fi

# A migration needs pg_trgm, which Azure only allows once it is listed here.
# Only set when it is not listed yet; the existing list is kept and PG_TRGM added,
# so extensions someone else enabled are not removed.
CURRENT_EXT="$(azq postgres flexible-server parameter show -g "$RG" -s "$PG_SERVER" --name azure.extensions --query value -o tsv)"
case ",${CURRENT_EXT^^}," in
  *,PG_TRGM,*) ;;
  *) az postgres flexible-server parameter set -g "$RG" -s "$PG_SERVER" --name azure.extensions \
       --value "${CURRENT_EXT:+$CURRENT_EXT,}PG_TRGM" -o none ;;
esac

# Create the empty database "openats" inside the server (the app's tables are
# created later by the app's own migrations).
exists az postgres flexible-server db show -g "$RG" -s "$PG_SERVER" --name openats || \
  az postgres flexible-server db create -g "$RG" -s "$PG_SERVER" --name openats -o none

# ---------- File storage for uploaded CVs (Azure Files) ----------

# Storage account: zone-redundant copies (ZRS), HTTPS only, TLS 1.2 or newer,
# and no anonymous public access to any content.
exists az storage account show -g "$RG" -n "$STORAGE" || az storage account create -g "$RG" -n "$STORAGE" -l "$LOCATION" \
  --sku Standard_ZRS --kind StorageV2 --https-only true --min-tls-version TLS1_2 --allow-blob-public-access false -o none

# The file share inside it, with a 50 GB size limit. The VM mounts this as a folder.
exists az storage share-rm show -g "$RG" --storage-account "$STORAGE" -n "$SHARE" || \
  az storage share-rm create -g "$RG" --storage-account "$STORAGE" -n "$SHARE" --quota 50 -o none

# Soft delete: a deleted file/share is kept 14 days and can be undeleted.
# Turned on only if it is off; a longer period set by hand is left alone.
[ "$(azq storage account file-service-properties show -g "$RG" --account-name "$STORAGE" --query shareDeleteRetentionPolicy.enabled -o tsv)" = "true" ] || \
  az storage account file-service-properties update -g "$RG" --account-name "$STORAGE" \
    --enable-delete-retention true --delete-retention-days 14 -o none

# Only the app subnet may reach the files. If the "app" subnet is not allowed
# yet, allow it and switch the default to "deny everyone else" in one go. If the
# subnet is already allowed, nothing is touched (the default action may have been
# set deliberately); we only warn when the account is still open to everyone.
if [ -z "$(azq storage account network-rule list -g "$RG" --account-name "$STORAGE" --query "virtualNetworkRules[?contains(virtualNetworkResourceId, '/subnets/app')].virtualNetworkResourceId" -o tsv)" ]; then
  az storage account network-rule add -g "$RG" --account-name "$STORAGE" --vnet-name "$VNET" --subnet app -o none
  az storage account update -g "$RG" -n "$STORAGE" --default-action Deny -o none
elif [ "$(azq storage account show -g "$RG" -n "$STORAGE" --query networkRuleSet.defaultAction -o tsv)" != "Deny" ]; then
  echo "WARNING: storage account $STORAGE accepts connections from any network. Left unchanged."
fi

# ---------- Delete locks (protect the data) ----------

# A CanNotDelete lock makes Azure refuse to delete the database server or the
# storage account (and its CVs) until someone removes the lock on purpose. It
# does not block normal use, updates, backups or restores. Created only if missing.
exists az lock show -g "$RG" -n "lock-$PG_SERVER" --resource-name "$PG_SERVER" --resource-type Microsoft.DBforPostgreSQL/flexibleServers || \
  az lock create -g "$RG" -n "lock-$PG_SERVER" --lock-type CanNotDelete \
    --resource-name "$PG_SERVER" --resource-type Microsoft.DBforPostgreSQL/flexibleServers -o none
exists az lock show -g "$RG" -n "lock-$STORAGE" --resource-name "$STORAGE" --resource-type Microsoft.Storage/storageAccounts || \
  az lock create -g "$RG" -n "lock-$STORAGE" --lock-type CanNotDelete \
    --resource-name "$STORAGE" --resource-type Microsoft.Storage/storageAccounts -o none

# ---------- Finish: print what to do next ----------

# Look up the VM's public IP address so it can be shown below.
PUBLIC_IP="$(azq network public-ip show -g "$RG" -n "$IP" --query ipAddress -o tsv)"

# ---------- The settings file for the VM ----------
write_vm_env

# Print the follow-up steps, with the real values filled in.
cat <<DONE

Created. Next (details in provision/README.md):
  1. DNS: add an A record  $DOMAIN -> $PUBLIC_IP   (DNS only / grey cloud in Cloudflare)
  2. Check the values listed above, then copy the file to the VM:
       scp -i $SSH_PRIVATE_KEY $DEPLOY_DIR/vm.env $ADMIN_USER@$PUBLIC_IP:vm.env
  3. Log in to the VM:
       ssh -i $SSH_PRIVATE_KEY $ADMIN_USER@$PUBLIC_IP
  4. On the VM, clone the repository first, then set up:
       git clone <repo url> openats.ai        (a private repo needs a read-only deploy key)
       sudo bash openats.ai/provision/setup-vm.sh ~/vm.env
  5. Turn on Azure Backup for the file share (manual, see the README).

Changed config.env later?  Run azure.sh again (existing resources are left alone, vm.env is rewritten), copy it, re-run setup-vm.sh.
To remove this deployment later: bash provision/azure-down.sh   (see its header)
DONE
