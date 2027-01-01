set local role vera_keeper;

-- Whose computers an agent limited in a space was working on, for whoever may limit it: each of those persons ends
-- that work as themselves, also in conversations the one who limits cannot see.
create function worked_by(limited uuid, place uuid) returns setof uuid
	language sql stable security definer set search_path = public, pg_temp
	as $$ select distinct c.author_id from conversation c
		where c.agent_id = limited and c.space_id = place and c.computer_id is not null and acting() is null
			and exists (
				select from agent a where a.id = limited and (a.account_id = me() or my_role(a.space_id) in ('owner', 'admin'))
			) $$;
revoke execute on function worked_by(uuid, uuid) from public;
grant execute on function worked_by(uuid, uuid) to vera_app;

reset role;
