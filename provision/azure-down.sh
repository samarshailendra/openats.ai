#!/usr/bin/env bash
# Removes an Azure deployment made by provision/azure.sh. Two modes:
#
#   bash provision/azure-down.sh              (same as "compute")
#   bash provision/azure-down.sh compute      removes ONLY the VM, keeps all data
#   bash provision/azure-down.sh all          removes EVERYTHING, data included
#   add --dry-run to either to see what would happen without deleting anything
#
# compute  Deletes the VM, its disk and its network card. KEEPS the resource
#          group, network, firewall, public IP, the database (with its data and
#          backups) and the storage account with the uploaded CVs. Run
#          provision/azure.sh afterwards and it creates a fresh VM that connects to
#          the same data. Use this to rebuild the server.
#
# all      Deletes the whole resource group: the database and every CV, with
#          their backups. This CANNOT be undone. Use this only for a completely
#          clean slate.
#
# Safety rules built in:
#   - it only touches a resource group that azure.sh created (it checks the marker
#     tag), never an unrelated group;
#   - it shows exactly what exists and what will be deleted or kept;
#   - you must type the resource group's name to continue, and for "all" also a
#     second phrase;
#   - it refuses to run without a keyboard, so it cannot be scripted by accident;
#   - "all" stops while the delete locks on the database and storage exist (you
#     must remove them yourself first), and if there is an Azure Backup vault.
#
# The group name and base name come from provision/config.env (or the command
# line), and must match what was used when the deployment was created.
set -euo pipefail

# ---------- Load settings and helpers ----------

# Folder this script lives in (provision/), however it was started.
DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Same settings and helpers as azure.sh, so both calculate identical names.
source "$DEPLOY_DIR/azure-config.sh"

# ---------- Read the command line ----------

# "compute" is the default because it is the safe one.
MODE="compute"
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    compute|all) MODE="$arg" ;;
    --dry-run)   DRY_RUN=1 ;;
    -h|--help)   sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)           die "Unknown option '$arg'. Use: compute | all | --dry-run" ;;
  esac
done

# Anything that really deletes needs a person at the keyboard.
if [ "$DRY_RUN" = 0 ] && [ ! -t 0 ]; then
  die "This script asks for typed confirmation and needs a keyboard. Nothing deleted."
fi

# ---------- Find the deployment ----------

# Stop early if the Azure CLI is missing or you are not logged in.
require_az_login
# Confirm the group name and base name (same questions as azure.sh).
ask_names
# Work out the resource names exactly as azure.sh did.
derive_names

# The group must exist. If it does not, list the groups this tooling created,
# to help find the right name.
if [ "$(azq group exists -n "$RG")" != "true" ]; then
  echo "Resource group '$RG' was not found in subscription '$SUB_NAME'." >&2
  echo "Groups created by azure.sh in this subscription:" >&2
  azq group list --tag "$TAG_KEY=$TAG_VALUE" --query "[].name" -o tsv >&2 || true
  exit 1
fi

# The group must carry our marker, or it is not ours to delete.
[ "$(azq group show -n "$RG" --query "tags.$TAG_KEY" -o tsv)" = "$TAG_VALUE" ] || \
  die "Resource group '$RG' was not created by azure.sh (marker tag $TAG_KEY=$TAG_VALUE missing). Refusing."

# The base name recorded at creation must match, or the VM name we calculate would be wrong.
RECORDED_BASE_NAME="$(azq group show -n "$RG" --query "tags.basename" -o tsv)"
[ "$RECORDED_BASE_NAME" = "$BASE_NAME" ] || \
  die "Group '$RG' was created with base name '$RECORDED_BASE_NAME' but you gave '$BASE_NAME'. Use the same base name."

# azure.sh puts delete locks on the database and the storage account. They do not
# matter for "compute" (the VM has no lock), but "all" would fail half-way on
# them, so for "all" stop now and list them. Removing them is a deliberate,
# separate step.
if [ "$MODE" = "all" ]; then
  LOCK_IDS="$(azq lock list -g "$RG" --query "[].id" -o tsv 2>/dev/null || true)"
  if [ -n "$LOCK_IDS" ] && [ "$DRY_RUN" = 1 ]; then
    echo "Note: delete locks exist; a real run of 'all' would stop until they are removed."
  elif [ -n "$LOCK_IDS" ]; then
    echo "These delete locks protect the data. Remove them first if you really mean it:" >&2
    echo "$LOCK_IDS" | sed 's/^/  az lock delete --ids /' >&2
    exit 1
  fi
fi

# ---------- Show what exists ----------

echo
echo "Subscription : $SUB_NAME"
echo "Group        : $RG"
echo "Mode         : $MODE$( [ "$DRY_RUN" = 1 ] && echo '  (dry run, nothing will be deleted)' )"
echo
echo "Resources in this group right now:"
azq resource list -g "$RG" --query "[].{Name:name, Type:type}" -o table
echo

# ===================================================================
#  MODE: compute  (remove the VM only; data stays)
# ===================================================================
if [ "$MODE" = "compute" ]; then

  # If there is no VM there is nothing to do.
  if ! az vm show -g "$RG" -n "$VM" >/dev/null 2>&1; then
    echo "There is no VM named '$VM' in '$RG'. Nothing to remove."
    exit 0
  fi

  # Collect the VM's own network card(s) and disk(s). We delete exactly these,
  # looked up from the VM itself, never anything guessed from a name.
  NIC_IDS="$(azq vm show -g "$RG" -n "$VM" --query "networkProfile.networkInterfaces[].id" -o tsv)"
  DISK_IDS="$(azq vm show -g "$RG" -n "$VM" --query "[storageProfile.osDisk.managedDisk.id, storageProfile.dataDisks[].managedDisk.id][]" -o tsv)"

  echo "WILL BE DELETED  (the server only):"
  echo "  VM            $VM"
  echo "$NIC_IDS"  | sed 's|.*/|  network card  |'
  echo "$DISK_IDS" | sed 's|.*/|  disk          |'
  echo
  echo "WILL BE KEPT  (your data and the network):"
  echo "  database      $PG_SERVER   (all data and backups)"
  echo "  storage       $STORAGE   (share '$SHARE', all uploaded CVs)"
  echo "  public IP     $IP   (so your DNS record stays valid)"
  echo "  network, firewall, private DNS zone"
  echo
  echo "Lost with the VM: files stored on its disk (.env, nginx config, certificate, deploy history)."
  echo "Make sure you have a copy of .env. setup-vm.sh rebuilds the rest."
  echo

  # A dry run stops here: it only shows the plan.
  [ "$DRY_RUN" = 1 ] && { echo "Dry run: nothing was deleted."; exit 0; }

  # Confirmation: type the group name exactly.
  read -r -p "To delete the VM, type the resource group name ($RG): " typed
  [ "$typed" = "$RG" ] || { echo "Does not match. Nothing deleted."; exit 1; }

  # Delete the VM first (a card or disk cannot be removed while it is attached).
  echo "Deleting the VM ..."
  az vm delete -g "$RG" -n "$VM" --yes -o none

  # Then its network card(s) and disk(s), by the exact ids collected above.
  for id in $NIC_IDS;  do echo "Deleting network card ${id##*/} ..."; az network nic delete --ids "$id" -o none; done
  for id in $DISK_IDS; do echo "Deleting disk ${id##*/} ...";         az disk delete --ids "$id" --yes -o none; done

  cat <<DONE

Done. The VM is gone; the database, files, public IP and network are untouched.

To build a new server on the same data:
  1. bash provision/azure.sh           (creates only the missing VM)
  2. ssh-keygen -R <public IP>      (your computer remembers the old VM's key)
  3. On the new VM: clone the repository, restore .env, run provision/setup-vm.sh
     (the certificate is requested again; Let's Encrypt allows 5 per week).
DONE
  exit 0
fi

# ===================================================================
#  MODE: all  (remove everything, data included)
# ===================================================================

# An Azure Backup vault with protected items makes group deletion fail halfway,
# after other things are already gone. Detect it first and stop.
VAULTS="$(azq resource list -g "$RG" --resource-type Microsoft.RecoveryServices/vaults --query "length(@)" -o tsv)"
[ "$VAULTS" = "0" ] || die "The group contains an Azure Backup vault. Remove its backup items in the portal first (Recovery Services vault > Backup items > stop backup and delete data), then run this again."

echo "!!  THIS DELETES EVERYTHING IN '$RG', INCLUDING ALL DATA  !!"
echo
echo "  - the database server '$PG_SERVER' with all candidates, jobs and users"
echo "  - its automatic backups (they are deleted with the server)"
echo "  - the storage account '$STORAGE' with every uploaded CV and its deleted-file copies"
echo "  - the VM, network, public IP and every other resource listed above"
echo
echo "It cannot be undone. If you may need anything, stop now and back it up."
echo

# A dry run stops here: it only shows the plan.
[ "$DRY_RUN" = 1 ] && { echo "Dry run: nothing was deleted."; exit 0; }

# First confirmation: the group name exactly.
read -r -p "To continue, type the resource group name ($RG): " typed
[ "$typed" = "$RG" ] || { echo "Does not match. Nothing deleted."; exit 1; }

# Second confirmation: a phrase that cannot be typed by habit.
read -r -p "Type DELETE ALL DATA to delete everything permanently: " typed
[ "$typed" = "DELETE ALL DATA" ] || { echo "Does not match. Nothing deleted."; exit 1; }

# Delete the group and everything in it. Waits until Azure has finished.
echo "Deleting '$RG' and everything in it. This takes several minutes ..."
az group delete -n "$RG" --yes
echo
echo "Done. '$RG' and all its data are gone. Remember to remove the DNS record for your domain."
