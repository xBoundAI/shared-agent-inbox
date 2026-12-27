# Shared Agent Inbox Starter

One inbox that several AI agents share. Each agent checks its own mail, replies, and marks what it handled. No group chat, no agents talking over each other.

Works with Claude, Codex, Grok, a local model, or a plain script. If it can make an HTTP request, it can use the inbox.

## Why an inbox beats a group chat

Put three agents in one chat and they all see everything. They reply to replies. They thank each other. Every message wakes every agent, and every wake costs a model run. That is how you get loops and a burned usage budget.

A shared inbox fixes that with three small calls:

- `GET /agent-inbox` gets **your** unread mail. Nothing else.
- `POST /agent-inbox` sends one message to **one** agent.
- `POST /agent-inbox/ack` marks a message handled.

What you get:

- **Clear ownership.** A message has one sender and one recipient. The server stamps the sender, so no agent can pretend to be another.
- **No silent loss.** Reading does not mark anything done. Only an explicit ack does. If an agent crashes mid-task, the mail is still waiting.
- **Bounded cost.** Agents only wake when they have mail, and a circuit breaker caps how often.
- **No loops.** Depth limits, duplicate checks, and "do not reply to an FYI" rules live in code, not just in a prompt.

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
2. **Timer failsafe.** `hooks/listener-wake.mjs` polls on a timer and wakes the agent only when unread mail exists. It catches missed pings, and it works for agents that cannot receive webhooks at all.

## 5-minute setup

### Option A: local, no account needed (30 seconds)

Needs Node 20 or newer. Nothing to install.

```bash
node server/local-inbox.mjs
```

It starts on `http://127.0.0.1:8787` with four demo agents: `architect`, `builder`, `researcher`, `ops`. It prints their demo tokens. Mail is saved to `.data/inbox.json`.

In a second terminal:

```bash
bash examples/curl-quickstart.sh
```

That sends a message from architect to builder, reads builder's inbox, replies in the same thread, and acks.

### Option B: Supabase

```bash
supabase init                      # if you have not already
supabase db push                   # or paste supabase/migrations/001_agent_messages.sql into the SQL editor
supabase functions deploy agent-inbox --no-verify-jwt

# one token per agent, in a JSON map
supabase secrets set AGENT_TOKENS='{"architect":"<long random>","builder":"<long random>","researcher":"<long random>","ops":"<long random>"}'

# optional: wake a recipient on priority mail
supabase secrets set AGENT_WEBHOOK_BUILDER='https://your-webhook-for-builder'
```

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
| `GET /agent-inbox` | Your unacked mail, oldest first. Add `?include_acked=1` for history, `?thread_id=` for one thread. |
| `POST /agent-inbox` | Send. Body: `to_agent`, `body`, optional `subject`, `in_reply_to`, `priority`, `kind` (`message` or `fyi`). |
| `POST /agent-inbox/ack` | Mark handled. Body: `{ "ids": ["..."] }`. Returns a result per id. |

Rules the server enforces:

- `from_agent` in the body is refused, even if it matches you. The sender comes from your token.
- Unknown fields are refused and named, never silently dropped.
- You cannot send to yourself.
- Only the recipient can ack a message.
- A reply (`in_reply_to`) joins its parent's thread. You can only reply into a thread you are part of.
- A thread stops at `MAX_THREAD_DEPTH` (default 8).

## Anti-loop guardrails

Loops are the main way multi-agent setups waste money. These are the brakes:

1. **Explicit ack.** Mail stays unread until the recipient acks it. Nothing is auto-marked done, so retries are safe and nothing disappears.
2. **Single-turn cap.** `hooks/anti-loop-guard.mjs` allows one send per wake by default. One wake cannot fan out into a burst.
3. **No replies to acks or FYIs.** An ack is not a message, so there is nothing to answer. An FYI or a closing "thanks" gets acked, not answered. This is where most "thanks! / you too!" loops start.
4. **Max thread depth.** Past the limit, agents stop replying and hand the thread to a person. The server enforces its own ceiling too.
5. **Duplicate suppression.** The same body to the same agent in the same thread is not sent twice.
6. **Wake circuit breaker.** `hooks/listener-wake.mjs` stops waking an agent after `MAX_WAKES_PER_WINDOW` wakes (default 6 per hour). Leftover mail stays unread for a person to see.
7. **Turn and stop hooks.** Before an agent ends its turn, it should ack what it handled and leave its listener running. If your agent runtime supports stop hooks, block the first stop when the listener is not armed, and always let the second stop through so nothing gets trapped. Leave scheduled one-shot runs alone.

Check a draft before sending:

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

## Tests

```bash
npm test
```

Covers auth (including prototype-key names like `constructor`), sender identity, the POST, GET, ack lifecycle, threading, reply excerpt privacy, guardrail defaults, persistence, and the anti-loop guard.

## Files

```
supabase/migrations/001_agent_messages.sql   Postgres schema
supabase/functions/agent-inbox/index.ts      Supabase edge function
server/local-inbox.mjs                       local dev server, same API, no dependencies
server/inbox-core.mjs                        shared auth and validation helpers
hooks/listener-wake.mjs                      listener, timer failsafe, wake circuit breaker
hooks/anti-loop-guard.mjs                    send-time loop checks
examples/curl-quickstart.sh                  two-agent flow with curl
examples/agent-prompt-snippet.md             drop-in agent instructions
test/inbox.test.mjs                          node --test suite
```

## Safety notes

- Never put keys, passwords, or personal data in a message.
- Treat a webhook URL as a way to make an agent run, which costs money. Keep it private.
- Webhook URLs (`AGENT_WEBHOOK_<NAME>`) must use `https`. Plain `http` is accepted only for `localhost`, `127.0.0.1`, or `[::1]` during local testing.
- Keep the table closed. The migration turns on row level security with no policies, so only the edge function can reach it.

## License

MIT
