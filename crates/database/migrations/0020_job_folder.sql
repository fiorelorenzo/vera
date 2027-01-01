set local role vera_keeper;

-- The folder a job works in, on one of its author's computers, as they chose it. A path on a person's disk: read by
-- them alone, never with the conversation, which others of a space see. A computer that goes leaves the path: whichever
-- the job is given next works in it only if it shares it too.
create table job_folder (
	conversation_id uuid primary key references conversation on delete cascade,
	account_id uuid not null references account on delete cascade,
	computer_id uuid references computer on delete set null,
	path text not null check (char_length(path) between 1 and 4096)
);
create index job_folder_account on job_folder (account_id);
create index job_folder_computer on job_folder (computer_id);
alter table job_folder enable row level security;
create policy seen on job_folder for select to vera_app using (account_id = me());
create policy made on job_folder for insert to vera_app with check (
	account_id = me()
	and exists (select from conversation c where c.id = conversation_id and c.author_id = me())
	and exists (select from computer k where k.id = computer_id and k.account_id = me()));
create policy changed on job_folder for update to vera_app using (account_id = me()) with check (
	account_id = me()
	and exists (select from computer k where k.id = computer_id and k.account_id = me()));
create policy gone on job_folder for delete to vera_app using (account_id = me());
grant select, insert, delete on job_folder to vera_app;
grant update (computer_id, path) on job_folder to vera_app;

-- A folder chosen or taken away after the conversation began holds from its next words: its computer is told, and the
-- devices of its author list it anew.
create function tell_job_folder() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
	talk uuid;
	it conversation%rowtype;
begin
	if tg_op = 'DELETE' then
		talk := old.conversation_id;
	else
		talk := new.conversation_id;
	end if;
	select * into it from conversation where id = talk;
	if it.id is not null then
		if it.computer_id is not null then
			perform pg_notify('vera', format('folder %s %s', it.computer_id, it.id));
		end if;
		perform pg_notify('vera', format('conversation %s %s', it.space_id, it.id));
	end if;
	return null;
end $$;
revoke execute on function tell_job_folder() from public;
create trigger folder_told after insert or update or delete on job_folder
	for each row execute function tell_job_folder();

-- A folder its person took back in the app, which the computer that shares it has not dropped yet. The computer is told
-- while it is on, or at its next connection; the row goes once what it says of itself no longer lists the folder.
create table computer_unshare (
	computer_id uuid not null references computer on delete cascade,
	path text not null check (char_length(path) between 1 and 4096),
	primary key (computer_id, path)
);
alter table computer_unshare enable row level security;
create policy mine on computer_unshare for select to vera_app using (
	exists (select from computer k where k.id = computer_id and k.account_id = me()));
create policy made on computer_unshare for insert to vera_app with check (
	exists (select from computer k where k.id = computer_id and k.account_id = me()));
create policy gate_all on computer_unshare to vera_gate using (true) with check (true);
grant select, insert on computer_unshare to vera_app;
grant select, delete on computer_unshare to vera_gate;

create function tell_unshare() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
	perform pg_notify('vera', format('computer %s %s',
		(select account_id from computer where id = new.computer_id), new.computer_id));
	return null;
end $$;
revoke execute on function tell_unshare() from public;
create trigger unshare_told after insert on computer_unshare for each row execute function tell_unshare();

-- As before, and a job with a folder goes to the computer of that folder.
create or replace function place(talk uuid) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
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
	select c.id into found from computer c left join job_folder f on f.conversation_id = talk
		where c.account_id = it.author_id and c.id = coalesce(f.computer_id, c.id)
		order by (c.line is null), c.since, c.id limit 1;
	if found is not null then
		update conversation set computer_id = found, lease = lease + 1, reported = 0, progress = null where id = talk;
	end if;
	return found;
end $$;

-- One more kind of thing an account has, and what becomes of it.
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
		('job_folder', 'account_id', null, false)
$$;

reset role;
