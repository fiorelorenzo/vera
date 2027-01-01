set local role vera_keeper;

-- How much an agent does before it asks: what a person wants for new conversations, and the model that decides in auto.
create table permission_default (
	account_id uuid primary key references account on delete cascade,
	mode text not null check (mode in ('auto', 'yolo', 'ask')),
	-- `provider/model`, or a small fast one of the accounts when there is none.
	model text check (model <> '' and char_length(model) <= 200),
	-- When it was last chosen.
	made_at timestamptz not null default now()
);
alter table permission_default enable row level security;
-- The person alone, never an agent that acts for them.
create policy mine on permission_default to vera_app
	using (account_id = me() and acting() is null) with check (account_id = me() and acting() is null);
grant select, insert, update on permission_default to vera_app;

-- The default of whoever starts a conversation, which is its author.
create function default_mode() returns text language sql stable
	as $$ select coalesce((select mode from permission_default where account_id = me()), 'auto') $$;
revoke execute on function default_mode() from public;
grant execute on function default_mode() to vera_app;

alter table conversation add column mode text not null default 'auto' check (mode in ('auto', 'yolo', 'ask'));
alter table conversation alter column mode set default default_mode();
-- Yolo never holds by default where others write: a conversation of a team's space starts in auto.
create function default_alone() returns trigger language plpgsql as $$
begin
	if new.mode = 'yolo' and new.reach = 'space'
		and exists (select from space s where s.id = new.space_id and s.kind = 'team') then
		new.mode := 'auto';
	end if;
	return new;
end $$;
revoke execute on function default_alone() from public;
create trigger default_alone before insert on conversation for each row execute function default_alone();

-- The number of the event that last changed the mode: a looser one chosen without having seen it is not set.
alter table conversation add column mode_changed bigint not null default 0;
grant update (mode, mode_changed) on conversation to vera_app;

-- Only its author changes it, and never an agent: a colleague who writes in it does not decide what it may do.
create function own_mode() returns trigger language plpgsql as $$
begin
	-- Taking yolo away asks nothing of who does it: sharing a conversation and winning back an account do.
	if old.mode = 'yolo' and new.mode = 'auto' then
		return new;
	end if;
	if old.author_id is distinct from me() or acting() is not null then
		raise exception 'only its author changes the mode of a conversation' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger own_mode before update of mode on conversation for each row execute function own_mode();

-- Devices hear it with the conversation, its computer at once: it holds from the next call.
drop trigger tell_changed on conversation;
create trigger tell_changed after update of title, reach, space_id, agent_id, mode on conversation for each row
	execute function tell_conversation();

-- What was chosen while the account was held goes back to the default when a way of before wins: whoever had come back
-- by mail may have loosened it.
create or replace function account_kinds() returns table (kind text, by_column text, born text, always boolean)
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
		('permission_default', 'account_id', 'made_at', false),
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

-- Winning an account back takes yolo off its conversations too, whoever had turned it on.
create or replace function release_hold(owner uuid, made timestamptz) returns table (kind text, name text)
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
	-- Each conversation says that its mode changed, and a looser one chosen before this is not set over it.
	with taken as (
		update conversation set mode = 'auto', last = last + 1, mode_changed = last + 1, at = clock_timestamp()
		where author_id = owner and mode = 'yolo'
		returning id, last
	)
	insert into event (conversation_id, n, what, body)
	select id, last, 'work', json_build_object('what', 'mode', 'mode', 'auto', 'by', owner)::text from taken;
	update account a set held_since = null, held_ways_since = null, held_until = null where a.id = owner;
end $$;

-- A yes is for one call: there is no other kind to tell it from.
alter table request drop column once;

create function tell_mode() returns trigger language plpgsql as $$
begin
	if new.computer_id is not null then
		perform pg_notify('vera', format('mode %s %s', new.computer_id, new.id));
	end if;
	return null;
end $$;
create trigger tell_mode after update of mode on conversation for each row
	when (old.mode is distinct from new.mode) execute function tell_mode();

-- The model that decides holds for every conversation the person's computers have.
create function tell_judge() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('judge %s', new.account_id));
	return null;
end $$;
create trigger tell after insert or update of model on permission_default for each row execute function tell_judge();

revoke execute on function own_mode(), tell_mode(), tell_judge() from public;
reset role;
