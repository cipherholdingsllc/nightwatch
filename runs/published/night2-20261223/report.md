# NightWatch morning report

Run `night2-20261223` · tree `cd864ccd1e6bfb42` (matches the checkout) · status **COMPLETE**

Local quality: **NOT CLEAN** (execution status and quality are separate; this is not an external quality or authenticity claim)
- inconclusive evidence
- failures were observed

## Observed time
- first start: 2026-12-23T11:36:26.175Z
- last stop: 2026-12-23T17:42:01.088Z
- monotonic observed: 365.58 min of 365.00 min target
- longest single segment: 365.58 min (the total adds separate segments and is not continuous execution)
- segments: 1; missed slots: 5
- chain heads: journal ca55a55deda30773, receipts a204d6d554cb453b

## Repairs
- ready: 3; rejected: 0; held: 0
- ready: Prefer  Number.parseInt  over  parseInt . — src/campaign.mjs — pull request 2, commit b3e6f9e7b091
- ready: Prefer  Number.parseInt  over  parseInt . — src/summarize.mjs — pull request 3, commit 25b0e3bad872
- ready: Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking — src/summarize.mjs — pull request 5, commit 67f7ba25af5e
Tirion ran 4 times, 51 seconds, cost $0.23
Trail of one repair: `npm run crew -- trace night2-20261223 r001-e2948248`

## Coverage and counts
- jobs started: 361; proven: 361; held: 0; stale: 0; missing: 0; unfinished: 0
- generated cases: 25920 (14918 deliberately malformed), 1827.1 MB parsed
- project suite runs: 37 (12247 test executions, 5 failed)
- suspects omitted from verification: 0
- labelled control jobs: 0
- job outcomes: clean sample 360, with failures 1, inconclusive 0
- scout task attempts: 361
- interrupted scout tasks safely run again: 0

## Findings
- **intermittent** `17edcb69e3c65eaf` commit refuses a change made after the inspection — ENOSPC: ENOSPC: no space left on device, mkdtemp '<path>/nightwatch-workspace-XXXXXX'
  - occurrences: 1; attempts in first observation: fail, fail, pass, pass; jobs: job-00139
  - repro: `TZ=America/Los_Angeles node --test --test-randomize --test-random-seed=3123038679 --test-concurrency=2 test/unit/*.test.mjs`
- **intermittent** `267c91413a2d993a` prepare refuses an unknown start and differing lock files — ENOSPC: ENOSPC: no space left on device, mkdtemp '<path>/nightwatch-workspace-XXXXXX'
  - occurrences: 1; attempts in first observation: fail, fail, pass, pass; jobs: job-00139
  - repro: `TZ=America/Los_Angeles node --test --test-randomize --test-random-seed=3123038679 --test-concurrency=2 test/unit/*.test.mjs`
- **intermittent** `5607537657f0f93a` checks stop at the first that does not pass — ENOSPC: ENOSPC: no space left on device, mkdtemp '<path>/nightwatch-workspace-XXXXXX'
  - occurrences: 1; attempts in first observation: fail, fail, pass, pass; jobs: job-00139
  - repro: `TZ=America/Los_Angeles node --test --test-randomize --test-random-seed=3123038679 --test-concurrency=2 test/unit/*.test.mjs`
- **intermittent** `c06e8e69bf414499` changed git settings stop the workspace — ENOSPC: ENOSPC: no space left on device, mkdtemp '<path>/nightwatch-workspace-XXXXXX'
  - occurrences: 1; attempts in first observation: fail, fail, pass, pass; jobs: job-00139
  - repro: `TZ=America/Los_Angeles node --test --test-randomize --test-random-seed=3123038679 --test-concurrency=2 test/unit/*.test.mjs`
- **inconclusive** `dff6174dc633c69a` a repair is prepared, inspected, committed, checked and pushed once — ENOSPC: ENOSPC: no space left on device, rename '<path>/one.state.json.<n>.tmp' -> '<path>/one.state.json'
  - occurrences: 1; attempts in first observation: fail, other, pass, pass; jobs: job-00139
  - repro: `TZ=America/Los_Angeles node --test --test-randomize --test-random-seed=3123038679 --test-concurrency=2 test/unit/*.test.mjs`

## Labelled controls (not product findings)
None in this run.

## Holds and gaps
None.

## Quality checks
- final shuffled suite: passed
- SonarQube: PENDING — no analyzer export supplied; findings unknown
- lint, type check, coverage: not configured
- main branch status: not assessed

## Method
Scout and Triage are Omega 1.9.0 agents driven by a fixed local policy. They called no language model and edited no code.
The repair crew is three Omega agents with a fixed local policy. Tirion (a coding tool that uses a language model) wrote the repairs in throwaway clones. No repair was merged by the program.

## Next human decision
Pull requests waiting for a person: 2, 3, 5. Review each, then merge or close it.
Reproduce signature 17edcb69e3c65eaf and decide whether it is a parser defect or a check defect.
