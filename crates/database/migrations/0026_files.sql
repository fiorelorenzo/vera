set local role vera_keeper;

-- A file of a conversation, sent by its person or made by their agent. It is read by who reads the conversation and
-- erased with it. Before a message or the agent's own event holds it, only whoever sent it sees it.
create table file (
	conversation_id uuid not null references conversation on delete cascade,
	id uuid not null,
	name text not null check (name <> '' and octet_length(name) <= 200),
	bytes bigint not null check (bytes between 0 and 26214400),
	-- What its content showed it to be: nothing while not all of it is here.
	media text check (media in ('png', 'jpeg', 'gif', 'webp', 'pdf', 'other')),
	-- The account that sent it: it counts in what that account may keep.
	by uuid not null,
	agent boolean not null,
	-- An event of the conversation holds it.
	shown boolean not null default false,
	made_at timestamptz not null default now(),
	primary key (conversation_id, id),
	check (media is not null or not shown)
);
create index file_by on file (by);

-- Its content, in the parts it arrived in, so that a slow line goes on from where it was cut.
create table file_part (
	conversation_id uuid not null,
	file_id uuid not null,
	from_byte bigint not null check (from_byte >= 0),
	bytes bytea not null check (octet_length(bytes) between 1 and 1048576),
	primary key (conversation_id, file_id, from_byte),
	foreign key (conversation_id, file_id) references file on delete cascade
);

-- The files of a message, as the protocol writes them.
alter table event add column files text check (octet_length(files) <= 8192);
alter table event add constraint event_files check (files is null or what = 'said');

alter table file enable row level security;
alter table file_part enable row level security;

create policy seen on file for select to vera_app
	using ((shown or by = me()) and exists (select from conversation c where c.id = conversation_id));
create policy added on file for insert to vera_app with check (
	by = me() and exists (
		select from conversation c where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach)
	)
);
create policy changed on file for update to vera_app using (
	by = me() and exists (
		select from conversation c where c.id = conversation_id and may_write(c.space_id, c.author_id, c.reach)
	)
);
-- What was sent and never held by an event is its sender's to throw away.
create policy removed on file for delete to vera_app using (by = me() and not shown);

create policy seen on file_part for select to vera_app using (
	exists (select from file f where f.conversation_id = file_part.conversation_id and f.id = file_id)
);
create policy added on file_part for insert to vera_app with check (
	exists (
		select from file f
		where f.conversation_id = file_part.conversation_id and f.id = file_id and f.by = me() and f.media is null
	)
);

-- What an account keeps in files, in every conversation, also the ones it no longer sees.
create function files_kept() returns bigint language sql stable security definer set search_path = public, pg_temp
	as $$ select coalesce(sum(bytes), 0)::bigint from file where by = me() $$;
revoke execute on function files_kept() from public;
grant execute on function files_kept() to vera_app;

grant select, insert, delete on file to vera_app;
grant update (name, media, shown) on file to vera_app;
grant select, insert on file_part to vera_app;
reset role;
