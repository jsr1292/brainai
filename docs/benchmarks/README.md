# Per-question benchmark results

One JSONL file per end-to-end run described in [docs/BENCHMARK.md](../BENCHMARK.md#answer-accuracy-end-to-end)
([en español](../es/BENCHMARK.md#respuestas-correctas-de-principio-a-fin)). One line per question: its id, type,
BrainAI's answer, the grader's reply and whether it was graded correct; agent-mode files also give how many searches
the model made.

| File | Test | Answer model | Mode | Score |
|---|---|---|---|---:|
| `longmemeval-gpt-4o-single.jsonl` | LongMemEval_S | gpt-4o-2024-11-20 | one search | 79.8% |
| `longmemeval-gpt-4o-mini-single.jsonl` | LongMemEval_S | gpt-4o-mini-2024-07-18 | one search | 78.4% |
| `longmemeval-gpt-4o-mini-agent-1.11.0.jsonl` | LongMemEval_S | gpt-4o-mini-2024-07-18 | up to 3 searches, before step 2 | 75.0% |
| `longmemeval-gpt-4o-mini-agent-1.11.1.jsonl` | LongMemEval_S | gpt-4o-mini-2024-07-18 | up to 3 searches, after step 2 | 75.8% |
| `locomo-gpt-4o-mini-single.jsonl` | LoCoMo | gpt-4o-mini-2024-07-18 | one search | 77.1% |
| `locomo-gpt-4o-mini-agent-1.11.0.jsonl` | LoCoMo | gpt-4o-mini-2024-07-18 | up to 3 searches, before step 2 | 79.9% |
| `locomo-gpt-4o-mini-agent-1.11.1.jsonl` | LoCoMo | gpt-4o-mini-2024-07-18 | up to 3 searches, after step 2 | 79.7% |

**Licences.** LongMemEval is MIT-licensed, so its files include each question and its expected answer. LoCoMo is
CC BY-NC 4.0 (Maharana et al., 2024, [snap-research/locomo](https://github.com/snap-research/locomo)): its files leave
out the question and expected-answer text; the ids (`conv-26:0` = conversation conv-26, question 0) match
`locomo10.json`. BrainAI's answers are shared here for non-commercial checking, under the same terms.

**Text left out.** Every file goes through the same privacy check as the rest of the repository before it is
published. On a few LongMemEval rows (4 to 13 per file) the text happened to contain a word on that check's private
list, so their question, expected answer, answer and grader reply are `null` and the row says `"textRemoved": true`.
Their id, type and grade are kept, so the totals still add up.
