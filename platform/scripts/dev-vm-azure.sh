#!/bin/sh
# Microsoft Entra ID for the dev VM (IS_DEV_VM_USED, see dev-vm/), so a dev
# stack reaches Azure AI Foundry without an API key, the way a pod with AKS
# Workload Identity does.
#
# The VM holds no cloud credentials. This script, on the Mac, mints a one-hour
# Google ID token for the dev-vm-vertex service account (your gcloud login may
# impersonate it) and puts it in the VM as the "projected service account
# token". Entra ID exchanges it for a token of any managed identity that
# trusts it: one with a federated credential whose issuer is
# https://accounts.google.com, whose subject is the service account's unique ID
# and whose audience is api://AzureADTokenExchange.
#
# Usage, from platform/ of a checkout that has a stack (dev-vm/start.sh):
#   scripts/dev-vm-azure.sh             write the token and the .env lines once
#   scripts/dev-vm-azure.sh --watch     the same, then a fresh token every 45 minutes
#
# Environment:
#   AZURE_TENANT_ID   the tenant the stack signs in to. Default: az's own.
#   AZURE_CLIENT_ID   the managed identity the stack signs in as by default.
#                     Leave it out when every connection names its own.
#   DEV_VM_AZURE_SERVICE_ACCOUNT  the Google service account to impersonate.
#
# To let a managed identity trust the token:
#   az identity federated-credential create -g <group> --identity-name <name> \
#     -n google-dev-vm --issuer https://accounts.google.com \
#     --subject "$(gcloud iam service-accounts describe <service account> --format='value(uniqueId)')" \
#     --audiences api://AzureADTokenExchange
set -eu

SERVICE_ACCOUNT="${DEV_VM_AZURE_SERVICE_ACCOUNT:-dev-vm-vertex@friendly-path-465518-r6.iam.gserviceaccount.com}"
# Where the token is in the VM. Outside every checkout, so it never syncs.
TOKEN_FILE=/home/dev/.archestra-dev-vm/azure-federated-token
MARKER="# scripts/dev-vm-azure.sh: Microsoft Entra ID for this stack."

watch=
case "${1:-}" in
  "") ;;
  --watch) watch=1 ;;
  *) echo "usage: scripts/dev-vm-azure.sh [--watch]" >&2; exit 1 ;;
esac

[ -f .env ] || { echo "dev-vm-azure.sh: no .env here. Run it from platform/, after dev-vm/start.sh." >&2; exit 1; }
for tool in gcloud dev-vm; do
  command -v "$tool" >/dev/null || { echo "dev-vm-azure.sh: $tool is not installed" >&2; exit 1; }
done

tenant="${AZURE_TENANT_ID:-$(az account show --query tenantId -o tsv 2>/dev/null || true)}"
[ -n "$tenant" ] || { echo "dev-vm-azure.sh: set AZURE_TENANT_ID, or sign in with az login" >&2; exit 1; }

push_token() {
  token="$(gcloud auth print-identity-token \
    --impersonate-service-account="$SERVICE_ACCOUNT" \
    --audiences=api://AzureADTokenExchange 2>/dev/null)" ||
    { echo "dev-vm-azure.sh: gcloud could not mint a token for $SERVICE_ACCOUNT. Sign in with gcloud auth login." >&2; return 1; }
  # The token goes in on standard input, never on a command line.
  printf '%s\n' "umask 077; mkdir -p \"\$(dirname $TOKEN_FILE)\"; cat > $TOKEN_FILE.new <<'TOKEN' && mv $TOKEN_FILE.new $TOKEN_FILE
$token
TOKEN" | dev-vm ssh >/dev/null
}

push_token

# The stack's own lines stay; these are replaced at every run.
tmp="$(mktemp)"
awk -v marker="$MARKER" '$0 == marker { next }
  /^(ARCHESTRA_AZURE_OPENAI_ENTRA_ID_ENABLED|AZURE_FEDERATED_TOKEN_FILE|AZURE_TENANT_ID|AZURE_CLIENT_ID|AZURE_AUTHORITY_HOST)=/ { next }
  { print }' .env > "$tmp"
{
  cat "$tmp"
  echo "$MARKER"
  echo "ARCHESTRA_AZURE_OPENAI_ENTRA_ID_ENABLED=true"
  echo "AZURE_FEDERATED_TOKEN_FILE=$TOKEN_FILE"
  echo "AZURE_TENANT_ID=$tenant"
  echo "AZURE_AUTHORITY_HOST=https://login.microsoftonline.com/"
  [ -z "${AZURE_CLIENT_ID:-}" ] || echo "AZURE_CLIENT_ID=$AZURE_CLIENT_ID"
} > .env
rm -f "$tmp"

echo "The dev VM has a Microsoft Entra ID token for an hour, and platform/.env has its settings."
echo "Tilt reads .env when it starts: stop it and run dev-vm run tilt up again."

[ -n "$watch" ] || exit 0
echo "Keeping the token fresh. Stop with ctrl+c."
while sleep 2700; do
  push_token || true
done
