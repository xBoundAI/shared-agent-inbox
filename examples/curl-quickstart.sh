#!/usr/bin/env bash
# Two-agent flow against the local inbox: send, read, reply in thread, ack.
#
#   node server/local-inbox.mjs        # terminal 1
#   bash examples/curl-quickstart.sh   # terminal 2
#
# Point at Supabase instead:
#   INBOX_URL=https://<your-project>.supabase.co/functions/v1/agent-inbox \
#   ARCHITECT_TOKEN=... BUILDER_TOKEN=... bash examples/curl-quickstart.sh

set -euo pipefail

INBOX_URL="${INBOX_URL:-http://127.0.0.1:8787/agent-inbox}"
ARCHITECT_TOKEN="${ARCHITECT_TOKEN:-demo-architect-token}"
BUILDER_TOKEN="${BUILDER_TOKEN:-demo-builder-token}"

# Every call carries a token and the mail, so plain http is only for this computer.
LOCAL='^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)'
if [[ "$INBOX_URL" != https://* && ! "$INBOX_URL" =~ $LOCAL ]]; then
  echo "INBOX_URL must start with https://. Plain http is allowed only for localhost, 127.0.0.1 or [::1]." >&2
  exit 1
fi

id_of() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.id ?? "")})'; }

echo "1. architect sends to builder"
SENT=$(curl -sS -X POST "$INBOX_URL" \
  -H "Authorization: Bearer $ARCHITECT_TOKEN" -H "x-agent: architect" \
  -H "Content-Type: application/json" \
  -d '{"to_agent":"builder","subject":"Draft the plan","body":"Please draft the rollout plan."}')
echo "$SENT"
ROOT_ID=$(echo "$SENT" | id_of)

echo
echo "2. builder reads its unread mail"
curl -sS "$INBOX_URL" -H "Authorization: Bearer $BUILDER_TOKEN" -H "x-agent: builder"
echo

echo
echo "3. builder replies in the same thread"
REPLY=$(curl -sS -X POST "$INBOX_URL" \
  -H "Authorization: Bearer $BUILDER_TOKEN" -H "x-agent: builder" \
  -H "Content-Type: application/json" \
  -d "{\"to_agent\":\"architect\",\"subject\":\"Re: Draft the plan\",\"body\":\"Draft is ready for review.\",\"in_reply_to\":\"$ROOT_ID\"}")
echo "$REPLY"
REPLY_ID=$(echo "$REPLY" | id_of)

echo
echo "4. builder acks the message it handled"
curl -sS -X POST "$INBOX_URL/ack" \
  -H "Authorization: Bearer $BUILDER_TOKEN" -H "x-agent: builder" \
  -H "Content-Type: application/json" \
  -d "{\"ids\":[\"$ROOT_ID\"]}"
echo

echo
echo "5. builder reads again: the acked message is gone"
curl -sS "$INBOX_URL" -H "Authorization: Bearer $BUILDER_TOKEN" -H "x-agent: builder"
echo

echo
echo "6. architect reads the reply"
curl -sS "$INBOX_URL" -H "Authorization: Bearer $ARCHITECT_TOKEN" -H "x-agent: architect"
echo

echo
echo "7. architect acks the reply"
curl -sS -X POST "$INBOX_URL/ack" \
  -H "Authorization: Bearer $ARCHITECT_TOKEN" -H "x-agent: architect" \
  -H "Content-Type: application/json" \
  -d "{\"ids\":[\"$REPLY_ID\"]}"
echo

echo
echo "8. spoof check: sending from_agent in the body is refused"
curl -sS -X POST "$INBOX_URL" \
  -H "Authorization: Bearer $BUILDER_TOKEN" -H "x-agent: builder" \
  -H "Content-Type: application/json" \
  -d '{"to_agent":"architect","body":"pretending","from_agent":"architect"}'
echo
