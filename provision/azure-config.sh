#!/usr/bin/env bash
# Shared settings and helpers for provision/azure.sh (create), provision/azure-down.sh
# (remove) and provision/setup-vm.sh (deploy on the VM). Do not run this file:
# the other scripts load it.
#
# ALL settings live in ONE file, provision/config.env (copy config.env.example).
# A value given on the command line for one run wins over the file, and the file
# wins over the defaults below:
#   RG=dtr-ats-trial BASE_NAME=dtr-trial bash provision/azure.sh
# The file is read as plain KEY=value lines (nothing in it is executed), and only
# the part above the "===== APP SETTINGS" line; the part below goes to the app's .env.
#
# Why one shared loader: the three scripts must work out EXACTLY the same
# resource names, or the remove script would look for things that do not exist
# (or miss ones that do).

CONFIG="${CONFIG:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/config.env}"
APP_MARKER="# ===== APP SETTINGS"

# Print a message to the error stream and stop the calling script.
die() { echo "ERROR: $*" >&2; exit 1; }

# Read the settings part of the config file into variables. A variable that is
# already set (from the command line) is left alone.
load_config() {
  [ -f "$CONFIG" ] || die "Missing $CONFIG. Create it:  cp provision/config.env.example provision/config.env  and edit it."
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in "$APP_MARKER"*) break ;; esac
    [[ "$line" =~ ^[A-Z][A-Z0-9_]*= ]] || continue
    key="${line%%=*}"; val="${line#*=}"
    val="${val#\"}"; val="${val%\"}"                  # drop one pair of surrounding quotes
    case "$val" in "~/"*) val="$HOME/${val#\~/}" ;; esac   # ~ means your home folder
    [ -z "${!key+x}" ] && printf -v "$key" '%s' "$val"
  done < "$CONFIG"
  return 0
}
load_config

# Defaults for anything neither given nor written in the file.
RG_SET="";        [ -n "${RG:-}" ]        && RG_SET=set          # given by file/command line: do not ask
BASE_NAME_SET=""; [ -n "${BASE_NAME:-}" ] && BASE_NAME_SET=set
RG="${RG:-rg-dtr-ats-prod}"
BASE_NAME="${BASE_NAME:-dtr-ats}"
LOCATION="${LOCATION:-australiaeast}"
VM_SIZE="${VM_SIZE:-Standard_D2s_v5}"
PG_SKU="${PG_SKU:-Standard_B1ms}"
PG_BACKUP_DAYS="${PG_BACKUP_DAYS:-14}"
ADMIN_USER="${ADMIN_USER:-dtradmin}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519.pub}"
ADMIN_IP="${ADMIN_IP:-*}"
SHARE="${SHARE:-uploads}"
UPLOADS_PATH="${UPLOADS_PATH:-/mnt/dtr-uploads}"

# The subscription is required: it guards against deploying into the wrong one,
# and the resource names are derived from it.
[[ "${SUBSCRIPTION_ID:-}" =~ ^[0-9a-fA-F-]{36}$ ]] || die "SUBSCRIPTION_ID in $CONFIG must be set (az account show --query id -o tsv)."

# Marker put on the resource group when azure.sh creates it. azure-down.sh will
# only ever delete a group that carries this marker, so it cannot be pointed at
# an unrelated group by mistake.
TAG_KEY="app"
TAG_VALUE="dtr-ats"

# Run the Azure CLI and strip Windows carriage returns from its output, so
# values compare correctly when the script runs from Git Bash on Windows.
azq() { az "$@" | tr -d '\r'; }

# Make sure the Azure CLI is installed and you are logged in.
# Sets SUB_ID (subscription id) and SUB_NAME (its display name).
require_az_login() {
  command -v az >/dev/null || die "The Azure CLI is not installed. See https://learn.microsoft.com/cli/azure/install-azure-cli"
  SUB_ID="$(azq account show --query id -o tsv 2>/dev/null)" || die "Not logged in. Run: az login"
  SUB_NAME="$(azq account show --query name -o tsv)"
  # Stop if you are logged into a different subscription than the config names.
  [ "${SUB_ID,,}" = "${SUBSCRIPTION_ID,,}" ] || die "Logged into subscription $SUB_NAME ($SUB_ID), but config.env says $SUBSCRIPTION_ID. Run: az account set -s $SUBSCRIPTION_ID"
}

# Let the person running the script confirm or change the resource group and
# the base name. Skipped for a value that was set on the command line, and
# skipped entirely when there is no keyboard to ask (for example in a pipe).
ask_names() {
  local answer
  if [ -t 0 ] && [ -z "$RG_SET" ]; then
    read -r -p "Resource group name [$RG]: " answer
    RG="${answer:-$RG}"
  fi
  if [ -t 0 ] && [ -z "$BASE_NAME_SET" ]; then
    read -r -p "Project name used in resource names [$BASE_NAME]: " answer
    BASE_NAME="${answer:-$BASE_NAME}"
  fi
  # Reject names Azure would refuse, before anything is created or deleted.
  [[ "$RG" =~ ^[A-Za-z0-9._()-]{1,90}$ ]] || die "Resource group name '$RG' is not valid (letters, digits, . _ - ( ) only)."
  [[ "$BASE_NAME" =~ ^[a-z][a-z0-9-]{1,11}$ ]] || die "Base name '$BASE_NAME' is not valid (2-12 characters: lowercase letters, digits, dashes; must start with a letter)."
}

# Work out the name of every resource from the settings above.
# Uses SUBSCRIPTION_ID from the config, so it also works on the VM (no Azure login needed).
derive_names() {
  SUB_ID="${SUBSCRIPTION_ID,,}"   # lowercase, so every machine hashes the same text
  # Storage account and database server names must be unique across ALL of
  # Azure. A 6-character hash of (subscription + group) gives a suffix that is
  # the same on every run, so re-running finds the same resources again.
  SUFFIX="$(printf '%s' "$SUB_ID$RG" | sha256sum | cut -c1-6)"

  # Each name starts with the usual short code for its type (Microsoft's
  # convention), so the portal list is easy to read. All lowercase, because
  # Azure rejects capitals in some of these names.
  #
  # Storage account: lowercase letters and digits only, so no dashes ("st" = storage).
  STORAGE="${STORAGE:-st${BASE_NAME//-/}$SUFFIX}"
  # Database server ("psql" = PostgreSQL).
  PG_SERVER="${PG_SERVER:-psql-$BASE_NAME-$SUFFIX}"
  # Virtual network, firewall (network security group), public IP, and VM.
  VNET="vnet-$BASE_NAME"; NSG="nsg-$BASE_NAME"; IP="pip-$BASE_NAME"; VM="vm-$BASE_NAME"
  # Private DNS zone that lets the VM find the database's private address.
  PG_DNS="$BASE_NAME.private.postgres.database.azure.com"
}
