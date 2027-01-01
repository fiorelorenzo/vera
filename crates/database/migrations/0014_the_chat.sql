set local role vera_keeper;

-- A person has one chat with each agent, private. Every other conversation is a job. A chat cannot be deleted or
-- archived: it goes with its space. Without its agent it stays, and is nobody's chat.
alter table conversation
	add column chat boolean not null default false,
	add constraint conversation_chat_private check (not chat or reach = 'private'),
	-- The number of the event that last ended work here, and how it ended.
	add column ended bigint not null default 0,
	add column ending text check (ending in ('done', 'stopped', 'failed'));
create unique index conversation_chat on conversation (author_id, agent_id) where chat;

-- Once: of each person and agent, the oldest private conversation in the person's own space becomes their chat.
update conversation set chat = true where id in (
	select distinct on (c.author_id, c.agent_id) c.id
	from conversation c
		join space s on s.id = c.space_id and s.kind = 'personal'
		left join event e on e.conversation_id = c.id and e.n = 1
	where c.reach = 'private' and c.author_id is not null and c.agent_id is not null
	order by c.author_id, c.agent_id, coalesce(e.at, c.at), c.id
);
grant update (ended, ending) on conversation to vera_app;

-- Every device works out the id of a chat by itself, and only a chat has an id of version 8: nobody else takes it.
drop policy started on conversation;
create policy started on conversation for insert to vera_app with check (
	author_id = me() and may_write(space_id, author_id, reach)
	and (agent_id is null or exists (
		select from agent a where a.id = agent_id and (a.account_id = me() or a.space_id = conversation.space_id)
	))
	and chat = (get_byte(uuid_send(id), 6) >> 4 = 8)
	-- A chat is with an agent, in the agent's space, or in the person's own when the agent is theirs.
	and (not chat or exists (
		select from agent a, space s
		where a.id = conversation.agent_id and s.id = conversation.space_id
			and (a.space_id = s.id or a.space_id is null and s.kind = 'personal')
	))
);

-- A chat is shown to no guest.
drop policy made on opening;
create policy made on opening for insert to vera_app with check (
	acting() is null
	and exists (
		select from conversation c
		where c.id = conversation_id and not c.chat and may_write(c.space_id, c.author_id, c.reach)
	)
	and exists (
		select from membership m
		where m.space_id = opening.space_id and m.account_id = opening.account_id and m.role = 'guest'
	)
);

-- Which conversation a job was started from. Apart from the conversation, so that whoever does not see both reads
-- nothing of it.
create table origin (
	conversation_id uuid primary key references conversation on delete cascade,
	from_id uuid not null references conversation on delete cascade,
	check (from_id <> conversation_id)
);
create index origin_from on origin (from_id);
alter table origin enable row level security;
create policy seen on origin for select to vera_app using (
	exists (select from conversation c where c.id = conversation_id)
	and exists (select from conversation c where c.id = from_id)
);
create policy made on origin for insert to vera_app with check (
	acting() is null and works_for_me(conversation_id)
	and exists (select from conversation c where c.id = from_id)
);
grant select, insert on origin to vera_app;

-- The last event of a conversation that a device of each person has shown: work that ended after it is still in front
-- of them.
create table seen (
	conversation_id uuid not null references conversation on delete cascade,
	account_id uuid not null references account on delete cascade,
	n bigint not null check (n >= 0),
	primary key (conversation_id, account_id)
);
create index seen_account on seen (account_id);
alter table seen enable row level security;
create policy mine on seen to vera_app
	using (account_id = me() and exists (select from conversation c where c.id = conversation_id))
	with check (
		acting() is null and account_id = me() and exists (select from conversation c where c.id = conversation_id)
	);
grant select, insert, update (n) on seen to vera_app;

-- Told to the other devices of the person.
create function tell_seen() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('seen %s %s', new.account_id, new.conversation_id));
	return null;
end $$;
create trigger tell after insert or update on seen for each row execute function tell_seen();

-- The end of work is news of the conversation, told apart from a change of it: its events are passed on first.
create function tell_ended() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('ended %s %s', new.space_id, new.id));
	return null;
end $$;
create trigger tell_ended after update of ended on conversation for each row execute function tell_ended();
revoke execute on function tell_seen(), tell_ended() from public;

reset role;
