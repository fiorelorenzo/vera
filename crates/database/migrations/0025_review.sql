set local role vera_keeper;

-- What a job changed: names and counts as its computer last said them, and the agent's words. Never the content of a
-- file.
create table review (
	conversation_id uuid primary key references conversation on delete cascade,
	-- As the protocol writes a `Review`.
	what text not null check (octet_length(what) <= 1048576),
	at timestamptz not null default now()
);

-- A difference somebody looks at: asked of the computer, and held only until the devices that asked have it.
create table look (
	conversation_id uuid not null references conversation on delete cascade,
	path text not null check (char_length(path) <= 4096),
	whole boolean not null,
	unsaved boolean not null,
	-- As the protocol writes a `FileDiff`, or `null` of JSON when the computer has none to give. Nothing while asked.
	file text check (octet_length(file) <= 8388608),
	asked_at timestamptz not null default now(),
	primary key (conversation_id, path, whole, unsaved)
);

alter table review enable row level security;
alter table look enable row level security;

-- Of the person's disk: their author alone, whoever else reads the conversation.
create policy written on review to vera_app
	using (works_for_me(conversation_id)) with check (works_for_me(conversation_id));
create policy written on look to vera_app
	using (works_for_me(conversation_id)) with check (works_for_me(conversation_id));

grant select, insert, update on review to vera_app;
grant select, insert, update, delete on look to vera_app;

-- The content of a file stays here a minute at most, whoever died waiting for it.
create function forget_looks() returns void language sql security definer set search_path = public, pg_temp
	as $$ delete from look where asked_at < now() - interval '1 minute' $$;
revoke execute on function forget_looks() from public;
grant execute on function forget_looks() to vera_gate;

create function tell_look() returns trigger language plpgsql as $$
begin
	if tg_op = 'INSERT' then
		perform pg_notify('vera', format('look %s %s',
			coalesce((select computer_id from conversation where id = new.conversation_id),
				'00000000-0000-0000-0000-000000000000'), new.conversation_id));
	elsif new.file is not null then
		perform pg_notify('vera', format('looked %s %s',
			(select author_id from conversation where id = new.conversation_id), new.conversation_id));
	end if;
	return null;
end $$;
create trigger tell after insert or update of file on look for each row execute function tell_look();
revoke execute on function tell_look() from public;
reset role;
