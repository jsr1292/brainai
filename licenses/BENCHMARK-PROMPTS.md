# Benchmark prompt licences

The prompts below are copied verbatim from their upstream benchmark repositories for comparability and are used only
by the benchmark scripts (`src/scripts/benchLmeAnswer.ts` and `src/scripts/benchLocomoAnswer.ts`). They are not part of
the BrainAI application or server.

## LongMemEval

- Answer prompt (`answer_prompt_template`, facts + CoT, lines 64–65):
  `https://raw.githubusercontent.com/xiaowu0162/LongMemEval/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/generation/run_generation.py`
- Judge prompts (`get_anscheck_prompt`, all five templates):
  `https://raw.githubusercontent.com/xiaowu0162/LongMemEval/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/evaluate_qa.py`
- Repository commit: `9e0b455f4ef0e2ab8f2e582289761153549043fc`
- Licence: MIT License

```text
MIT License

Copyright (c) 2024 Di Wu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Mem0 (LoCoMo evaluation)

- Answer prompt (`ANSWER_PROMPT`):
  `https://raw.githubusercontent.com/mem0ai/mem0/v1.0.0/evaluation/prompts.py`
- Judge prompt (`ACCURACY_PROMPT`):
  `https://raw.githubusercontent.com/mem0ai/mem0/v1.0.0/evaluation/metrics/llm_judge.py`
- Repository tag: `v1.0.0`
- Licence: Apache License, Version 2.0 (Mem0, https://github.com/mem0ai/mem0/blob/v1.0.0/LICENSE)

Licensed under the Apache License, Version 2.0 (the "License"); you may not use these prompts except in compliance
with the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0.

