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

-- The one model an agent had, and the one that decided in auto, are kinds of work like the others: what was chosen,
-- `provider/model`, goes into the choice on the first account of that provider of whoever it was for. An agent's for its
-- chat and its jobs, the other for the check of permissions.
create function before_choice(person uuid, chosen text) returns json language sql stable as $$
	select json_build_array(json_build_object('account', id, 'model', substr(chosen, strpos(chosen, '/') + 1)))
	from provider_account
	where account_id = person and provider = split_part(chosen, '/', 1) and strpos(chosen, '/') > 0
	order by made_at, id limit 1
$$;
insert into model_choice (account_id, profile, chains)
select account_id, 'balanced', json_build_object('check', before_choice(account_id, model))::text
from permission_default where before_choice(account_id, model) is not null;
-- A team's agent works for each of its members, guests apart.
insert into model_choice (account_id, agent_id, profile, chains)
select theirs.account_id, g.id, 'balanced', (
	select json_object_agg(kind, picks) from (values
		('chat', before_choice(theirs.account_id, g.model)),
		('complex', before_choice(theirs.account_id, g.model)),
		('check', before_choice(theirs.account_id, d.model))
	) as chosen (kind, picks) where picks is not null
)::text
from agent g
join lateral (
	select g.account_id where g.account_id is not null
	union select account_id from membership where space_id = g.space_id and role <> 'guest'
) as theirs on true
left join permission_default d on d.account_id = theirs.account_id
where before_choice(theirs.account_id, g.model) is not null;
drop function before_choice(uuid, text);
alter table agent drop column model;
drop trigger tell on permission_default;
drop function tell_judge();
alter table permission_default drop column model;

-- A job that stopped at the limit of a plan with no model to pass to goes on by itself: when the plan restarts, or once
-- another model can answer. And its person's yes to what is paid by use, for that one alone.
alter table conversation add column resumes_at timestamptz;
-- When the limit reached in the turn under way ends: the job waits for it only if that turn fails.
alter table conversation add column limit_back timestamptz;
-- The account whose limit it is: its own hour coming back is what is waited for, not another model becoming free.
alter table conversation add column limit_of uuid;
alter table conversation add column paid_until timestamptz;
-- How many times in a row the job went on by itself and stopped again: past a few, it waits for its person.
alter table conversation add column resumed smallint not null default 0;
grant update (resumes_at, limit_back, limit_of, paid_until, resumed) on conversation to vera_app;

-- The money is its author's: whoever else writes in the conversation, and an agent, say nothing of it.
create function own_money() returns trigger language plpgsql as $$
begin
	if old.author_id is distinct from me() or acting() is not null then
		raise insufficient_privilege using message = 'only its author says what may be paid';
	end if;
	return new;
end $$;
revoke execute on function own_money() from public;
create trigger own_money before update of paid_until on conversation for each row execute function own_money();
-- The computers of the author look at their jobs again.
create function tell_paid() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('models %s', new.author_id));
	return null;
end $$;
revoke execute on function tell_paid() from public;
create trigger tell_paid after update of paid_until on conversation for each row execute function tell_paid();

drop trigger tell_changed on conversation;
create trigger tell_changed after update of title, reach, space_id, agent_id, resumes_at, paid_until on conversation for each row
	execute function tell_conversation();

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
