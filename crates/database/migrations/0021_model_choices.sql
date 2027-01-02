set local role vera_keeper;

-- Which models do each kind of work: what a person chose for themselves, and for an agent of theirs that has its own.
create table model_choice (
	account_id uuid not null references account on delete cascade,
	agent_id uuid references agent on delete cascade,
	profile text not null check (profile in ('fast', 'balanced', 'best')),
	-- The chains changed by hand, as JSON: accounts by id and models by name. The other kinds follow the profile.
	chains text not null check (octet_length(chains) <= 16384),
	-- Whether the chains nobody made by hand may go on with what is paid by use when the plans cannot. One answer for
	-- all the person's agents, so it is on their own row alone.
	paid_goes_on boolean not null default false check (agent_id is null or not paid_goes_on),
	-- When it was last chosen.
	made_at timestamptz not null default now(),
	unique nulls not distinct (account_id, agent_id)
);
alter table model_choice enable row level security;
-- The person alone, never an agent that acts for them, and only of an agent they can see.
create policy mine on model_choice to vera_app
	using (account_id = me() and acting() is null)
	with check (account_id = me() and acting() is null
		and (agent_id is null or exists (select from agent a where a.id = agent_id)));
grant select, insert, update, delete on model_choice to vera_app;

-- A choice holds for every conversation the person's computers have.
create function tell_choice() returns trigger language plpgsql as $$
begin
	if tg_op = 'DELETE' then
		perform pg_notify('vera', format('models %s', old.account_id));
	else
		perform pg_notify('vera', format('models %s', new.account_id));
	end if;
	return null;
end $$;
revoke execute on function tell_choice() from public;
create trigger tell after insert or update or delete on model_choice for each row execute function tell_choice();

-- The one model an agent had, and the one that decided in auto, are kinds of work like the others.
alter table agent drop column model;
drop trigger tell on permission_default;
drop function tell_judge();
alter table permission_default drop column model;

-- The token of a job names the accounts of its chains and no others, and which of them a turn of the conversation has,
-- one for each model of its own chain: with nothing to pass to, what stops it is said where it is refused.
alter table runner_token add column own uuid[] not null default '{}';
grant select (own), update (secrets, own) on runner_token to vera_app;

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
		('way_back', 'account_id', null, false),
		-- Where a job was to work: a path, of no use without a computer of theirs that shares it.
		('job_folder', 'account_id', null, false),
		('model_choice', 'account_id', 'made_at', false)
$$;
reset role;
