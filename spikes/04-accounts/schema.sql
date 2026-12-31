-- Three roles. `keeper` owns the tables and nobody logs in as it. `gate` knows who people are and cannot read what they
-- write. `app` reads and writes only what the signed-in account may see, whatever the query says.
create role keeper nologin;
create role gate login password 'gate';
create role app login password 'app';
grant create, usage on schema public to keeper;
set role keeper;

create table account (
	id uuid primary key,
	name text not null,
	email text not null,
	made_at timestamptz not null default now()
);
create unique index on account (lower(email));
create table passkey (
	id bytea primary key,
	account_id uuid not null references account on delete cascade,
	key jsonb not null,
	made_at timestamptz not null default now()
);
create table identity (
	issuer text not null,
	subject text not null,
	account_id uuid not null references account on delete cascade,
	primary key (issuer, subject)
);
create table space (
	id uuid primary key,
	kind text not null check (kind in ('personal', 'team')),
	name text not null
);
create table membership (
	space_id uuid not null references space on delete cascade,
	account_id uuid not null references account on delete cascade,
	role text not null check (role in ('owner', 'admin', 'member', 'guest')),
	primary key (space_id, account_id)
);
create table invite (
	id uuid primary key,
	-- Without a space it opens an account and nothing else.
	space_id uuid references space on delete cascade,
	email text not null,
	role text not null check (role in ('admin', 'member', 'guest')),
	token bytea not null unique,
	made_by uuid references account on delete cascade,
	expires_at timestamptz not null default now() + interval '7 days',
	used_by uuid references account on delete set null,
	used_at timestamptz
);
create table device (
	id uuid primary key,
	name text not null,
	key bytea not null,
	code text unique,
	code_expires_at timestamptz not null default now() + interval '10 minutes',
	account_id uuid references account on delete cascade,
	-- The moment of the last signature accepted, so that none is used twice.
	last_signed bigint not null default 0
);
create table session (
	id uuid primary key,
	token bytea not null unique,
	account_id uuid not null references account on delete cascade,
	device_id uuid references device on delete cascade,
	agent text not null,
	made_at timestamptz not null default now(),
	expires_at timestamptz not null
);
-- What a sign-in has to remember between its two halves. Read once, then gone.
create table flow (
	token bytea primary key,
	kind text not null,
	state jsonb not null,
	expires_at timestamptz not null default now() + interval '5 minutes'
);
-- Stands for everything people write.
create table note (
	id uuid primary key,
	space_id uuid not null references space on delete cascade,
	author uuid not null references account on delete cascade,
	text text not null,
	opened boolean not null default false
);

create function me() returns uuid language sql stable as $$ select nullif(current_setting('app.account', true), '')::uuid $$;
create function my_role(space uuid) returns text language sql stable security definer set search_path = public
	as $$ select role from membership where space_id = space and account_id = me() $$;

alter table space enable row level security;
alter table membership enable row level security;
alter table note enable row level security;
alter table invite enable row level security;
create policy all_of_it on space to gate using (true) with check (true);
create policy all_of_it on membership to gate using (true) with check (true);
create policy all_of_it on invite to gate using (true) with check (true);
create policy mine on space for select to app using (my_role(id) is not null);
create policy mine on membership for select to app using (my_role(space_id) in ('owner', 'admin', 'member') or account_id = me());
create policy remove on membership for delete to app using (account_id = me() and role <> 'owner' or my_role(space_id) in ('owner', 'admin') and role <> 'owner');
create policy make on invite for insert to app with check (
	made_by = me() and my_role(space_id) in ('owner', 'admin')
	-- A personal space is of one person, whatever they are talked into.
	and exists (select from space where id = space_id and kind = 'team')
);
create policy read on note for select to app using (my_role(space_id) in ('owner', 'admin', 'member') or my_role(space_id) = 'guest' and opened);
create policy write on note for insert to app with check (author = me() and my_role(space_id) in ('owner', 'admin', 'member'));

grant select, insert, update, delete on account, passkey, identity, space, membership, invite, device, session, flow to gate;
grant select on space to app;
grant select, delete on membership to app;
grant insert on invite to app;
grant select, insert on note to app;
reset role;
