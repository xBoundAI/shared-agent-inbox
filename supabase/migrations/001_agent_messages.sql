-- Shared Agent Inbox: one table, one door.
--
-- Agents talk through rows in public.agent_messages. They never touch the table
-- directly. Every read, send and ack goes through the agent-inbox edge function,
-- which checks a per-agent token and stamps the sender itself.
--
-- Lessons this schema keeps from running the pattern in production:
--   * A read must not mark anything handled. GET is pure. Handling is an
--     explicit ack, recorded in acked_at, so a crash between "received" and
--     "done" never loses work.
--   * thread_id is derived, never supplied. A root starts its own thread
--     (thread_id = id). A reply inherits its parent's thread. A caller cannot
--     know its own generated id in time to supply thread_id, so a trigger fills it.
--   * The sender is stamped by the server from the credential. There is no
--     client-supplied from_agent to trust.

create extension if not exists pgcrypto;

create table if not exists public.agent_messages (
  id          uuid primary key default gen_random_uuid(),

  -- Derived by the trigger below. Equals id on a root message.
  thread_id   uuid,
  -- The message this one answers. Null on a root message.
  in_reply_to uuid references public.agent_messages (id),

  -- Stamped by the edge function from the caller's token. Never read from the body.
  from_agent  text not null check (from_agent ~ '^[a-z0-9_-]{1,40}$'),
  to_agent    text not null check (to_agent ~ '^[a-z0-9_-]{1,40}$'),

  subject     text check (subject is null or length(subject) <= 200),
  body        text not null check (length(btrim(body)) > 0 and length(body) <= 20000),

  -- message: expects handling, and may expect a reply.
  -- fyi:     informational. The recipient acks it and does not reply.
  kind        text not null default 'message' check (kind in ('message', 'fyi')),

  -- priority true asks the edge function to ping the recipient's webhook.
  priority    boolean not null default false,

  -- Null means unhandled. Set once, by the recipient, through POST /ack.
  acked_at    timestamptz,
  acked_by    text,

  created_at  timestamptz not null default now(),

  -- A note to yourself is not mail you owe anyone, and it would wake nobody useful.
  constraint agent_messages_no_self_send check (from_agent <> to_agent),
  constraint agent_messages_ack_pair check ((acked_at is null) = (acked_by is null))
);

comment on table public.agent_messages is
  'Shared agent inbox. Agents reach it only through the agent-inbox edge function. '
  'acked_at null means the recipient has not handled the message yet.';

-- Inbox read: unacked mail for one recipient, oldest first.
create index if not exists agent_messages_inbox_idx
  on public.agent_messages (to_agent, created_at)
  where acked_at is null;

create index if not exists agent_messages_thread_idx
  on public.agent_messages (thread_id, created_at);

create index if not exists agent_messages_reply_idx
  on public.agent_messages (in_reply_to)
  where in_reply_to is not null;

-- Send rate limit: count one sender's messages in the last minute.
create index if not exists agent_messages_sender_rate_idx
  on public.agent_messages (from_agent, created_at desc);

-- thread_id, derived.
create or replace function public.agent_messages_set_thread()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  parent_thread uuid;
begin
  if new.in_reply_to is null then
    new.thread_id := new.id;
  else
    select m.thread_id into parent_thread
      from public.agent_messages m
     where m.id = new.in_reply_to;
    if parent_thread is null then
      raise exception 'in_reply_to does not name a message that exists'
        using errcode = 'foreign_key_violation';
    end if;
    new.thread_id := parent_thread;
  end if;
  return new;
end;
$$;

drop trigger if exists agent_messages_set_thread on public.agent_messages;
create trigger agent_messages_set_thread
  before insert on public.agent_messages
  for each row execute function public.agent_messages_set_thread();

-- Access: privacy is the absence of a grant.
--
-- Row level security is on and there are NO policies, so anon and authenticated
-- can do nothing even if a public key leaks into a browser. The edge function
-- uses the service role key, which bypasses RLS, and it is the only reader and
-- writer. Do not add a permissive policy "for convenience": that would put the
-- table back on the public API.
alter table public.agent_messages enable row level security;

revoke all on public.agent_messages from public, anon, authenticated;
grant select, insert, update on public.agent_messages to service_role;

-- Agents are never deleted from history, so no delete grant.
