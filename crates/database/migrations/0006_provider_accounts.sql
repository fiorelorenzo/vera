set local role vera_keeper;

-- So that what the server knows of a model account can only be about a secret of that same person, and of that kind.
alter table secret add constraint secret_of_its_person unique (id, account_id, kind);

-- What the server knows of one account of a person at a model provider. The credential itself is sealed in `secret`.
create table provider_account (
	id uuid primary key,
	account_id uuid not null references account on delete cascade,
	secret_kind text not null generated always as ('provider_account') stored,
	foreign key (id, account_id, secret_kind) references secret (id, account_id, kind) on delete cascade,
	-- As omp names what it stores: several ways of signing in may share it.
	provider text not null check (provider <> ''),
	-- The way that connected it, which is how it is connected again.
	way text not null,
	kind text not null check (kind in ('sign_in', 'key')),
	-- The email or id the provider gave.
	who text,
	-- From here on it is renewed before it is used.
	renew_at timestamptz,
	-- The sign-in ends then, renewed or not.
	ends_at timestamptz,
	-- Why the person has to sign in again.
	lost text,
	-- The limit of the plan is reached until then.
	limited_until timestamptz,
	-- Grows at every new credential: a renewal of an old one is not written.
	version int not null default 1,
	-- One server renews at a time, until then at most.
	renewing_until timestamptz,
	made_at timestamptz not null default now()
);
create index provider_account_of on provider_account (account_id, provider);

-- A model account is used by every request of a job: its record holds one line an hour for each deed, for 90 days.
alter table secret_use add column brief boolean not null default false;
create unique index secret_use_hourly on secret_use (secret_id, what, (date_trunc('hour', at at time zone 'UTC')))
	where brief;
create index secret_use_brief on secret_use (at) where brief;

-- The old ones go as a new one is written: nothing else may delete a line of the record.
create function forget_old_uses() returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
	delete from secret_use where brief and at < now() - interval '90 days';
	return null;
end $$;
revoke execute on function forget_old_uses() from public;
create trigger old_uses_go after insert on secret_use for each row when (new.brief) execute function forget_old_uses();

-- A person said yes to what omp says of the risk to their own account, before signing in.
create table provider_consent (
	n bigint generated always as identity primary key,
	account_id uuid not null references account on delete cascade,
	provider text not null,
	-- The words they were shown.
	words text not null,
	at timestamptz not null default now()
);
create index provider_consent_of on provider_consent (account_id);

-- A sign-in under way. The server that started it runs it; every server shows it and takes what the person types.
create table provider_sign_in (
	id uuid primary key,
	account_id uuid not null references account on delete cascade,
	provider text not null,
	way text not null,
	-- The account this one takes the place of, if it is connected again.
	replaces uuid,
	-- What the app is shown, as JSON. No credential and nothing typed is in it.
	view text not null,
	version int not null default 0,
	-- What the person typed, sealed with their key, until the server running the sign-in takes it.
	command bytea,
	command_key int,
	cancelled boolean not null default false,
	over boolean not null default false,
	expires_at timestamptz not null default now() + interval '10 minutes',
	-- When the server running it was last there.
	heard_at timestamptz not null default now()
);
create index provider_sign_in_of on provider_sign_in (account_id);

alter table provider_account enable row level security;
alter table provider_consent enable row level security;
alter table provider_sign_in enable row level security;

create policy mine on provider_account to vera_app using (account_id = me());
create policy mine on provider_consent to vera_app using (account_id = me());
create policy mine on provider_sign_in to vera_app using (account_id = me());

grant select, insert, update on provider_account to vera_app;
grant select, insert on provider_consent to vera_app;
grant select, insert, update, delete on provider_sign_in to vera_app;

-- A runner's token taken back, or an account removed, cuts at once the answers under way on every server.
create function tell_cut() returns trigger language plpgsql set search_path = public, pg_temp
as $$
begin
	perform pg_notify('vera_cut', tg_argv[0] || ' ' || old.id);
	return null;
end $$;
revoke execute on function tell_cut() from public;
create trigger token_taken_back after delete on runner_token for each row execute function tell_cut('token');
create trigger account_removed after delete on provider_account for each row execute function tell_cut('account');
reset role;
