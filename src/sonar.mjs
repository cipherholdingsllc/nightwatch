// Opt-in, offline reading of an exported SonarQube findings file. No network, no tokens, no gate changes.
import { readFileSync, statSync } from "node:fs";

const MAX_AGE_MS = 24 * 3600_000;

export function sonarStatus(file, revision, now = Date.now()) {
  const pending = (reason) => ({ status: "PENDING", reason });
  // null is an export that was named but is missing: reading it below fails.
  if (file === undefined) return pending("no analyzer export supplied; findings unknown");
  if (!/^[0-9a-f]{40}$/.test(revision ?? "")) return pending("the exact 40-character revision was not supplied");
  let data;
  try {
    if (statSync(file).size > 5 * 1024 * 1024) return pending("export exceeds size limit");
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return pending("export is missing or unreadable");
  }
  if (data?.revision !== revision) return pending("export is for a different or unstated revision");
  const age = now - Date.parse(data.analyzedAt);
  if (!(age >= 0 && age <= MAX_AGE_MS)) return pending("export is stale or has no analysis time");
  if (!Array.isArray(data.issues)) return pending("export has no issue list");
  const bySeverity = {};
  for (const issue of data.issues) {
    const severity = /^[A-Z]{1,12}$/.test(issue?.severity) ? issue.severity : "UNSPECIFIED";
    bySeverity[severity] = (bySeverity[severity] ?? 0) + 1;
  }
  return { status: "REPORTED", revision, findings: data.issues.length, bySeverity };
}
