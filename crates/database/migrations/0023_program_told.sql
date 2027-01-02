set local role vera_keeper;

-- A program that is let in is told to the person's other devices at once, and so is its end.
create function tell_program() returns trigger language plpgsql as $$
begin
	if tg_op = 'DELETE' then perform pg_notify('vera', format('program %s', old.account_id));
	else perform pg_notify('vera', format('program %s', new.account_id));
	end if;
	return null;
end $$;
create trigger tell_program_in after insert on session for each row when (new.kind = 'program')
	execute function tell_program();
create trigger tell_program_out after delete on session for each row when (old.kind = 'program')
	execute function tell_program();
-- Triggers need nobody's right to call them.
revoke execute on function tell_program() from public;

reset role;
