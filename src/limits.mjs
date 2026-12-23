// The one place that says which task may run for how long.

/** The project's own tests, timed inside the worker. */
export const SUITE_LIMIT_MS = 300_000;
// Longer than the inner limit, so the worker can stop its tests and still say why.
// Were runChild to give up first, the worker's answer and its reason would be lost.
export const SUITE_CHILD_LIMIT_MS = 330_000;
/** Every other task, timed by runChild. */
export const CHILD_LIMIT_MS = 120_000;

export const childLimitMs = (task) => (task.kind === "suite" ? SUITE_CHILD_LIMIT_MS : CHILD_LIMIT_MS);
