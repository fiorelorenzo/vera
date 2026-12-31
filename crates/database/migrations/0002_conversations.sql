-- Nobody makes tables or functions here but the migrations.
revoke create on schema public from public;
set local role vera_keeper;

-- Postgres lets everybody call a new function. Here only who needs one does.
revoke execute on function me(), my_role(uuid) from public;
grant execute on function me(), my_role(uuid) to vera_app;

-- A sign-in that lasts. The token is given once and only its hash is kept, so a copy of this table opens nothing.
create table session (
	id uuid primary key,
	token bytea not null unique,
	account_id uuid not null references account on delete cascade,
	made_at timestamptz not null default now(),
	expires_at timestamptz not null default now() + interval '30 days'
);
create index session_account on session (account_id);
alter table session enable row level security;
create policy gate_all on session to vera_gate using (true) with check (true);
grant select, insert, update, delete on session to vera_gate;

create table conversation (
	id uuid primary key,
	space_id uuid not null references space on delete cascade,
	-- No cascade: what becomes of what somebody started in a team is for whoever erases accounts to decide.
	author_id uuid not null references account,
	title text not null check (char_length(title) <= 200),
	reach text not null check (reach in ('private', 'space', 'opened')),
	-- The number of its last event. Raising it takes the row, which is what leaves no gap between numbers.
	last bigint not null default 0,
	-- The message of the answer being written, if there is one.
	writing uuid,
	at timestamptz not null default now()
);
create index conversation_space on conversation (space_id);

create table event (
	conversation_id uuid not null references conversation on delete cascade,
	n bigint not null check (n > 0),
	at timestamptz not null default clock_timestamp(),
	what text not null check (what in ('said', 'began', 'ended')),
	message_id uuid not null,
	author_kind text check (author_kind in ('person', 'agent')),
	author_id uuid,
	text text check (octet_length(text) <= 262144),
	how text check (how in ('done', 'stopped', 'failed')),
	primary key (conversation_id, n),
	check (case what
		when 'said' then author_kind is not null and author_id is not null and text is not null and how is null
		when 'began' then author_kind is not distinct from 'agent' and author_id is not null and text is null and how is null
		else author_kind is null and author_id is null and text is not null and how is not null
	end)
);
-- A message is written once and ends once in its conversation: sending it again cannot make a second.
create unique index event_started on event (conversation_id, message_id) where what <> 'ended';
create unique index event_ended on event (conversation_id, message_id) where what = 'ended';

-- The text so far of the answer being written, in the parts it arrived in. Gone when the answer ends.
create table draft (
	conversation_id uuid not null references conversation on delete cascade,
	-- How many bytes of UTF-8 come before it.
	from_byte bigint not null check (from_byte >= 0),
	text text not null check (text <> ''),
	primary key (conversation_id, from_byte)
);

-- access::allows, said again for the database. A null, from somebody who is not in the space, is a no.
create function may_read(space uuid, author uuid, reach text) returns boolean language sql stable
	as $$ select case reach
		when 'private' then author = me() and my_role(space) in ('owner', 'admin', 'member')
		when 'space' then my_role(space) in ('owner', 'admin', 'member')
		else my_role(space) is not null
	end $$;
create function may_write(space uuid, author uuid, reach text) returns boolean language sql stable
	as $$ select my_role(space) in ('owner', 'admin', 'member') and (author = me() or reach <> 'private') $$;
revoke execute on function may_read(uuid, uuid, text), may_write(uuid, uuid, text) from public;
grant execute on function may_read(uuid, uuid, text), may_write(uuid, uuid, text) to vera_app;

alter table conversation enable row level security;
alter table event enable row level security;
alter table draft enable row level security;

create policy seen on conversation for select to vera_app using (may_read(space_id, author_id, reach));
create policy started on conversation for insert to vera_app
	with check (author_id = me() and may_write(space_id, author_id, reach));
create policy written on conversation for update to vera_app using (may_write(space_id, author_id, reach));

-- What is in a conversation is seen by who sees it: the rules of `conversation` apply inside these queries too.
create policy seen on event for select to vera_app
	using (exists (select from conversation c where c.id = conversation_id));
create policy added on event for insert to vera_app with check (
	(author_kind is distinct from 'person' or author_id = me())
	and exists (
		select from conversation c
		where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach)
			-- Only the answer being written can end.
			and (what <> 'ended' or c.writing = message_id)
	)
);
create policy seen on draft for select to vera_app
	using (exists (select from conversation c where c.id = conversation_id));
create policy added on draft for insert to vera_app with check (
	exists (select from conversation c where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach))
);
create policy dropped on draft for delete to vera_app using (
	exists (select from conversation c where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach))
);

-- `vera_gate` gets nothing here: it knows who people are and cannot read what they write.
grant select, insert on conversation, event to vera_app;
grant update (last, writing, at) on conversation to vera_app;
grant select, insert, delete on draft to vera_app;

-- Server processes tell each other what changed with NOTIFY, sent by the tables themselves so that no way of writing
-- forgets it. Ids and numbers only, never what people wrote: any role of this database could listen.
create function tell_conversation() returns trigger language plpgsql as $$
declare
	it conversation;
begin
	if tg_op = 'DELETE' then it := old; else it := new; end if;
	perform pg_notify('vera', format('conversation %s %s', it.space_id, it.id));
	return null;
end $$;
create trigger tell_there after insert or delete on conversation for each row execute function tell_conversation();
create trigger tell_changed after update of title, reach, space_id on conversation for each row
	execute function tell_conversation();

create function tell_event() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('event %s', new.conversation_id));
	return null;
end $$;
create trigger tell after insert on event for each row execute function tell_event();

create function tell_draft() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('piece %s %s', new.conversation_id, new.from_byte));
	return null;
end $$;
create trigger tell after insert on draft for each row execute function tell_draft();

create function tell_membership() returns trigger language plpgsql as $$
begin
	if tg_op <> 'INSERT' then perform pg_notify('vera', format('membership %s', old.account_id)); end if;
	if tg_op <> 'DELETE' then perform pg_notify('vera', format('membership %s', new.account_id)); end if;
	return null;
end $$;
create trigger tell after insert or update or delete on membership for each row execute function tell_membership();

create function tell_session() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('session %s', old.id));
	return null;
end $$;
-- Closing is deleting. A change of the end of a session is seen when a device connects.
create trigger tell after delete on session for each row execute function tell_session();
-- Triggers need nobody's right to call them.
revoke execute on function tell_conversation(), tell_event(), tell_draft(), tell_membership(), tell_session() from public;
reset role;
