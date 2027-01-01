set local role vera_keeper;

-- Coming back after losing every way in: codes kept on paper, or a mail and a wait. What is done to the account
-- afterwards is written where it is done, in `vera_database::way_back`.

-- When the codes were made, so that settings can say there are none yet, and when one was last used, which every
-- device says for a few days. `held_since`: after coming back by mail, what
-- was put in the vault before `held_since` is not opened until `held_until`, and only a way in made before
-- `held_ways_since` ends that: coming back by mail again while held moves the first and not the second.
alter table account
	add column codes_made_at timestamptz,
	add column code_used_at timestamptz,
	add column held_since timestamptz,
	add column held_ways_since timestamptz,
	add column held_until timestamptz,
	-- After a code removed every other way in, no new codes until then: the sheet's other codes stay good, so that
	-- whoever was removed and has a copy can answer.
	add column codes_wait_until timestamptz,
	-- For a few days after a code is used, only a way in from before it makes new codes or removes the ways of
	-- before: the sheet stays good for whoever else has it.
	add column code_guard_since timestamptz,
	add column code_guard_until timestamptz,
	add constraint held_for_a_time
		check ((held_since is null) = (held_until is null) and (held_since is null) = (held_ways_since is null));

-- When a person last put the credential of a model account there: a renewal by the server does not count.
alter table provider_account add column credential_at timestamptz not null default now();

-- The codes of an account, each used once. Only their hashes.
create table recovery_code (
	account_id uuid not null references account on delete cascade,
	code bytea not null check (octet_length(code) = 32),
	made_at timestamptz not null default now(),
	used_at timestamptz,
	primary key (account_id, code)
);

-- A request to come back by mail, one at a time for an account. The server mails the warning first, and the day starts
-- when it has left; then the link.
create table way_back (
	account_id uuid primary key references account on delete cascade,
	asked_at timestamptz not null default now(),
	-- From where it was asked, for the person to judge.
	address text not null,
	browser text,
	-- The link is not sent before this. Nothing until the warning has left.
	ready_at timestamptz,
	-- Of the links that say "it was not me", one for each mail tried: a mail reported lost may have arrived, so each
	-- works until the request is over.
	stops bytea[] not null default '{}',
	-- Of the link that lets in, once it is sent, and when it stops working.
	link bytea unique check (octet_length(link) = 32),
	link_expires_at timestamptz,
	-- How often the mail that is due was tried, and not before when it is tried again.
	tries int not null default 0,
	next_try_at timestamptz not null default now(),
	-- Somebody said it was not them: no new request for a while.
	refused_at timestamptz,
	check ((link is null) = (link_expires_at is null))
);

alter table recovery_code enable row level security;
alter table way_back enable row level security;
create policy gate_all on recovery_code to vera_gate using (true) with check (true);
create policy gate_all on way_back to vera_gate using (true) with check (true);
grant select, insert, update, delete on recovery_code, way_back to vera_gate;
-- Everything an account has, by the table and the column that name it. A test holds this against every reference to
-- `account` in the database, so that a new kind of thing cannot be forgotten.
--
-- `born`: the column that says when a row was made; those made while the account was held go when a way of before
-- wins. `always`: every row goes, at any removal. With neither, it stays, for the reason beside it.
create function account_kinds() returns table (kind text, by_column text, born text, always boolean)
language sql immutable as $$
	values
		('session', 'account_id', null, true),
		('computer', 'account_id', null, true),
		('runner_token', 'account_id', null, true),
		('provider_sign_in', 'account_id', null, true),
		('passkey', 'account_id', 'made_at', false),
		('identity', 'account_id', 'made_at', false),
		('recovery_code', 'account_id', 'made_at', false),
		('invite', 'made_by', 'made_at', false),
		('plan_yes', 'account_id', 'made_at', false),
		('provider_consent', 'account_id', 'at', false),
		-- Model accounts go with their credential: `provider_account` follows `secret`.
		('secret', 'account_id', 'made_at', false),
		('secret', 'added_by', 'made_at', false),
		('agent', 'account_id', 'made_at', false),
		('provider_account', 'account_id', null, false),
		-- Not born while held: invitations are refused, and so is taking one.
		('membership', 'account_id', null, false),
		-- How far the person has read.
		('seen', 'account_id', null, false),
		-- What was said stays said; what was done to a secret stays written; a count and a key of the server.
		('conversation', 'author_id', null, false),
		('secret_use', 'account_id', null, false),
		('account_kept', 'account_id', null, false),
		('data_key', 'account_id', null, false),
		-- Ended by whoever ends the request, not by what it leaves.
		('way_back', 'account_id', null, false)
$$;

-- Removes from an account what was born since `since`, or, with nothing, every device, computer and way in: one
-- statement of the caller's transaction, that has nothing to refuse. Says what went, by kind and name.
create function strip_account(who uuid, since timestamptz) returns table (kind text, name text)
language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
	thing record;
begin
	if since is not null then
		insert into secret_use (secret_id, account_id, space_id, added_by, name, who, what)
		select s.id, s.account_id, s.space_id, s.added_by, s.name, strip_account.who, 'removed' from secret s
		where (s.account_id = strip_account.who or s.added_by = strip_account.who) and s.made_at >= since;
		return query select 'model'::text, s.name from secret s
			where s.account_id = strip_account.who and s.kind = 'provider_account' and s.made_at >= since;
	end if;
	for thing in
		select k.kind, k.by_column, k.born, k.always from account_kinds() k
		where k.always or (since is not null and k.born is not null)
			or (since is null and k.kind in ('passkey', 'identity'))
	loop
		return query execute format(
			'with gone as (delete from %I as t where t.%I = $1 %s returning to_jsonb(t) ->> ''name'' as name)
			 select %L::text, coalesce(name, '''') from gone',
			thing.kind, thing.by_column,
			case when since is null or thing.always then '' else format('and t.%I >= $2', thing.born) end,
			thing.kind
		) using who, since;
	end loop;
	-- What was half done names its account inside what it keeps: pages, codes on their way to an app, ceremonies.
	delete from flow where state like '%' || who::text || '%';
end $$;

-- A way in made at `made` was used: if the account is held and the way is of before, the hold ends and what was born
-- since goes. No row when it was not so; otherwise at least the row 'released'.
create function release_hold(owner uuid, made timestamptz) returns table (kind text, name text)
language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
	since timestamptz;
begin
	select a.held_ways_since into since from account a
	where a.id = owner and a.held_until > now() and a.held_ways_since > made for update;
	if since is null then
		return;
	end if;
	return query select 'released'::text, ''::text;
	return query select s.kind, s.name from strip_account(owner, since) s;
	update account a set held_since = null, held_ways_since = null, held_until = null where a.id = owner;
end $$;

-- The box beside a code: every other device, computer and way in.
create function remove_every_way(who uuid) returns table (kind text, name text)
language sql security definer set search_path = public, pg_temp
as $$ select * from strip_account(who, null) $$;

-- What the role that knows who people are can remove through them: what was born in a hold, or every way in. This
-- assumes an honest server: one that lies could move a hold back and erase a vault, as it can already erase the whole
-- account.
revoke execute on function account_kinds(), strip_account(uuid, timestamptz), release_hold(uuid, timestamptz),
	remove_every_way(uuid) from public;
grant execute on function release_hold(uuid, timestamptz), remove_every_way(uuid) to vera_gate;
reset role;
