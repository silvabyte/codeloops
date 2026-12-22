# Debugging and tracing

Every CLI run gets a trace id like `cli-3f9a1c2b7e`. Each HTTP call it makes
sends `x-request-id: <trace>.<n>`, the server logs that id on its line for the
request and echoes it back. One grep finds both sides of a run.

Logs never contain passwords, API keys, bearer tokens, or invite codes. Keys
show up only as a key id (`tok_...`) or a fingerprint (first 10 hex chars of
their SHA-256), which `codeloops doctor` also prints.

## CLI

```sh
codeloops doctor                 # config, profile, key source, server health, auth check, trace id
codeloops connect ... --debug    # every step and HTTP call on stderr
CODELOOPS_DEBUG=1 codeloops pickup "xyz"
```

A failed command ends with its trace id:

```
codeloops find: Unauthorized 401: missing, unknown, or revoked API key
trace cli-3f9a1c2b7e; rerun with --debug for details; log ~/.local/state/codeloops/cli.log
```

The CLI log is always on: one JSON line per HTTP call and per command, mode 0600,
rotated to `cli.log.1` at 5 MB.

| Setting | Effect |
| --- | --- |
| `CODELOOPS_LOG_FILE=/path` | Log somewhere else. |
| `CODELOOPS_LOG_FILE=off` | No log file. |
| `XDG_STATE_HOME` | Default location is `$XDG_STATE_HOME/codeloops/cli.log`. |

```sh
tail -n 20 ~/.local/state/codeloops/cli.log | jq -c '{ts, trace, cmd, event, req, status, ms, error}'
```

## Server

One line per request on stderr: request id, method, path, status, duration,
caller (tenant, user, agent, key id), the operation (`op=auth.signup`,
`op=session.pickup`, ...), its fields (session id, entry counts, handoff target),
client IP and user agent. 4xx lines are `WARN` with the error tag and reason;
5xx lines are `ERROR` with the stack. `/health` logs only at debug.

| Variable | Values |
| --- | --- |
| `CODELOOPS_LOG_LEVEL` | `debug`, `info` (default), `warn`, `error` |
| `CODELOOPS_LOG_FORMAT` | `text` (default, key=value), `json` |

`codeloops serve --debug` is the same as `CODELOOPS_LOG_LEVEL=debug`. Debug adds
an `http.start` line per request and the health checks.

### api.codeloops.ai (systemd)

```sh
journalctl --user -u codeloops-server -f                 # follow
journalctl --user -u codeloops-server -p warning         # 4xx and 5xx only
journalctl --user -u codeloops-server | grep cli-3f9a1c2b7e
```

Turn on debug without editing the unit, then turn it off again:

```sh
mkdir -p ~/.config/codeloops
echo CODELOOPS_LOG_LEVEL=debug > ~/.config/codeloops/server.env
systemctl --user restart codeloops-server
rm ~/.config/codeloops/server.env && systemctl --user restart codeloops-server
```

For JSON lines, add `CODELOOPS_LOG_FORMAT=json` to the same file and read them
with `journalctl --user -u codeloops-server -o cat | jq`.

## Trace one onboarding end to end

On the new machine:

```sh
codeloops connect --url https://api.codeloops.ai --tenant T --user U --agent claude --debug
codeloops doctor
```

Copy the trace id from either output. On the server:

```sh
journalctl --user -u codeloops-server --since -10min | grep cli-3f9a1c2b7e
```

You see `/health`, then `/v1/login` or `/v1/signup` (`op=auth.*`, `via=open|invite`),
`/v1/keys` (the agent's key), and `/v1/me`, each with its status and timing.
Requests through the Cloudflare tunnel log the caller's IP from `cf-connecting-ip`.
That header is trusted only from loopback peers, so a direct caller cannot fake it.
A 429 line with `error=RateLimited` names the limit in `reason`; see the rate
limits in [architecture](ARCHITECTURE.md#rate-limits).
