// agent-inbox: the keyed door onto public.agent_messages.
//
// Same API as server/local-inbox.mjs:
//   GET  /agent-inbox        unread (unacked) mail for the caller
//   POST /agent-inbox        send a message
//   POST /agent-inbox/ack    mark messages handled
//
// Why a door and not a table grant: the migration turns on row level security
// with no policies and revokes anon and authenticated. Agents only ever reach
// the table through this function, which holds the service role key.
//
// Secrets (set with `supabase secrets set`):
//   AGENT_TOKENS          JSON map of agent name to token, e.g. {"architect":"...","builder":"..."}
//   AGENT_TOKEN_<NAME>    optional token for one agent, overrides the map
//   AGENT_WEBHOOK_<NAME>  optional URL to ping when a priority message lands for <NAME>
//   MAX_THREAD_DEPTH      optional, default 8
//   SEND_RATE_PER_MIN     optional, default 30. Each cc copy counts as one
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by the platform.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';
import { visibleMessage } from './hidden.mjs';

const AGENT_RE = /^[a-z0-9_-]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_MAX = 200;
const BODY_MAX = 20000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_ACK_IDS = 200;
const MAX_CC = 5;
// A send with copies cannot be repeated inside this window, even after the first was acked.
const CC_RETRY_MS = 10 * 60_000;
const SEND_FIELDS = ['to_agent', 'cc', 'subject', 'body', 'in_reply_to', 'priority', 'kind'];
const MAX_REQUEST_BYTES = 64 * 1024;
const DEFAULT_MAX_THREAD_DEPTH = 8;
const DEFAULT_SEND_RATE_PER_MIN = 30;
const COLUMNS = 'id, thread_id, in_reply_to, from_agent, to_agent, subject, body, kind, priority, cc, cc_of, cc_owner, acked_at, created_at';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, x-agent',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

/** Constant-time compare, so a wrong token leaks no timing signal. */
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function loadTokens(): Record<string, string> {
  // No prototype, so names like "constructor" or "toString" never resolve to an inherited value.
  const tokens: Record<string, string> = Object.create(null);
  const raw = (Deno.env.get('AGENT_TOKENS') ?? '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const name = k.trim().toLowerCase();
          if (AGENT_RE.test(name) && typeof v === 'string' && v.length > 0) tokens[name] = v;
        }
      }
    } catch {
      // A malformed map must refuse, not throw. A 500 would read as an outage.
      console.error('agent-inbox: AGENT_TOKENS is not valid JSON');
    }
  }
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    const m = /^AGENT_TOKEN_([A-Z0-9_]+)$/.exec(k);
    if (!m || !v) continue;
    const name = m[1].toLowerCase();
    if (AGENT_RE.test(name)) tokens[name] = v;
  }
  return tokens;
}

/**
 * IDENTITY COMES FROM THE TOKEN, NEVER FROM THE BODY.
 * The caller names itself in x-agent and must present THAT agent's token.
 * The token is looked up by the claimed name, never searched across the map,
 * so one agent's token can never authenticate as another.
 * Unknown name and wrong token get the same 401, so this is not a roster oracle.
 */
function authenticate(req: Request, tokens: Record<string, string>): string | null {
  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const agent = (req.headers.get('x-agent') ?? '').trim().toLowerCase();
  if (!token || !agent || !AGENT_RE.test(agent)) return null;
  if (!Object.hasOwn(tokens, agent)) return null;
  const expected = tokens[agent];
  if (typeof expected !== 'string' || expected.length === 0) return null;
  return safeEqual(token, expected) ? agent : null;
}

/** Unknown keys are refused loudly and named, never silently dropped. */
function unknownFields(obj: Record<string, unknown>, allowed: string[]): string[] {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

// The loop rules below match server/inbox-core.mjs. Change both together.
const CLOSURE_RE = /^(ack(ed|nowledged)?|done|thanks|thank you|thx|got it|noted|received|ok|okay|roger|sounds good|will do|no action needed)\b[\s.!,]*(\b(ack(ed|nowledged)?|done|thanks|thank you|thx|got it|noted|received)\b[\s.!,]*)*$/i;

const normalizeBody = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Why a reply must not be sent, or null when it is fine.
 * Only a message you RECEIVED can be a loop. Following up on your own is allowed.
 */
function replyRefusal(parent: Row, agent: string): { reason: string; error: string } | null {
  if (parent.from_agent === agent) return null;
  if (parent.kind === 'fyi' || /^\s*fyi\b/i.test(parent.subject ?? '')) {
    return { reason: 'reply_to_fyi', error: 'that message is an FYI. Ack it, do not reply.' };
  }
  const b = parent.body.trim();
  if (b.length <= 40 && CLOSURE_RE.test(b)) {
    return { reason: 'reply_to_closure', error: 'that message only closes the loop. Ack it, do not reply.' };
  }
  return null;
}

/**
 * Check the cc list: who gets their own FYI copy of a message.
 * Matches readCc in server/inbox-core.mjs. Change both together.
 */
function readCc(raw: unknown, agent: string, to: string, known: string[]): { cc: string[] } | { error: string; reason: string; known?: string[] } {
  if (raw === undefined || raw === null) return { cc: [] };
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === 'string' && n.trim())) {
    return { error: 'cc must be an array of agent names', reason: 'bad_cc' };
  }
  const cc = raw.map((n: string) => n.trim().toLowerCase());
  if (cc.length > MAX_CC) return { error: `cc takes at most ${MAX_CC} agents, and this has ${cc.length}`, reason: 'too_many_cc' };
  const unknown = cc.filter((n) => !known.includes(n));
  if (unknown.length) return { error: `unknown agent in cc: ${unknown.join(', ')}`, reason: 'unknown_agent', known };
  if (cc.includes(agent)) return { error: 'cannot cc yourself', reason: 'self_cc' };
  if (cc.includes(to)) return { error: `${to} is already the owner of this message (to_agent), so it cannot be in cc`, reason: 'owner_in_cc' };
  const twice = cc.find((n, i) => cc.indexOf(n) !== i);
  if (twice) return { error: `${twice} is in cc more than once`, reason: 'duplicate_cc' };
  return { cc };
}

type Row = {
  id: string; thread_id: string; in_reply_to: string | null; from_agent: string; to_agent: string;
  subject: string | null; body: string; kind: string; priority: boolean; acked_at: string | null; created_at: string;
  cc: string[]; cc_of: string | null; cc_owner: string | null;
};

async function depthOf(db: any, start: Row): Promise<number> {
  let depth = 1;
  let cur: Row = start;
  const seen = new Set<string>([cur.id]);
  while (cur.in_reply_to && depth < 1000) {
    const { data } = await db.from('agent_messages').select(COLUMNS).eq('id', cur.in_reply_to).maybeSingle();
    if (!data || seen.has((data as Row).id)) break;
    cur = data as Row;
    seen.add(cur.id);
    depth += 1;
  }
  return depth;
}

/**
 * A webhook must be https. Plain http is allowed only for local testing
 * (localhost, 127.0.0.1, [::1]), so a ping never crosses a network in clear text.
 */
function webhookUrlAllowed(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/** Read a positive number from the environment, or the safe default when it is missing or invalid. */
function positiveEnv(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

class BodyTooLarge extends Error {}

/** Read the request body with a hard byte limit, so a huge body is refused before JSON.parse. */
async function readBodyLimited(req: Request, limit: number): Promise<string> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge();
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) { all.set(c, offset); offset += c.byteLength; }
  return new TextDecoder().decode(all);
}

/** Ping the recipient's webhook for a priority message. The ping carries no subject or body. */
async function wakeRecipient(to: string, messageId: string, threadId: string): Promise<string> {
  const url = Deno.env.get(`AGENT_WEBHOOK_${to.toUpperCase().replace(/-/g, '_')}`);
  if (!url) return 'no_webhook';
  if (!webhookUrlAllowed(url)) {
    console.error(`agent-inbox: AGENT_WEBHOOK for ${to} must be https (http only for localhost)`);
    return 'bad_webhook_url';
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: to, message_id: messageId, thread_id: threadId, priority: true, at: new Date().toISOString() }),
      // Only the address in the settings was checked, so a redirect is a failed ping.
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel().catch(() => {});
    return res.ok ? 'sent' : `failed_${res.status}`;
  } catch {
    return 'failed';
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  const tokens = loadTokens();
  const agent = authenticate(req, tokens);
  if (!agent) return json({ ok: false, error: 'unauthorized' }, 401);

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });

  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  // Only the inbox and its /ack subpath exist. Anything else is a 404, never treated as the inbox.
  const isAck = path === '/ack' || path.endsWith('/agent-inbox/ack');
  const isInbox = path === '' || path === '/' || path === '/agent-inbox' || path.endsWith('/agent-inbox');
  if (!isAck && !isInbox) return json({ ok: false, error: 'not found' }, 404);

  // ---------------------------------------------------------------- READ ----
  // Pure and retryable: a GET writes nothing, so a timeout and retry can never
  // mark work handled that nobody did. Handling is a separate POST /ack.
  if (req.method === 'GET') {
    if (isAck) return json({ ok: false, error: 'ack is POST' }, 405);
    const limitRaw = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), MAX_LIMIT) : DEFAULT_LIMIT;
    const since = url.searchParams.get('since');
    if (since && Number.isNaN(Date.parse(since))) return json({ ok: false, error: 'since must be an ISO timestamp' }, 400);
    // include_sent=1 adds your own sent messages, so you can see a whole thread. It implies history.
    const includeSent = url.searchParams.get('include_sent') === '1';
    const includeAcked = includeSent || url.searchParams.get('include_acked') === '1';
    const thread = url.searchParams.get('thread_id');
    if (thread && !UUID_RE.test(thread)) return json({ ok: false, error: 'thread_id must be a full id' }, 400);

    let q = db.from('agent_messages').select(COLUMNS)
      .order('created_at', { ascending: true })
      .limit(limit + 1);
    // agent matched AGENT_RE at sign-in, so it is safe inside this filter string.
    q = includeSent ? q.or(`to_agent.eq.${agent},from_agent.eq.${agent}`) : q.eq('to_agent', agent);
    if (!includeAcked) q = q.is('acked_at', null);
    if (since) q = q.gt('created_at', since);
    if (thread) q = q.eq('thread_id', thread);

    const { data, error } = await q;
    if (error) { console.error('agent-inbox read', error.message); return json({ ok: false, error: 'database error' }, 500); }
    const rows = (data ?? []) as Row[];
    const page = rows.slice(0, limit);

    // Show what a reply answers, so nobody has to guess which ask a short "done" belongs to.
    const parentIds = [...new Set(page.map((m) => m.in_reply_to).filter(Boolean))] as string[];
    const parents = new Map<string, Row>();
    if (parentIds.length) {
      const { data: ps } = await db.from('agent_messages').select(COLUMNS).in('id', parentIds);
      for (const p of (ps ?? []) as Row[]) {
        if (p.from_agent === agent || p.to_agent === agent) parents.set(p.id, p);
      }
    }
    const messages = page.map((m) => {
      if (!m.in_reply_to) return visibleMessage(m);
      const p = parents.get(m.in_reply_to);
      return visibleMessage({ ...m, answers: p ? { subject: p.subject, excerpt: p.body.slice(0, 200) } : null });
    });

    return json({
      ok: true, agent, count: messages.length, limit,
      more_possible: rows.length > limit,
      unread_only: !includeAcked,
      messages,
    });
  }

  if (req.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);

  let parsed: Record<string, unknown>;
  let rawBody: string;
  try {
    rawBody = await readBodyLimited(req, MAX_REQUEST_BYTES);
  } catch (e) {
    if (e instanceof BodyTooLarge) return json({ ok: false, error: `body is larger than ${MAX_REQUEST_BYTES} bytes` }, 413);
    return json({ ok: false, error: 'could not read body' }, 400);
  }
  try {
    const p = JSON.parse(rawBody);
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('not object');
    parsed = p as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'body must be a JSON object' }, 400);
  }

  // ----------------------------------------------------------------- ACK ----
  // Only the recipient can ack. Acking twice reports "already" instead of failing.
  if (isAck) {
    const extra = unknownFields(parsed, ['ids']);
    if (extra.length) return json({ ok: false, error: `unrecognised field(s): ${extra.join(', ')}`, allowed: ['ids'] }, 400);
    const ids = parsed.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ACK_IDS || !ids.every((i) => typeof i === 'string')) {
      return json({ ok: false, error: `ids must be an array of 1 to ${MAX_ACK_IDS} message ids` }, 400);
    }
    const acked: string[] = [], already: string[] = [], failed: { id: string; error: string }[] = [];
    for (const id of ids as string[]) {
      if (!UUID_RE.test(id)) { failed.push({ id, error: 'no such message. Ack only ids a read returned, in full.' }); continue; }
      const { data: m, error } = await db.from('agent_messages').select('id, to_agent, acked_at').eq('id', id).maybeSingle();
      if (error) { failed.push({ id, error: 'database error' }); continue; }
      if (!m) { failed.push({ id, error: 'no such message. Ack only ids a read returned, in full.' }); continue; }
      if (m.to_agent !== agent) { failed.push({ id, error: 'only the recipient can ack a message' }); continue; }
      if (m.acked_at) { already.push(id); continue; }
      const { data: upd, error: upErr } = await db.from('agent_messages')
        .update({ acked_at: new Date().toISOString(), acked_by: agent })
        .eq('id', id).eq('to_agent', agent).is('acked_at', null).select('id');
      if (upErr) { failed.push({ id, error: 'database error' }); continue; }
      if (upd && upd.length) acked.push(id); else already.push(id);
    }
    return json({ ok: failed.length === 0, agent, acked, already_acked: already, failed });
  }

  // ---------------------------------------------------------------- SEND ----
  // from_agent is refused even when it agrees with the token. Accepting a
  // matching one teaches callers the field is theirs to set.
  if ('from_agent' in parsed) {
    return json({ ok: false, error: 'from_agent is not accepted in the body: identity comes from your token and the x-agent header', reason: 'from_agent_in_body' }, 400);
  }
  const extra = unknownFields(parsed, SEND_FIELDS);
  if (extra.length) return json({ ok: false, error: `unrecognised field(s): ${extra.join(', ')}`, allowed: SEND_FIELDS }, 400);

  const to = typeof parsed.to_agent === 'string' ? parsed.to_agent.trim().toLowerCase() : '';
  if (!to) return json({ ok: false, error: 'to_agent is required' }, 400);
  if (!Object.hasOwn(tokens, to) || typeof tokens[to] !== 'string' || tokens[to].length === 0) return json({ ok: false, error: `unknown to_agent: ${to}`, reason: 'unknown_agent', known: Object.keys(tokens) }, 400);
  if (to === agent) return json({ ok: false, error: 'cannot send a message to yourself', reason: 'self_send' }, 400);

  const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
  if (!body) return json({ ok: false, error: 'body is required and must be a non-empty string' }, 400);
  if (body.length > BODY_MAX) return json({ ok: false, error: `body is longer than ${BODY_MAX} characters` }, 400);

  let subject: string | null = null;
  if (parsed.subject !== undefined && parsed.subject !== null) {
    if (typeof parsed.subject !== 'string') return json({ ok: false, error: 'subject must be a string' }, 400);
    subject = parsed.subject.trim() || null;
    if (subject && subject.length > SUBJECT_MAX) return json({ ok: false, error: `subject is longer than ${SUBJECT_MAX} characters` }, 400);
  }

  let priority = false;
  if (parsed.priority !== undefined) {
    if (typeof parsed.priority !== 'boolean') return json({ ok: false, error: 'priority must be true or false' }, 400);
    priority = parsed.priority;
  }

  let kind = 'message';
  if (parsed.kind !== undefined) {
    if (parsed.kind !== 'message' && parsed.kind !== 'fyi') return json({ ok: false, error: 'kind must be "message" or "fyi"' }, 400);
    kind = parsed.kind;
  }

  const ccList = readCc(parsed.cc, agent, to, Object.keys(tokens));
  if ('error' in ccList) return json({ ok: false, ...ccList }, 400);
  const { cc } = ccList;

  let parent: Row | null = null;
  if (parsed.in_reply_to !== undefined && parsed.in_reply_to !== null && parsed.in_reply_to !== '') {
    if (typeof parsed.in_reply_to !== 'string' || !UUID_RE.test(parsed.in_reply_to)) {
      return json({ ok: false, error: 'in_reply_to must be a full message id', reason: 'bad_request' }, 400);
    }
    const { data } = await db.from('agent_messages').select(COLUMNS).eq('id', parsed.in_reply_to).maybeSingle();
    if (!data) return json({ ok: false, error: 'in_reply_to does not name a message that exists', reason: 'unknown_in_reply_to' }, 400);
    parent = data as Row;
    if (parent.from_agent !== agent && parent.to_agent !== agent) {
      return json({ ok: false, error: 'you can only reply to a message you sent or received', reason: 'not_in_thread' }, 403);
    }
    const refusal = replyRefusal(parent, agent);
    if (refusal) return json({ ok: false, ...refusal }, 409);
    const maxDepth = positiveEnv('MAX_THREAD_DEPTH', DEFAULT_MAX_THREAD_DEPTH);
    const depth = await depthOf(db, parent);
    if (depth + 1 > maxDepth) {
      return json({ ok: false, error: `thread depth limit reached (${maxDepth}). Stop replying and hand this thread to a person.`, reason: 'thread_too_deep', depth }, 409);
    }
  }

  // Duplicate: the same words to the same agent, already in this thread, or as a
  // new thread while the first copy is still waiting to be handled.
  // A send that had copies is also refused for a while after its owner acked it, so
  // a retry never makes a second set. Copies do not count: being shown a message is
  // not being asked, so the same words may still be sent to that agent directly.
  const retryFrom = new Date(Date.now() - CC_RETRY_MS).toISOString();
  let sameQ = db.from('agent_messages').select('id, body, cc, acked_at').eq('from_agent', agent).eq('to_agent', to).is('cc_of', null)
    .order('created_at', { ascending: false }).limit(200);
  sameQ = parent
    ? sameQ.eq('thread_id', parent.thread_id)
    : sameQ.is('in_reply_to', null).or(`acked_at.is.null,created_at.gt.${retryFrom}`);
  const { data: same, error: sameErr } = await sameQ;
  // Fail closed, like the rate limit below.
  if (sameErr) { console.error('agent-inbox duplicate check', sameErr.message); return json({ ok: false, error: 'database error' }, 500); }
  const text = normalizeBody(body);
  const already = `already sent to ${to}, and not sent again${cc.length ? '. No copies were sent either' : ''}`;
  const dup = ((same ?? []) as Pick<Row, 'id' | 'body' | 'cc' | 'acked_at'>[]).find((m) =>
    normalizeBody(m.body) === text && (parent || !m.acked_at || m.cc.length > 0));
  if (dup) return json({ ok: false, error: already, reason: 'duplicate', duplicate_of: dup.id }, 409);

  const ratePerMin = positiveEnv('SEND_RATE_PER_MIN', DEFAULT_SEND_RATE_PER_MIN);
  const { count, error: rateErr } = await db.from('agent_messages').select('id', { count: 'exact', head: true })
    .eq('from_agent', agent).gte('created_at', new Date(Date.now() - 60_000).toISOString());
  // Fail closed: if the count cannot be read, do not let the send through.
  if (rateErr || count === null) {
    console.error('agent-inbox rate limit', rateErr?.message ?? 'no count returned');
    return json({ ok: false, error: 'database error' }, 500);
  }
  // Each copy counts, so cc is not a way around the limit.
  if (count + 1 + cc.length > ratePerMin) {
    return json({ ok: false, error: `rate limited: ${ratePerMin} sends per minute${cc.length ? ', and each copy counts as one' : ''}`, reason: 'rate_limited' }, 429);
  }

  const id = crypto.randomUUID();
  const owned = {
    id, from_agent: agent, to_agent: to, subject, body, kind, priority,
    in_reply_to: parent ? parent.id : null,
    cc, cc_of: null as string | null, cc_owner: null as string | null,
  };
  // Each cc agent gets its own row: an FYI in a thread of its own, with its own ack.
  const copies = cc.map((name) => ({
    ...owned, id: crypto.randomUUID(), to_agent: name, kind: 'fyi', priority: false, in_reply_to: null, cc_of: id, cc_owner: to,
  }));
  // One insert, so the database stores all of them or none. Every row has the same keys,
  // because a key missing from one row of a bulk insert is written as null.
  const { data: rows, error: insErr } = await db.from('agent_messages').insert([owned, ...copies]).select('id, thread_id, created_at');
  // Two retries at the same moment both pass the check above. A unique index stops the second.
  if (insErr?.code === '23505') return json({ ok: false, error: already, reason: 'duplicate' }, 409);
  const inserted = ((rows ?? []) as Pick<Row, 'id' | 'thread_id' | 'created_at'>[]).find((r) => r.id === id);
  if (insErr || !inserted) { console.error('agent-inbox send', insErr?.message); return json({ ok: false, error: 'database error' }, 500); }

  // A failed wake never fails the send: the message is stored, and the timer failsafe picks it up.
  const wake = priority ? await wakeRecipient(to, inserted.id, inserted.thread_id) : 'not_priority';

  return json({ ok: true, agent, id: inserted.id, thread_id: inserted.thread_id, to_agent: to, cc: copies.map((c) => ({ to_agent: c.to_agent, id: c.id })), created_at: inserted.created_at, wake }, 201);
});
