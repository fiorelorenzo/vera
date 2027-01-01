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
reset role;
