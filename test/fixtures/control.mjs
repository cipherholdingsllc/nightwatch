// LABELLED CONTROL ONLY. Proves that NightWatch can tell reproducible from intermittent failures.
// It is not production code and its failures are never counted as findings.
export function controlFails(mode, attempt) {
  if (mode === "reproducible") return true;
  if (mode === "intermittent") return attempt % 2 === 0;
  return false;
}
