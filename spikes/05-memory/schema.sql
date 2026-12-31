-- What Azure's managed Postgres offers without anything to install: vectors, and full text search in two languages.
create extension if not exists vector;
create table memory (
	id text primary key,
	-- 'raw' is a piece of what was said, 'fact' a sentence a model took out of it.
	kind text not null check (kind in ('raw', 'fact')),
	text text not null,
	at timestamptz not null,
	-- A fact that a later one replaced.
	old boolean not null default false,
	place vector(384) not null,
	words tsvector not null
);
create function words(t text) returns tsvector language sql immutable parallel safe
	as $$ select to_tsvector('italian', t) || to_tsvector('english', t) || to_tsvector('simple', t) $$;
-- How many memories hold each word. Postgres has no BM25: rare words are weighed with this.
create table word (kind text, word text, many int not null, primary key (kind, word));
