set local role vera_keeper;

-- A computer let in by its code is a computer, with a token of its own, and never a sign-in of its person.
delete from session where kind = 'headless';
alter table session drop constraint session_kind_check;
alter table session add constraint session_kind_check check (kind in ('desktop', 'phone'));
alter table session drop column let_in_by;

-- An agent belongs to a person or to a space. It acts for a person with their rights, never more.
create table agent (
	id uuid primary key,
	name text not null check (name <> '' and char_length(name) <= 100),
	-- As the protocol writes a `Look`.
	look text not null check (octet_length(look) <= 4096),
	account_id uuid references account on delete cascade,
	space_id uuid references space on delete cascade,
	made_at timestamptz not null default now(),
	check (num_nonnulls(account_id, space_id) = 1)
);
create index agent_account on agent (account_id);
create index agent_space on agent (space_id);

-- What an agent may do in a space besides less than its person: only read, or nothing.
create table agent_limit (
	agent_id uuid not null references agent on delete cascade,
	space_id uuid not null references space on delete cascade,
	may text not null check (may in ('read', 'nothing')),
	primary key (agent_id, space_id)
);

-- A computer of one person that runs their agents. It joins with a token, of which only the hash is kept.
create table computer (
	id uuid primary key,
	account_id uuid not null references account on delete cascade,
	name text not null check (name <> '' and char_length(name) <= 100),
	token bytea not null unique check (octet_length(token) = 32),
	made_at timestamptz not null default now(),
	-- The sign-in of the device that let it in by its code. No reference: it has to be known after that one is signed
	-- out. Nothing for one the server's administrator let in.
	let_in_by uuid,
	-- The connection that holds it, while it is on.
	line uuid,
	seen_at timestamptz not null default now(),
	-- Since when it has been on, or off.
	since timestamptz not null default now(),
	-- What it said it lacks to wall commands in, as the protocol writes it.
	missing text check (octet_length(missing) <= 4096)
);
create index computer_account on computer (account_id);
create index computer_on on computer (seen_at) where line is not null;

alter table conversation
	add column agent_id uuid references agent on delete set null,
	add column computer_id uuid references computer on delete set null,
	-- Grows each time the conversation is given to a computer: what carries an older one is refused.
	add column lease bigint not null default 0,
	-- The last report of the computer that was applied, of this lease.
	add column reported bigint not null default 0,
	-- Bytes its computers have made the server keep, in events and in details.
	add column kept bigint not null default 0,
	-- What the computer says is happening now, as the protocol writes `Progress`.
	add column progress text check (octet_length(progress) <= 65536),
	-- The number of the event that last ended a turn, or the work of a computer that lost it: a stop asked before it
	-- was for work that is over.
	add column turned bigint not null default 0,
	-- Something runs behind the work, as the last `behind` event said.
	add column behind boolean not null default false;
create index conversation_computer on conversation (computer_id);
create index conversation_agent on conversation (agent_id);

-- What happens besides words is kept as the protocol writes it.
alter table event drop constraint event_what_check;
alter table event drop constraint event_check;
alter table event alter column message_id drop not null;
alter table event add column body text check (octet_length(body) <= 1048576);
alter table event add constraint event_what_check check (what in ('said', 'began', 'ended', 'work'));
alter table event add constraint event_shape check (case what
	when 'said' then message_id is not null and body is null
		and author_kind is not null and author_id is not null and text is not null and how is null
	when 'began' then message_id is not null and body is null
		and author_kind is not distinct from 'agent' and author_id is not null and text is null and how is null
	when 'ended' then message_id is not null and body is null
		and author_kind is null and author_id is null and text is not null and how is not null
	else message_id is null and body is not null
		and author_kind is null and author_id is null and text is null and how is null
end);

-- What a person asked for in a conversation: it goes to its computer until the computer says it is done, and stays so
-- that asking again does nothing again. The id is the message, for words, and the action for the rest.
create table command (
	conversation_id uuid not null references conversation on delete cascade,
	id uuid not null,
	-- In the order they were asked, which within a conversation is the order of the writes, one at a time.
	seq bigint generated always as identity,
	-- As the protocol writes an `Order`. Nothing once done, or when the server did it alone.
	what text check (octet_length(what) <= 2097152),
	-- It is a message, which the agent reads or not: what became of it.
	words boolean not null default false,
	fate text check (fate in ('heard', 'removed', 'unread')),
	by uuid not null,
	-- It may have reached a computer.
	sent boolean not null default false,
	done boolean not null default false,
	-- A message that waits for its author to send it: no computer is given it until then.
	held boolean not null default false,
	-- The id its order goes by when it was sent again after being held: a computer takes each id once.
	resent uuid,
	primary key (conversation_id, id)
);
create index command_waiting on command (conversation_id, seq) where not done;

-- The helpers at work, which somebody has to end when their computer is gone.
create table helper (
	conversation_id uuid not null references conversation on delete cascade,
	helper text not null check (char_length(helper) <= 200),
	kind text not null,
	about text,
	primary key (conversation_id, helper)
);

-- A permission or a question. Its content is in the events: here only whether it still waits.
create table request (
	id uuid primary key,
	conversation_id uuid not null references conversation on delete cascade,
	question boolean not null,
	closed boolean not null default false,
	-- A yes is for one call: the whole session is not offered.
	once boolean not null default false,
	-- For a permission whose input is not all shown: the step whose whole input it is, its SHA-256, and whether the
	-- author has been given that very input. No yes before.
	step text check (char_length(step) <= 200),
	hash text check (char_length(hash) <= 64),
	opened boolean not null default false
);
create index request_open on request (conversation_id) where not closed;

-- The steps of the work: only of one of these is the whole input or output kept.
create table step (
	conversation_id uuid not null references conversation on delete cascade,
	step text not null check (char_length(step) <= 200),
	ended boolean not null default false,
	primary key (conversation_id, step)
);

-- What the computers have made the server keep for an account, over all its conversations. Counted by the trigger.
create table account_kept (
	account_id uuid primary key references account on delete cascade,
	kept bigint not null
);
alter table account_kept enable row level security;

create function count_kept() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
	if tg_op = 'DELETE' then
		update account_kept set kept = kept - old.kept where account_id = old.author_id;
	elsif new.kept <> old.kept then
		insert into account_kept values (new.author_id, new.kept - old.kept)
			on conflict (account_id) do update set kept = account_kept.kept + excluded.kept;
	end if;
	return null;
end $$;
create trigger count_kept after update of kept or delete on conversation for each row execute function count_kept();

create function kept_by_me() returns bigint language sql stable security definer set search_path = public, pg_temp
	as $$ select coalesce((select kept from account_kept where account_id = me()), 0) $$;
revoke execute on function count_kept(), kept_by_me() from public;
grant execute on function kept_by_me() to vera_app;

-- The whole of a long input or output of a step, in the parts it arrived in.
create table detail (
	conversation_id uuid not null references conversation on delete cascade,
	step text not null check (char_length(step) <= 200),
	part text not null check (part in ('input', 'output')),
	from_byte bigint not null check (from_byte >= 0),
	text text not null check (text <> '' and octet_length(text) <= 65536),
	primary key (conversation_id, step, part, from_byte)
);

-- The agent that acts in a transaction, when one does.
create function acting() returns uuid language sql stable
	as $$ select nullif(current_setting('app.agent', true), '')::uuid $$;
-- access::allows for an agent: 'all' that its person may, 'read' or 'nothing'. An agent of somebody else and of
-- another space may do nothing.
create function agent_in(space uuid) returns text language sql stable security definer set search_path = public, pg_temp
	as $$ select case
		when acting() is null then 'all'
		when not exists (select from agent a where a.id = acting() and (a.account_id = me() or a.space_id = space))
			then 'nothing'
		else coalesce((select may from agent_limit where agent_id = acting() and space_id = space), 'all')
	end $$;

create or replace function may_read(conversation uuid, space uuid, author uuid, reach text) returns boolean
	language sql stable
	as $$ select agent_in(space) <> 'nothing' and case
		when my_role(space) = 'guest' then opened_to_me(conversation)
		when reach = 'private' then author = me() and my_role(space) is not null
		else my_role(space) is not null
	end $$;
create or replace function may_write(space uuid, author uuid, reach text) returns boolean language sql stable
	as $$ select agent_in(space) = 'all' and my_role(space) in ('owner', 'admin', 'member')
		and (author = me() or reach <> 'private') $$;

-- A limit keeps an agent from working in a space: no computer is given its conversations there, nor told of them.
create function limited(agent uuid, space uuid) returns boolean
	language sql stable security definer set search_path = public, pg_temp
	as $$ select exists (select from agent_limit where agent_id = agent and space_id = space) $$;

-- The computer of a conversation with an agent, chosen now when it has none: one of its author's, the one on for the
-- longest before the ones off. Whoever may write in it may cause it, and only the author's computers are looked at.
create function place(talk uuid) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
	it conversation%rowtype;
	found uuid;
begin
	select * into it from conversation where id = talk for update;
	if it.id is null or it.agent_id is null or not may_write(it.space_id, it.author_id, it.reach)
		or limited(it.agent_id, it.space_id) then
		return null;
	end if;
	if it.computer_id is not null then
		return it.computer_id;
	end if;
	select id into found from computer where account_id = it.author_id
		order by (line is null), since, id limit 1;
	if found is not null then
		update conversation set computer_id = found, lease = lease + 1, reported = 0, progress = null where id = talk;
	end if;
	return found;
end $$;

-- The computer of a conversation, for whoever of the space reads it: they see its name and whether it is on, nothing
-- else. A guest sees the conversation and not where it runs.
create function computer_of(talk uuid)
	returns table (id uuid, name text, there boolean, since timestamptz, missing text)
	language sql stable security definer set search_path = public, pg_temp
	as $$ select c.id, c.name, c.line is not null, c.since, c.missing
		from conversation t join computer c on c.id = t.computer_id
		where t.id = talk and may_read(t.id, t.space_id, t.author_id, t.reach) and my_role(t.space_id) <> 'guest' $$;

revoke execute on function acting(), agent_in(uuid), limited(uuid, uuid), place(uuid), computer_of(uuid) from public;
grant execute on function acting(), agent_in(uuid), limited(uuid, uuid), place(uuid), computer_of(uuid) to vera_app;

alter table agent enable row level security;
alter table agent_limit enable row level security;
alter table computer enable row level security;
alter table command enable row level security;
alter table request enable row level security;
alter table detail enable row level security;
alter table helper enable row level security;
alter table step enable row level security;

create policy seen on agent for select to vera_app
	using (account_id = me() or my_role(space_id) in ('owner', 'admin', 'member'));
create policy made on agent for insert to vera_app
	with check (acting() is null and (account_id = me() or my_role(space_id) in ('owner', 'admin')));
create policy removed on agent for delete to vera_app
	using (acting() is null and (account_id = me() or my_role(space_id) in ('owner', 'admin')));
create policy seen on agent_limit for select to vera_app
	using (exists (select from agent a where a.id = agent_id));
create policy made on agent_limit for insert to vera_app with check (
	acting() is null and exists (
		select from agent a where a.id = agent_id and (a.account_id = me() or my_role(a.space_id) in ('owner', 'admin'))
	)
);
create policy removed on agent_limit for delete to vera_app using (
	acting() is null and exists (
		select from agent a where a.id = agent_id and (a.account_id = me() or my_role(a.space_id) in ('owner', 'admin'))
	)
);

-- A conversation is started with an agent of its author or of its space.
drop policy started on conversation;
create policy started on conversation for insert to vera_app with check (
	author_id = me() and may_write(space_id, author_id, reach)
	and (agent_id is null or exists (
		select from agent a where a.id = agent_id and (a.account_id = me() or a.space_id = conversation.space_id)
	))
);

-- Computers are part of who people are, as sessions: the gate keeps them, and a person sees their own.
create policy gate_all on computer to vera_gate using (true) with check (true);
create policy mine on computer for select to vera_app using (account_id = me());

-- What the agent is asked, and what its computer says it asks and keeps, is the author's alone to write.
create function works_for_me(talk uuid) returns boolean language sql stable as $$ select exists (
	select from conversation c
	where c.id = talk and c.author_id = me() and may_write(c.space_id, c.author_id, c.reach)
) $$;
revoke execute on function works_for_me(uuid) from public;
grant execute on function works_for_me(uuid) to vera_app;

create policy written on command to vera_app
	using (works_for_me(conversation_id)) with check (works_for_me(conversation_id));
create policy seen on request for select to vera_app
	using (exists (select from conversation c where c.id = conversation_id));
create policy added on request for insert to vera_app with check (works_for_me(conversation_id));
create policy changed on request for update to vera_app using (works_for_me(conversation_id));
create policy written on helper to vera_app
	using (works_for_me(conversation_id)) with check (works_for_me(conversation_id));
create policy seen on detail for select to vera_app
	using (exists (select from conversation c where c.id = conversation_id));
create policy added on detail for insert to vera_app with check (works_for_me(conversation_id));
create policy seen on step for select to vera_app
	using (exists (select from conversation c where c.id = conversation_id));
create policy added on step for insert to vera_app with check (works_for_me(conversation_id));
create policy changed on step for update to vera_app using (works_for_me(conversation_id));

-- An agent writes in a conversation and never shows it to anybody.
drop policy made on opening;
create policy made on opening for insert to vera_app with check (
	acting() is null
	and exists (select from conversation c where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach))
	and exists (
		select from membership m
		where m.space_id = opening.space_id and m.account_id = opening.account_id and m.role = 'guest'
	)
);
drop policy unmade on opening;
create policy unmade on opening for delete to vera_app using (
	acting() is null
	and exists (select from conversation c where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach))
);

grant select, insert, delete on agent, agent_limit to vera_app;
grant select (id, account_id, name, line, since, missing) on computer to vera_app;
grant select, insert, update, delete on computer to vera_gate;
grant update (computer_id, lease, reported, progress, kept, turned, behind) on conversation to vera_app;
grant select, insert on command, request, detail, step to vera_app;
grant update (ended) on step to vera_app;
grant update (what, fate, sent, done, held, resent, seq) on command to vera_app;
grant select, insert, delete on helper to vera_app;
grant update (closed, opened) on request to vera_app;

-- Told as the rest: ids and numbers only. An id that is missing is written as zeros.
create function tell_command() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('command %s %s',
		coalesce((select computer_id from conversation where id = new.conversation_id),
			'00000000-0000-0000-0000-000000000000'), new.conversation_id));
	return null;
end $$;
create trigger tell after insert on command for each row execute function tell_command();

create function tell_given() returns trigger language plpgsql as $$
begin
	if old.computer_id is distinct from new.computer_id or old.lease <> new.lease then
		perform pg_notify('vera', format('given %s %s %s',
			coalesce(old.computer_id, '00000000-0000-0000-0000-000000000000'),
			coalesce(new.computer_id, '00000000-0000-0000-0000-000000000000'), new.id));
		perform pg_notify('vera', format('now %s %s', new.space_id, new.id));
	elsif old.progress is distinct from new.progress then
		perform pg_notify('vera', format('now %s %s', new.space_id, new.id));
	end if;
	return null;
end $$;
create trigger tell_given after update of computer_id, lease, progress on conversation for each row
	execute function tell_given();

drop trigger tell_changed on conversation;
create trigger tell_changed after update of title, reach, space_id, agent_id on conversation for each row
	execute function tell_conversation();

-- The conversations a computer has say whether it is on, to whoever sees them. It reads them past their rules, and
-- gives nothing back.
create function tell_computer() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
	it computer;
begin
	if tg_op = 'DELETE' then it := old; else it := new; end if;
	perform pg_notify('vera', format('computer %s %s', it.account_id, it.id));
	perform pg_notify('vera', format('now %s %s', space_id, id)) from conversation where computer_id = it.id;
	return null;
end $$;
create trigger tell_there after insert or delete on computer for each row execute function tell_computer();
create trigger tell_changed after update of name, line, since, missing on computer for each row execute function tell_computer();

create function tell_agent() returns trigger language plpgsql as $$
declare
	it agent;
begin
	if tg_op = 'DELETE' then it := old; else it := new; end if;
	perform pg_notify('vera', format('agent %s %s',
		coalesce(it.account_id, '00000000-0000-0000-0000-000000000000'),
		coalesce(it.space_id, '00000000-0000-0000-0000-000000000000')));
	return null;
end $$;
create trigger tell after insert or update or delete on agent for each row execute function tell_agent();

revoke execute on function tell_command(), tell_given(), tell_computer(), tell_agent() from public;
reset role;
