-- Who works in a conversation, said to whoever may read it: a colleague sees the name and the face of an agent that is
-- not theirs, and nothing else of it. It reads past the rules of `agent`, which stay as they are for everything else.
set local role vera_keeper;

create function worker(talk uuid) returns table (id uuid, name text, look text, space_id uuid)
	language sql stable security definer set search_path = public, pg_temp
	as $$ select a.id, a.name, a.look, a.space_id from conversation c join agent a on a.id = c.agent_id
		where c.id = talk and may_read(c.id, c.space_id, c.author_id, c.reach) $$;
revoke execute on function worker(uuid) from public;
grant execute on function worker(uuid) to vera_app;

reset role;
