# /// script
# dependencies = ["onnxruntime", "tokenizers<1", "numpy", "psycopg[binary]"]
# ///
"""load.py <folder> <postgres url>: facts.jsonl, old.jsonl and chunks.jsonl ({id, text, at}) into the tables, with their vectors.

vectors.tsv, when there, holds vectors of the same model already made for some of them.
"""
import json, re, sys, time
from pathlib import Path
import psycopg
from embed import Embedder

folder, url = Path(sys.argv[1]), sys.argv[2]
here = Path(__file__).parent


def pieces(text: str, size: int = 700):
    """Whole lines together up to `size`, the last line again at the start of the next piece."""
    piece: list[str] = []
    for line in (part for whole in text.split("\n") for part in re.findall(rf".{{1,{size}}}(?:\s|$)|\S{{{size},}}", whole)):
        if piece and sum(map(len, piece)) + len(line) > size:
            yield "\n".join(piece)
            piece = piece[-1:] if len(piece[-1]) < size // 3 else []
        piece.append(line)
    if piece:
        yield "\n".join(piece)


def rows(name: str):
    for line in (folder / name).open():
        # Postgres' text copy doubles the backslashes.
        yield json.loads(line.replace("\\\\", "\\"))


items = [(r["id"], "fact", r["text"], r["at"], False) for r in rows("facts.jsonl")]
items += [(r["id"], "fact", r["text"], r["at"], True) for r in rows("old.jsonl")]
for r in rows("chunks.jsonl"):
    items += [(f"{r['id']}#{n}", "raw", p, r["at"], False) for n, p in enumerate(pieces(r["text"])) if len(p) > 40]
items = list({i[0]: i for i in items}.values())
items.sort(key=lambda i: len(i[2]))
ready = dict(line.rstrip("\n").split("\t") for line in (folder / "vectors.tsv").open()) if (folder / "vectors.tsv").exists() else {}
embed, began = Embedder(str(folder / "model")), time.time()
with psycopg.connect(url, autocommit=True) as db:
    if not db.execute("select to_regclass('memory')").fetchone()[0]:
        db.execute((here / "schema.sql").read_text())
    # It can take an hour on a busy machine: what is already in stays in.
    there = {r[0] for r in db.execute("select id from memory")}
    items = [i for i in items if i[0] not in there]
    for n in range(0, len(items), 64):
        part = items[n : n + 64]
        new = [p for p in part if p[0] not in ready]
        made = iter(embed([p[2] for p in new], "passage")) if new else iter(())
        vectors = [ready.get(p[0]) or "[" + ",".join(f"{x:.5f}" for x in next(made)) + "]" for p in part]
        with db.cursor() as cursor, cursor.copy("copy memory (id, kind, text, at, old, place, words) from stdin") as copy:
            for (id, kind, text, at, old), v in zip(part, vectors):
                copy.write_row((id, kind, text.replace("\x00", ""), at, old, v, ""))
    print({"new": len(items), "seconds for vectors": round(time.time() - began)}, flush=True)
    db.execute("update memory set words = words(text)")
    db.execute((here / "after.sql").read_text())
    print(db.execute("select count(*), count(*) filter (where kind = 'raw'), pg_size_pretty(pg_total_relation_size('memory')) from memory").fetchone())
