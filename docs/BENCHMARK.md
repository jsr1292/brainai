Leer en español: [docs/es/BENCHMARK.md](es/BENCHMARK.md)

# How well recall finds things

BrainAI's search is measured on LoCoMo, a public test of memory over long conversations
([snap-research/locomo](https://github.com/snap-research/locomo), Maharana et al., 2024, CC BY-NC 4.0). Its ten
conversations run to about 600 turns each, over many weeks, with questions about what was said.

> These tests start from facts that are already stored. They do not show that the right things get saved, replaced and
> forgotten in normal use. That is measured end to end, with real assistants and the real save and approval paths, in
> [LIFECYCLE-EVAL.md](LIFECYCLE-EVAL.md).

## Answer accuracy, end to end

The rest of this page measures retrieval only: whether the right facts come back. Memory products publish a different
number: a model answers each question from what the memory returns, and another model grades the answer. This section
measures BrainAI that way, under the published protocols, so the numbers can be put next to Zep's and Mem0's.

| Test | Answer model | **BrainAI** | Zep (graph) | Mem0 + graph | Mem0 | Whole history in the prompt |
|---|---|---:|---:|---:|---:|---:|
| LongMemEval_S, 500 questions | gpt-4o | **79.8%** | 71.2% | | | 60.2% |
| LongMemEval_S, 500 questions | gpt-4o-mini | **78.4%** | 63.8% | | | 55.4% |
| LoCoMo, 1,540 questions | gpt-4o-mini | **77.1%** | 66.0% | 68.4% | 66.9% | 72.9% |

The other systems' numbers are copied from their own papers: LongMemEval from Zep's
([arXiv 2501.13956](https://arxiv.org/abs/2501.13956), Tables 2 and 3), LoCoMo from Mem0's
([arXiv 2504.19413](https://arxiv.org/abs/2504.19413), Tables 1 and 2). I did not run Zep or Mem0 myself.

### How it was run

- **What BrainAI gives the model** is exactly what an assistant gets from the `recall` tool: one search with the
  question, up to 12 facts within about 8,000 characters, chosen by the server's own code (`selectAssistantRecall`).
  Nothing is tuned per benchmark. BrainAI 1.11.0, EmbeddingGemma-300m (4-bit) and the mMiniLM reranker (int8), all
  local; each conversation turn is saved as a fact on its own date.
- **LongMemEval:** the official answer prompt (facts plus chain of thought) and the official grader prompts, all five,
  from the LongMemEval repository at commit 9e0b455; grader `gpt-4o-2024-08-06`, as the authors used. Answer models
  `gpt-4o-2024-11-20` (the version Zep reports) and `gpt-4o-mini-2024-07-18`. Scores use the official grouping (the 30
  abstention questions count inside their question types).
- **LoCoMo:** the answer and grader prompts of Mem0's paper (mem0 repository, tag v1.0.0), `gpt-4o-mini-2024-07-18`
  for both, LoCoMo's own answers, the 446 adversarial questions left out as in the paper. Not Mem0's later grader,
  which accepts an answer when one item of a list or a date within 14 days is right.
- **Models through OpenRouter**, temperature 0. Zero answer or grading errors in every run. Cost: LongMemEval $4.08
  (gpt-4o) and $0.76 (gpt-4o-mini), LoCoMo $0.35.

### Per question type

LongMemEval with gpt-4o, BrainAI against Zep's published numbers (official grouping):

| Type | Questions | BrainAI | Zep |
|---|---:|---:|---:|
| Single session, user | 70 | 95.7% | 92.9% |
| Single session, assistant | 56 | 100% | 80.4% |
| Single session, preference | 30 | 66.7% | 56.7% |
| Multi-session | 133 | 63.2% | 57.9% |
| Knowledge update | 78 | 87.2% | 83.3% |
| Temporal reasoning | 133 | 78.2% | 62.4% |

The 30 abstention questions (the thing asked about was never said): 63% answered "I don't know" correctly with
gpt-4o, 73% with gpt-4o-mini.

LoCoMo, BrainAI only: single-hop 84.1%, temporal 74.5%, multi-hop 69.1%, open-domain 47.9%. I don't put these beside
the paper's per-type numbers: the papers name LoCoMo's numbered categories differently, and I have not confirmed which
of Mem0's columns is which.

### What to keep in mind

- **One run each.** The papers report means of several runs (Mem0's: 10). With 500 and 1,540 questions, one run moves
  by about one to two points; the gaps above are 8 to 15 points.
- **Retrieval is mine, grading is theirs.** The prompts and graders are the published ones, but I wrote the code that
  formats BrainAI's facts into them. The formatting is recorded in each result file.
- **113 of LongMemEval's turns were not saved** (of about 433,000 facts), refused by BrainAI's save checks: the same in
  every run here.
- **Open-domain on LoCoMo is weak (48%)**: those questions need reasoning beyond what was said, and BrainAI only
  retrieves.

### What didn't help

- **More facts per search.** Giving the model 20 facts instead of 12 scored the same on LoCoMo (77.3% against 77.1%).
- **Letting the model search by itself**, up to 3 times (agent mode, not a published protocol). It helped on LoCoMo
  (79.9%) but hurt on LongMemEval (75.0% against 78.4%). Replaying the model's own searches showed why: it shortened
  the question into keywords ("week-long trip with family") and added vague extra phrasings that pushed good results
  out. With the question as asked, the right part of the conversation was among the results for 88.0% of LongMemEval
  questions; with the model's own searches, 84.8%.

That led to two changes in 1.11.1. Extra phrasings now count a quarter as much as the question when picking
candidates, so they can't push out what the question found, and each still brings its own top 3 facts to the
reranker, so a question in one language still finds a fact saved in another. And the tool now asks assistants for the
question as the owner asked it. In the same agent-mode runs:

| | Before | After |
|---|---:|---:|
| First search uses the question as asked, LongMemEval | 18% | 82% |
| First search uses the question as asked, LoCoMo | 6% | 96% |
| Right part of the conversation found, LongMemEval (replay) | 84.8% | 87.8% |
| Answers right, LongMemEval | 75.0% | 75.8% |
| Answers right, LoCoMo | 79.9% | 79.7% |

Search got better; the answer scores stayed within the run-to-run spread. The single-search numbers at the top don't
change: they send no extra phrasings. (The "after" answer runs were made before the top-3 reserve was added; replaying
their searches with it gives the same or slightly better retrieval.)

### Per-question results

[docs/benchmarks/](benchmarks/) has one JSONL file per run: each question's id, type, BrainAI's answer, the grader's
reply and the grade. The LongMemEval files also have the question and the expected answer (MIT-licensed). The LoCoMo
files leave out the question and answer text, because LoCoMo is CC BY-NC; ids match `locomo10.json`. A few
LongMemEval rows have their text left out by the repository's privacy check (see that folder's README).

### Running it

```bash
# once: an OpenRouter API key in ~/.config/brainai/openrouter-key (or OPENROUTER_KEY_FILE); the search models (npm run model)
npm run bench:lme-answer -- --answer-model gpt-4o --max-dollars 6    # LongMemEval: about 5 hours the first time (embeddings), then minutes
npm run bench:lme-answer -- --answer-model gpt-4o-mini --max-dollars 2
npm run bench:locomo-answer -- --max-dollars 1                         # LoCoMo, about 25 minutes
npm run bench:locomo-answer -- --mode agent                            # the model searches by itself (up to 3 times)
npm run bench:replay -- --from bench-results/<agent run>.json          # replay an agent run's searches, free
```

Each run stops at `--max-dollars`; answers are cached in `bench-results/cache/`, so a repeat costs nothing.

## What is measured

**Retrieval only.** Every turn of a conversation is saved as one fact in a fresh, empty brain ("Caroline on 8 May,
2023: …", photos as their captions). Each question is then asked through BrainAI's own recall, with the server's
default settings and its local models, for up to 10 results. A question counts as found at rank *n* when the *n*th
result is one of the turns LoCoMo marks as its evidence.

No language model writes or judges an answer. These numbers are therefore **not comparable** to the end-to-end LoCoMo
scores that memory products publish, where a model answers from what was retrieved and another model grades it.
They say how often the right part of the conversation reaches the assistant, which is the part BrainAI is
responsible for.

Left out: the 446 adversarial questions (category 5, which have no answer in the conversation) and 4 questions
without evidence. A multi-hop question counts as found when any one of its evidence turns is returned.

**Corrected evidence.** An independent audit of LoCoMo's answer key
([dial481/locomo-audit](https://github.com/dial481/locomo-audit), CC BY-NC 4.0) found 156 errors, 57 of them
questions whose evidence points at the wrong turn. Because this benchmark scores exactly that evidence, those 57
questions use the audit's corrected turns by default. The other 99 errors concern the answer, not where it is, and
change nothing here. `--evidence original` scores LoCoMo's own evidence.

## Results

8 November 2026, BrainAI 1.0.1 with the reranker (unreleased B3): search model Xenova/multilingual-e5-small (q8),
reranker cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (int8), LoCoMo data at commit cbfbc1d. 5,882 turns saved; 1,536
questions scored; 195 seconds on an Apple Silicon Mac.

Recall's search finds its first 20 matches by meaning and by words; the reranker, a small local model, then reads the
question next to each of them and puts them in its order.

| Questions | How many | Found first | In the top 5 | In the top 8 (default) | In the top 10 | MRR |
|---|---:|---:|---:|---:|---:|---:|
| Single-hop | 841 | 56.2% | 73.8% | 75.9% | 77.1% | 0.638 |
| Multi-hop | 282 | 41.1% | 66.7% | 69.9% | 70.2% | 0.527 |
| Temporal | 321 | 56.4% | 74.5% | 76.9% | 77.6% | 0.643 |
| Open-domain | 92 | 15.2% | 32.6% | 35.9% | 41.3% | 0.236 |
| **All** | **1,536** | **51.0%** | **70.2%** | **72.6%** | **73.8%** | **0.595** |

MRR (mean reciprocal rank) is 1 when the answer always comes first, 0.5 when it comes second on average; both tables
count answers up to the 20th result (`--limit 20`).

The reranker only reorders the first 20 matches, so the top 20 (75.9%) is the same with or without it; what changes is
how near the top the answer comes. On the author's own brain (about 370 facts and 70 questions with known answers) the
right fact came first for 76% of questions instead of 61%. It costs CPU on each recall: on that brain a recall takes
about 0.3 s (median over its 52 questions, 1.7 s of CPU time across cores) on an Intel Core Ultra 7 mini PC, with the
reranker reading 20 real facts. Until B5 it took 0.9 s and 18 s of CPU, because the two local models' thread pools
spun against each other; each model now uses at most 6 threads that sleep while waiting. A first estimate of 65 ms,
made with 20 short made-up facts, was far too low. Reading less of each fact would be faster (192 tokens: 0.21 s) but
lost answers on long facts (LoCoMo with turns packed into 1,000-character facts: 86.1% in the top 8 instead of 90.8%),
so the reranker reads up to 256 tokens. A larger reranker (bge-reranker-v2-m3) found the
answer first a little more often (59% on LoCoMo) but took several seconds a search, too slow to be the default.
`RERANK=off` turns it off.

### Nicknames and other phrasings (B4)

Scored against the audit's corrected evidence (see above), the current search finds the answer first for 51.7% of
the 1,536 questions, in the top 8 for 73.8% and in the top 20 for 76.9% (MRR 0.603), the same as before within a few
questions. LoCoMo cannot show B4's two additions: its questions are in English and name no projects. They were
measured on the author's own brain instead (52 questions, and 20 more kept aside and never used for tuning):

| | Found first | In the top 3 | In the top 8 |
|---|---:|---:|---:|
| Before B4 | 77% | 90% | 96% |
| With nicknames and other phrasings | 83% | 94% | 98% |
| Kept-aside questions, before → after | 80% → 75% | 90% → 95% | 100% → 100% |

On the 52 questions, six moved and all for the better: Spanish questions about facts written in English, and
questions that call a project by its everyday name. Of the 20 kept aside, one moved up (sixth to second) and one down
(first to second). Each extra phrasing is one more pass of the reranker, and a recall uses at most two (a nickname's
real-name phrasing counts as one), so a recall with two takes up to three times as long; on the author's questions,
which include some, the slowest tenth took about 0.6 s. Two other ideas were measured and
left out: extra vectors for the parts of long facts (no gain on these questions or on LoCoMo with turns packed into
1,000-character facts, `--pack 1000`) and a short header before each fact for the reranker (a gain on one set, a loss
on the other).

### When nothing matches closely (B6)

The reranker's best score also tells when nothing matches closely, but not reliably enough to hide results: some of the
author's real questions scored lower than unrelated ones (lowest real −5.4, highest unrelated −0.6). So recall always
returns its nearest facts, and when the reranker's best score is below −4 the reply says none of them matches the
question closely. Measured on the score itself, that is 3 of 72 real questions and 23 of 32 unrelated ones; a question
answered by its project's pinned status never gets the note, and with `RERANK=off` there is none.

Skipping the reranker when the search's first match clearly wins was measured and left out: done safely (only when the
first match beats every other in the pool by 0.03 or more in similarity) it saved about 5% of the reranker's work on
LoCoMo and 1–6% on the author's questions.

### Questions about where something stands (B7)

A question asking how a project is going gets that project's roadmap and newest status on top: the reranker cannot read
roadmap lines ("Done / Now / Next") and would bury them. Since B7, with the reranker on, that happens only when the
question is about the whole project ("how is X going?", "what's the next step for X?", "¿qué queda por hacer en X?").
When it names one part ("what's the latest on X's episode strip?"), the roadmap and status compete with the other facts
and the one about that part usually comes first. The author's recall test has three sets: 52 main questions, 20 kept
aside and 100 drafted from the author's facts in November 2026 (kept aside too). On the 100 the right fact came first
for 89% of questions instead of 86%; the 52 and the 20 did not change.

### Search words and 12 results (B9)

Since B9 a saving assistant can add `keys` to a fact: up to 15 search words the text doesn't say (other names, the
other language, an event's date). They are embedded with the fact and put in the keyword index, and never shown. The
gain depends on assistants writing them, so it was simulated, not measured on real use: on 742 LoCoMo questions with a
simulated saving assistant, keys in the keyword index alone took the top 8 from 73.5% to 76.0%, and fact and keys
embedded as one text took it to 76.8% (both on today's e5-small; with a better embedder the second reached 87.7% from
84.4%). Details are in the research report "Recall precision beyond B4" (§3.6). The two together were not measured.

Assistants now get up to 12 facts per recall instead of 8, within about 8,000 characters. On LoCoMo the evidence was in
the top 8 for 73.4% of questions, the top 10 for 74.6% and the top 20 for 76.6%, so 12 adds a point or two; the
dashboard is unchanged.

### Time questions (B10)

Since B10, recall reads time words in a question ("last week", "in July 2023", "hace 3 días", "recently") as a range of
days. The facts saved or dated in that range (a date like "2026-11-03" written in the fact counts) that the search
would match anyway get one more ranked list in the fusion: a boost, not a filter. A range that holds more than half the
facts adds nothing, the dashboard's own searches don't read time words, and an assistant can pass exact `since`/`until`
dates to narrow the search. 244 of LoCoMo's 1,986 questions hold time words.

As the bench normally runs, every turn is saved on the day of the run, so no time word can pick out a session.
`--dated` saves each turn on its session's day and asks the questions the day after the last session. Top 20, reranker
on, audited evidence, run on 2026-11-11:

| All 1,536 questions | @1 | @5 | @8 | @10 | @20 | MRR |
|---|---:|---:|---:|---:|---:|---:|
| Undated (as before B10) | 51.9 | 70.9 | 73.5 | 74.7 | 76.6 | 0.604 |
| Dated | 52.7 | 71.7 | 74.3 | 75.5 | 77.6 | 0.611 |

Paired: 15 questions gained and 3 lost within the first result (net +12), 16 gained and 4 lost within 8 (net +12). Only
questions with time words can move; the undated run matches the run before B10 exactly. On the author's own recall test
(170 questions, almost none about a time) nothing changed. The reranker reads only the
text, so the boost mostly decides which facts reach it: with the reranker on, the gain is small.

### EmbeddingGemma as the search model

Since the switch to EmbeddingGemma-300m (4-bit ONNX, 768 dimensions; `EMBED_MODEL=e5` keeps the old model), every
cut-off has a value tuned for it (`src/memory/embeddingProfile.ts`, calibrated with `src/scripts/calibrateEmbedder.ts`):
a recall floor of 0.3 with no window, keyword ranks weighted 0 (meaning alone orders the candidates; keyword-only
matches still reach the reranker), and the search order blended into the reranker's (rerankPrior 1). Top 20, reranker
on, audited evidence, run on 2026-11-11:

| All 1,536 questions | @1 | @5 | @8 | @10 | @20 | MRR |
|---|---:|---:|---:|---:|---:|---:|
| e5-small (before) | 51.9 | 70.9 | 73.5 | 74.7 | 76.6 | 0.604 |
| EmbeddingGemma | 57.0 | 81.6 | 86.6 | 88.3 | 91.7 | 0.678 |

Paired: 124 questions gained and 46 lost within the first result (net +78), 226 gained and 25 lost within 8 (net +201).
The search now finds the right turn among its first 20 for 92% of questions, so the reranker has it to work with far
more often. On the author's own recall test (168 questions, on the mini PC that serves it, the same backup copy for
both): found first 149 instead of 143, in the top 3 162 instead of 160, in the top 8 165 instead of 166 (the one fact
that left the top 8 is within the 12 results an assistant gets). The 20 held-out questions alone: first 16 instead of
15, top 8 19 of 19 for both. Caveat: the keyword weight and rank prior were chosen on all three question files, the
held-out ones included, so those are not an untouched check. On a Mac the same settings gave 150 / 162 / 166 (ONNX
kernels differ slightly between ARM and x86).

Remote models were tried on the same bench before choosing (OpenRouter, 2026-11-11): OpenAI text-embedding-3-small
reached 87.2% at 20, Gemini embedding 87.1%, bge-m3 83.1%, Qwen3-Embedding-8B 80.7%; all below the local model. A paid
reranker (Voyage rerank-2.5) on top of EmbeddingGemma reached 72.3% first on LoCoMo but changed nothing on the author's
own questions, so it was not adopted.

### Without the reranker

The same data, BrainAI 1.0.1's search alone (`npm run bench:locomo -- --limit 20 --rerank off`); 31 seconds.

| Questions | How many | Found first | In the top 5 | In the top 10 | MRR |
|---|---:|---:|---:|---:|---:|
| Single-hop | 841 | 35.7% | 60.4% | 69.7% | 0.469 |
| Multi-hop | 282 | 23.0% | 51.1% | 61.7% | 0.354 |
| Temporal | 321 | 43.9% | 67.9% | 74.1% | 0.546 |
| Open-domain | 92 | 16.3% | 29.3% | 40.2% | 0.229 |
| **All** | **1,536** | **33.9%** | **58.4%** | **67.4%** | **0.450** |

An assistant's recall returns 8 results unless it asks for more, and 20 at most. The same run, scored at each:

| Questions | In the top 8 (default) | In the top 10 | In the top 20 (most) |
|---|---:|---:|---:|
| Single-hop | 66.0% | 69.7% | 78.8% |
| Multi-hop | 58.9% | 61.7% | 73.4% |
| Temporal | 71.3% | 74.1% | 78.8% |
| Open-domain | 37.0% | 40.2% | 46.7% |
| **All** | **64.1%** | **67.4%** | **75.9%** |

Without the reranker, asking for 20 found the answer for about 12 more questions in 100 than the default 8; with it,
the default 8 already finds 72.6%.

What this means in use: for about three questions out of four, an assistant that recalls its default 8 facts gets at
least one turn that answers it (for a multi-hop question, at least one of the turns it needs), and for half of them
the answer is the first fact. Open-domain questions, which need knowledge from outside the conversation, are hardest,
as expected.

## LongMemEval

A second public test, [LongMemEval](https://github.com/xiaowu0162/LongMemEval) (Wu et al., "LongMemEval: Benchmarking Chat
Assistants on Long-Term Interactive Memory", ICLR 2025). Each of its 500 questions comes with its own chat history of
about 50 sessions (115,000 tokens, 550 turns on average) between a user and an assistant, with distractor sessions
mixed in, and one to a few sessions that hold the answer.

**Licence and source.** The code and the data are MIT-licensed (repository LICENSE, "Copyright (c) 2024 Di Wu"; the
Hugging Face dataset card says `license: mit`), so using them for this benchmark is allowed. Data:
[xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) at revision
98d7416c24c778c2fee6e6f3006e7a073259d48f, file `longmemeval_s_cleaned.json` (277 MB, SHA-256
d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442), the September 2025 clean-up of the authors' original
files. It is downloaded into `bench-results/cache/` (git-ignored) and checked against that hash; it is never committed.

### What is measured

Retrieval only, as for LoCoMo, with the same rules: no model writes or judges an answer, runs are paired (the same
facts and questions with the reranker on and off), and the misses are published.

- **Variant: LongMemEval_S** (about 50 sessions per question), not the oracle variant (only the answer sessions, which
  makes retrieval trivial) and not M (about 500 sessions).
- **Unit: one fact per turn**, as LoCoMo's turns are: "User on 2023/05/20 (Sat) 02:21: ..." or "Assistant on ...", saved
  by the owner in a fresh in-memory brain for each question, then asked through the same `MemoryService.recall` the
  server uses, with its default models (EmbeddingGemma 4-bit, reranker mMiniLM int8), for up to 20 results. A turn longer
  than the 1,000-character fact limit (about 4 turns in 10) is cut at paragraph, line, sentence or word ends into several
  facts that each begin with the same speaker and date. I did not pack turns into longer facts: LongMemEval turns
  already average 880 characters, so packing would hold two turns at most, and a fact per turn keeps the turn-level
  labels exact.
- **Two scores.** *Session* (s): an answer session (`answer_session_ids`) is among the first *k* results, which is the
  level LongMemEval itself reports retrieval at. *Turn* (t): a turn labelled `has_answer` is among the first *k*. Because
  a session is about 10 turns, the session score is much easier; turn-level shows whether recall finds the sentence
  and not just the right conversation. For questions that need several sessions, "all" requires every answer session
  among the results (a multi-session question counts as found in "s" when any one is).
- **Abstention** (30 questions, ids ending `_abs`, the thing asked about was never said) is its own row. There is nothing
  to find, so the number that matters is how often recall says so: the share of questions where recall's weak-match
  warning (the server's own cut-off, WEAK_SCORE) would be shown, or recall returned nothing. Its session and turn scores
  are given for completeness (the labelled session is one that talks about something close).
- The brain's clock is not set (the date is in each fact's text). `--dated`, which saves each turn on its session's day
  and asks on the question's date, gave identical numbers here.

### Cost and sample

About 200,000 distinct turns across the 500 histories, and EmbeddingGemma on this Mac embeds about 17 facts a second, so
a full run is about 8 hours (measured: 46 seconds a question, 6,514 s for 140), well over the 2 hours I allowed. The
results below are therefore a **stratified sample: 20 questions of each of the 7 categories (140)**, taken at an even
stride through the file (not random, not chosen by result), 121,062 facts saved. Embeddings are cached per model in
`bench-results/cache/`, so a re-run with the reranker off or on, another limit, or `--dated` takes 1 to 2 minutes.
With 20 questions per row a percentage moves 5 points per question: read differences of a few points as noise.

### Results

18 November 2026, BrainAI 1.4.0 (commit c9969b4, with the A3 files added), EmbeddingGemma-300m (4-bit), reranker
cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (int8), LongMemEval_S cleaned, 20 questions per category, up to 20 results, on
an Apple Silicon Mac. Session: an answer session in the first *k*; Turn: an answer turn in the first *k*.

| Category (20 each) | Session @1 | Session @8 | Session @20 | Turn @1 | Turn @8 | Turn @20 | Weak-match warning |
|---|---:|---:|---:|---:|---:|---:|---:|
| Single-session, user | 100% | 100% | 100% | 75% | 95% | 100% | 0% |
| Single-session, assistant | 100% | 100% | 100% | 75% | 100% | 100% | 5% |
| Single-session, preference | 75% | 100% | 100% | 15% | 70% | 95% | 25% |
| Multi-session | 100% | 100% | 100% | 50% | 95% | 100% | 35% |
| Knowledge update | 100% | 100% | 100% | 55% | 85% | 100% | 0% |
| Temporal reasoning | 95% | 100% | 100% | 55% | 85% | 90% | 30% |
| Abstention | 95% | 100% | 100% | 10% | 20% | 20% | **55%** |
| **All 140** | **95.0%** | **100%** | **100%** | **47.9%** | **78.6%** | **86.4%** | 21.4% |

Recall never returned nothing (0% empty in every category): its search always has nearest facts to show. For the six
real categories the weak-match warning is a false alarm, since an answer is there: 16% of those 120 questions (19 of them) (0% to
35% by category). For abstention it is the right signal, and it fired for 11 of 20 (55%); the other 9 returned plausible
facts with no warning, which is the weak spot for "no answer".

Questions needing every answer session (multi-session, temporal, abstention's labelled sessions): all of them within 8
results for 75%, 80% and 80% of questions (within 20: 100%, 85%, 90%); overall 90.7% within 8 and 96.4% within 20.

Without the reranker (the search alone, same facts): session 95.0 / 99.3 / 100 and turn 34.3 / 77.1 / 86.4 (at 1 / 8 /
20), MRR 0.965 either way. The reranker's gain is at the turn level at rank 1: 47.9% instead of 34.3% (multi-session
50% instead of 15%, knowledge update 55% instead of 30%); within 20 it changes nothing, as for LoCoMo. The warning needs
the reranker's score, so it is never shown without it.

Weakest: recognising no-answer questions (abstention, 55% warned; its turn-level 20% is not meaningful, as it has
no answer turn). Among the real categories the weakest are **single-session-preference** (turn @1 15%, @8 70%: the answer is a preference
spread over a long reply, so the labelled turn is often not the one that matches the question words; session rank 1
for 75%, and one question's labelled turn was not in the first 20) and **temporal reasoning** (the evidence for 3 of 20
questions spans sessions that are not all found within 20; turn-level 90% at 20). The 34 facts of 121,062 that were
not saved were refused by the save checks (not investigated).

Misses, per question, are in `bench-results/longmemeval-2026-11-18-sample20.json` (rank of the first answer session,
first answer turn and of all answer sessions for each of the 140 questions). Those files are git-ignored like LoCoMo's.

**Comparison.** The LongMemEval paper reports retrieval at session level over all 500 questions for retrievers such as
BM25, Contriever, Stella and GTE. I did not copy those numbers here: I have not re-checked them against the paper's
tables, and they measure other things (all 500 questions, per-session or per-turn-value indexing with other unit sizes,
recall of any answer session among the top-*k* sessions rather than among *k* facts). The session numbers above are
near the ceiling and, on a 20-question sample, cannot separate retrievers; the turn level and the weak-match rate are
where BrainAI can improve.

```bash
npm run bench:longmemeval -- --sample 20              # 20 questions per category, up to 20 results
npm run bench:longmemeval -- --sample 20 --rerank off  # the search alone (1 minute once embeddings are cached)
npm run bench:longmemeval                              # all 500 questions: about 8 hours here
npm run bench:longmemeval -- --only <question_id,...>  # named questions;  --dated  --limit <n>  --cache/--out <dir>
```

## Running it

```bash
npm run bench:locomo                 # up to 10 results
npm run bench:locomo -- --limit 20    # up to 20
npm run bench:locomo -- --rerank off  # the search alone
npm run bench:locomo -- --evidence original              # LoCoMo's own evidence, without the audit's corrections
npm run bench:locomo -- --against bench-results/<earlier>.json   # questions gained and lost since that run
```

The first run downloads `locomo10.json` (2.8 MB) and the audit's `errors.json` (150 KB) from their pinned commits
into `bench-results/cache/` and checks their SHA-256s; a file that doesn't match is refused, never scored. Results
print as a table and are written to `bench-results/locomo-<date>-top<limit>.json` (`-norerank` added without the
reranker, `-original` with LoCoMo's own evidence), with the models and settings used and each question's rank, so two
runs can be compared question by question. Nothing from LoCoMo or the audit is kept in the repository.

## Recall speed and parity (`npm run bench:recall`)

This benchmark times the full MCP `recall` request and checks that a faster revision still returns the same
facts, order, pages and reply flags, respects access and edits, and marks the same facts as recalled. It measures
process startup and the first request separately, then discards 20 warm-up requests before timing 200 requests per
workload. The cold and warm-up questions are separate from the timed questions. Only the repeat workload cycles its
questions. The concurrent workload has four clients, one with limited project access. The full and limited clients
ask the same visibility question concurrently, and every timed limited reply is checked for restricted content.
The report includes median and p95 latency, CPU time per request, timed peak RSS and concurrent throughput.

On revisions that support clearing the reranker cache, each timed workload and its trace start with an
empty score cache. Repeats within a pass can still hit. The report records batch hits and misses under
`rerankCache` separately in `timings` and `phases`. An absent field means counters were unavailable.
The full `repeat` workload repeats 180 of 200 requests, while its trace repeats only 30 of 50. The
`memoryAfter` snapshot records RSS, V8 heap usage and capacity, and external memory in bytes after each
workload, outside the timer. The benchmark still samples peak RSS during requests.

The server logs cumulative batch counts per local model instance at most hourly when the totals change.
Look for `Local reranker batches (cumulative)` in the logs. One request may span several batches.
The log contains no questions, fact text or cache keys.

The harness builds its own service wiring, so its startup figures cover the benchmark process and model loading.
A separate traced pass uses the first 50 requests per workload (or all 30 in quick mode) to report medians for
embedding, retrieval, reranking, page search and reply preparation. The concurrent trace runs the same four
client streams in parallel. Phase durations include time waiting for shared models. Padding estimates are
calculated after all clients finish. Retrieval and reply preparation are calculated
from the time remaining after the other phases. The `paddingEstimate` field uses token counts capped at the model
limit and assumes sequential batches of `RERANK_BATCH` in call order. A batching experiment needs its own
measurement of the actual batch shapes.

The fixture is a seeded, disposable brain with 4,000 synthetic facts across public and restricted projects, in English
and Spanish, with pages, varied passage lengths, near ties and replaced facts. Correctness cases cover lists, date and
project filters, restricted excerpts and identical questions after edits or access changes.

```bash
npm run bench:recall -- run --models real --label base
npm run bench:recall -- compare bench-results/recall/base.json bench-results/recall/candidate.json --target unique
npm run bench:recall -- pair --base-ref HEAD --candidate-dir . --rounds 4 --target unique --label paired
```

The example compares the last commit (`HEAD`) with your working tree, including uncommitted changes.
The revision IDs in the historical measurements refer to the development repository.

Install the local models with `npm run model` first. `run` writes one report in `bench-results/recall/`.
For a two-file comparison, both reports must use the same harness source hash and dependency lock hash, along
with compatible models, host, threads, fixture and workload settings. The application commits may differ.
Harness commit and dirty status are recorded for context. A two-file comparison checks parity with one round
of evidence, so a real-model timing result is inconclusive.

`pair` takes disposable snapshots of both application trees, including the current checkout when it is the
candidate. Use `--base-dir DIR` to snapshot a base checkout or `--base-ref REF` for a temporary detached worktree.
Both snapshots use this checkout's harness and the candidate's installed dependencies. A dependency lockfile
difference makes the pair incompatible before any child runs. Each child hashes the application source it runs.
A source hash change on either side between rounds makes the pair incompatible. Temporary worktrees and
snapshots are cleaned up on completion or interruption via SIGHUP, SIGINT or SIGTERM. A child exits when its
parent disappears, and `--child-timeout-min` sets its time limit (45 minutes by default, including priming).

Before round one, an untimed base child builds the fixture to prime the shared passage cache. Every run
re-embeds the same 24 sample passages across both languages and all three length bands before fixture building.
For each cached sample, cosine similarity to the live vector must be at least 0.9999. If validation fails,
check whether the cache is stale or the revision changed embeddings. A candidate embedding change counts as
a result change. Query embeddings always use the live model.

Each timed run starts a fresh process. Four rounds by default let each revision run first twice.
Compare a saved paired report with `npm run bench:recall -- compare bench-results/recall/paired.json`.
For thread-tuning experiments, pass `--allow-threads-differ` to `pair` or `compare` to warn about a cross-side
thread mismatch. Thread settings must stay fixed within each side, and model identities must match.
Use `--models fake --facts 80 --quick` with `run` or `pair` for a smoke test. Fake-model comparisons
check parity only. With fewer than three rounds, they return `inconclusive` when parity passes. Quick real-model
comparisons report observations and return an inconclusive speed decision.

The comparison labels both revisions' phase breakdowns separately. Each v2 run has a unique ID.
Reusing a run on either side of a multi-round comparison makes the reports incompatible. Old v1 reports
can still be compared with each other, using start times to detect reuse. They carry a warning because
they lack raw scores and per-request writes, and traced concurrent queries one at a time.

Each v2 report includes the raw reranker scores in candidate order for every phrasing of each timed
and correctness request. A temporary SQLite trigger on each disposable database records every update to
the last-recalled timestamp. The report hashes these writes by client, request and logical fact ID,
along with the final state. This catches skipped updates even with a frozen clock.

Read the decision as follows.

- **`accept`** means the target workload is faster, all parity checks pass and there are no measured regressions.
- **`no-change`** means the target workload is within 5% (exclusive) and noise is below 5%, with no failures or regressions. For fake models it means parity passed.
- **`inconclusive`** means there is too little evidence, a possible regression is too noisy to resolve, or scores drifted.
- **`reject`** means a correctness check failed, a metric regressed or the reports could not be compared.

All real-model speed verdicts and regression checks require at least three timed rounds. Speed uses the median of the paired candidate/base latency ratios. Noise is the larger of the two relative spreads
(range divided by median) across rounds. Calling a workload faster requires at least three rounds, at least 10% lower
median latency, an improvement greater than twice the noise, and improvement in every round. A slower verdict uses
at least 5% higher latency and the same round and noise checks. For p95, CPU per request and timed peak RSS, an increase over 10%
in every pair counts as a regression even if the size of the increase varies. A median paired increase over
10% also counts if it exceeds twice the noise. A median increase over the applicable threshold without
enough evidence to reject blocks acceptance and produces an `uncertain-regression` warning. `--rss-limit-mb N` also warns if either
run's timed peak exceeds N MiB; without it there is no such warning.

| Failure code | What it means |
|---|---|
| `incompatible` | A report is incomplete or its schema, cases or run configuration do not match (exit 2). |
| `request-failed`, `unknown-id` | A request failed or returned an ID outside the fixture. |
| `forbidden-leak`, `stale-answer` | The reply exposed restricted information or missed an edit or grant change. |
| `missing-required`, `lost-item` | An expected item is missing or the candidate lost an item the base returned. |
| `order-changed`, `page-order-changed`, `flag-changed`, `text-changed` | The fact ordering, page hits, reply flags or reply content changed. |
| `score-shape-changed` | The reranker scored a different number of phrasings or candidates. |
| `side-effect-changed`, `tracing-changed-reply` | The recalled marks differ or tracing changed a reply. |

| Comparison exit | Meaning |
|---:|---|
| 0 | `accept` or `no-change` |
| 1 | Correctness or parity failure |
| 2 | Incompatible reports |
| 3 | Speed or memory regression with parity intact |
| 4 | `inconclusive` |

Baseline misses are listed separately. A `score-drift` warning gives the largest absolute difference
in raw or diagnostic scores. Drift alone makes a real-model speed decision inconclusive.
Results are per machine. Compare runs on the same host and keep Mac and mini PC results separate. The benchmark process
uses more memory than the server, so use its timed RSS to compare runs. Size the container from server measurements.

| Machine and revision | Workload | Median (ms) | p95 (ms) | CPU (ms/request) | Timed peak RSS (MiB) | Embed / retrieve / rerank / pages / respond (ms) | Estimated padding waste |
|---|---|---:|---:|---:|---:|---|---:|
| M4 Max Mac, `74127fd0` | unique | 228.3 | 874.7 | 1,127 | 1,288 | 15.0 / 11.9 / 229.4 / 1.0 / 2.2 | 30.0% |
| | repeat | 219.3 | 812.8 | 1,090 | | 15.7 / 11.3 / 198.0 / 0.9 / 2.3 | 40.9% |
| | mixed-length | 288.9 | 346.4 | 1,029 | | 12.8 / 5.3 / 239.5 / 1.1 / 2.6 | 38.7% |
| | concurrent (4 clients) | 797.6 | 2,520.4 | 1,054 | | 15.0 / 12.7 / 154.7 / 1.1 / 2.2 | 33.9% |
| Mini PC (Core Ultra 7 155H), `74127fd0` | unique | 254.1 | 961.5 | 1,531 | 2,292 (typically 1,317 to 1,384) | 21.4 / 19.4 / 253.2 / 2.0 / 4.8 | 31.6% |
| | repeat | 241.9 | 926.2 | 1,532 | | 22.2 / 17.4 / 205.3 / 1.8 / 5.3 | 41.2% |
| | mixed-length | 318.4 | 383.2 | 1,448 | | 17.1 / 8.6 / 273.2 / 2.2 / 6.3 | 39.2% |
| | concurrent (4 clients) | 921.4 | 2,835.6 | 1,468 | | 22.0 / 21.0 / 166.5 / 2.0 / 4.5 | 34.4% |

Both machines were measured on 2026-12-14 with `pair --base-ref 74127fd0 --rounds 4`: the deployed revision against
the same application code, EmbeddingGemma and the reranker at 6 threads each, 200 timed requests per workload in each
of 8 runs. Figures are medians across the four base runs; the RSS is the highest timed peak. The phase columns come
from the traced pass over the first 50 requests of each workload, so they do not add up to the median of all 200.
These historical v1 reports measured concurrent latency with four clients but traced their phases serially.
Use a fresh v2 pair to measure phases under contention.

On the Mac (Node 26), all 48 correctness cases passed in every run, with no parity failure and no baseline miss. The
two sides' medians differed by 0.2% to 1.1%. Noise across rounds was 3.1% to 6.6%, so on this Mac `unique` needs an
improvement above about 13% to be called faster, and the comparison of the revision with itself came out
`inconclusive` rather than `no-change` (noise on `unique` was above the 5% limit). Reranking accounts for about 88% of the sum of the
phase medians for `unique`, and roughly a third of the tokens it reads are padding.

The mini PC run used Node 22 on the host, outside the container, while the live server and the machine's other
services kept running. All 48 correctness cases passed in every run, with no parity failure and no baseline miss. The
two sides' medians differed by 1.0% to 1.7%. Noise across rounds was 4.1% to 9.7% (6.7% on `unique`), so on the mini PC
`unique` also needs an improvement above about 13% to be called faster and `mixed-length` about 19%, and the
self-comparison again came out `inconclusive`. Reranking accounts for about 84% of the sum of the phase medians for `unique`.

Six of the eight mini PC runs peaked at 1,317 to 1,384 MiB of timed RSS. The other two, both base runs that went
second in their round, peaked at 2,264 and 2,292 MiB, and their median latency was 2% to 8% above the median of the
other six on every workload. Those two are among the four base runs behind the table, and they set the noise on
`mixed-length` and `concurrent`. The application code was the same in all eight runs and the cause is not known, so do
not judge memory on Linux from a single run.

### Validation of report v2 (14 December 2026)

We ran `pair --base-ref 74127fd0 --rounds 4` from `1205351a` on each machine with 4,000 synthetic facts.
Both revisions had the same application source hash. All 16 runs passed all 48 correctness checks. Within
each machine, the paired replies, raw scores and recall writes matched across all four workloads. No trace
changed a reply. This covered 6,400 pairs of timed requests across the two machines.

Version 1.13.6 changed one topic in the synthetic data. For comparisons with this release, rerun the
baseline with the same fixture.

The table gives the median of the four base runs for each metric, in milliseconds. Concurrent traces now
use four clients and include time waiting for the shared reranker. The v1 concurrent phase figures above
came from a serial replay.

| Machine | Workload | Median | p95 | Reranking (traced) |
|---|---|---:|---:|---:|
| M4 Max Mac | unique | 232.4 | 897.1 | 231.1 |
| | repeat | 222.7 | 823.8 | 197.5 |
| | mixed-length | 293.6 | 359.5 | 242.4 |
| | concurrent | 805.8 | 2,498.3 | 602.3 |
| Mini PC | unique | 257.1 | 972.3 | 250.8 |
| | repeat | 243.6 | 924.5 | 202.3 |
| | mixed-length | 316.4 | 376.0 | 264.1 |
| | concurrent | 924.6 | 2,904.1 | 709.7 |

Both comparisons returned `inconclusive` (exit 4). Noise on `unique` reached 6.6% on the Mac and 6.5% on
the mini PC, above the 5% limit for `no-change`. Neither comparison detected a regression.

Timed peak RSS ranged from 1,199 to 1,319 MiB on the Mac. Seven mini PC runs peaked between 1,350 and
1,479 MiB. The last base run peaked at 2,302 MiB. Linux memory samples showed the increase in anonymous
memory, mostly in 256 KiB blocks, while file-backed memory stayed stable. The benchmark ran outside the
server container. These measurements do not establish the server's memory requirements.

### Reranker score cache (14 December 2026)

The local reranker keeps the scores of batches it has already read. The key is the question and the exact ordered
batch, because a fact's score depends on the facts that share its batch. The cache holds at most 2,048 batches in
memory, as digests and numbers only. We ran `pair --base-ref a73aa2c1 --rounds 4 --target repeat` from `1c855d70`
on each machine: version 1.13.6 against the same code with the cache. Both comparisons returned `accept`. All 16 runs
passed all 48 correctness checks, and the paired replies, raw scores and recall writes matched on every timed request.

| Machine | Workload | Median before (ms) | Median after (ms) | Verdict |
|---|---|---:|---:|---|
| M4 Max Mac | repeat | 216.4 | 32.6 | faster (84.9%) |
| | unique | 222.2 | 225.4 | same |
| | mixed-length | 290.8 | 287.1 | inconclusive |
| | concurrent | 785.8 | 793.0 | inconclusive |
| Mini PC | repeat | 239.4 | 47.4 | faster (80.1%) |
| | unique | 249.4 | 250.7 | same |
| | mixed-length | 315.5 | 307.6 | inconclusive |
| | concurrent | 912.1 | 920.9 | same |

This is the best case. `repeat` asks 20 questions ten times each, so nine requests in ten are repeats. A first asking
costs the same as before, and a reworded question, a changed candidate or a restart is a miss. CPU per `repeat`
request fell from 1,099 to 202 ms on the Mac and from 1,561 to 303 ms on the mini PC.

Timed peak RSS was 6% to 14% higher with the cache in all four Mac rounds, and 4% and 9% higher in the two mini PC
rounds whose base run stayed in the usual range. The median increase is below the 10% that counts as a regression. A
full cache measured about 0.5 MiB, so it does not explain the difference, and the cause is not known.

In these historical runs the candidate's traced phases do not describe a first asking. The trace replayed requests
that the timed pass has already scored, so the `repeat` and `concurrent` traces showed reranking at about 0.1 ms. Use
the timed medians. A later commit, `9687e397`, changed how the key is hashed and nothing else in recall; a quick
paired run confirmed that replies still matched.

### Cache retest with independent traces (14 December 2026)

We compared 1.13.6 (`a73aa2c1`) with `cc48885a` using four alternating pairs per setting, 4,000 synthetic
facts and `--target repeat`. All 24 runs passed 48/48 checks. All 9,600 paired timed replies, 263,028
raw scores and recall writes matched. The table shows median latency for the repeat workload and the
highest timed process RSS across rounds. Percentages use the median of the four paired latency ratios.

| Setting | Repeat ms, base → cache | Reduction | Peak MiB, base → cache | Overall verdict |
|---|---:|---:|---:|---|
| Mac M4 Max | 220.5 → 33.2 | 85.0% | 1,299 → 1,362 | accept |
| Mini PC, unrestricted | 241.4 → 45.7 | 81.1% | 1,429 → 2,350 | inconclusive |
| Mini PC, 1,536 MiB limit | 248.1 → 45.4 | 81.5% | 1,439 → 1,375 | accept |

Every cached run had 1,080 hits and 120 misses on timed repeats, and 184 hits and 120 misses on their
shorter trace. The other workloads had zero hits in both passes. These data describe exact repeats on
a synthetic workload. They do not predict the hit rate on a live server.

In three unrestricted mini PC runs the candidate peaked above 2,290 MiB. In those runs the largest
V8 heap snapshot after a workload was 983–1,087 MiB. The trigger remains unknown. The additional test
ran the controller and its children together under `systemd-run --user --scope -p MemoryMax=1536M -p MemorySwapMax=0`
with Node 22.23.5. The reported V8 heap limit fell from 4,144 to 792 MiB. All four limited pairs finished
without warnings. This isolated test used no live data. The `--rss-limit-mb 1536` flag alone only warns.
