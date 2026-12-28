import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInboxServer } from '../server/local-inbox.mjs';
import { checkSend } from '../hooks/anti-loop-guard.mjs';
import { checkOnce, config, decide, nextDelay } from '../hooks/listener-wake.mjs';

const TOKENS = {
  architect: 'test-token-architect',
  builder: 'test-token-builder',
  researcher: 'test-token-researcher',
  ops: 'test-token-ops',
};

let server, base, dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-inbox-'));
  server = createInboxServer({
    env: { AGENT_TOKENS: JSON.stringify(TOKENS), MAX_THREAD_DEPTH: '4' },
    dataFile: join(dir, 'inbox.json'),
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((ok) => server.close(ok));
  rmSync(dir, { recursive: true, force: true });
});

async function call(agent, method, path, body, token = TOKENS[agent]) {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'x-agent': agent,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

const send = (agent, body) => call(agent, 'POST', '/agent-inbox', body);
const inbox = (agent, qs = '') => call(agent, 'GET', '/agent-inbox' + qs);
const ack = (agent, ids) => call(agent, 'POST', '/agent-inbox/ack', { ids });

test('auth: missing, wrong, or mismatched token is refused', async () => {
  const noAuth = await fetch(base + '/agent-inbox');
  assert.equal(noAuth.status, 401);

  const wrong = await call('builder', 'GET', '/agent-inbox', undefined, 'nope');
  assert.equal(wrong.status, 401);

  // builder's token presented under the architect name
  const mismatch = await call('architect', 'GET', '/agent-inbox', undefined, TOKENS.builder);
  assert.equal(mismatch.status, 401);

  const unknown = await call('nobody', 'GET', '/agent-inbox', undefined, 'whatever');
  assert.equal(unknown.status, 401);
});

test('sender identity: from_agent in the body is refused, even when it matches', async () => {
  const spoof = await send('builder', { to_agent: 'architect', body: 'hi', from_agent: 'architect' });
  assert.equal(spoof.status, 400);
  assert.equal(spoof.data.reason, 'from_agent_in_body');

  const matching = await send('builder', { to_agent: 'architect', body: 'hi', from_agent: 'builder' });
  assert.equal(matching.status, 400);

  const ok = await send('builder', { to_agent: 'architect', subject: 'identity', body: 'stamped by server' });
  assert.equal(ok.status, 201);
  const got = await inbox('architect');
  const m = got.data.messages.find((x) => x.id === ok.data.id);
  assert.equal(m.from_agent, 'builder');
  await ack('architect', [ok.data.id]);
});

test('unknown fields are refused and named', async () => {
  const r = await send('builder', { to_agent: 'architect', body: 'x', urgent: true });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /urgent/);
});

test('lifecycle: POST -> GET -> ack -> GET empty', async () => {
  const sent = await send('architect', { to_agent: 'researcher', subject: 'look', body: 'please check the draft' });
  assert.equal(sent.status, 201);

  const first = await inbox('researcher');
  assert.ok(first.data.messages.some((m) => m.id === sent.data.id));

  // GET is pure: reading again still shows it, because reading is not handling.
  const second = await inbox('researcher');
  assert.ok(second.data.messages.some((m) => m.id === sent.data.id));

  // Someone who is not the recipient cannot ack it.
  const foreign = await ack('ops', [sent.data.id]);
  assert.equal(foreign.data.acked.length, 0);
  assert.equal(foreign.data.failed.length, 1);

  const a = await ack('researcher', [sent.data.id]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.data.acked, [sent.data.id]);

  const again = await ack('researcher', [sent.data.id]);
  assert.deepEqual(again.data.already_acked, [sent.data.id]);

  const after = await inbox('researcher');
  assert.ok(!after.data.messages.some((m) => m.id === sent.data.id));

  const history = await inbox('researcher', '?include_acked=1');
  const row = history.data.messages.find((m) => m.id === sent.data.id);
  assert.ok(row.acked_at);
});

test('threading: a reply inherits the thread and shows what it answers', async () => {
  const root = await send('architect', { to_agent: 'builder', subject: 'build plan', body: 'draft the plan' });
  assert.equal(root.data.thread_id, root.data.id);

  const reply = await send('builder', { to_agent: 'architect', body: 'plan drafted', in_reply_to: root.data.id });
  assert.equal(reply.status, 201);
  assert.equal(reply.data.thread_id, root.data.thread_id);

  const got = await inbox('architect', `?thread_id=${root.data.thread_id}`);
  const m = got.data.messages.find((x) => x.id === reply.data.id);
  assert.equal(m.in_reply_to, root.data.id);
  assert.equal(m.answers.subject, 'build plan');

  const bad = await send('builder', { to_agent: 'architect', body: 'x', in_reply_to: 'not-an-id' });
  assert.equal(bad.status, 400);

  const missing = await send('builder', { to_agent: 'architect', body: 'x', in_reply_to: '00000000-0000-4000-8000-000000000000' });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.reason, 'unknown_in_reply_to');

  // ops is not part of this thread and cannot reply into it.
  const outsider = await send('ops', { to_agent: 'architect', body: 'butting in', in_reply_to: root.data.id });
  assert.equal(outsider.status, 403);
});

test('server refuses self-sends and stops a thread past MAX_THREAD_DEPTH', async () => {
  const self = await send('ops', { to_agent: 'ops', body: 'note to self' });
  assert.equal(self.status, 400);
  assert.equal(self.data.reason, 'self_send');

  // MAX_THREAD_DEPTH is 4 in this test server.
  let last = await send('architect', { to_agent: 'ops', body: 'depth 1' });
  const ids = [last.data.id];
  let from = 'ops', to = 'architect';
  for (let d = 2; d <= 4; d++) {
    last = await send(from, { to_agent: to, body: `depth ${d}`, in_reply_to: last.data.id });
    assert.equal(last.status, 201, `depth ${d} should be allowed`);
    ids.push(last.data.id);
    [from, to] = [to, from];
  }
  const tooDeep = await send(from, { to_agent: to, body: 'depth 5', in_reply_to: last.data.id });
  assert.equal(tooDeep.status, 409);
  assert.equal(tooDeep.data.reason, 'thread_too_deep');
});

test('anti-loop guard: max thread depth', () => {
  const thread = [
    { id: 'a', from_agent: 'architect', to_agent: 'builder', body: 'one', in_reply_to: null },
    { id: 'b', from_agent: 'builder', to_agent: 'architect', body: 'two', in_reply_to: 'a' },
    { id: 'c', from_agent: 'architect', to_agent: 'builder', body: 'three', in_reply_to: 'b' },
  ];
  const ok = checkSend({ me: 'builder', draft: { to_agent: 'architect', body: 'four', in_reply_to: 'c' }, thread, options: { maxThreadDepth: 4 } });
  assert.equal(ok.ok, true);
  const deep = checkSend({ me: 'builder', draft: { to_agent: 'architect', body: 'four', in_reply_to: 'c' }, thread, options: { maxThreadDepth: 3 } });
  assert.equal(deep.ok, false);
  assert.equal(deep.reason, 'thread_too_deep');
});

test('anti-loop guard: duplicate suppression', () => {
  const thread = [
    { id: 'a', from_agent: 'builder', to_agent: 'architect', body: 'Status:  still   working', in_reply_to: null },
  ];
  const dup = checkSend({ me: 'builder', draft: { to_agent: 'architect', body: 'status: still working' }, thread });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'duplicate');

  const fresh = checkSend({ me: 'builder', draft: { to_agent: 'architect', body: 'status: done with step 2' }, thread });
  assert.equal(fresh.ok, true);
});

test('anti-loop guard: never reply to an FYI or a closure, single-turn cap', () => {
  const thread = [
    { id: 'f', from_agent: 'ops', to_agent: 'builder', subject: 'FYI deploy window', body: 'deploy is at 5', kind: 'fyi', in_reply_to: null },
    { id: 'k', from_agent: 'ops', to_agent: 'builder', subject: 'plan', body: 'Thanks!', in_reply_to: null },
    { id: 'q', from_agent: 'ops', to_agent: 'builder', subject: 'plan', body: 'Can you review the plan?', in_reply_to: null },
  ];
  const fyi = checkSend({ me: 'builder', draft: { to_agent: 'ops', body: 'will do', in_reply_to: 'f' }, thread });
  assert.equal(fyi.reason, 'reply_to_fyi');

  const closure = checkSend({ me: 'builder', draft: { to_agent: 'ops', body: 'you are welcome', in_reply_to: 'k' }, thread });
  assert.equal(closure.reason, 'reply_to_closure');

  const real = checkSend({ me: 'builder', draft: { to_agent: 'ops', body: 'reviewed, two notes', in_reply_to: 'q' }, thread });
  assert.equal(real.ok, true);

  const capped = checkSend({ me: 'builder', draft: { to_agent: 'ops', body: 'second send' }, thread, sentThisTurn: 1 });
  assert.equal(capped.reason, 'turn_cap');

  const self = checkSend({ me: 'builder', draft: { to_agent: 'builder', body: 'hello me' }, thread });
  assert.equal(self.reason, 'self_send');
});

test('listener: wakes only on unread mail, breaker caps wakes, fails closed', () => {
  const now = Date.now();
  const windowMs = 60 * 60_000;
  assert.equal(decide({ unread: [], state: { wakes: [] }, now, windowMs, maxWakes: 2 }).action, 'quiet');
  assert.equal(decide({ unread: [{ id: 'x' }], state: { wakes: [] }, now, windowMs, maxWakes: 2 }).action, 'wake');
  assert.equal(decide({ unread: [{ id: 'x' }], state: { wakes: [now - 1000, now - 2000] }, now, windowMs, maxWakes: 2 }).action, 'breaker_open');
  // old wakes fall out of the window
  assert.equal(decide({ unread: [{ id: 'x' }], state: { wakes: [now - windowMs - 1, now - windowMs - 2] }, now, windowMs, maxWakes: 2 }).action, 'wake');
  assert.equal(decide({ unread: null, state: { wakes: [] }, now, windowMs, maxWakes: 2 }).action, 'fail_closed');

  assert.equal(nextDelay(30_000, { base: 30_000, max: 300_000, quiet: true }), 45_000);
  assert.equal(nextDelay(250_000, { base: 30_000, max: 300_000, quiet: true }), 300_000);
  assert.equal(nextDelay(300_000, { base: 30_000, max: 300_000, quiet: false }), 30_000);
});

test('persistence: messages survive a restart', async () => {
  const file = join(dir, 'persist.json');
  const env = { AGENT_TOKENS: JSON.stringify(TOKENS) };
  const s1 = createInboxServer({ env, dataFile: file });
  await new Promise((ok) => s1.listen(0, '127.0.0.1', ok));
  const b1 = `http://127.0.0.1:${s1.address().port}`;
  const sent = await fetch(b1 + '/agent-inbox', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKENS.architect}`, 'x-agent': 'architect', 'content-type': 'application/json' },
    body: JSON.stringify({ to_agent: 'ops', body: 'persist me' }),
  }).then((r) => r.json());
  await new Promise((ok) => s1.close(ok));

  const s2 = createInboxServer({ env, dataFile: file });
  await new Promise((ok) => s2.listen(0, '127.0.0.1', ok));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  const got = await fetch(b2 + '/agent-inbox', {
    headers: { authorization: `Bearer ${TOKENS.ops}`, 'x-agent': 'ops' },
  }).then((r) => r.json());
  await new Promise((ok) => s2.close(ok));
  assert.ok(got.messages.some((m) => m.id === sent.id));
});

// ---------------------------------------------------------------- regression ----

const PROTO_NAMES = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'];

async function withServer(env, fn) {
  const s = createInboxServer({ env, dataFile: ':memory:' });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  const b = `http://127.0.0.1:${s.address().port}`;
  const req = async (agent, method, path, body, token) => {
    const res = await fetch(b + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'x-agent': agent, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  try { await fn(req, b); } finally { await new Promise((ok) => s.close(ok)); }
}

test('auth: prototype-key agent names cannot authenticate', async () => {
  const coerced = 'function Object() { [native code] }';
  for (const name of PROTO_NAMES) {
    for (const token of [coerced, 'anything', TOKENS.builder]) {
      const r = await call(name, 'GET', '/agent-inbox', undefined, token);
      assert.equal(r.status, 401, `${name} with token ${token} must be refused`);
    }
    const post = await call(name, 'POST', '/agent-inbox', { to_agent: 'architect', body: 'spoof', priority: true }, coerced);
    assert.equal(post.status, 401, `${name} must not be able to send`);
  }
  // Nothing was delivered by any of those attempts.
  const got = await inbox('architect', '?include_acked=1');
  assert.ok(!got.data.messages.some((m) => m.body === 'spoof'));
});

test('send: prototype-key recipients are rejected as unknown agents', async () => {
  for (const name of PROTO_NAMES) {
    const r = await send('builder', { to_agent: name, body: 'hello ' + name });
    assert.equal(r.status, 400, `${name} must be rejected`);
    assert.equal(r.data.reason, 'unknown_agent');
    assert.ok(!r.data.known.some((k) => PROTO_NAMES.includes(k)), 'roster lists only real agents');
  }
});

test('token map: a configured __proto__ entry is an own key, inherited names are not', async () => {
  const { loadTokens, authenticate } = await import('../server/inbox-core.mjs');
  const tokens = loadTokens({ AGENT_TOKENS: JSON.stringify(TOKENS) });
  assert.equal(Object.getPrototypeOf(tokens), null);
  for (const name of PROTO_NAMES) assert.equal(Object.hasOwn(tokens, name), false);
  assert.equal(authenticate({ authorization: 'Bearer x', 'x-agent': 'constructor' }, tokens), null);
  assert.equal(authenticate({ authorization: `Bearer ${TOKENS.builder}`, 'x-agent': 'builder' }, tokens), 'builder');
});

test('read: a reply excerpt never leaks a parent the reader was not part of', async () => {
  const secret = 'private note between architect and builder';
  const root = await send('architect', { to_agent: 'builder', subject: 'private', body: secret });
  assert.equal(root.status, 201);

  // builder is part of that parent, and replies to researcher pointing at it.
  const reply = await send('builder', { to_agent: 'researcher', body: 'passing this along', in_reply_to: root.data.id });
  assert.equal(reply.status, 201);

  const third = await inbox('researcher');
  const leaked = third.data.messages.find((m) => m.id === reply.data.id);
  assert.ok(leaked, 'researcher sees the reply');
  assert.equal(leaked.answers, null);
  assert.ok(!JSON.stringify(third.data).includes(secret));

  // builder, who received the parent, still sees what its own reply answered.
  const own = await send('builder', { to_agent: 'architect', body: 'on it', in_reply_to: root.data.id });
  assert.equal(own.status, 201);
  const back = await inbox('architect');
  const seen = back.data.messages.find((m) => m.id === own.data.id);
  assert.equal(seen.answers.excerpt, secret);

  await ack('builder', [root.data.id]);
  await ack('researcher', [reply.data.id]);
  await ack('architect', [own.data.id]);
});

test('guardrails: invalid MAX_THREAD_DEPTH and SEND_RATE_PER_MIN fall back to safe defaults', async () => {
  const { positiveNumber } = await import('../server/local-inbox.mjs');
  for (const bad of ['abc', '0', '-3', 'NaN', 'Infinity', '']) {
    assert.equal(positiveNumber(bad, 8), 8, `${JSON.stringify(bad)} falls back`);
  }
  assert.equal(positiveNumber(undefined, 30), 30);
  assert.equal(positiveNumber('5', 30), 5);

  await withServer({ AGENT_TOKENS: JSON.stringify(TOKENS), MAX_THREAD_DEPTH: 'abc', SEND_RATE_PER_MIN: '0' }, async (req) => {
    // Default depth is 8: depth 8 is allowed, depth 9 is refused.
    let last = await req('architect', 'POST', '/agent-inbox', { to_agent: 'ops', body: 'depth 1' }, TOKENS.architect);
    assert.equal(last.status, 201);
    let from = 'ops', to = 'architect';
    for (let d = 2; d <= 8; d++) {
      last = await req(from, 'POST', '/agent-inbox', { to_agent: to, body: `depth ${d}`, in_reply_to: last.data.id }, TOKENS[from]);
      assert.equal(last.status, 201, `depth ${d} should be allowed under the default of 8`);
      [from, to] = [to, from];
    }
    const tooDeep = await req(from, 'POST', '/agent-inbox', { to_agent: to, body: 'depth 9', in_reply_to: last.data.id }, TOKENS[from]);
    assert.equal(tooDeep.status, 409);
    assert.equal(tooDeep.data.reason, 'thread_too_deep');

    // Default rate is 30 per minute. researcher has sent nothing yet: 30 sends pass, the 31st is limited.
    for (let i = 1; i <= 30; i++) {
      const r = await req('researcher', 'POST', '/agent-inbox', { to_agent: 'ops', body: `rate ${i}` }, TOKENS.researcher);
      assert.equal(r.status, 201, `send ${i} should pass under the default of 30`);
    }
    const limited = await req('researcher', 'POST', '/agent-inbox', { to_agent: 'ops', body: 'rate 31' }, TOKENS.researcher);
    assert.equal(limited.status, 429);
    assert.equal(limited.data.reason, 'rate_limited');
  });
});

test('listener: AGENT_NAME is validated before it becomes a state filename', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (name) => spawnSync(process.execPath, ['hooks/listener-wake.mjs', '--once'], {
    env: { ...process.env, AGENT_NAME: name, AGENT_TOKEN: 'x', INBOX_URL: 'http://127.0.0.1:9/agent-inbox' },
    encoding: 'utf8',
    cwd: new URL('..', import.meta.url),
  });
  for (const bad of ['../escape', 'a/b', 'Builder Bob', '..']) {
    const r = run(bad);
    assert.equal(r.status, 4, `${bad} must be refused`);
    assert.match(r.stderr, /AGENT_NAME must match/);
  }
});

test('server: refuses replies to an FYI or a closing note, allows a follow-up on your own', async () => {
  await withServer({ AGENT_TOKENS: JSON.stringify(TOKENS) }, async (req) => {
    const post = (a, b) => req(a, 'POST', '/agent-inbox', b, TOKENS[a]);
    const fyi = await post('ops', { to_agent: 'builder', body: 'deploy is at 5', kind: 'fyi' });
    const r1 = await post('builder', { to_agent: 'ops', body: 'great, see you there', in_reply_to: fyi.data.id });
    assert.equal(r1.status, 409);
    assert.equal(r1.data.reason, 'reply_to_fyi');
    const own = await post('ops', { to_agent: 'builder', body: 'moved to 6', kind: 'fyi', in_reply_to: fyi.data.id });
    assert.equal(own.status, 201);

    const thanks = await post('ops', { to_agent: 'builder', body: 'Thanks!' });
    const r2 = await post('builder', { to_agent: 'ops', body: 'you are welcome', in_reply_to: thanks.data.id });
    assert.equal(r2.status, 409);
    assert.equal(r2.data.reason, 'reply_to_closure');

    // A closing word in front of a real question is still a question.
    const ask = await post('ops', { to_agent: 'builder', body: 'Thanks! Can you also check the logs?' });
    assert.equal((await post('builder', { to_agent: 'ops', body: 'logs are clean', in_reply_to: ask.data.id })).status, 201);
  });
});

test('server: refuses duplicates in a thread, and a repeated root until it is acked', async () => {
  await withServer({ AGENT_TOKENS: JSON.stringify(TOKENS) }, async (req) => {
    const post = (a, b) => req(a, 'POST', '/agent-inbox', b, TOKENS[a]);
    const root = await post('architect', { to_agent: 'builder', body: 'run the report' });
    const again = await post('architect', { to_agent: 'builder', body: 'Run  the report' });
    assert.equal(again.status, 409);
    assert.equal(again.data.reason, 'duplicate');
    assert.equal(again.data.duplicate_of, root.data.id);
    assert.equal((await post('architect', { to_agent: 'ops', body: 'run the report' })).status, 201);

    const reply = { to_agent: 'architect', body: 'still working', in_reply_to: root.data.id };
    assert.equal((await post('builder', reply)).status, 201);
    assert.equal((await post('builder', reply)).data.reason, 'duplicate');

    await req('builder', 'POST', '/agent-inbox/ack', { ids: [root.data.id] }, TOKENS.builder);
    assert.equal((await post('architect', { to_agent: 'builder', body: 'run the report' })).status, 201);
  });
});

test('read: include_sent shows the whole thread, so the guard counts depth and duplicates right', async () => {
  await withServer({ AGENT_TOKENS: JSON.stringify(TOKENS) }, async (req) => {
    let last = await req('architect', 'POST', '/agent-inbox', { to_agent: 'builder', body: 'm1' }, TOKENS.architect);
    const id = last.data.thread_id;
    for (let i = 2; i <= 7; i++) {
      const [from, to] = i % 2 ? ['architect', 'builder'] : ['builder', 'architect'];
      last = await req(from, 'POST', '/agent-inbox', { to_agent: to, body: 'm' + i, in_reply_to: last.data.id }, TOKENS[from]);
    }
    const get = (qs, a = 'builder') => req(a, 'GET', '/agent-inbox' + qs, undefined, TOKENS[a]).then((r) => r.data.messages);
    const thread = await get(`?thread_id=${id}&include_sent=1`);
    assert.deepEqual(thread.map((m) => m.body), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
    const draft = { to_agent: 'architect', body: 'm8', in_reply_to: last.data.id };
    assert.equal(checkSend({ me: 'builder', draft, thread }).reason, 'thread_too_deep');
    assert.equal(checkSend({ me: 'builder', draft: { ...draft, body: 'm2' }, thread, options: { maxThreadDepth: 20 } }).reason, 'duplicate');
    // Plain reads are unchanged, and an outsider still sees nothing.
    assert.ok((await get('')).every((m) => m.to_agent === 'builder'));
    assert.deepEqual(await get(`?thread_id=${id}&include_sent=1`, 'ops'), []);
  });
});

test('local webhook: pings on priority only, carries no text, refuses plain http elsewhere', async () => {
  const { createServer } = await import('node:http');
  const pings = [];
  const hook = createServer((q, r) => {
    let s = '';
    q.on('data', (d) => { s += d; }).on('end', () => { pings.push(s); r.end('ok'); });
  });
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const env = {
    AGENT_TOKENS: JSON.stringify(TOKENS),
    AGENT_WEBHOOK_BUILDER: `http://127.0.0.1:${hook.address().port}/`,
    AGENT_WEBHOOK_OPS: 'http://example.com/',
  };
  try {
    await withServer(env, async (req) => {
      const post = (b) => req('architect', 'POST', '/agent-inbox', b, TOKENS.architect).then((r) => r.data.wake);
      assert.equal(await post({ to_agent: 'builder', body: 'secret words', priority: true }), 'sent');
      assert.equal(await post({ to_agent: 'builder', body: 'not urgent' }), 'not_priority');
      assert.equal(await post({ to_agent: 'ops', body: 'x', priority: true }), 'bad_webhook_url');
      assert.equal(await post({ to_agent: 'researcher', body: 'x', priority: true }), 'no_webhook');
    });
  } finally { await new Promise((ok) => hook.close(ok)); }
  assert.equal(pings.length, 1);
  assert.equal(JSON.parse(pings[0]).agent, 'builder');
  assert.ok(!pings[0].includes('secret words'));
});

test('listener: plain http is refused, except on this computer', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (url) => spawnSync(process.execPath, ['hooks/listener-wake.mjs', '--once'], {
    env: { ...process.env, AGENT_NAME: 'builder', AGENT_TOKEN: 'x', INBOX_URL: url, STATE_FILE: join(dir, 'url-state.json') },
    encoding: 'utf8',
    cwd: new URL('..', import.meta.url),
  });
  for (const bad of ['http://inbox.example.test/agent-inbox', 'http://localhost.example.test/', 'not a url']) {
    const r = run(bad);
    assert.equal(r.status, 4, bad);
    assert.match(r.stderr, /INBOX_URL must be a full https address/, bad);
  }
  // Allowed, so it gets as far as trying, and nothing answers there.
  for (const good of ['http://127.0.0.1:9/', 'http://localhost:9/', 'https://127.0.0.1:9/']) assert.match(run(good).stderr, /could not read the inbox/, good);
});

test('listener: a redirect is a failed read, never followed', async () => {
  const { createServer } = await import('node:http');
  const hits = [];
  const odd = createServer((q, r) => {
    const path = q.url.split('?')[0];
    hits.push(path);
    if (path === '/agent-inbox') { r.writeHead(307, { location: '/elsewhere' }); r.end(); return; }
    r.end(JSON.stringify({ ok: true, messages: [{ id: 'x', from_agent: 'ops' }] }));
  });
  await new Promise((ok) => odd.listen(0, '127.0.0.1', ok));
  try {
    const cfg = config({ AGENT_NAME: 'builder', AGENT_TOKEN: 'x', INBOX_URL: `http://127.0.0.1:${odd.address().port}/agent-inbox`, STATE_FILE: join(dir, 'redirect-state.json') });
    assert.equal((await checkOnce(cfg, { wakes: [], seen: {} })).action, 'fail_closed');
  } finally { await new Promise((ok) => odd.close(ok)); }
  assert.deepEqual(hits, ['/agent-inbox']);
});

test('curl example: plain http is refused before any call, except on this computer', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const bash = (args, env) => spawnSync('bash', args, { env: { ...process.env, ...env }, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  if (bash(['-c', 'command -v curl >&2 && echo "$PROBE"'], { PROBE: 'yes' }).stdout?.trim() !== 'yes') { t.skip('no bash with curl here'); return; }
  const script = readFileSync(new URL('../examples/curl-quickstart.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const run = (url) => bash(['-c', script], { INBOX_URL: url });
  for (const bad of ['http://inbox.example.test/', 'http://localhost.example.test/', 'http://localhost:9@example.test/', 'example.test']) {
    const r = run(bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /INBOX_URL must start with https/, bad);
    assert.equal(r.stdout, '', bad);
  }
  for (const good of ['http://127.0.0.1:9/', 'http://localhost:9', 'http://[::1]:9/', 'https://127.0.0.1:9/']) assert.match(run(good).stdout, /^1\. architect sends/, good);
});

test('listener: a bad number becomes its default', () => {
  const NUMBERS = {
    POLL_SECONDS: ['base', 30_000], MAX_POLL_SECONDS: ['max', 300_000], MAX_WAKES_PER_WINDOW: ['maxWakes', 6],
    WINDOW_MINUTES: ['windowMs', 3_600_000], REMIND_MINUTES: ['remindMs', 1_800_000], WAKE_TIMEOUT_MS: ['wakeTimeoutMs', 120_000],
  };
  const read = (env) => config({ AGENT_NAME: 'builder', AGENT_TOKEN: 'x', ...env });
  for (const [name, [key, fallback]] of Object.entries(NUMBERS)) {
    for (const bad of [undefined, '', ' ', 'soon', '30s', '-5', 'NaN', 'Infinity']) assert.equal(read({ [name]: bad })[key], fallback, `${name}=${bad}`);
    if (name !== 'MAX_WAKES_PER_WINDOW') assert.equal(read({ [name]: '0' })[key], fallback, `${name}=0`);
    assert.ok(read({ [name]: '7' })[key] !== fallback, `${name}=7 is used`);
  }
  // Never wake is a choice, and the safe one. It must not turn into six wakes.
  assert.equal(read({ MAX_WAKES_PER_WINDOW: '0' }).maxWakes, 0);
  // A longer timer would fire at once, over and over.
  assert.equal(read({ POLL_SECONDS: '99999999' }).base, 2 ** 31 - 1);
  assert.equal(read({ WAKE_TIMEOUT_MS: '1500.5' }).wakeTimeoutMs, 1501);
});

test('listener: one unfinished message does not use up the wakes new mail needs', async () => {
  await withServer({ AGENT_TOKENS: JSON.stringify(TOKENS) }, async (req, b) => {
    const post = (body) => req('architect', 'POST', '/agent-inbox', { to_agent: 'builder', body }, TOKENS.architect);
    const cfg = {
      url: b + '/agent-inbox', agent: 'builder', token: TOKENS.builder, command: 'exit 0', stateFile: '',
      windowMs: 3_600_000, maxWakes: 6, remindMs: 1_800_000, wakeTimeoutMs: 20_000,
    };
    const state = { wakes: [], seen: {} };
    const old = await post('a long task');
    const actions = [];
    for (let i = 0; i < 8; i++) actions.push((await checkOnce(cfg, state)).action);
    assert.deepEqual(actions, ['wake', ...Array(7).fill('waiting')]);
    await post('something new');
    assert.equal((await checkOnce(cfg, state)).action, 'wake');

    // Still unhandled after REMIND_MINUTES: one reminder.
    for (const id of Object.keys(state.seen)) state.seen[id] -= 1_800_000;
    assert.equal((await checkOnce(cfg, state)).action, 'wake');
    assert.equal((await checkOnce(cfg, state)).action, 'waiting');

    // Acked mail is forgotten.
    await req('builder', 'POST', '/agent-inbox/ack', { ids: [old.data.id] }, TOKENS.builder);
    await checkOnce(cfg, state);
    assert.ok(!(old.data.id in state.seen));

    // A failed wake is retried, and the breaker still caps it.
    const broken = { ...cfg, command: 'exit 1', maxWakes: 2 };
    const fresh = { wakes: [], seen: {} };
    const tries = [];
    for (let i = 0; i < 3; i++) tries.push((await checkOnce(broken, fresh)).action);
    assert.deepEqual(tries, ['wake', 'wake', 'breaker_open']);
  });
});
