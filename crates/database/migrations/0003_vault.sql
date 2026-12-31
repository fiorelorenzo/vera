grant usage on schema public to vera_keys;
set local role vera_keeper;

-- The key of each owner: a space, or a person for their own things. Only wrapped by a master key, which is not here.
create table data_key (
	account_id uuid references account on delete cascade,
	space_id uuid references space on delete cascade,
	owner uuid not null generated always as (coalesce(account_id, space_id)) stored,
	-- Counts the keys the owner has had. The highest seals; a lower one is there until nothing is sealed under it.
	version int not null check (version > 0),
	wrapped bytea not null,
	-- Which master key wrapped it.
	master bytea not null check (octet_length(master) = 8),
	made_at timestamptz not null default now(),
	primary key (owner, version),
	check (num_nonnulls(account_id, space_id) = 1)
);

create table secret (
	id uuid primary key,
	account_id uuid references account on delete cascade,
	space_id uuid,
	owner uuid not null generated always as (coalesce(account_id, space_id)) stored,
	-- A personal space holds nothing of its own: what is one person's follows them.
	space_kind text generated always as (case when space_id is not null then 'team' end) stored,
	-- No password of a site: today the server opens everything it keeps.
	kind text not null check (kind in ('key', 'token', 'provider_account')),
	name text not null check (name <> '' and char_length(name) <= 200),
	key_version int not null,
	-- At most a mebibyte of value, with its nonce and tag.
	sealed bytea not null check (octet_length(sealed) <= 1048616),
	-- Who added it: in a space, they and whoever runs it may change or remove it. Kept when the account goes.
	added_by uuid not null,
	made_at timestamptz not null default now(),
	foreign key (space_id, space_kind) references space (id, kind) on delete cascade,
	foreign key (owner, key_version) references data_key (owner, version),
	check (num_nonnulls(account_id, space_id) = 1),
	constraint provider_account_is_one_persons check (kind <> 'provider_account' or account_id is not null)
);
create index secret_owner on secret (owner, key_version);

-- Who did what with a secret, and when. Never a value. It outlives the secret it is about.
create table secret_use (
	n bigint generated always as identity primary key,
	secret_id uuid not null,
	account_id uuid references account on delete cascade,
	space_id uuid references space on delete cascade,
	owner uuid not null generated always as (coalesce(account_id, space_id)) stored,
	added_by uuid not null,
	name text not null,
	-- Kept when the account goes, as the author of an event is: the record of a team does not lose its lines.
	who uuid not null,
	what text not null check (what in ('added', 'changed', 'removed', 'used')),
	at timestamptz not null default clock_timestamp(),
	check (num_nonnulls(account_id, space_id) = 1)
);
create index secret_use_owner on secret_use (owner, n);

-- What a runner holds in place of a sign-in. Only its hash is kept, so a copy of this table opens nothing.
create table runner_token (
	id uuid primary key,
	token bytea not null unique check (octet_length(token) = 32),
	account_id uuid not null references account on delete cascade,
	-- What it opens: secrets by their id, providers by theirs.
	secrets uuid[] not null,
	providers text[] not null,
	made_at timestamptz not null default now(),
	expires_at timestamptz not null,
	check (cardinality(secrets) + cardinality(providers) between 1 and 200),
	-- A runner asks for a new one.
	constraint token_lasts_half_a_day check (expires_at > made_at and expires_at <= made_at + interval '12 hours')
);
create index runner_token_account on runner_token (account_id);

-- access::allows for what the vault holds: a person's own is theirs alone, a space's is for who is in it, guests aside.
create function may_hold(account uuid, space uuid) returns boolean language sql stable
	as $$ select coalesce(account = me(), my_role(space) in ('owner', 'admin', 'member')) $$;
-- access::allows for Change: a person's own; in a space, whoever added it and whoever runs the space.
create function may_change(account uuid, space uuid, added_by uuid) returns boolean language sql stable
	as $$ select coalesce(
		account = me(),
		my_role(space) in ('owner', 'admin') or (added_by = me() and my_role(space) = 'member')
	) $$;
revoke execute on function may_hold(uuid, uuid), may_change(uuid, uuid, uuid) from public;
grant execute on function may_hold(uuid, uuid), may_change(uuid, uuid, uuid) to vera_app;

alter table data_key enable row level security;
alter table secret enable row level security;
alter table secret_use enable row level security;
alter table runner_token enable row level security;

create policy held on data_key for select to vera_app using (may_hold(account_id, space_id));
-- The first key of an owner comes with the first thing they seal. The next ones are rotation's.
create policy first on data_key for insert to vera_app
	with check (version = 1 and may_hold(account_id, space_id));

create policy held on secret for select to vera_app using (may_hold(account_id, space_id));
create policy added on secret for insert to vera_app
	with check (added_by = me() and may_hold(account_id, space_id));
create policy changed on secret for update to vera_app using (may_change(account_id, space_id, added_by));
create policy removed on secret for delete to vera_app using (may_change(account_id, space_id, added_by));

-- The record of a secret is read by who may change it.
create policy seen on secret_use for select to vera_app using (may_change(account_id, space_id, added_by));
-- A line says what its writer did, to a secret that is there, and only who may change it can have changed it. The
-- secret is looked up under its own rules, so it is one that the writer may use.
create policy added on secret_use for insert to vera_app with check (
	who = me()
	and (what = 'used' or may_change(account_id, space_id, added_by))
	and exists (
		select from secret s
		where s.id = secret_id and s.owner = coalesce(secret_use.account_id, secret_use.space_id)
			and s.added_by = secret_use.added_by
	)
);

create policy mine on runner_token to vera_app using (account_id = me());

grant select, insert on data_key, secret_use to vera_app;
grant select, insert, delete on secret to vera_app;
grant update (key_version, sealed) on secret to vera_app;
grant select (id, account_id, secrets, providers, made_at, expires_at), insert, delete on runner_token to vera_app;

-- `vera_gate` looks a token up, before it is known whose it is, and has nothing else of the vault.
create policy lookup on runner_token for select to vera_gate using (true);
grant select on runner_token to vera_gate;

-- `vera_keys` rotates keys, which is nobody's own work: it moves what is sealed from one key to the next and cannot
-- read a name.
create policy rotation on data_key to vera_keys using (true) with check (true);
create policy rotation on secret to vera_keys using (true) with check (true);
grant select, insert, delete on data_key to vera_keys;
grant update (wrapped, master) on data_key to vera_keys;
grant select (id, account_id, space_id, owner, kind, key_version, sealed) on secret to vera_keys;
grant update (key_version, sealed) on secret to vera_keys;
reset role;
