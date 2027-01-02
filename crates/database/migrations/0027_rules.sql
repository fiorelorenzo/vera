set local role vera_keeper;

-- What a yes to a permission could be repeated for, as the computer that asked said it: kept with the request, so that
-- the yes and the rule it may lead to are of the same act.
alter table request add column same text;
-- Until when the rule proposed after its yes would hold, while it is proposed and not answered.
alter table request add column offer_until timestamptz;
grant update (offer_until) on request to vera_app;
-- The agent proposes a folder: its yes carries the folder, which the conversation has from then on.
alter table request add column proposal boolean not null default false;

-- One act of one person by one of their agents, in one folder of one computer: the yeses to it, and once they gave it the rule that lets it by
-- without asking until `until`. A no to the rule proposed is kept in the same way, so that it is not proposed again.
create table permission_rule (
	id uuid primary key default gen_random_uuid(),
	account_id uuid not null references account on delete cascade,
	computer_id uuid not null references computer on delete cascade,
	agent_id uuid not null references agent on delete cascade,
	folder text not null check (char_length(folder) between 1 and 4096),
	key text not null check (char_length(key) between 1 and 200),
	-- The act as it is shown to its person.
	act text not null check (char_length(act) between 1 and 2000),
	-- What the code of the folder held at the person's last yes: the rule passes while it holds that.
	seen text not null default '' check (char_length(seen) <= 200),
	yeses int not null default 0 check (yeses >= 0),
	-- Nothing while it is no rule and no refusal of one.
	until timestamptz,
	-- The person said no to the rule: not proposed again until `until`.
	declined boolean not null default false,
	used bigint not null default 0,
	made_at timestamptz not null default now(),
	unique (account_id, computer_id, agent_id, folder, key)
);
create index permission_rule_computer on permission_rule (computer_id);
create index permission_rule_agent on permission_rule (agent_id);
alter table permission_rule enable row level security;
-- The person alone, never an agent that acts for them.
create policy mine on permission_rule to vera_app
	using (account_id = me() and acting() is null)
	with check (account_id = me() and acting() is null
		and exists (select from computer k where k.id = computer_id and k.account_id = me()));
grant select, insert, update, delete on permission_rule to vera_app;

-- A rule that served is counted by the report of its computer, which speaks as the agent: this one thing and no other.
create function rule_served(rule uuid, computer uuid) returns void language sql security definer
set search_path = public, pg_temp as $$
	update permission_rule set used = used + 1
	where id = rule and computer_id = computer and account_id = me() and until is not null and not declined
$$;
revoke execute on function rule_served(uuid, uuid) from public;
grant execute on function rule_served(uuid, uuid) to vera_app;

-- The computer a rule holds on hears when one is given or taken back, not when one is counted.
create function tell_rules() returns trigger language plpgsql as $$
begin
	if tg_op = 'DELETE' then
		perform pg_notify('vera', format('rules %s', old.computer_id));
	else
		perform pg_notify('vera', format('rules %s', new.computer_id));
	end if;
	return null;
end $$;
revoke execute on function tell_rules() from public;
create trigger tell_given after update of until, seen on permission_rule for each row
	when (new.until is not null and (old.until is distinct from new.until or old.seen <> new.seen))
	execute function tell_rules();
create trigger tell_taken after delete on permission_rule for each row
	when (old.until is not null) execute function tell_rules();

-- One more kind of thing an account has, and what becomes of it.
create or replace function account_kinds() returns table (kind text, by_column text, goes boolean)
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
		('model_choice', 'account_id', false),
		-- Goes with its computer.
		('permission_rule', 'account_id', false)
$$;

reset role;
