# /// script
# dependencies = ["onnxruntime", "tokenizers<1", "numpy", "psycopg[binary]"]
# ///
"""compare.py <folder> <postgres url>: asks questions.json ({q, ask, changed}) in five ways and says how many answers are right.

Every way may show the same amount of text. A model answers from that text alone, without knowing where it comes from. The
right answer is written from everything the five ways found together, with the dates, and another call compares, with the answers in
random order. Three rounds, because one is noise.
Everything read and written stays in <folder>: only the totals printed at the end can be shown.
"""
import json, os, random, re, subprocess, sys, tempfile, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from statistics import median
import psycopg
from embed import Embedder

folder, url = Path(sys.argv[1]), sys.argv[2]
ROOM = 8000  # characters each way may show
ANSWERS, JUDGE = "anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-6"
OFF = {"memory": {"backend": "off"}, "advisor": {"enabled": False}, "goal": {"enabled": False}, "dev": {"autoqa": False}, "task": {"crossInstance": False}}
(folder / "off.yml").write_text(json.dumps(OFF))


def ask(model: str, system: str, text: str) -> str:
    """One call through omp, on the login of whoever runs this, with their memory and reviewer off."""
    flags = ["--no-session", "--no-tools", "--no-title", "--no-skills", "--no-rules", "--no-context-files", "--only-mcp", "none", "--thinking", "low"]
    with tempfile.TemporaryDirectory() as room:
        run = subprocess.run([os.environ["OMP_BIN"], "-p", "--model", model, "--config", str(folder / "off.yml"), *flags, "--system-prompt", system], input=text, cwd=room, capture_output=True, text=True, timeout=180)
    if run.returncode or not run.stdout.strip():
        raise RuntimeError(run.stderr[-400:])
    return run.stdout.strip()


def hindsight(q: str):
    settings = (Path.home() / ".omp/agent/config.yml").read_text().split("hindsight:")[1]
    at, key = (re.search(rf"{name}:\s*[\"']?([^\s\"']+)", settings).group(1) for name in ("apiUrl", "apiToken"))
    body = json.dumps({"query": q, "max_tokens": 4096, "prefer_observations": True}).encode()
    request = urllib.request.Request(f"{at}/v1/default/banks/default/memories/recall", body, {"authorization": f"Bearer {key}", "content-type": "application/json", "user-agent": "omp"})
    with urllib.request.urlopen(request, timeout=60) as answer:
        return [(r.get("mentioned_at") or r.get("occurred_start") or "", r["text"]) for r in json.load(answer)["results"]]


embed = Embedder(str(folder / "model"))
db = psycopg.connect(url, autocommit=True)


def plain(kind: str, old: bool):
    def find(q: str):
        near = "[" + ",".join(f"{x:.5f}" for x in embed([q], "query")[0]) + "]"
        return [(str(at), text) for _, text, at, _ in db.execute("select * from find(%s, %s, %s, %s, 40)", (q, near, kind, old))]
    return find


def both(q: str):
    raw, facts = plain("raw", False)(q), plain("fact", False)(q)
    # Two sentences for each piece take about the same room.
    return [m for n in range(20) for m in (*facts[n * 2 : n * 2 + 2], *raw[n : n + 1])]


ways = {"Hindsight today": hindsight, "facts, plain search": plain("fact", False), "facts, nothing marked as replaced": plain("fact", True), "raw text, no model": plain("raw", False), "raw text and facts": both}


def shown(found) -> str:
    text, seen = "", set()
    for at, m in found:
        line = f"[{at[:10]}] {m.strip()}\n\n"
        if m in seen or len(text) + len(line) > ROOM:
            continue
        seen.add(m)
        text += line
    return text


questions = json.loads((folder / "questions.json").read_text())
times: dict[str, list[float]] = {w: [] for w in ways}
for n, question in enumerate(questions):
    question["shown"] = {}
    for way, find in ways.items():
        find(question["q"]) if n == 0 else None
        began = time.perf_counter()
        found = find(question["q"])
        times[way].append((time.perf_counter() - began) * 1000)
        question["shown"][way] = shown(found)

today = time.strftime("%d %B %Y")
ANSWER = f"Today is {today}. Answer the question only from the notes given, each with its date. When notes disagree, the newest decides. One or two sentences. If the notes do not say it, write exactly: NOT FOUND."
REFERENCE = f"Today is {today}. From all these notes write the right answer to the question, in at most four lines: the facts an answer must have, and which older facts are no longer true. When notes disagree, the newest decides. If they do not say it, write exactly: NOT FOUND."
COMPARE = 'You compare answers with the right one. For each numbered answer say one of: right (the essential fact is there and true), partly (true but misses the essential part), old (states as current something the right answer says is no longer true), wrong, none (says it was not found). Reply only with a JSON list of these words, in order.'


def work(question):
    text = lambda way: f"<notes>\n{question['shown'][way]}</notes>\n\nQuestion: {question['ask']}"
    everything = "\n".join(dict.fromkeys(line for s in question["shown"].values() for line in s.split("\n\n") if line.strip()))
    question["right"] = question.get("right") or ask(JUDGE, REFERENCE, f"<notes>\n{everything}\n</notes>\n\nQuestion: {question['ask']}")
    order = random.sample(list(ways), len(ways))
    answers = {way: ask(ANSWERS, ANSWER, text(way)) for way in order}
    listed = "\n".join(f"{n + 1}. {a}" for n, a in enumerate(answers.values()))
    said = ask(JUDGE, COMPARE, f"Question: {question['ask']}\n\nRight answer: {question['right']}\n\nAnswers:\n{listed}")
    marks = dict(zip(order, json.loads(re.search(r"\[.*\]", said, re.S).group(0)), strict=True))
    question.setdefault("rounds", []).append({way: [marks[way], answers[way]] for way in ways})
    return question


ROUNDS = 3
for _ in range(ROUNDS):
    with ThreadPoolExecutor(6) as pool:
        questions = list(pool.map(work, questions))
    (folder / "result.json").write_text(json.dumps(questions, ensure_ascii=False, indent=1))
known = [x for x in questions if "NOT FOUND" not in x["right"]]
changed = [x for x in known if x.get("changed")]
print(f"{len(questions)} questions asked {ROUNDS} times, {len(known)} with an answer somewhere, {len(changed)} about something that changed\n")
for way in ways:
    count = lambda mark, among: [sum(x["rounds"][n][way][0] == mark for x in among) for n in range(ROUNDS)]
    words = "  ".join(f"{mark} {sum(count(mark, known)) / ROUNDS:4.1f}" for mark in ("right", "partly", "old", "wrong", "none"))
    print(f"{way:35} {words} | right in each round {count('right', known)} | changed {sum(count('right', changed)) / ROUNDS:.1f} | {median(times[way]):.0f} ms")
