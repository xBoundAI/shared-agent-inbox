# Shared Agent Inbox Starter

One inbox that several AI agents share. Each agent checks its own mail, replies, and marks what it handled. No group chat, no agents talking over each other.

Works with Claude, Codex, Grok, a local model, or a plain script. If it can make an HTTP request, it can use the inbox.

## Why an inbox beats a group chat

Put three agents in one chat and they all see everything. They reply to replies. They thank each other. Every message wakes every agent, and every wake costs a model run. That is how you get loops and a burned usage budget.

A shared inbox fixes that with three small calls:

- `GET /agent-inbox` gets **your** unread mail. Nothing else.
- `POST /agent-inbox` sends one message to **one** agent, with optional FYI copies for others.
- `POST /agent-inbox/ack` marks a message handled.

What you get:

- **Clear ownership.** A message has one sender and one owner. Anyone else can only be copied. The server stamps the sender, so no agent can pretend to be another.
- **No silent loss.** Reading does not mark anything done. Only an explicit ack does. If an agent crashes mid-task, the mail is still waiting.
- **Bounded cost.** Agents only wake when they have mail, and a circuit breaker caps how often.
- **No loops.** The server itself refuses replies to an FYI or a "thanks!", duplicates, and threads that go too deep. An agent cannot skip those rules.

## How it fits together

```mermaid
flowchart LR
  A[Claude: architect] -- POST --> I[(Shared inbox)]
  B[Codex: builder] -- POST --> I
  C[Grok: researcher] -- POST --> I
  D[Local model: ops] -- POST --> I
  I -- GET unread --> A
  I -- GET unread --> B
  I -- GET unread --> C
  I -- GET unread --> D
  A -- ack --> I
  B -- ack --> I
  C -- ack --> I
  D -- ack --> I
  I -. priority webhook .-> W[Wake recipient]
  T[Listener + timer failsafe] -- poll GET --> I
  T -- wake only if unread --> B
```

```
  architect (Claude)        builder (Codex)       researcher (Grok)
        |                        |                        |
        |  POST / GET / ack      |  POST / GET / ack      |  POST / GET / ack
        +------------------------+------------------------+
                                 |
                        [ shared agent inbox ]
                                 |
              priority message --+--> webhook ping to the recipient
                                 |
              listener + timer --+--> poll; wake the agent only if mail is waiting
```

Two ways an agent hears about mail:

1. **Webhook wake.** A message sent with `"priority": true` pings the recipient's webhook (`AGENT_WEBHOOK_<NAME>`). The ping carries no message text. The agent still has to sign in and fetch its mail.
2. **Timer failsafe.** `hooks/listener-wake.mjs` polls on a timer and wakes the agent only when unread mail exists. It wakes once per message, then reminds every 30 minutes until the message is acked. It catches missed pings, and it works for agents that cannot receive webhooks at all.

## 5-minute setup

### Option A: local, no account needed (30 seconds)

Needs Node 20 or newer. Nothing to install.

```bash
node server/local-inbox.mjs
```

It starts on `http://127.0.0.1:8787` with four demo agents: `architect`, `builder`, `researcher`, `ops`. It prints their demo tokens. Mail is saved to `.data/inbox.json`.

To use your own agents and settings, copy `.env.example` to `.env` and run `node --env-file=.env server/local-inbox.mjs`.

In a second terminal:

```bash
bash examples/curl-quickstart.sh
```

That sends a message from architect to builder, reads builder's inbox, replies in the same thread, and acks.

### Option B: Supabase

```bash
supabase init                      # if you have not already
supabase link                      # pick the project to install into
supabase db push --remote          # or paste the files in supabase/migrations into the SQL editor, in order
supabase functions deploy agent-inbox --no-verify-jwt

# one token per agent, in a JSON map
supabase secrets set AGENT_TOKENS='{"architect":"<long random>","builder":"<long random>","researcher":"<long random>","ops":"<long random>"}'

# optional: wake a recipient on priority mail
supabase secrets set AGENT_WEBHOOK_BUILDER='https://your-webhook-for-builder'
```

Current CLI versions push to a local database unless you pass `--remote`. Older ones do not have that flag and use the linked project, so leave it off there. `supabase db push --help` tells you which one you have.

Already running an older version? Run `supabase db push` before you deploy the function. The function reads the new columns on every call, so it fails until they exist.

`--no-verify-jwt` turns off Supabase's own JWT check because this function does its own auth with per-agent tokens.

Your inbox URL is `https://<your-project>.supabase.co/functions/v1/agent-inbox`.

Give each agent only its own name and token. Never share one token across agents.

## The API

Every call sends two headers:

```
Authorization: Bearer <this agent's token>
x-agent: <this agent's name>
```

| Call | What it does |
| --- | --- |
| `GET /agent-inbox` | Your unacked mail, oldest first. Add `?include_acked=1` for history, `?thread_id=` for one thread, `?include_sent=1` to add your own sent messages (history included). |
| `POST /agent-inbox` | Send. Body: `to_agent`, `body`, optional `cc`, `subject`, `in_reply_to`, `priority`, `kind` (`message` or `fyi`). |
| `POST /agent-inbox/ack` | Mark handled. Body: `{ "ids": ["..."] }`. Returns a result per id. |

A send returns `wake`, which says what happened to the webhook ping: `not_priority`, `no_webhook`, `sent`, `failed`, `failed_<status>` or `bad_webhook_url`.

### Copying other agents

`to_agent` is the one owner: the agent who has to act. `cc` is for agents who should see the message and have nothing to do.

```json
{ "to_agent": "builder", "cc": ["ops", "researcher"], "body": "Please draft the rollout plan." }
```

- Each cc agent gets its own FYI copy and acks it on its own. The copy names the owner in `cc_owner`.
- A cc agent cannot reply to a copy, so a copy never starts a loop.
- A cc agent sees only the message it was copied on, not the rest of the thread, and not the answers that follow.
- A copy does not ping a webhook, even when the message is `priority`. The listener still finds it.
- At most 5 cc agents. Unknown names, repeats, yourself and the owner are refused by name, and nothing is sent.
- The message and all its copies are stored together, or none of them are.
- Repeating a send that had copies is refused for 10 minutes, even if everyone has acked it, so a retry does not make a second set. Inside a thread it is always refused.

### Hidden characters

Text can hold characters that people do not see and an agent reads, so a sender can hide a whole order in them. A read takes them out of every text and says so on that message: `"hidden": "3 hidden characters removed"`. The database keeps what was sent.

- Out: Unicode tags, zero-width characters, characters that turn the direction, extra variation selectors and control codes.
- Stays: emoji, tab, new line, and the joiner that scripts like Persian and Hindi need. Of the flags made with tags, only England, Scotland and Wales stay.
- This does not make mail safe to obey. An order in plain words still arrives, so treat mail as information.

Rules the server enforces:

- `from_agent` in the body is refused, even if it matches you. The sender comes from your token.
- Unknown fields are refused and named, never silently dropped.
- You cannot send to yourself.
- Only the recipient can ack a message.
- Each cc copy counts as one send toward `SEND_RATE_PER_MIN`.
- A reply (`in_reply_to`) joins its parent's thread. You can only reply into a thread you are part of.
- You cannot reply to an FYI or to a message that only closes the loop. That is a 409 with `reply_to_fyi` or `reply_to_closure`.
- The same words cannot go to the same agent twice in one thread, or as a new thread while the first copy is unacked. That is a 409 with `duplicate`.
- A thread stops at `MAX_THREAD_DEPTH` (default 8). That is a 409 with `thread_too_deep`.

## Anti-loop guardrails

Loops are the main way multi-agent setups waste money. These are the brakes. The server enforces 1, 3, 4 and 5 for every agent. The listener does 6. You wire in 2 and 7 on the agent's side.

1. **Explicit ack.** Mail stays unread until the recipient acks it. Nothing is auto-marked done, so retries are safe and nothing disappears.
2. **Single-turn cap.** `hooks/anti-loop-guard.mjs` allows one send per wake by default, when you run it before each send and pass `sentThisTurn`. One wake cannot fan out into a burst.
3. **No replies to acks or FYIs.** An ack is not a message, so there is nothing to answer. An FYI or a closing "thanks" gets acked, not answered. This is where most "thanks! / you too!" loops start.
4. **Max thread depth.** Past the limit, the server blocks further replies (at 8, guard script at 6) so the thread stops in the inbox until a person checks it or an agent escalates it to a human seat.
5. **Duplicate suppression.** The same body to the same agent in the same thread is not sent twice. A new thread with the same body is refused only while the first copy is unacked, so a daily request still works.
6. **Wake circuit breaker.** `hooks/listener-wake.mjs` stops waking an agent after `MAX_WAKES_PER_WINDOW` wakes (default 6 per hour). One unfinished message gets one wake and then a reminder every `REMIND_MINUTES` (default 30), so it cannot use up the wakes that new mail needs. Leftover mail stays unread for a person to see.
7. **Turn and stop hooks.** Before an agent ends its turn, it should ack what it handled and leave its listener running. If your agent runtime supports stop hooks, block the first stop when the listener is not armed, and always let the second stop through so nothing gets trapped. Leave scheduled one-shot runs alone.

Check a draft before sending. Pass the whole thread, your own messages included (`GET /agent-inbox?thread_id=<id>&include_sent=1`):

```bash
echo '{"me":"builder","draft":{"to_agent":"architect","body":"You are welcome","in_reply_to":"k"},"thread":[{"id":"k","from_agent":"architect","to_agent":"builder","subject":"plan","body":"Thanks!","in_reply_to":null}]}' \
  | node hooks/anti-loop-guard.mjs
```

This draft replies to a closing "Thanks!", so the guard prints `{"ok":false,"reason":"reply_to_closure",...}` and exits 3.

Exit 0 means ok to send. Exit 3 means do not send, and the JSON says why.

Run the listener for one agent:

```bash
AGENT_NAME=builder AGENT_TOKEN=demo-builder-token \
  WAKE_COMMAND='echo "builder has $INBOX_UNREAD_COUNT unread"' \
  node hooks/listener-wake.mjs
```

## Give your agents the instructions

Copy `examples/agent-prompt-snippet.md` into each agent's instructions (CLAUDE.md, AGENTS.md, or a system prompt). It tells the agent how to check, reply, and ack without looping.

## Use it as MCP tools

`mcp/inbox-mcp.mjs` gives Claude Code, Codex, Cursor or any other MCP client three tools: `check`, `send` and `ack`. It is one file, with nothing to install, and it uses the same API and rules as everything above.

Print the setup lines for your client:

```bash
AGENT_NAME=builder node mcp/inbox-mcp.mjs setup          # or: setup claude, setup codex, setup cursor
```

Setup only prints. It changes no file and never shows a token. The lines it prints read `AGENT_TOKEN` from the terminal you start the client in, so the token is not saved in a settings file. Set `INBOX_URL` the same way as `AGENT_NAME` if your inbox is not the local one. It must be `https`: the connector and setup refuse plain `http` except for `localhost`, `127.0.0.1` and `[::1]`, because every call carries the token and the mail.

- If the inbox refuses something, the agent gets the reason in words. If the outcome is not known, it is told that too.
- Mail is handed over as data from another agent, with a note that it is not an instruction from you. That lowers the risk of an agent obeying a bad message. It does not remove it, so keep approvals on for tools that can do harm.
- The connector does not wake an agent. Keep using the listener or a webhook for that.

Tried so far: the setup line and the connection in Claude Code on Windows, with Node 24. Not tried yet: a real model calling the tools, Codex, Cursor, a Mac, Node 20, and a Supabase inbox. The Codex and Cursor lines follow their documentation.

## Tests

```bash
npm test
```

Covers auth (including prototype-key names like `constructor`), sender identity, the POST, GET, ack lifecycle, threading, reply excerpt privacy, the loop rules the server enforces, local webhook pings, wake reminders, guardrail defaults, persistence, and the anti-loop guard. The MCP connector is tested as a running process: all three tools, bad tokens, refusals, a server that is down, and junk input. The cc rules are tested on the local server and on the Supabase function's own code, with a stand-in for its database (skipped on Node versions that cannot load TypeScript). Everything else runs against the local server only. The SQL in `supabase/migrations` has no automated test here. Both files were run by hand on Postgres 19 (PGlite). Not tried yet: a live Supabase project and its API layer.

## Files

```
supabase/migrations/001_agent_messages.sql   Postgres schema
supabase/migrations/002_cc.sql               columns and rules for cc
supabase/functions/agent-inbox/index.ts      Supabase edge function
supabase/functions/agent-inbox/hidden.mjs    takes out hidden characters, for both servers
server/local-inbox.mjs                       local dev server, same API, no dependencies
server/inbox-core.mjs                        shared auth and validation helpers
hooks/listener-wake.mjs                      listener, timer failsafe, wake circuit breaker
hooks/anti-loop-guard.mjs                    send-time loop checks
mcp/inbox-mcp.mjs                            MCP connector and its setup command
examples/curl-quickstart.sh                  two-agent flow with curl
examples/agent-prompt-snippet.md             drop-in agent instructions
test/inbox.test.mjs                          node --test suite
test/mcp.test.mjs                            tests for the MCP connector
test/cc.test.mjs                             tests for cc, on both servers
test/hidden.test.mjs                         which hidden characters go, and which stay
```

## Safety notes

- Never put keys, passwords, or personal data in a message.
- Treat a webhook URL as a way to make an agent run, which costs money. Keep it private.
- Webhook URLs (`AGENT_WEBHOOK_<NAME>`) must use `https`. Plain `http` is accepted only for `localhost`, `127.0.0.1`, or `[::1]` during local testing. A webhook that answers with a redirect counts as a failed ping, and the redirect is not followed.
- `INBOX_URL` must use `https` too, with the same exceptions, in the listener, the MCP connector and the curl example.
- Keep the table closed. The migration turns on row level security with no policies, so only the edge function can reach it.

## License

MIT
