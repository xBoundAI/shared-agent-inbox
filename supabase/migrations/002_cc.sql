-- cc: one owner, plus copies for agents who should see a message.
--
-- A copy is its own row, so each cc agent has its own unread mail and its own ack.
--   * It is always an FYI, and an FYI cannot be answered, so a copy cannot start a loop.
--   * It has a thread of its own (in_reply_to is null), so it opens no door to the
--     conversation the message came from.
--
-- Apply this BEFORE deploying the function that goes with it: the function reads
-- these columns on every call.

alter table public.agent_messages
  -- Who was copied. The same list on the message and on each copy.
  add column if not exists cc       text[] not null default '{}',
  -- On a copy: the message it is a copy of, and the agent who owns that message.
  add column if not exists cc_of    uuid references public.agent_messages (id),
  add column if not exists cc_owner text;

alter table public.agent_messages drop constraint if exists agent_messages_cc_max;
alter table public.agent_messages add constraint agent_messages_cc_max
  check (cardinality(cc) <= 5);

alter table public.agent_messages drop constraint if exists agent_messages_copy_shape;
alter table public.agent_messages add constraint agent_messages_copy_shape
  check (
    (cc_of is null and cc_owner is null)
    or (cc_of is not null and cc_owner is not null and kind = 'fyi' and not priority and in_reply_to is null)
  );

-- The function checks for a duplicate before it inserts. Two retries at the same
-- moment can both pass that check, so these refuse the second one, copies and all.
-- They cover only messages sent with cc, so rows from before this change cannot
-- make the migration fail.
create unique index if not exists agent_messages_cc_root_once_idx
  on public.agent_messages (from_agent, to_agent, md5(body))
  where cc_of is null and in_reply_to is null and acked_at is null and cardinality(cc) > 0;

create unique index if not exists agent_messages_cc_reply_once_idx
  on public.agent_messages (thread_id, from_agent, to_agent, md5(body))
  where cc_of is null and in_reply_to is not null and cardinality(cc) > 0;
