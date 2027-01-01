set local role vera_keeper;

-- What the person calls an account of theirs, to tell two of one provider apart.
alter table provider_account add column label text check (char_length(label) between 1 and 60);
reset role;
