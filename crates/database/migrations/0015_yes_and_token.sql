set local role vera_keeper;

-- A token is made and a yes is said in one transaction with what allows them, which is locked until it is over: a
-- withdrawal or a departure waits, and then takes what was just made.
grant update (made_at) on plan_yes to vera_app;

-- The membership is held while the yes is written, so that nobody who is leaving leaves one behind. It runs as the
-- owner of the tables, since the role of the app may not lock a membership, and is the only way a yes is written.
create function say_plan_yes(team uuid) returns boolean language plpgsql security definer
set search_path = public, pg_temp as $$
begin
	perform 1 from membership where space_id = team and account_id = me() and space_kind = 'team' for share;
	if not found then
		return false;
	end if;
	insert into plan_yes (account_id, space_id) values (me(), team) on conflict do nothing;
	return true;
end $$;
revoke execute on function say_plan_yes(uuid) from public;
grant execute on function say_plan_yes(uuid) to vera_app;
revoke insert on plan_yes from vera_app;
reset role;
