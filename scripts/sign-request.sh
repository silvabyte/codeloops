#!/usr/bin/env bash
# Print a CodeLoops-Ed25519 Authorization header, for HTTP clients without the
# codeloops CLI. Needs bash, OpenSSL 3, base64, and od. The API key comes from
# CODELOOPS_TOKEN (cl_<id>_<private key>) and never leaves this machine or
# touches disk.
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
private_b64=$(printf '%s=' "${BASH_REMATCH[2]}" | tr '_-' '/+')
# Wrap the raw 32 byte Ed25519 private key as PKCS#8 PEM, the form openssl reads.
pem() {
  printf -- '-----BEGIN PRIVATE KEY-----\n'
  { printf '\x30\x2e\x02\x01\x00\x30\x05\x06\x03\x2b\x65\x70\x04\x22\x04\x20'; printf '%s' "$private_b64" | base64 -d; } | base64 | tr -d '\n'
  printf '\n-----END PRIVATE KEY-----\n'
}
method=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
path=${2%%\?*}
query=""
[[ $2 == *\?* ]] && query=${2#*\?}
body=${3-}
timestamp=$(date +%s)
nonce=$(openssl rand -hex 16)
body_hash=$(printf '%s' "$body" | openssl dgst -sha256 -r | cut -d' ' -f1)
# Ed25519 in openssl signs a file, not a pipe. The canonical string is not secret.
canonical=$(mktemp)
trap 'rm -f "$canonical"' EXIT
printf 'CODELOOPS-ED25519\n%s\n%s\n%s\n%s\n%s\n%s\n%s' \
  "$key_id" "$timestamp" "$nonce" "$method" "$path" "$query" "$body_hash" >"$canonical"
signature=$(openssl pkeyutl -sign -rawin -inkey <(pem) -in "$canonical" | od -An -v -tx1 | tr -d ' \n')
printf 'CodeLoops-Ed25519 Credential=%s, Timestamp=%s, Nonce=%s, Signature=%s\n' \
  "$key_id" "$timestamp" "$nonce" "$signature"
