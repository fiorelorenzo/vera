set local role vera_keeper;

-- A new device of a known person is let in at once, with the delicate things closed until a device of before says yes,
-- or for a week: the hold that coming back by mail put on the whole account is now on the device that entered.
alter table session add column held_until timestamptz;
-- What the question to a device of before says of a new one, kept only while it waits: the system it says it runs,
-- and the network it came from, to tell whether it is the one the person asking is on.
alter table session add column system text check (system in ('mac', 'windows', 'linux', 'iphone', 'android'));
alter table session add column entered_from text;

-- Whoever is held today, for having come back by mail, stays held: every device of theirs until the same hour. A way
-- in made since they came back goes with it: it is the mailbox's, and would get in with nothing held.
update session s set held_until = a.held_until from account a
where a.id = s.account_id and a.held_until > now();
delete from passkey p using account a
where a.id = p.account_id and a.held_until > now() and p.made_at >= a.held_ways_since;
delete from identity i using account a
where a.id = i.account_id and a.held_until > now() and i.made_at >= a.held_ways_since;

-- The six numbers mailed to whoever asks to get in, or to a person who is in and proves their mailbox again. Kept by
-- the hash of what alone may type them: the secret of the app that asked, or the session.
create table numbers (
	asked_by bytea primary key,
	email text not null,
	code bytea not null check (octet_length(code) = 32),
	-- Wrong ones left before they are gone.
	tries int not null,
	-- Typed right: what is left to say, as a name, is said with them.
	proven boolean not null default false,
	session_id uuid references session on delete cascade,
	expires_at timestamptz not null default now() + interval '10 minutes'
);
create index numbers_expired on numbers (expires_at);
create index numbers_session on numbers (session_id);

-- Every set of numbers mailed in the last day: what one mailbox is sent is counted here, by every server process and
-- after a restart.
create table numbers_sent (
	id uuid primary key,
	-- Who is counted, by a hash.
	counted bytea not null check (octet_length(counted) = 32),
	sent_at timestamptz not null default now()
);
create index numbers_sent_counted on numbers_sent (counted, sent_at);

-- A device that signed itself out, so that coming back it is not a new one: it comes back as it left, held or not.
create table known_device (
	token bytea primary key,
	account_id uuid not null references account on delete cascade,
	held_until timestamptz,
	made_at timestamptz not null default now()
);
create index known_device_account on known_device (account_id);

alter table numbers enable row level security;
alter table known_device enable row level security;
alter table numbers_sent enable row level security;
create policy gate_all on numbers to vera_gate using (true) with check (true);
create policy gate_all on numbers_sent to vera_gate using (true) with check (true);
create policy gate_all on known_device to vera_gate using (true) with check (true);
grant select, insert, update, delete on numbers, numbers_sent, known_device to vera_gate;

-- A device that is held gets no token for a computer: what it asks for is held with it.
create or replace function hold_session(asked uuid) returns boolean language plpgsql security definer
set search_path = public, pg_temp as $$
begin
	perform 1 from session where id = asked and account_id = me() and expires_at > now()
		and coalesce(held_until <= now(), true) for share;
	return found;
end $$;

-- The devices of a person hear when one of them is new and held, and when a hold is lifted.
create function tell_held() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('held %s', new.account_id));
	return null;
end $$;
revoke execute on function tell_held() from public;
create trigger tell_new after insert on session for each row when (new.held_until is not null)
	execute function tell_held();
create trigger tell_lifted after update of held_until on session for each row
	when (old.held_until is distinct from new.held_until) execute function tell_held();

-- A fingerprint added to an account is said on its other devices, and which device added it is not told to that one.
alter table passkey add column added_on uuid references session on delete set null;
create index passkey_added_on on passkey (added_on);
create trigger tell_finger after insert on passkey for each row execute function tell_held();

-- Coming back by mail with a wait is gone, and the hold it put on the account with it.
drop table way_back;
alter table account drop column held_since, drop column held_ways_since, drop column held_until;
alter table provider_account drop column credential_at;

-- What a code removes when its person ticks the box: every other way in, device and computer. Everything an account
-- has is listed, by the table and the column that name it, with whether it goes: a test holds the list against every
-- reference to `account` in the database, so that a new kind of thing cannot be forgotten.
drop function release_hold(uuid, timestamptz);
drop function remove_every_way(uuid);
drop function strip_account(uuid, timestamptz);
drop function account_kinds();

create function account_kinds() returns table (kind text, by_column text, goes boolean)
language sql immutable as $$
	values
		('session', 'account_id', true),
		('computer', 'account_id', true),
		('runner_token', 'account_id', true),
		('provider_sign_in', 'account_id', true),
		('passkey', 'account_id', true),
		('identity', 'account_id', true),
		('known_device', 'account_id', true),
		('recovery_code', 'account_id', false),
		('invite', 'made_by', false),
		('plan_yes', 'account_id', false),
		('provider_consent', 'account_id', false),
		('secret', 'account_id', false),
		('secret', 'added_by', false),
		('agent', 'account_id', false),
		('permission_default', 'account_id', false),
		('provider_account', 'account_id', false),
		('membership', 'account_id', false),
		('seen', 'account_id', false),
		('conversation', 'author_id', false),
		('secret_use', 'account_id', false),
		('account_kept', 'account_id', false),
		('data_key', 'account_id', false),
		('job_folder', 'account_id', false),
		('model_choice', 'account_id', false)
$$;

create function remove_every_way(who uuid) returns table (kind text, name text)
language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
	thing record;
begin
	for thing in select k.kind, k.by_column from account_kinds() k where k.goes loop
		return query execute format(
			'with gone as (delete from %I as t where t.%I = $1 returning to_jsonb(t) ->> ''name'' as name)
			 select %L::text, coalesce(name, '''') from gone',
			thing.kind, thing.by_column, thing.kind
		) using who;
	end loop;
	-- What was half done names its account inside what it keeps: pages, codes on their way to an app, ceremonies.
	delete from flow where state like '%' || who::text || '%';
end $$;

revoke execute on function account_kinds(), remove_every_way(uuid) from public;
grant execute on function remove_every_way(uuid) to vera_gate;
reset role;
