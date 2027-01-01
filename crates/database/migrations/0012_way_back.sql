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
	-- Of the link that says "it was not me" in the warning, and of the one beside the link that follows: both work
	-- until the request is over.
	stop bytea unique check (octet_length(stop) = 32),
	stop_again bytea unique check (octet_length(stop_again) = 32),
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
-- A way in of before takes back the yes given since to a team.
create policy gate_all on plan_yes to vera_gate using (true) with check (true);
grant select, delete on plan_yes to vera_gate;
reset role;
