#!/usr/bin/env node
// Listener and timer failsafe for one agent.
//
// Runs OUTSIDE the agent, so an idle agent costs nothing until there is mail.
// Each tick it does a cheap GET of the agent's unread inbox:
//   - no unread mail: stay quiet, and slow down (backoff) up to a ceiling.
//   - new unread mail: wake the agent once by running WAKE_COMMAND, then go back
//     to the base interval.
//   - mail it was already woken for: stay quiet, and remind it every
//     REMIND_MINUTES. One unfinished message must not use up the wakes that new
//     mail needs. A wake that fails is tried again.
//
// Why a timer at all, when webhooks exist: a webhook can be missed, and some
// agents (a coding session on a laptop) have no inbound HTTP at all. The timer
// is the failsafe that catches whatever the ping missed.
//
// Circuit breaker: every wake is a paid model run. If the agent is woken
// MAX_WAKES_PER_WINDOW times inside WINDOW_MINUTES, the breaker opens: no more
// wakes until the window rolls, and the mail stays unread for a person to see.
// A loop between two agents then costs a bounded number of runs, not an open tab.
//
// Fail closed: if the inbox cannot be read, nothing is woken.
//
//   node hooks/listener-wake.mjs            run until stopped
//   node hooks/listener-wake.mjs --once     one check, then exit
//
// Exit codes for --once:
//   0   no unread mail
//   10  unread mail, agent woken
//   3   unread mail, breaker open, not woken
//   5   unread mail, but the agent was already woken for it
//   4   fail closed: could not read the inbox
//
// Env:
//   INBOX_URL              default http://127.0.0.1:8787/agent-inbox. Must be https, except on this computer
//   AGENT_NAME             this agent's name, sent as x-agent. Must match ^[a-z0-9_-]{1,40}$
//   AGENT_TOKEN            this agent's token
//   WAKE_COMMAND           shell command to run when there is unread mail.
//                          Gets INBOX_UNREAD_COUNT, INBOX_MESSAGE_IDS and
//                          INBOX_FROM in its environment. If unset, prints a JSON wake line.
//   POLL_SECONDS           base interval, default 30
//   MAX_POLL_SECONDS       backoff ceiling, default 300
//   MAX_WAKES_PER_WINDOW   default 6. 0 means never wake
//   WINDOW_MINUTES         default 60
//   REMIND_MINUTES         wake again for mail still unhandled after this long, default 30
//   STATE_FILE             default .data/listener-<agent>.json
//   WAKE_TIMEOUT_MS        kill a WAKE_COMMAND that runs longer than this, default 120000
// A number that is missing, not a number, or not above 0 becomes its default.

import { spawnSync } from 'node:child_process';
import { AGENT_RE, webhookUrlAllowed } from '../server/inbox-core.mjs';
import { positiveNumber } from '../server/local-inbox.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function loadState(file) {
  try {
    if (file && existsSync(file)) {
      const s = JSON.parse(readFileSync(file, 'utf8'));
      const seen = s.seen && typeof s.seen === 'object' && !Array.isArray(s.seen) ? s.seen : {};
      return { wakes: Array.isArray(s.wakes) ? s.wakes : [], seen };
    }
  } catch { /* unreadable state starts fresh: at worst one extra wake, never a loop */ }
  return { wakes: [], seen: {} };
}

export function saveState(file, state) {
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2));
}

/** Next poll delay: base when there was mail or an error cleared, else grows by 1.5x up to the ceiling. */
export function nextDelay(current, { base, max, quiet }) {
  if (!quiet) return base;
  return Math.min(max, Math.round(current * 1.5));
}

export function wakesInWindow(state, now, windowMs) {
  return state.wakes.filter((t) => now - t < windowMs && t <= now);
}

/**
 * Decide what one check should do.
 * unread: array of messages, or null when the read failed.
 */
export function decide({ unread, state, now, windowMs, maxWakes, remindMs = 30 * 60_000 }) {
  if (unread === null) return { action: 'fail_closed', reason: 'could not read the inbox' };
  if (unread.length === 0) return { action: 'quiet' };
  // state.seen maps a message id to when the agent was last woken for it.
  const due = unread.some((m) => !(now - (state.seen?.[m.id] ?? -Infinity) < remindMs));
  if (!due) return { action: 'waiting', reason: 'already woken for this mail' };
  const recent = wakesInWindow(state, now, windowMs);
  if (recent.length >= maxWakes) {
    return { action: 'breaker_open', reason: `${recent.length} wakes in the last window, cap is ${maxWakes}` };
  }
  return { action: 'wake' };
}

async function fetchUnread(url, agent, token) {
  try {
    // Oldest first, so ask for the largest page: new mail must not hide behind old.
    const page = new URL(url);
    page.searchParams.set('limit', '200');
    const res = await fetch(page, {
      headers: { authorization: `Bearer ${token}`, 'x-agent': agent },
      // Followed, another address could answer for the inbox. Not a 200, so nothing is woken.
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.messages) ? data.messages : null;
  } catch {
    return null;
  }
}

function wake(command, agent, unread, timeoutMs = 120000) {
  const ids = unread.map((m) => m.id);
  const from = [...new Set(unread.map((m) => m.from_agent))];
  if (!command) {
    console.log(JSON.stringify({ wake: true, agent, unread: unread.length, ids, from }));
    return true;
  }
  const r = spawnSync(command, {
    shell: true,
    stdio: 'inherit',
    timeout: timeoutMs,
    killSignal: 'SIGTERM',
    env: {
      ...process.env,
      INBOX_UNREAD_COUNT: String(unread.length),
      INBOX_MESSAGE_IDS: ids.join(','),
      INBOX_FROM: from.join(','),
    },
  });
  if (r.error?.code === 'ETIMEDOUT') {
    console.error(`[${agent}] WAKE_COMMAND timed out after ${timeoutMs} ms and was stopped.`);
  }
  return r.status === 0;
}

export async function checkOnce(cfg, state) {
  const unread = await fetchUnread(cfg.url, cfg.agent, cfg.token);
  const now = Date.now();
  const d = decide({ unread, state, now, windowMs: cfg.windowMs, maxWakes: cfg.maxWakes, remindMs: cfg.remindMs });
  // Forget handled mail, so the state file does not grow.
  if (unread) {
    const ids = new Set(unread.map((m) => m.id));
    state.seen = Object.fromEntries(Object.entries(state.seen ?? {}).filter(([id]) => ids.has(id)));
  }
  if (d.action === 'wake') {
    // Record the wake BEFORE running it, and persist that count before the command starts.
    // A wake nobody counted is how a loop hides, and a crash mid-wake must not lose the count.
    state.wakes = [...wakesInWindow(state, now, cfg.windowMs), now];
    saveState(cfg.stateFile, state);
    const ok = wake(cfg.command, cfg.agent, unread, cfg.wakeTimeoutMs);
    if (ok) for (const m of unread) state.seen[m.id] = now;
    return { ...d, ok, unread: unread.length, code: 10 };
  }
  if (d.action === 'waiting') return { ...d, unread: unread.length, code: 5 };
  if (d.action === 'breaker_open') {
    console.error(`[${cfg.agent}] circuit breaker open: ${d.reason}. ${unread.length} unread left for a person to look at.`);
    return { ...d, unread: unread.length, code: 3 };
  }
  if (d.action === 'fail_closed') {
    console.error(`[${cfg.agent}] ${d.reason}; not waking anyone this tick.`);
    return { ...d, code: 4 };
  }
  return { ...d, unread: 0, code: 0 };
}

// setTimeout fires at once for anything longer, which would poll without a pause.
const MAX_TIMER_MS = 2 ** 31 - 1;

export function config(env) {
  const agent = (env.AGENT_NAME ?? '').trim().toLowerCase();
  const token = env.AGENT_TOKEN ?? '';
  if (!agent || !token) {
    console.error('AGENT_NAME and AGENT_TOKEN are required');
    process.exit(4);
  }
  // The name goes into the default state filename, so it must be a plain agent name.
  if (!AGENT_RE.test(agent)) {
    console.error('AGENT_NAME must match ^[a-z0-9_-]{1,40}$');
    process.exit(4);
  }
  const url = env.INBOX_URL?.trim() || 'http://127.0.0.1:8787/agent-inbox';
  // Every read carries the token and brings back the mail. The rule is the same as for webhooks.
  if (!webhookUrlAllowed(url)) {
    console.error('INBOX_URL must be a full https address. Plain http is allowed only for localhost, 127.0.0.1 or [::1]');
    process.exit(4);
  }
  const pollMs = (raw, seconds) => Math.min(positiveNumber(raw, seconds) * 1000, MAX_TIMER_MS);
  return {
    url,
    agent,
    token,
    command: env.WAKE_COMMAND || '',
    base: pollMs(env.POLL_SECONDS, 30),
    max: pollMs(env.MAX_POLL_SECONDS, 300),
    maxWakes: env.MAX_WAKES_PER_WINDOW?.trim() === '0' ? 0 : positiveNumber(env.MAX_WAKES_PER_WINDOW, 6),
    windowMs: positiveNumber(env.WINDOW_MINUTES, 60) * 60_000,
    remindMs: positiveNumber(env.REMIND_MINUTES, 30) * 60_000,
    stateFile: resolve(env.STATE_FILE ?? `.data/listener-${agent}.json`),
    // Whole milliseconds: spawnSync throws on a fraction.
    wakeTimeoutMs: Math.ceil(positiveNumber(env.WAKE_TIMEOUT_MS, 120000)),
  };
}

async function main() {
  const cfg = config(process.env);
  const once = process.argv.includes('--once');
  const state = loadState(cfg.stateFile);

  if (once) {
    const r = await checkOnce(cfg, state);
    saveState(cfg.stateFile, state);
    process.exitCode = r.code;
    return;
  }

  let delay = cfg.base;
  let stopped = false;
  let wakeSleep = null;
  const stop = () => { stopped = true; wakeSleep?.(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Sleep that ends early when SIGINT or SIGTERM arrives, so stopping never waits out the timer.
  const sleep = (ms) => new Promise((ok) => {
    const t = setTimeout(() => { wakeSleep = null; ok(); }, ms);
    wakeSleep = () => { clearTimeout(t); wakeSleep = null; ok(); };
  });
  console.error(`[${cfg.agent}] listener started, polling ${cfg.url}`);
  while (!stopped) {
    const r = await checkOnce(cfg, state);
    saveState(cfg.stateFile, state);
    delay = nextDelay(delay, { base: cfg.base, max: cfg.max, quiet: r.action === 'quiet' || r.action === 'waiting' });
    if (stopped) break;
    await sleep(delay);
  }
  console.error(`[${cfg.agent}] listener stopped`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e?.message ?? e); process.exitCode = 4; });
}
