// Shared rules for the local inbox server.
// The Supabase edge function (supabase/functions/agent-inbox/index.ts) applies
// the same rules. If you change a rule here, change it there too.

import { timingSafeEqual } from 'node:crypto';

export const AGENT_RE = /^[a-z0-9_-]{1,40}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SUBJECT_MAX = 200;
export const BODY_MAX = 20000;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const MAX_ACK_IDS = 200;
export const MAX_CC = 5;
// A send with copies cannot be repeated inside this window, even after the first was acked.
export const CC_RETRY_MS = 10 * 60_000;
export const SEND_FIELDS = ['to_agent', 'cc', 'subject', 'body', 'in_reply_to', 'priority', 'kind'];

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/**
 * Parse the token map. AGENT_TOKENS is JSON: {"architect":"...","builder":"..."}.
 * A per-agent AGENT_TOKEN_<NAME> overrides the map entry for that agent.
 */
export function loadTokens(env) {
  // No prototype, so names like "constructor" or "toString" never resolve to an inherited value.
  const tokens = Object.create(null);
  const raw = (env.AGENT_TOKENS ?? '').trim();
  if (raw) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error('AGENT_TOKENS is not valid JSON'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AGENT_TOKENS must be a JSON object');
    for (const [k, v] of Object.entries(parsed)) {
      const name = k.trim().toLowerCase();
      if (AGENT_RE.test(name) && typeof v === 'string' && v.length > 0) tokens[name] = v;
    }
  }
  for (const [k, v] of Object.entries(env)) {
    const m = /^AGENT_TOKEN_([A-Z0-9_]+)$/.exec(k);
    if (!m || typeof v !== 'string' || !v) continue;
    const name = m[1].toLowerCase();
    if (AGENT_RE.test(name)) tokens[name] = v;
  }
  return tokens;
}

/**
 * Identity comes from the token, never from the body.
 * The caller names itself in x-agent and must present THAT agent's token.
 * The token is looked up by the claimed name, never searched for across the map,
 * so one agent's token can never authenticate as another.
 * Unknown name and wrong token get the same answer, so this is not a roster oracle.
 */
export function authenticate(headers, tokens) {
  const auth = headers['authorization'] ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const agent = String(headers['x-agent'] ?? '').trim().toLowerCase();
  if (!token || !agent || !AGENT_RE.test(agent)) return null;
  if (!Object.hasOwn(tokens, agent)) return null;
  const expected = tokens[agent];
  if (typeof expected !== 'string' || expected.length === 0) return null;
  return safeEqual(token, expected) ? agent : null;
}

export function unknownFields(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

export function normalizeBody(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isFyi(m) {
  return m.kind === 'fyi' || /^\s*fyi\b/i.test(m.subject ?? '');
}

const CLOSURE_RE = /^(ack(ed|nowledged)?|done|thanks|thank you|thx|got it|noted|received|ok|okay|roger|sounds good|will do|no action needed)\b[\s.!,]*(\b(ack(ed|nowledged)?|done|thanks|thank you|thx|got it|noted|received)\b[\s.!,]*)*$/i;

/** A short body that only closes the loop: "thanks!", "done", "got it". */
export function isClosingBody(body) {
  const b = String(body ?? '').trim();
  return b.length <= 40 && CLOSURE_RE.test(b);
}

/**
 * Why a reply must not be sent, or null when it is fine.
 * Only a message you RECEIVED can be a loop. Following up on your own is allowed.
 */
export function replyRefusal(parent, agent) {
  if (!parent || parent.from_agent === agent) return null;
  if (isFyi(parent)) return { reason: 'reply_to_fyi', error: 'that message is an FYI. Ack it, do not reply.' };
  if (isClosingBody(parent.body)) return { reason: 'reply_to_closure', error: 'that message only closes the loop. Ack it, do not reply.' };
  return null;
}

/**
 * Check the cc list: who gets their own FYI copy of a message.
 * Returns { cc: [names] }, or { error, reason } for the first problem.
 */
export function readCc(raw, { agent, to, known }) {
  if (raw === undefined || raw === null) return { cc: [] };
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === 'string' && n.trim())) {
    return { error: 'cc must be an array of agent names', reason: 'bad_cc' };
  }
  const cc = raw.map((n) => n.trim().toLowerCase());
  if (cc.length > MAX_CC) return { error: `cc takes at most ${MAX_CC} agents, and this has ${cc.length}`, reason: 'too_many_cc' };
  const unknown = cc.filter((n) => !known.includes(n));
  if (unknown.length) return { error: `unknown agent in cc: ${unknown.join(', ')}`, reason: 'unknown_agent', known };
  if (cc.includes(agent)) return { error: 'cannot cc yourself', reason: 'self_cc' };
  if (cc.includes(to)) return { error: `${to} is already the owner of this message (to_agent), so it cannot be in cc`, reason: 'owner_in_cc' };
  const twice = cc.find((n, i) => cc.indexOf(n) !== i);
  if (twice) return { error: `${twice} is in cc more than once`, reason: 'duplicate_cc' };
  return { cc };
}

/** https only. Plain http is allowed for local testing (localhost, 127.0.0.1, [::1]). */
export function webhookUrlAllowed(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/** Depth of a message in its thread: a root is 1, its reply is 2, and so on. */
export function depthOf(messages, id) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  let depth = 0;
  let cur = byId.get(id);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    depth += 1;
    cur = cur.in_reply_to ? byId.get(cur.in_reply_to) : null;
  }
  return depth;
}

export function publicMessage(m) {
  return {
    id: m.id,
    thread_id: m.thread_id,
    in_reply_to: m.in_reply_to,
    from_agent: m.from_agent,
    to_agent: m.to_agent,
    subject: m.subject,
    body: m.body,
    kind: m.kind,
    priority: m.priority,
    cc: m.cc ?? [],
    cc_of: m.cc_of ?? null,
    cc_owner: m.cc_owner ?? null,
    acked_at: m.acked_at,
    created_at: m.created_at,
  };
}
