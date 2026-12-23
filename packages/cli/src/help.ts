/**
 * Help text. `codeloops help` prints the overview; `codeloops help CMD` and
 * `codeloops CMD --help` print one command with flags, examples, and exit
 * codes. Agents copy examples verbatim, so every example is a working command.
 */

export const HELP = `codeloops: the session layer for your AI agents

Save a session in one agent, pick it up in another.

Connect (agents start here)
  codeloops connect --tenant T --user U --agent A [--url URL] [--invite CODE] [--password P]
                    join tenant T as user U: reuses your saved login, else logs in or signs up,
                    then issues this agent its own API key and prints agent instructions
  codeloops signup --tenant T --user U [--password P] [--invite CODE] [--url URL]
  codeloops login --tenant T --user U --password P [--url URL] | login --token KEY [--url URL]
  codeloops use T | whoami | logout [--tenant T] | passwd --password P | prompt [--skill]
  codeloops keys [list] | keys create [--agent A] | keys revoke KEY_ID
  codeloops invite [--admin] [--for USER] [--ttl HOURS] [--json]    tenant admins: invite a user or agent
  codeloops sign METHOD URL|PATH [--file F|-]                        print a signed Authorization header for curl

Sessions
  codeloops save --title T [--project P] [--summary S] [--tag X]... [--shared]
                 [--file F|-] [--note N] [--to AGENT]               create a session, import a transcript, hand off
  codeloops append ID [TEXT...] [--role R] [--kind K] [--file F|-]  append entries
  codeloops handoff ID --note N [--to AGENT]                        leave a note for the next agent
  codeloops find [QUERY...] [--project P] [--from AGENT] [--tag X] [--all] [--json]
  codeloops pickup ID|QUERY... [--project P] [--from AGENT] [--max N] [--json]
  codeloops show ID [--json]          codeloops export ID          (raw NDJSON)
  codeloops entries ID [--after N] [--limit N]
  codeloops update ID [--title T] [--summary S] [--tag X]... [--shared|--private] [--archive|--reopen]
  codeloops query FILTER [--scope sessions|entries|registry] [--session ID]... [--slurp]

Server
  codeloops init [--tenant T] [--user U] [--url URL] [--data DIR]   create a tenant + admin locally and connect
  codeloops serve [--host H] [--port P] [--data DIR] [--signup invite|open]
                    invite (default): private server, users join by invite code
                    open: anyone can sign up and create a new tenant
                    rate limits are per client address; CODELOOPS_RATE_LIMIT=off disables them
  codeloops users list | users add USER [--admin] [--agent A]        (tenant admins, over REST)
  codeloops admin tenants | admin tenant add T | admin user add T U [--admin] [--agent A]
  codeloops admin invite T [--admin] [--for USER] | admin key issue T U [--agent A] | admin key revoke KEY_ID
                                                                     (operator, local --data DIR)

Debugging
  codeloops doctor [--json]           check config, server, and API key; prints a trace id to grep for
  --debug (or CODELOOPS_DEBUG=1)      print each step and HTTP call to stderr (never keys or passwords)
  CLI log: ${"$"}CODELOOPS_LOG_FILE or ~/.local/state/codeloops/cli.log (CODELOOPS_LOG_FILE=off disables)
  Server log: CODELOOPS_LOG_LEVEL=debug|info|warn|error, CODELOOPS_LOG_FORMAT=text|json (stderr)

Common flags: --tenant T (or CODELOOPS_TENANT) picks a connection, --agent NAME (or CODELOOPS_AGENT),
--url, --token (an API key), --json. Passwords: --password P, --password - (stdin), or CODELOOPS_PASSWORD.
Config: ${"$"}CODELOOPS_CONFIG or ~/.config/codeloops/config.json. Data: ${"$"}CODELOOPS_DATA or ~/.local/share/codeloops.

Help for one command: codeloops help COMMAND (or codeloops COMMAND --help). Version: codeloops --version.
Docs for agents: https://codeloops.ai/llms.txt
`

interface CommandHelp {
  /** One or more usage lines, without the leading "codeloops ". */
  readonly usage: string[]
  readonly about: string
  readonly flags?: Array<[string, string]>
  readonly examples: string[]
}

const EXIT_CODES = "Exit codes: 0 ok, 1 failed (server, auth, or not found), 2 usage error."

const COMMANDS: Record<string, CommandHelp> = {
  connect: {
    usage: [
      "connect --tenant T --user U --agent A [--url URL] [--invite CODE] [--password P|-] [--write-instructions FILE]",
    ],
    about:
      "Join tenant T as user U and give agent A its own API key. Reuses a saved login, else logs in with " +
      "--password, joins with --invite, or creates the tenant on an open server. A new tenant without " +
      "--password gets a generated password, printed once on stderr: hand it to the human. Prints the " +
      "agent instructions on stdout.",
    flags: [
      ["--tenant T", "your workspace name (or CODELOOPS_TENANT). Ask the human; never invent one."],
      ["--user U", "your user name in that tenant"],
      ["--agent A", "the agent being connected: claude, codex, cursor, ..."],
      ["--url URL", "server (default https://api.codeloops.ai, or CODELOOPS_URL)"],
      ["--invite CODE", "join an existing tenant with an invite from its admin"],
      ["--password P", "log in, or set the password of a new tenant. - reads the first stdin line"],
      ["--write-instructions FILE", "also append the agent instructions to FILE (AGENTS.md, CLAUDE.md) once"],
      ["--json", "print the principal as JSON instead of instructions"],
    ],
    examples: [
      "codeloops connect --tenant mat-silva --user mat --agent claude",
      "codeloops connect --tenant mat-silva --user mat --agent codex --write-instructions AGENTS.md",
      "codeloops connect --tenant acme-corp --user kim --agent cursor --invite clinv_...",
    ],
  },
  signup: {
    usage: ["signup --tenant T --user U [--password P|-] [--invite CODE] [--url URL] [--agent A]"],
    about: "Create an account. Prefer connect, which also reuses saved logins.",
    examples: ["codeloops signup --tenant mat-silva --user mat --password -"],
  },
  login: {
    usage: ["login --tenant T --user U --password P|- [--url URL] [--agent A]", "login --token KEY [--url URL]"],
    about: "Log in on a new machine and save the connection as a profile.",
    examples: ["codeloops login --tenant mat-silva --user mat --password -"],
  },
  use: {
    usage: ["use T"],
    about: "Make tenant T the default connection.",
    examples: ["codeloops use mat-silva"],
  },
  whoami: {
    usage: ["whoami [--tenant T]"],
    about: "Print the tenant, user, role, agent, and key id behind the current API key, as JSON.",
    examples: ["codeloops whoami"],
  },
  logout: {
    usage: ["logout [--tenant T]"],
    about: "Revoke this machine's keys for the tenant and forget the connection.",
    examples: ["codeloops logout --tenant mat-silva"],
  },
  passwd: {
    usage: ["passwd --password P|-"],
    about: "Set or change your password.",
    examples: ["codeloops passwd --password -"],
  },
  prompt: {
    usage: ["prompt [--agent A]", "prompt --skill"],
    about:
      "Print the agent instructions, pinned to the current tenant, for AGENTS.md or CLAUDE.md. " +
      "--skill prints the full agent skill (SKILL.md) instead.",
    examples: [
      "codeloops prompt >> AGENTS.md",
      "mkdir -p ~/.claude/skills/codeloops && codeloops prompt --skill > ~/.claude/skills/codeloops/SKILL.md",
    ],
  },
  keys: {
    usage: ["keys [list] [--json]", "keys create [--agent A]", "keys revoke KEY_ID"],
    about: "List, issue, or revoke API keys. Tenant admins see every key in the tenant.",
    examples: ["codeloops keys", "codeloops keys create --agent ci", "codeloops keys revoke tok_..."],
  },
  invite: {
    usage: ["invite [--admin] [--for USER] [--ttl HOURS] [--json]"],
    about: "Tenant admins: create a single-use invite and print the line to paste to the agent.",
    examples: ["codeloops invite --for kim"],
  },
  sign: {
    usage: ["sign METHOD URL|PATH [--file F|-]"],
    about: "Print a signed Authorization header for one request, so curl can call the API.",
    examples: [
      "codeloops sign GET /v1/me",
      'curl -H "Authorization: $(codeloops sign GET /v1/me)" https://api.codeloops.ai/v1/me',
      'curl -H "Authorization: $(codeloops sign POST /v1/query --file q.json)" -H "content-type: application/json" --data-binary @q.json https://api.codeloops.ai/v1/query',
    ],
  },
  save: {
    usage: [
      "save --title T --agent A [--project P] [--summary S] [--tag X]... [--shared] [--file F|-] [--note N] [--to AGENT]",
    ],
    about:
      "Create a session. --file imports a transcript (NDJSON entries, or plain text). --note leaves a handoff. " +
      "Prints the session id on stdout.",
    examples: [
      'codeloops save --agent claude --title "XYZ auth rewrite" --project xyz --note "Steps 1-2 done. Next: remove cookies."',
      'codeloops save --agent codex --title "Release notes" --file - < transcript.ndjson',
    ],
  },
  append: {
    usage: ["append ID [TEXT...] --agent A [--role user|assistant|system|tool] [--kind K] [--file F|-]"],
    about: "Append entries to a session. Entries are immutable.",
    examples: [
      'codeloops append ses_... --agent claude --role assistant "Removed the cookie store; tests pass."',
      "codeloops append ses_... --agent claude --file - < notes.md",
    ],
  },
  handoff: {
    usage: ["handoff ID --agent A --note N [--to AGENT]"],
    about: "Leave a note for the next agent: what is done, what is next, open questions.",
    examples: ['codeloops handoff ses_... --agent codex --to claude --note "Steps 1-2 done. Next: remove cookies."'],
  },
  find: {
    usage: ["find [QUERY...] [--project P] [--from AGENT] [--tag X] [--all] [--limit N] [--json]"],
    about: "Find visible sessions, newest first. Every query word must match.",
    examples: ["codeloops find auth rewrite --from codex", "codeloops find --project xyz --json"],
  },
  pickup: {
    usage: ["pickup ID|QUERY... --agent A [--project P] [--from AGENT] [--max N] [--json]"],
    about:
      "Print a markdown briefing to continue a session (summary, handoff note, recent entries) and record the " +
      "pickup. Read the whole briefing before you continue.",
    examples: ["codeloops pickup xyz auth --from codex --agent claude", "codeloops pickup ses_... --agent claude"],
  },
  show: {
    usage: ["show ID [--json]"],
    about: "Print one session's metadata and handoff note.",
    examples: ["codeloops show ses_..."],
  },
  export: {
    usage: ["export ID"],
    about: "Print the raw session log as NDJSON. Pipe it to jq.",
    examples: ["codeloops export ses_... | jq -c '{seq, agent, role, kind}'"],
  },
  entries: {
    usage: ["entries ID [--after N] [--limit N]"],
    about: "Page through entries as NDJSON.",
    examples: ["codeloops entries ses_... --after 100 --limit 50"],
  },
  update: {
    usage: ["update ID [--title T] [--project P] [--summary S] [--tag X]... [--shared|--private] [--archive|--reopen]"],
    about: "Change metadata or archive a session. Appends a registry event; nothing is overwritten or deleted.",
    examples: ["codeloops update ses_... --shared", "codeloops update ses_... --archive"],
  },
  query: {
    usage: ["query FILTER [--scope sessions|entries|registry] [--session ID]... [--slurp]"],
    about: "Run a jq filter over the records you can see.",
    examples: [
      "codeloops query 'select(.agents | index(\"codex\")) | .title'",
      "codeloops query --scope entries --session ses_... 'select(.role == \"user\") | .content'",
    ],
  },
  init: {
    usage: ["init [--tenant T] [--user U] [--url URL] [--data DIR] [--agent A] [--password P]"],
    about: "On the server machine: create a tenant and an admin in the local data dir and save the connection.",
    examples: ["codeloops init --tenant mat-silva --user mat && codeloops serve"],
  },
  serve: {
    usage: ["serve [--host H] [--port P] [--data DIR] [--signup invite|open] [--debug]"],
    about:
      "Run the server. invite (default): private, users join by invite. open: anyone can create a tenant. " +
      "Docs at /docs and /docs.md.",
    examples: ["codeloops serve", "codeloops serve --host 0.0.0.0 --port 4777 --data /srv/codeloops"],
  },
  users: {
    usage: ["users [list]", "users add USER [--admin] [--agent A]"],
    about: "Tenant admins: list users or add one and get their API key.",
    examples: ["codeloops users add kim --agent cursor"],
  },
  admin: {
    usage: [
      "admin tenants | admin tenant add T | admin user add T U [--admin] [--agent A]",
      "admin invite T [--admin] [--for USER] | admin key issue T U [--agent A] | admin key revoke KEY_ID",
    ],
    about: "Operator commands on the local data dir (--data DIR). No server or API key needed.",
    examples: ["codeloops admin tenant add mat-silva", "codeloops admin invite mat-silva --for kim"],
  },
  doctor: {
    usage: ["doctor [--json]"],
    about:
      "Check config, server, and API key. Every check says ok when the agent is connected. Prints a trace id " +
      "to grep for in both logs.",
    examples: ["codeloops doctor", "codeloops doctor --json | jq '.checks'"],
  },
}

export const COMMAND_NAMES: ReadonlyArray<string> = Object.keys(COMMANDS)

/** Wrap prose at width columns on spaces. */
const wrap = (text: string, width = 96): string[] => {
  const lines: string[] = []
  let line = ""
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + word.length + 1 > width) {
      lines.push(line)
      line = word
    } else {
      line = line === "" ? word : `${line} ${word}`
    }
  }
  return line === "" ? lines : [...lines, line]
}

/** Help for one command, or undefined for an unknown command. */
export const commandHelp = (name: string): string | undefined => {
  const help = COMMANDS[name]
  if (help === undefined) {
    return undefined
  }
  const lines = [
    ...help.usage.map((usage, i) => `${i === 0 ? "usage: " : "       "}codeloops ${usage}`),
    "",
    ...wrap(help.about),
  ]
  if (help.flags !== undefined) {
    const width = Math.max(...help.flags.map(([flag]) => flag.length))
    lines.push("", "Flags:", ...help.flags.map(([flag, text]) => `  ${flag.padEnd(width)}  ${text}`))
  }
  lines.push("", "Examples:", ...help.examples.map((example) => `  ${example}`), "", EXIT_CODES, "")
  return lines.join("\n")
}
