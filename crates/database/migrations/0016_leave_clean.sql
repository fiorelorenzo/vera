set local role vera_keeper;

-- A person is taken out of a team in the transaction that ends their work there, as them: in two, the second would wait
-- for what the first holds (their tokens) while the first waits for it. It runs as the owner of the tables, since the
-- role of the app may not touch a membership. Whoever calls it has already decided that they leave. An invitation
-- waiting for their address is taken back, or it would bring them in again, and so are the ones they made.
create function leave_team(team uuid) returns void language plpgsql security definer set search_path = public, pg_temp
as $$
begin
	delete from membership where space_id = team and account_id = me() and space_kind = 'team';
	delete from invite where space_id = team
		and (made_by = me() or lower(email) = (select lower(email) from account where id = me()));
end $$;
revoke execute on function leave_team(uuid) from public;
grant execute on function leave_team(uuid) to vera_app;

-- A session is held while something is made on the strength of it, so that signing it out waits and then takes what
-- was made. The app's role does not see sessions.
create function hold_session(asked uuid) returns boolean language plpgsql security definer
set search_path = public, pg_temp as $$
begin
	perform 1 from session where id = asked and account_id = me() and expires_at > now() for share;
	return found;
end $$;
revoke execute on function hold_session(uuid) from public;
grant execute on function hold_session(uuid) to vera_app;
reset role;
