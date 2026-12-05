#!/usr/bin/env bash
# Runs OpenTofu on infra/ with every credential from the macOS Keychain:
# `bash scripts/tofu.sh plan`, `bash scripts/tofu.sh apply`.
set -euo pipefail
secret() { security find-generic-password -a merkur -s "$1" -w; }
AWS_ACCESS_KEY_ID=$(secret r2-state-access)
AWS_SECRET_ACCESS_KEY=$(secret r2-state-secret)
TF_VAR_state_passphrase=$(secret tofu-state-passphrase)
TF_VAR_hcloud_token=$(secret hcloud)
TF_VAR_cloudflare_api_token=$(secret cloudflare-api-token)
TF_VAR_axiom_api_token=$(secret axiom-api-token)
TF_VAR_axiom_alert_email=$(secret axiom-alert-email)
TF_VAR_rybbit_edge_ingest_key=$(secret rybbit-edge-ingest-key)
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY TF_VAR_state_passphrase TF_VAR_hcloud_token \
  TF_VAR_cloudflare_api_token TF_VAR_axiom_api_token TF_VAR_axiom_alert_email \
  TF_VAR_rybbit_edge_ingest_key
# The site's edge Worker (infra/site-edge.tf), built from apps/site/edge.
root="$(dirname "$0")/.."
bun build "$root/apps/site/edge/worker.ts" --target browser --format esm \
  --outfile "$root/infra/.build/site-edge.js" > /dev/null
exec tofu -chdir="$(dirname "$0")/../infra" "$@"
