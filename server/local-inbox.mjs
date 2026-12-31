#!/usr/bin/env node
// Local dev server for the Shared Agent Inbox.
//
// Zero dependencies. Same API as the Supabase edge function:
//   GET  /agent-inbox        unread (unacked) mail for the caller
//   POST /agent-inbox        send a message
//   POST /agent-inbox/ack    mark messages handled
//
//   node server/local-inbox.mjs
//
// With no AGENT_TOKENS set it runs in demo mode with four demo agents and
// prints their demo tokens. Demo tokens are for local testing only.
//
// Env:
//   PORT               default 8787
//   INBOX_DATA         JSON file for persistence, default .data/inbox.json (":memory:" for none)
//   AGENT_TOKENS       JSON map of agent name to token
//   AGENT_TOKEN_<NAME> token for one agent, overrides the map
//   MAX_THREAD_DEPTH   refuse a reply that would push a thread past this depth, default 8
//   SEND_RATE_PER_MIN  sends allowed per agent per minute, default 30. Each cc copy counts as one
//   AGENT_WEBHOOK_<NAME>  optional URL to ping when a priority message lands for <NAME>

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BODY_MAX, CC_RETRY_MS, DEFAULT_LIMIT, MAX_ACK_IDS, MAX_LIMIT, SEND_FIELDS, SUBJECT_MAX, UUID_RE,
  authenticate, depthOf, loadTokens, normalizeBody, publicMessage, readCc, replyRefusal, unknownFields, webhookUrlAllowed,
} from './inbox-core.mjs';
import { visibleMessage } from '../supabase/functions/agent-inbox/hidden.mjs';

/** A positive finite number from the environment, or the default when missing or invalid. */
export function positiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const DEMO_TOKENS = {
  architect: 'demo-architect-token',
  builder: 'demo-builder-token',
  researcher: 'demo-researcher-token',
  ops: 'demo-ops-token',
};

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-agent',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(text);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { fail(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

/** Ping the recipient's webhook for a priority message. The ping carries no subject or body. */
async function wakeRecipient(env, to, messageId, threadId) {
  const url = env[`AGENT_WEBHOOK_${to.toUpperCase().replace(/-/g, '_')}`];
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

function openStore(file) {
  let messages = [];
  if (file && existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  }
  const save = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ messages }, null, 2));
    renameSync(tmp, file);
  };
  return { all: () => messages, save };
}

export function createInboxServer(options = {}) {
  const env = options.env ?? process.env;
  let tokens = loadTokens(env);
  let demo = false;
  if (Object.keys(tokens).length === 0) { tokens = Object.assign(Object.create(null), DEMO_TOKENS); demo = true; }
  const known = new Set(Object.keys(tokens).filter((name) => typeof tokens[name] === 'string' && tokens[name].length > 0));

  const dataOpt = options.dataFile ?? env.INBOX_DATA ?? '.data/inbox.json';
  const file = dataOpt === ':memory:' ? null : resolve(dataOpt);
  const store = openStore(file);
  // Invalid values (not a finite number above 0) fall back to the safe default, never to "no limit".
  const maxDepth = positiveNumber(env.MAX_THREAD_DEPTH, 8);
  const ratePerMin = positiveNumber(env.SEND_RATE_PER_MIN, 30);
  const sends = new Map(); // agent -> timestamps

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') { json(res, 200, { ok: true }); return; }
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (req.method === 'GET' && path === '/health') { json(res, 200, { ok: true }); return; }

      const agent = authenticate(req.headers, tokens);
      if (!agent) { json(res, 401, { ok: false, error: 'unauthorized' }); return; }

      const isAck = path.endsWith('/agent-inbox/ack');
      const isInbox = path.endsWith('/agent-inbox');
      if (!isAck && !isInbox) { json(res, 404, { ok: false, error: 'not found' }); return; }

      // ---------------------------------------------------------- READ ----
      // Pure and retryable. A GET writes nothing, so a timeout and retry can
      // never mark work handled that nobody did.
      if (req.method === 'GET') {
        if (isAck) { json(res, 405, { ok: false, error: 'ack is POST' }); return; }
        const limitRaw = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), MAX_LIMIT) : DEFAULT_LIMIT;
        const since = url.searchParams.get('since');
        if (since && Number.isNaN(Date.parse(since))) { json(res, 400, { ok: false, error: 'since must be an ISO timestamp' }); return; }
        // include_sent=1 adds your own sent messages, so you can see a whole thread. It implies history.
        const includeSent = url.searchParams.get('include_sent') === '1';
        const includeAcked = includeSent || url.searchParams.get('include_acked') === '1';
        const thread = url.searchParams.get('thread_id');

        let rows = store.all().filter((m) => m.to_agent === agent || (includeSent && m.from_agent === agent));
        if (!includeAcked) rows = rows.filter((m) => !m.acked_at);
        if (since) rows = rows.filter((m) => Date.parse(m.created_at) > Date.parse(since));
        if (thread) rows = rows.filter((m) => m.thread_id === thread);
        rows = rows.slice().sort((a, b) => a.created_at.localeCompare(b.created_at) || a.seq - b.seq);
        const page = rows.slice(0, limit).map((m) => {
          const out = publicMessage(m);
          if (m.in_reply_to) {
            const found = store.all().find((p) => p.id === m.in_reply_to);
            // Show what a reply answers, so nobody has to guess which ask a short "done" belongs to.
            // Only when the reader sent or received that parent. A reply can point at a message
            // between two other agents, and its excerpt must not leak to a third agent.
            const parent = found && (found.from_agent === agent || found.to_agent === agent) ? found : null;
            out.answers = parent ? { subject: parent.subject, excerpt: parent.body.slice(0, 200) } : null;
          }
          return visibleMessage(out);
        });
        json(res, 200, {
          ok: true, agent, count: page.length, limit,
          more_possible: rows.length > limit,
          unread_only: !includeAcked,
          messages: page,
        });
        return;
      }

      if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method not allowed' }); return; }

      let parsed;
      try {
        const raw = await readBody(req);
        parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
      } catch {
        json(res, 400, { ok: false, error: 'body must be a JSON object' });
        return;
      }

      // ----------------------------------------------------------- ACK ----
      if (isAck) {
        const extra = unknownFields(parsed, ['ids']);
        if (extra.length) { json(res, 400, { ok: false, error: `unrecognised field(s): ${extra.join(', ')}`, allowed: ['ids'] }); return; }
        const ids = parsed.ids;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ACK_IDS || !ids.every((i) => typeof i === 'string')) {
          json(res, 400, { ok: false, error: `ids must be an array of 1 to ${MAX_ACK_IDS} message ids` });
          return;
        }
        const acked = [], already = [], failed = [];
        const now = new Date().toISOString();
        for (const id of ids) {
          const m = UUID_RE.test(id) ? store.all().find((x) => x.id === id) : null;
          if (!m) { failed.push({ id, error: 'no such message. Ack only ids a read returned, in full.' }); continue; }
          if (m.to_agent !== agent) { failed.push({ id, error: 'only the recipient can ack a message' }); continue; }
          if (m.acked_at) { already.push(id); continue; }
          m.acked_at = now;
          m.acked_by = agent;
          acked.push(id);
        }
        if (acked.length) store.save();
        // Per-id results: a batch where some landed and one failed is neither a success nor a failure.
        json(res, 200, { ok: failed.length === 0, agent, acked, already_acked: already, failed });
        return;
      }

      // ---------------------------------------------------------- SEND ----
      // from_agent is refused even when it agrees with the token. Accepting a
      // matching one teaches callers the field is theirs to set.
      if ('from_agent' in parsed) {
        json(res, 400, { ok: false, error: 'from_agent is not accepted in the body: identity comes from your token and the x-agent header', reason: 'from_agent_in_body' });
        return;
      }
      const extra = unknownFields(parsed, SEND_FIELDS);
      if (extra.length) { json(res, 400, { ok: false, error: `unrecognised field(s): ${extra.join(', ')}`, allowed: SEND_FIELDS }); return; }

      const to = typeof parsed.to_agent === 'string' ? parsed.to_agent.trim().toLowerCase() : '';
      if (!to) { json(res, 400, { ok: false, error: 'to_agent is required' }); return; }
      if (!known.has(to) || !Object.hasOwn(tokens, to)) { json(res, 400, { ok: false, error: `unknown to_agent: ${to}`, reason: 'unknown_agent', known: [...known] }); return; }
      if (to === agent) { json(res, 400, { ok: false, error: 'cannot send a message to yourself', reason: 'self_send' }); return; }

      const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
      if (!body) { json(res, 400, { ok: false, error: 'body is required and must be a non-empty string' }); return; }
      if (body.length > BODY_MAX) { json(res, 400, { ok: false, error: `body is longer than ${BODY_MAX} characters` }); return; }

      let subject = null;
      if (parsed.subject !== undefined && parsed.subject !== null) {
        if (typeof parsed.subject !== 'string') { json(res, 400, { ok: false, error: 'subject must be a string' }); return; }
        subject = parsed.subject.trim() || null;
        if (subject && subject.length > SUBJECT_MAX) { json(res, 400, { ok: false, error: `subject is longer than ${SUBJECT_MAX} characters` }); return; }
      }

      let priority = false;
      if (parsed.priority !== undefined) {
        if (typeof parsed.priority !== 'boolean') { json(res, 400, { ok: false, error: 'priority must be true or false' }); return; }
        priority = parsed.priority;
      }

      let kind = 'message';
      if (parsed.kind !== undefined) {
        if (!['message', 'fyi'].includes(parsed.kind)) { json(res, 400, { ok: false, error: 'kind must be "message" or "fyi"' }); return; }
        kind = parsed.kind;
      }

      const ccList = readCc(parsed.cc, { agent, to, known: [...known] });
      if (ccList.error) { json(res, 400, { ok: false, ...ccList }); return; }
      const { cc } = ccList;

      let parent = null;
      if (parsed.in_reply_to !== undefined && parsed.in_reply_to !== null && parsed.in_reply_to !== '') {
        if (typeof parsed.in_reply_to !== 'string' || !UUID_RE.test(parsed.in_reply_to)) {
          json(res, 400, { ok: false, error: 'in_reply_to must be a full message id', reason: 'bad_request' });
          return;
        }
        parent = store.all().find((m) => m.id === parsed.in_reply_to) ?? null;
        if (!parent) { json(res, 400, { ok: false, error: 'in_reply_to does not name a message that exists', reason: 'unknown_in_reply_to' }); return; }
        if (parent.from_agent !== agent && parent.to_agent !== agent) {
          json(res, 403, { ok: false, error: 'you can only reply to a message you sent or received', reason: 'not_in_thread' });
          return;
        }
        const refusal = replyRefusal(parent, agent);
        if (refusal) { json(res, 409, { ok: false, ...refusal }); return; }
        const depth = depthOf(store.all(), parent.id);
        if (depth + 1 > maxDepth) {
          json(res, 409, { ok: false, error: `thread depth limit reached (${maxDepth}). Stop replying and hand this thread to a person.`, reason: 'thread_too_deep', depth });
          return;
        }
      }

      // Duplicate: the same words to the same agent, already in this thread, or as a
      // new thread while the first copy is still waiting to be handled.
      // A send that had copies is also refused for a while after its owner acked it, so
      // a retry never makes a second set. Copies do not count: being shown a message is
      // not being asked, so the same words may still be sent to that agent directly.
      const nowMs = Date.now();
      const text = normalizeBody(body);
      const dup = store.all().find((m) =>
        !m.cc_of && m.from_agent === agent && m.to_agent === to && normalizeBody(m.body) === text &&
        (parent
          ? m.thread_id === parent.thread_id
          : !m.in_reply_to && (!m.acked_at || (m.cc?.length > 0 && nowMs - Date.parse(m.created_at) < CC_RETRY_MS))));
      if (dup) {
        json(res, 409, { ok: false, error: `already sent to ${to}, and not sent again${cc.length ? '. No copies were sent either' : ''}`, reason: 'duplicate', duplicate_of: dup.id });
        return;
      }

      // Rate limit per sender. Each copy counts, so cc is not a way around it.
      const recent = (sends.get(agent) ?? []).filter((t) => nowMs - t < 60_000);
      if (recent.length + 1 + cc.length > ratePerMin) {
        json(res, 429, { ok: false, error: `rate limited: ${ratePerMin} sends per minute${cc.length ? ', and each copy counts as one' : ''}`, reason: 'rate_limited' });
        return;
      }
      const id = randomUUID();
      const msg = {
        seq: store.all().length + 1,
        id,
        thread_id: parent ? parent.thread_id : id,
        in_reply_to: parent ? parent.id : null,
        from_agent: agent,
        to_agent: to,
        subject,
        body,
        kind,
        priority,
        cc,
        cc_of: null,
        cc_owner: null,
        acked_at: null,
        acked_by: null,
        created_at: new Date(nowMs).toISOString(),
      };
      // Each cc agent gets its own row: an FYI in a thread of its own, with its own ack.
      const copies = cc.map((name, i) => {
        const copyId = randomUUID();
        return {
          ...msg, seq: msg.seq + 1 + i, id: copyId, thread_id: copyId, in_reply_to: null,
          to_agent: name, kind: 'fyi', priority: false, cc_of: id, cc_owner: to,
        };
      });
      // All of them or none: if the write fails, nothing stays behind in memory.
      const before = store.all().length;
      store.all().push(msg, ...copies);
      try { store.save(); } catch (e) { store.all().length = before; throw e; }
      sends.set(agent, [...recent, ...Array(1 + cc.length).fill(nowMs)]);
      // A failed wake never fails the send: the message is stored, and the timer failsafe picks it up.
      const wake = priority ? await wakeRecipient(env, to, msg.id, msg.thread_id) : 'not_priority';
      json(res, 201, { ok: true, agent, id: msg.id, thread_id: msg.thread_id, to_agent: to, cc: copies.map((c) => ({ to_agent: c.to_agent, id: c.id })), created_at: msg.created_at, wake });
    } catch (e) {
      json(res, 500, { ok: false, error: 'server error' });
    }
  });

  server.demo = demo;
  server.agents = [...known];
  server.dataFile = file;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 8787);
  const server = createInboxServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`agent inbox listening on http://127.0.0.1:${port}/agent-inbox`);
    console.log(`agents: ${server.agents.join(', ')}`);
    console.log(`data: ${server.dataFile ?? 'memory'}`);
    if (server.demo) {
      console.log('demo mode (no AGENT_TOKENS set). Demo tokens, local testing only:');
      for (const [name, token] of Object.entries(DEMO_TOKENS)) console.log(`  ${name}: ${token}`);
    }
  });
}
