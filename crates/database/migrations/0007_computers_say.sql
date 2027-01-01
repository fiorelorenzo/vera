set local role vera_keeper;

-- What a computer last said of itself, as the protocol writes `Machine`. Its folders are paths on its person's disk:
-- they are read with their own computers and never with the computer of a conversation, which others of a space see.
alter table computer add column machine text check (octet_length(machine) <= 65536);
grant select (machine) on computer to vera_app;
drop trigger tell_changed on computer;
create trigger tell_changed after update of name, line, since, missing, machine on computer
	for each row execute function tell_computer();

-- What a computer that asks to be let in says of itself, for whoever types its code to see.
alter table joining
	add column system text check (char_length(system) <= 100),
	add column missing text check (octet_length(missing) <= 4096);

reset role;
