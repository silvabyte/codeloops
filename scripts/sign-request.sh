#!/usr/bin/env bash
# Print a CodeLoops-HMAC-SHA256 Authorization header, for HTTP clients without
# the codeloops CLI. Needs bash, openssl, and base64. The API key comes from
# CODELOOPS_TOKEN (cl_<id>_<secret>) and never leaves this machine.
#
#   scripts/sign-request.sh METHOD PATH[?QUERY] [BODY]
#
#   body='{"agent":"codex","query":"xyz"}'
#   curl -s "$URL/v1/pickup" -H 'content-type: application/json' --data-binary "$body" \
#     -H "authorization: $(scripts/sign-request.sh POST /v1/pickup "$body")"
#
# Sign the exact bytes you send. See docs/ARCHITECTURE.md#request-signing.
set -euo pipefail

[[ $# -ge 2 && $# -le 3 ]] || { echo "usage: $0 METHOD PATH[?QUERY] [BODY]" >&2; exit 2; }
token=${CODELOOPS_TOKEN:?set CODELOOPS_TOKEN to an API key}
[[ $token =~ ^cl_([0-9a-z]{24})_([A-Za-z0-9_-]{43})$ ]] || { echo "CODELOOPS_TOKEN is not a CodeLoops API key" >&2; exit 2; }

key_id="tok_${BASH_REMATCH[1]}"
secret_b64=$(printf '%s=' "${BASH_REMATCH[2]}" | tr '_-' '/+')
secret_hex=$(printf '%s' "$secret_b64" | base64 -d | od -An -v -tx1 | tr -d ' \n')
method=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
path=${2%%\?*}
query=""
[[ $2 == *\?* ]] && query=${2#*\?}
body=${3-}
timestamp=$(date +%s)
nonce=$(openssl rand -hex 16)
body_hash=$(printf '%s' "$body" | openssl dgst -sha256 -r | cut -d' ' -f1)
signature=$(printf 'CODELOOPS-HMAC-SHA256\n%s\n%s\n%s\n%s\n%s\n%s\n%s' \
  "$key_id" "$timestamp" "$nonce" "$method" "$path" "$query" "$body_hash" |
  openssl dgst -sha256 -mac HMAC -macopt "hexkey:$secret_hex" -r | cut -d' ' -f1)
printf 'CodeLoops-HMAC-SHA256 Credential=%s, Timestamp=%s, Nonce=%s, Signature=%s\n' \
  "$key_id" "$timestamp" "$nonce" "$signature"
