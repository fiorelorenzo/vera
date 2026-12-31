set local role vera_keeper;

-- The language the account's mails are written in: of the browser that made it.
alter table account add column language text not null default 'en' check (language in ('it', 'en'));

-- A session is a device of its person: what they see in the list of where they are signed in.
alter table session
	add column name text not null default '',
	add column kind text not null default 'desktop' check (kind in ('desktop', 'phone', 'headless')),
	add column used_at timestamptz not null default now(),
	-- The session that let this computer in. No reference: it has to be known after that one is signed out.
	add column let_in_by uuid;

-- A passkey. Only the public half is kept, as the library that reads it writes it.
create table passkey (
	id bytea primary key,
	account_id uuid not null references account on delete cascade,
	key text not null,
	made_at timestamptz not null default now(),
	used_at timestamptz
);
create index passkey_account on passkey (account_id);

-- An outside account joined to one of ours, by the name its provider gives it and never by its address.
create table identity (
	issuer text not null,
	subject text not null,
	account_id uuid not null references account on delete cascade,
	made_at timestamptz not null default now(),
	primary key (issuer, subject),
	unique (account_id, issuer)
);

-- An invitation to one address: into a team with a role, or for an account of one's own. Taken, it is deleted.
create table invite (
	id uuid primary key,
	space_id uuid,
	-- Repeated so that the table itself refuses an invitation into a personal space.
	space_kind text check (space_kind = 'team'),
	email text not null,
	role text check (role in ('admin', 'member', 'guest')),
	token bytea not null unique,
	-- Nobody when the server's administrator made it.
	made_by uuid references account on delete cascade,
	made_at timestamptz not null default now(),
	expires_at timestamptz not null default now() + interval '7 days',
	foreign key (space_id, space_kind) references space (id, kind) on delete cascade,
	check ((space_id is null) = (role is null) and (space_id is null) = (space_kind is null)),
	check ((space_id is null) = (made_by is null))
);
-- One invitation waits for an address: a new one takes the place of the one before, whose link stops working.
create unique index invite_one on invite (space_id, lower(email)) nulls not distinct;

-- What a sign-in has to remember between two requests: what a passkey ceremony asked, a code on its way back to the
-- app, a page a device asked to open. Kept by the hash of what names it, read once, gone in minutes.
create table flow (
	token bytea primary key,
	kind text not null,
	state text not null,
	-- A page a device asked for goes with the device.
	session_id uuid references session on delete cascade,
	expires_at timestamptz not null default now() + interval '5 minutes'
);
create index flow_expired on flow (expires_at);
create index flow_session on flow (session_id);

-- A computer with no browser waiting to be let in. The code is short and typed by a person on a device of theirs; the
-- secret is long and only the computer has it.
create table joining (
	secret bytea primary key,
	code text not null unique,
	-- What whoever typed the code is shown, and says yes to: not the code, which another request could have by then.
	request uuid not null unique default gen_random_uuid(),
	name text not null,
	-- From where and when it asked.
	address text not null,
	asked_at timestamptz not null default now(),
	-- Whoever let it in. Signing that device out before the computer comes back takes the yes with it.
	approved_by uuid references session on delete cascade,
	expires_at timestamptz not null default now() + interval '10 minutes'
);
create index joining_approved on joining (approved_by);

-- Accounts are the business of the role that knows who people are.
alter table passkey enable row level security;
alter table identity enable row level security;
alter table invite enable row level security;
alter table flow enable row level security;
alter table joining enable row level security;
create policy gate_all on passkey to vera_gate using (true) with check (true);
create policy gate_all on identity to vera_gate using (true) with check (true);
create policy gate_all on invite to vera_gate using (true) with check (true);
create policy gate_all on flow to vera_gate using (true) with check (true);
create policy gate_all on joining to vera_gate using (true) with check (true);
grant select, insert, update, delete on passkey, identity, invite, flow, joining to vera_gate;

-- Signing a device out takes back the tokens of its person's runners, one of which may be on it: in the same
-- transaction, and however a session goes. It runs as the owner of the tables, since no role may do both.
create function take_back_tokens() returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
	delete from runner_token where account_id in (select account_id from gone);
	return null;
end $$;
revoke execute on function take_back_tokens() from public;
create trigger take_back_tokens after delete on session referencing old table as gone
	for each statement execute function take_back_tokens();

-- A team's invitations are made, seen and taken back by whoever runs it: access::may_invite, said again. An
-- invitation for an account of one's own has no space, so nobody here sees it.
create policy seen on invite for select to vera_app using (my_role(space_id) in ('owner', 'admin'));
create policy made on invite for insert to vera_app
	with check (made_by = me() and my_role(space_id) in ('owner', 'admin'));
create policy taken_back on invite for delete to vera_app using (my_role(space_id) in ('owner', 'admin'));
-- Without the token: nothing that reads content has a use for it.
grant select (id, space_id, email, role, made_by, made_at, expires_at), insert, delete on invite to vera_app;
reset role;
