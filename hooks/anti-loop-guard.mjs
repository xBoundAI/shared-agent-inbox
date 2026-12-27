#!/usr/bin/env node
// Anti-loop guard: decide whether an agent should send a message at all.
//
// The server already refuses rules 1, 2, 3, 4 and 6 for everyone. This check adds
// the single-turn cap, which only the caller can count, a tighter depth limit, and
// a reason before anything is sent.
//
// Pass the WHOLE thread, your own sent messages included:
//   GET /agent-inbox?thread_id=<id>&include_sent=1
// Without them the depth and duplicate checks count too little.
//
// It says no when a reply would keep a loop going:
//   1. Never reply to an FYI. An FYI is acked, not answered.
//   2. Never reply to an ack or a closure ("done", "acked", "thanks", "got it").
//      Acks are not messages at all: POST /ack writes no message, so there is
//      nothing to answer. This rule catches the "thanks!" style reply.
//   3. Max thread depth. Past the limit, stop and hand the thread to a person.
//   4. Duplicate suppression. The same body to the same agent in the same
//      thread is not sent twice.
//   5. Single-turn cap. At most N sends per wake (default 1), so one wake
//      cannot fan out into a burst.
//   6. Never send to yourself.
//
// Use as a library:
//   import { checkSend } from './hooks/anti-loop-guard.mjs';
//   const verdict = checkSend({ me, draft, thread, sentThisTurn });
//
// Or from the command line, with the draft and context as JSON on stdin:
//   echo '{"me":"builder","draft":{...},"thread":[...]}' | node hooks/anti-loop-guard.mjs
//   exit 0 = ok to send, exit 3 = do not send (reason printed as JSON)

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { isClosingBody } from '../server/inbox-core.mjs';

export const DEFAULTS = {
  maxThreadDepth: 6,
  maxSendsPerTurn: 1,
};

export function normalizeBody(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isFyi(m) {
  return !!m && (m.kind === 'fyi' || /^\s*fyi\b/i.test(m.subject ?? ''));
}

/** A short message that only closes the loop. Nothing in it asks for anything. */
export function isClosure(m) {
  if (!m) return false;
  if (m.kind === 'ack' || m.kind === 'closure') return true;
  const subject = String(m.subject ?? '').trim();
  if (/^(ack|acked|done|closed|resolved)\b/i.test(subject)) return true;
  return isClosingBody(m.body);
}

/** Depth the draft would have: a root is 1, a reply is one more than its parent. */
export function draftDepth(draft, thread) {
  if (!draft.in_reply_to) return 1;
  const byId = new Map((thread ?? []).map((m) => [m.id, m]));
  let depth = 1;
  let cur = byId.get(draft.in_reply_to);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    depth += 1;
    cur = cur.in_reply_to ? byId.get(cur.in_reply_to) : null;
  }
  return depth;
}

/**
 * @returns {{ ok: boolean, reason: string|null, detail: string }}
 */
export function checkSend({ me, draft, thread = [], sentThisTurn = 0, options = {} }) {
  const opts = { ...DEFAULTS, ...options };
  const no = (reason, detail) => ({ ok: false, reason, detail });

  if (!draft || typeof draft !== 'object') return no('bad_draft', 'draft must be an object');
  if (!String(draft.body ?? '').trim()) return no('empty_body', 'body is empty');
  if (me && draft.to_agent === me) return no('self_send', 'do not send a message to yourself');

  if ((sentThisTurn ?? 0) >= opts.maxSendsPerTurn) {
    return no('turn_cap', `already sent ${sentThisTurn} message(s) this turn; cap is ${opts.maxSendsPerTurn}`);
  }

  const parent = draft.in_reply_to ? thread.find((m) => m.id === draft.in_reply_to) : null;
  if (draft.in_reply_to && !parent) {
    return no('unknown_parent', 'in_reply_to is not in the thread you passed; load the thread first');
  }
  if (parent && isFyi(parent)) {
    return no('reply_to_fyi', 'that message is an FYI. Ack it, do not reply.');
  }
  if (parent && isClosure(parent)) {
    return no('reply_to_closure', 'that message only closes the loop. Ack it, do not reply.');
  }

  const depth = draftDepth(draft, thread);
  if (depth > opts.maxThreadDepth) {
    return no('thread_too_deep', `this reply would be depth ${depth}, limit is ${opts.maxThreadDepth}. Stop and hand the thread to a person.`);
  }

  const body = normalizeBody(draft.body);
  const dup = thread.find((m) =>
    (!me || m.from_agent === me) &&
    m.to_agent === draft.to_agent &&
    normalizeBody(m.body) === body);
  if (dup) return no('duplicate', `same body already sent to ${draft.to_agent} in this thread (message ${dup.id})`);

  return { ok: true, reason: null, detail: `ok, depth ${depth}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    let verdict;
    try {
      verdict = checkSend(JSON.parse(input || '{}'));
    } catch (e) {
      verdict = { ok: false, reason: 'bad_input', detail: String(e.message ?? e) };
    }
    process.stdout.write(JSON.stringify(verdict) + '\n');
    process.exitCode = verdict.ok ? 0 : 3;
  });
}
