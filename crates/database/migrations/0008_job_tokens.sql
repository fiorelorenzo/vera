set local role vera_keeper;

-- A token a computer is given with a conversation: for that conversation only, while the computer holds it.
alter table runner_token add column conversation_id uuid references conversation on delete cascade;
alter table runner_token add column computer_id uuid references computer on delete cascade;
create index runner_token_conversation on runner_token (conversation_id) where conversation_id is not null;
grant select (conversation_id, computer_id), update (providers, made_at, expires_at) on runner_token to vera_app;

-- Taken back at once when the conversation goes to another computer, or to none, or starts anew on the same one.
create function take_job_tokens() returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
	delete from runner_token where conversation_id = old.id;
	return null;
end $$;
revoke execute on function take_job_tokens() from public;
create trigger job_moved after update of computer_id, lease, agent_id on conversation for each row
	when (old.computer_id is distinct from new.computer_id or old.lease <> new.lease
		or old.agent_id is distinct from new.agent_id)
	execute function take_job_tokens();

-- The model an agent works with, as omp names it. Without one it is the first of its person's that works.
alter table agent add column model text check (model ~ '^[^/]+/.');

-- A computer is not a session: signing a device out leaves the tokens of the jobs, which a computer only gets again
-- if it holds the conversation. Removing the computer takes them.
create or replace function take_back_tokens() returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
	delete from runner_token where account_id in (select account_id from gone) and conversation_id is null;
	return null;
end $$;

-- A person said yes to their own model plan being used for the words they write in a team's conversations, while the
-- team has none of its own to pay with.
create table plan_yes (
	account_id uuid not null references account on delete cascade,
	space_id uuid not null references space on delete cascade,
	made_at timestamptz not null default now(),
	primary key (account_id, space_id)
);
alter table plan_yes enable row level security;
create policy mine on plan_yes to vera_app using (account_id = me()) with check (account_id = me());
grant select, insert, delete on plan_yes to vera_app;

-- The yes goes with the membership: who leaves a team and comes back is asked again.
create function take_plan_yes() returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
	delete from plan_yes where account_id = old.account_id and space_id = old.space_id;
	return null;
end $$;
revoke execute on function take_plan_yes() from public;
create trigger take_plan_yes after delete on membership for each row execute function take_plan_yes();

-- Taken back, however it went, it stops the answers under way on it.
create function take_team_tokens() returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
	delete from runner_token t using conversation c
	where t.conversation_id = c.id and t.account_id = old.account_id and c.space_id = old.space_id;
	return null;
end $$;
revoke execute on function take_team_tokens() from public;
create trigger take_team_tokens after delete on plan_yes for each row execute function take_team_tokens();
reset role;
