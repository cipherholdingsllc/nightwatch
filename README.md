# NightWatch

A private, local test campaign for the bundled TAP and JUnit summarizer. Two Omega agents (Scout and Triage) run under a fixed local policy. No language model is called, no code is edited, and no network access is needed to run it.

Requires Node 24 or later and the dependencies already listed in `package.json`.

## Commands

```sh
npm test                       # unit and integration tests (integration starts real processes)
npm run smoke                  # short run with labelled controls; not a night run
npm run recovery               # SIGKILLs its own disposable scheduler twice; every job still finishes
npm run night                  # full run; --run-id, --minutes and --interval-seconds are optional
npm run night -- --resume ID   # resume with the original settings
npm run report -- --run ID     # recompute and print the report; --sonar FILE --revision SHA optional
npm run repro -- '<json>'      # rerun a spec copied from a report
npm run summarize -- FILE      # summarize one TAP or JUnit file
```

## Reading results

- **Execution status** says how the run ended: `COMPLETE` (the observed time target was reached and the final suite was run), `PARTIAL`, `HELD` or `BOUNDED-DEMO`.
- **Local quality** is `CLEAN` or `NOT CLEAN`. It needs proof for every job, a passing final suite, consistent receipts and no observed, inconclusive or omitted failures. `night` and `report` exit non-zero otherwise. Labelled controls are listed separately and are not product findings.
- Observed time is the sum of all segments. The longest single segment is shown beside it; a stitched total is not continuous execution.

A run is bound to its directory, source and test files, Node and Omega versions, policy, seed and configuration. If any of these change, start a new run.

## Recovery

Pull the plug, or press Ctrl-C, and resume with `npm run night -- --resume ID`. Finished work is adopted, never repeated. A sealed Scout result whose acknowledgement was lost is adopted as it stands. An interrupted Scout task is run again, which is safe because it is a pure function of its saved seed; an interrupted triage resumes from the Omega checkpoint. Each repeat of a Scout task is recorded in the journal, checked by the proof and counted in the report. A requested stop leaves the same state on disk as a crash.

A kill at any write is recoverable. The resume restores lost bookkeeping and marks it `recovered`: a checkpoint record that Omega had stored but the journal had not, the acknowledgement of a finished triage, and the heartbeat of a job that had already closed. The writer lock is created in one step, so it is never left half written. Omega events are telemetry and are never restored, so an interrupted pass may be missing its last events.

## Limitations

- `CLEAN` covers sampled inputs and local files only. It does not prove the absence of defects, and it says nothing about external quality gates.
- Digests detect accidental damage and inconsistency. They are not signatures, so someone who can rewrite the run directory can forge a consistent one.
- A Scout task gets at most 3 attempts. If all are interrupted, the job is held.
- At most 20 failing cases per batch are re-verified; the rest are counted as omitted.
- Lint, type checking and coverage are not configured. SonarQube is read only from an exported file.
