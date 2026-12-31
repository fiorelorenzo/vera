create index on memory using hnsw (place vector_cosine_ops);
create index on memory using gin (words);
insert into word select 'raw', word, ndoc from ts_stat($$ select words from memory where kind = 'raw' $$);
insert into word select 'fact', word, ndoc from ts_stat($$ select words from memory where kind = 'fact' $$);
analyze;

-- The two searches, joined by rank: near in meaning, and holding the same rare words.
create function find(q text, near_to vector(384), which text, with_old boolean, many int) returns table (id text, text text, at timestamptz, score float8)
language sql stable set hnsw.ef_search = 200 set hnsw.iterative_scan = 'relaxed_order' as $$
	with total as (select greatest(count(*), 1)::float8 n from memory where kind = which),
	asked as (
		select w.word, ln(1 + (select n from total) / w.many) weight
		from word w where w.kind = which and w.word = any (tsvector_to_array(words(q))) and w.many < (select n from total) * 0.1
		order by w.many limit 12
	),
	by_word as (
		select m.id, row_number() over (order by sum(a.weight) / (1 + ln(1 + length(m.words) / 60.0)) desc) r
		from asked a join memory m on m.kind = which and m.words @@ quote_literal(a.word)::tsquery
		where with_old or not m.old group by m.id, m.words order by 2 limit 80
	),
	by_meaning as (
		select n.id, row_number() over (order by n.d) r from (
			select m.id, m.place <=> near_to d from memory m where m.kind = which and (with_old or not m.old) order by m.place <=> near_to limit 80
		) n
	)
	select m.id, m.text, m.at, coalesce(1.0 / (60 + w.r), 0)::float8 + coalesce(1.0 / (60 + v.r), 0)::float8
	from by_word w full join by_meaning v using (id) join memory m using (id)
	order by 4 desc limit many
$$;
