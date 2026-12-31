-- The three roles are made by `migrate` before this file: `vera_keeper` owns the tables and nobody logs in as it,
-- `vera_gate` knows who people are, `vera_app` sees only what the signed-in account may see, whatever the query says.
grant usage, create on schema public to vera_keeper;
grant usage on schema public to vera_gate, vera_app;
set local role vera_keeper;

create table account (
	id uuid primary key,
	name text not null check (name <> ''),
	email text not null,
	made_at timestamptz not null default now()
);
create unique index account_email on account (lower(email));

create table space (
	id uuid primary key,
	kind text not null check (kind in ('personal', 'team')),
	name text not null,
	made_at timestamptz not null default now(),
	unique (id, kind)
);

-- The kind is repeated here so that the table itself refuses a second person in a personal space.
create table membership (
	space_id uuid not null,
	space_kind text not null,
	account_id uuid not null references account on delete cascade,
	role text not null check (role in ('owner', 'admin', 'member', 'guest')),
	primary key (space_id, account_id),
	foreign key (space_id, space_kind) references space (id, kind) on delete cascade,
	check (space_kind <> 'personal' or role = 'owner')
);
create unique index membership_personal on membership (space_id) where space_kind = 'personal';
create index membership_account on membership (account_id);

-- Who is asking. Set for one transaction and never for a connection, which other people use after.
create function me() returns uuid language sql stable
	as $$ select nullif(current_setting('app.account', true), '')::uuid $$;
create function my_role(space uuid) returns text language sql stable security definer set search_path = public, pg_temp
	as $$ select role from membership where space_id = space and account_id = me() $$;

alter table account enable row level security;
alter table space enable row level security;
alter table membership enable row level security;
create policy gate_all on account to vera_gate using (true) with check (true);
create policy gate_all on space to vera_gate using (true) with check (true);
create policy gate_all on membership to vera_gate using (true) with check (true);
create policy mine on space for select to vera_app using (my_role(id) is not null);
create policy mine on membership for select to vera_app
	using (account_id = me() or my_role(space_id) in ('owner', 'admin', 'member'));

grant select, insert, update, delete on account, space, membership to vera_gate;
grant select on space, membership to vera_app;
reset role;
