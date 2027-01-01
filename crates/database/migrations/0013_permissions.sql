set local role vera_keeper;

-- How much an agent does before it asks: what a person wants for new conversations, and the model that decides in auto.
create table permission_default (
	account_id uuid primary key references account on delete cascade,
	mode text not null check (mode in ('auto', 'yolo', 'ask')),
	-- `provider/model`, or a small fast one of the accounts when there is none.
	model text check (model <> '' and char_length(model) <= 200)
);
alter table permission_default enable row level security;
-- The person alone, never an agent that acts for them.
create policy mine on permission_default to vera_app
	using (account_id = me() and acting() is null) with check (account_id = me() and acting() is null);
grant select, insert, update on permission_default to vera_app;

-- The default of whoever starts a conversation, which is its author.
create function default_mode() returns text language sql stable
	as $$ select coalesce((select mode from permission_default where account_id = me()), 'auto') $$;
revoke execute on function default_mode() from public;
grant execute on function default_mode() to vera_app;

alter table conversation add column mode text not null default 'auto' check (mode in ('auto', 'yolo', 'ask'));
alter table conversation alter column mode set default default_mode();
-- Yolo never holds by default where others write: a conversation of a team's space starts in auto.
create function default_alone() returns trigger language plpgsql as $$
begin
	if new.mode = 'yolo' and new.reach = 'space'
		and exists (select from space s where s.id = new.space_id and s.kind = 'team') then
		new.mode := 'auto';
	end if;
	return new;
end $$;
revoke execute on function default_alone() from public;
create trigger default_alone before insert on conversation for each row execute function default_alone();

-- The number of the event that last changed the mode: a looser one chosen without having seen it is not set.
alter table conversation add column mode_changed bigint not null default 0;
grant update (mode, mode_changed) on conversation to vera_app;

-- Only its author changes it, and never an agent: a colleague who writes in it does not decide what it may do.
create function own_mode() returns trigger language plpgsql as $$
begin
	if old.author_id is distinct from me() or acting() is not null then
		raise exception 'only its author changes the mode of a conversation' using errcode = '42501';
	end if;
	return new;
end $$;
create trigger own_mode before update of mode on conversation for each row execute function own_mode();

-- Devices hear it with the conversation, its computer at once: it holds from the next call.
drop trigger tell_changed on conversation;
create trigger tell_changed after update of title, reach, space_id, agent_id, mode on conversation for each row
	execute function tell_conversation();

-- A yes is for one call: there is no other kind to tell it from.
alter table request drop column once;

create function tell_mode() returns trigger language plpgsql as $$
begin
	if new.computer_id is not null then
		perform pg_notify('vera', format('mode %s %s', new.computer_id, new.id));
	end if;
	return null;
end $$;
create trigger tell_mode after update of mode on conversation for each row
	when (old.mode is distinct from new.mode) execute function tell_mode();

-- The model that decides holds for every conversation the person's computers have.
create function tell_judge() returns trigger language plpgsql as $$
begin
	perform pg_notify('vera', format('judge %s', new.account_id));
	return null;
end $$;
create trigger tell after insert or update of model on permission_default for each row execute function tell_judge();

revoke execute on function own_mode(), tell_mode(), tell_judge() from public;
reset role;
