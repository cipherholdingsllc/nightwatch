# NightWatch

[SonarQube Cloud project](https://sonarcloud.io/summary/overall?id=cipherholdingsllc_nightwatch&branch=main) · [Pull requests of the repair crew](https://github.com/cipherholdingsllc/nightwatch/pulls?q=is%3Apr+head%3Anightwatch%2F)

NightWatch fixes your code overnight, and proves every fix.

**Want to see how it started?** [The first prompts Tirion got, word for word](PROMPTS.md).

At night, two agents called Scout and Triage test the project and check any failure again before they report it. A repair crew of Picker, Fixer and Gatekeeper takes small SonarQube issues and turns them into pull requests. In the morning a person reads the results. The crew never merges; merging is decided outside the crew, by a person or under a rule a person has set.

## How one repair works

1. Picker chooses a small, safe SonarQube issue.
2. Fixer has Tirion change the code in a throwaway clone. Every attempt gets its own folder.
3. A patch guard looks at the change. It refuses changes outside the editable paths and changes that are too large.
4. The project's tests run.
5. The exam runs: the changed code replays jobs from an earlier night and must give the same answers.
6. Gatekeeper pushes a branch and opens a pull request.
7. Gatekeeper waits for SonarQube's verdict for that exact commit.
8. If something fails, there is at most one more try, with the findings if SonarQube gave any.
9. Then the crew is done with that repair; it never merges.

## Start it

You need:

- Node 24 or later, and `npm ci`
- `git`
- `gh`, signed in
- Tirion, signed in
- a repository that is connected to SonarQube Cloud

Set the repository, the SonarQube project, the editable paths, the checks and the limits in `nightwatch.config.json`. Then run:

```sh
npm run shift
```

`--run-id`, `--minutes` and `--interval-seconds` are optional for a new run. `--no-repairs` runs only the test night.

The project stores no secret. It uses the sign-ins of `gh` and Tirion. No environment variable is required. `TIRION_HOME` and `TIRION_SETTINGS_PATH` are optional.

## Pull the plug

To try it, start a shift and note the run ID it prints. Then find the processes, kill them and resume:

```sh
pgrep -fl 'src/(shift|cli|crew)\.mjs'
kill -9 PID...
npm run shift -- --resume ID
```

If you kill only the test night or only the crew, the shift starts it again. When the test night is already complete but a repair is still open, `--resume` starts only the crew, for at least one minute; it finishes the step it is on, and the same command continues the repair if it is still open. A shift exits with 1 when its night was NOT CLEAN and with 2 when it gave up or could not start.

Pressing Ctrl-C leaves the same state on disk as a crash.

What is kept:

- Finished work is adopted, never repeated.
- A sealed Scout result whose acknowledgement was lost is adopted as it stands.
- The repair ledger says where each repair stands. A branch or pull request that already exists is adopted.

What runs again:

- An interrupted Scout task. This is safe because it is a pure function of its saved seed. Each repeat is recorded in the journal, checked by the proof and counted in the report.
- An interrupted triage, from the Omega checkpoint.
- An interrupted fix, in a new folder. Anything left over from the old attempt can only write into the old folder.
- Checks that had not been recorded.

A kill at any write is recoverable. The resume restores lost bookkeeping and marks it `recovered`: a checkpoint record that Omega had stored but the journal had not, the acknowledgement of a finished triage, and the heartbeat of a job that had already closed. The writer lock is created in one step, so it is never left half written. Omega events are telemetry and are never restored, so an interrupted pass may be missing its last events.

Tirion and the checks are started through a small leash. When the crew dies, the leash stops them within a few seconds.

How to see it in the log: `npm run log -- ID` shows `process stopped (last sign of life)`, then `picked up again` with the number of finished jobs kept. For the crew it names the step of the repair it continues from.

## What it will never do

- merge
- push to the main branch
- force-push
- delete remote branches
- change settings
- accept pending or unknown as passed
- change tests or configuration

Who merges: pull requests 1 and 2 were merged by Claude Code after the owner said yes to each one. During the night run `night2-20261223` (started 2026-12-23 at 03:36 local time) the owner allowed green pull requests of the repair crew to be merged without asking each time. Claude Code does this merging with a small script that runs outside NightWatch; the repair crew itself still cannot merge. The script merges only when the repair ledger is intact and says the repair is ready, the tests, the exam and SonarQube passed for that exact commit, the pull request still has that commit, it changes only files under `src/`, and, if the main branch has moved since the fix was tested, the unit tests and the exam pass again on the combined code. It stops merging if SonarQube does not pass on the main branch afterwards. Text inside the crew's pull requests says "A person merges" because that is the crew's default wording; in this night the merges were done as described here. The same rule covers a second run of the repair crew, `crew2-20261223`, started on 2026-12-23 at 04:02 local time in its own folder, with the owner's yes. The reason: the first crew stopped after three fixes, because at that time it counted its own fixes and not the open pull requests on GitHub. This was corrected in pull request 6. Claude Code also merged its own reviewed pull requests with the improvements made during the night (4, 6 and 9 and later ones on branches that start with `best/`) under the same permission, only after the tests, the exam and SonarQube passed; for changes to the README alone, such as pull request 4, only SonarQube had to pass.

## Read the results

```sh
npm run log -- ID                    # the night as a story; add --follow to watch
npm run report -- --run ID           # recompute and print the morning report
npm run crew -- status ID            # where each repair stands
npm run crew -- trace ID REPAIR      # the records that led to one repair's result
npm run merge -- ID NUMBER           # a person at a terminal merges one ready pull request
npm run publish-log -- ID            # copy the logs for an outside reader; add --partial for an unfinished run or a half-written last line
```

`publish-log` also works for a run of the repair crew alone.

A file given to `npm run summarize` or `--sonar` must lie in the folder the command runs in.

- **COMPLETE**: the test night reached its time target and ran the final test suite.
- **PARTIAL**: the run ended before that.
- **HELD**: something could not be trusted, so it was set aside for a person.
- **CLEAN**: every job has proof, the final suite passed, the receipts agree and no failure was observed or left unjudged. It is not a promise that there are no defects. **NOT CLEAN** means one of these is missing.

`BOUNDED-DEMO` marks a short demonstration run with a fixed number of jobs.

## Run logs

| Run | Version | What ran | Log |
| --- | --- | --- | --- |
| `night-20261223T054820Z`: 2026-12-22 21:48 to 2026-12-23 04:18 local time (Pacific), 6 h 30 min in one piece, no restart | commit `92d4151`, the first version, before pull request 1 | Scout and Triage only, with fixed rules and no language model. 391 jobs, 28,080 random test reports, 40 runs of the test suite, no problem found. The repair crew did not exist yet in this version | [night.log](runs/published/night-20261223T054820Z/night.log), [report.md](runs/published/night-20261223T054820Z/report.md) |
| `night2-20261223`: 2026-12-23 03:36 to 09:42 local time (Pacific), 6 h 5 min in one piece, no restart | commit `b0171b4`, after pull request 1 | Test night and repair crew. Status COMPLETE; the final test suite passed. Scout and Triage, with fixed rules and no language model: 361 jobs, 25,920 random test reports, 37 runs of the test suite. The repair crew: three repairs, pull requests 2, 3 and 5, all merged. Pull request 5 failed SonarQube once and passed on the second try. The report says NOT CLEAN, because one job failed: job 139 at 05:56. The disk of the computer was full because of another program, so five tests failed. All five passed when they were run again. Triage called four of them intermittent and one inconclusive. Five starts were skipped because the job before them took too long; the log names them. The longest gap between two signs of life was 268 seconds, near the end, when the computer was busy with other work, such as making the demo video | [night.log](runs/published/night2-20261223/night.log), [report.md](runs/published/night2-20261223/report.md), [journal.jsonl](runs/published/night2-20261223/journal.jsonl), [repairs-ledger.jsonl](runs/published/night2-20261223/repairs-ledger.jsonl) |
| `crew2-20261223`: 2026-12-23 04:02 to 04:57 local time (Pacific), 55 minutes | commit `f237230`, after pull request 6 | The repair crew alone, six repairs. Four were merged (pull requests 7, 10, 13 and 14). Pull request 8 passed SonarQube on the second try but conflicts with 7. Pull request 11 failed SonarQube twice and was put aside | [night.log](runs/published/crew2-20261223/night.log), [repairs-ledger.jsonl](runs/published/crew2-20261223/repairs-ledger.jsonl) |

Nobody touched the first run between its start and its end. The journal, the receipts, the events and the report are unchanged copies of what the run wrote. `night.log` was written afterwards from those records by the newer version, because the first version had no readable log. The first version's records are not hash-chained. The newer version's records are. The report says that SonarQube is pending. The project was not connected to SonarQube until after the run had started.

Check the copies:

```sh
cd runs/published/night-20261223T054820Z && shasum -a 256 -c SHA256SUMS
```

The same check works in the folder of `crew2-20261223`; its ledger is hash-chained, and `HEADS` holds the last hash.

The last open finding, which pull request 8 was about, was fixed in pull request 15.

## How it is built

| Group | Source files in `src/` |
| --- | --- |
| Test night | `cli`, `runner`, `agents`, `worker`, `suite`, `limits`, `campaign`, `history`, `summarize`, `paths` |
| Repair crew | `crew`, `crew-config`, `repair-model`, `issues`, `github`, `fixer`, `workspace`, `patch-guard`, `action-gate`, `exam` |
| Evidence | `ledger`, `run-chain`, `graph`, `state`, `run-files`, `nightlog`, `report`, `sonar`, `publish` |
| Tools | `shift`, `merge`, `leash`, `process`, `smoke`, `recovery` |

For development:

```sh
npm test          # unit and integration tests; integration starts real processes
npm run smoke     # a short run with labelled controls
npm run recovery  # kills its own disposable scheduler and checks that every job still finishes
```

## Limits

- `CLEAN` covers sampled inputs and local files only. It does not prove the absence of defects, and it says nothing about external quality gates.
- Tirion runs with its own workspace guard and tool list and without an operating system sandbox, because it needs the login keychain.
- The hash chains of the journal, the receipts and the repair ledger notice edits, removals, swaps and a journal cut after a receipt. They do not notice a cut of the last receipts, or somebody who rewrites everything. Digests and chains are not signatures.
- The exam covers the summarizer, not the whole program, and only the saved jobs. It missed one change: the repair crew's fix in pull request 7 gave another result for function names that consist only of white space. The automatic review found it after the merge. Pull request 17 made the result exactly as before and added tests for it.
- Only small issues are tried.
- The crew does not combine two of its own fixes. Its next fix can start before the last one is merged. If both change the same lines, the second pull request conflicts; it stays open for a person. This happened once, with pull requests 7 and 8.
- The project's tests run the changed code with the rights of the person who started NightWatch. The patch guard checks the text of a change, not what it does when it runs; a separate user or machine is the way to isolate it.
- A Scout task gets only a few attempts. If all are interrupted, the job is held.
- Only a limited number of failing cases per batch are checked again. The rest are counted as omitted.
- Lint, type checking and coverage are not configured locally. The report reads SonarQube only from an exported file.
- The leash cannot stop a program that moves itself out of its process group, or one whose leash was itself killed with `kill -9`.
- Checks that run again after a crash use the same folder. They could overlap for a moment with checks left over from before.
- The check that a file lies in the folder and the opening of the file are two steps. Somebody who can change the folder in between can still swap the file.
- NightWatch does not check the free disk space before it starts a job.

## Made with

Tirion CLI wrote the application code and tests. Omega 1.9.0 runs the agents. SonarQube Cloud is the quality gate. Claude Code planned the work, wrote the requests for Tirion and checked the results independently. Claude Code also merged green pull requests as described above. The Devin GitHub app reviews pull requests in this repository automatically. It wrote none of the code. Its reviews of pull requests 1 to 16 listed 23 possible issues. Claude Code checked each one. Tirion fixed 21 of them, in pull requests 6, 9, 12, 16 and 17. For 14 of the 21, the code had already been merged: nine notes on pull request 1, and five on pull requests 6, 7 and 12. The other two are described under "Limits".

Claude Code recorded and edited the demo video. The voice is an AI voice from ElevenLabs. Claude Code drew the title and the ending. A short recap video uses one AI video clip from Higgsfield. The terminal and web page recordings are real.

## License

NightWatch is open source under the [MIT License](LICENSE).
