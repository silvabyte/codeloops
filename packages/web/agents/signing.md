# CodeLoops request signing

Every API request is signed with the API key. The key never goes on the wire,
and each signature is good for one request. There is no bearer token.

## The easy ways

    codeloops sign GET /v1/me                       # prints the Authorization header
    curl -H "Authorization: $(codeloops sign GET /v1/me)" https://api.codeloops.ai/v1/me

Without the CLI, `scripts/sign-request.sh` in the repo signs with bash and
OpenSSL 3:

    export CODELOOPS_TOKEN=cl_...
    body='{"agent":"codex","query":"xyz"}'
    curl -s https://api.codeloops.ai/v1/pickup -H 'content-type: application/json' --data-binary "$body" \
      -H "authorization: $(scripts/sign-request.sh POST /v1/pickup "$body")"

Sign the exact bytes you send.

## The format

    apiKey     = cl_<id>_<privateKey>     id: 24 chars [0-9a-z]; privateKey: 32 byte Ed25519 seed (RFC 8032), base64url (43 chars)
    keyId      = tok_<id>
    Authorization: CodeLoops-Ed25519 Credential=<keyId>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>
    Signature  = hex(Ed25519-sign(privateKey, canonical))   64 bytes, 128 hex chars
    canonical  = "CODELOOPS-ED25519\n<keyId>\n<ts>\n<nonce>\n<METHOD>\n<path>\n<query>\n<hex SHA-256(body)>"

- `<query>` is the raw query string without `?`, empty when there is none.
- The nonce is 16 to 128 base64url characters, used once per key.
- The timestamp must be within 300 seconds of the server clock.

## Test vector

    apiKey     cl_000000000000000000000000_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8
    publicKey  A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg (base64url)
    request    POST https://api.example.test/v1/sessions?limit=5
    body       {"title":"x"}
    timestamp  1800000000
    nonce      AAAAAAAAAAAAAAAAAAAAAA
    signature  cb2a3e703d885785c82f25eb06783e232e9033e77d313cab94e2eb083a9f7a2380f1fb80a4a95fa80571083442e3583a85501fe5201afa6dec9d199875d10a00

The reference implementation is `packages/api/src/signing.ts`, and the vector
matches `openssl pkeyutl -sign -rawin`. The full rules, including when the
server answers 401, are in docs/ARCHITECTURE.md#request-signing.
