-- A person changes how their agent looks, as whoever may make it: nobody else, and no agent. Only the look: an agent
-- is not moved to another person or space this way.
set local role vera_keeper;

create policy changed on agent for update to vera_app
	using (acting() is null and (account_id = me() or my_role(space_id) in ('owner', 'admin')))
	with check (acting() is null and (account_id = me() or my_role(space_id) in ('owner', 'admin')));
grant update (look) on agent to vera_app;

reset role;
