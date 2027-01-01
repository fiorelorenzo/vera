set local role vera_keeper;

-- A device may be a program and not the app, as `vera-line` is, so that a person's list of devices tells them apart.
alter table session drop constraint session_kind_check;
alter table session add constraint session_kind_check check (kind in ('desktop', 'phone', 'program'));

reset role;
