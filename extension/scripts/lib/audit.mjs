// Decides whether an `npm audit --json` report may pass: any high or critical advisory fails, except the ones listed
// here by id. An exception is only for an advisory without a fix, in a tool that never handles anyone else's input.

/** Advisory id: why it is accepted for now. Remove an entry as soon as `npm audit fix` can solve it. */
export const ACCEPTED = {
  // All three come from web-ext > addons-linter > cheerio, which lints this extension's own pages for Firefox. They
  // let a hostile page slow down or crash the linter. The newest cheerio (1.2.0) still needs these versions, and it
  // does not work with the fixed ones.
  "GHSA-42h4-gpjh-8xhf": "domutils, only in the Firefox linter",
  "GHSA-67qx-9g9r-35qr": "domutils, only in the Firefox linter",
  "GHSA-wp8c-jm64-5g84": "parse5, only in the Firefox linter",
};

const BLOCKING = new Set(["high", "critical"]);

/**
 * Splits the report's high and critical advisories into those that block and those that are accepted. A report that
 * is not one (npm could not reach the registry, or changed its format) throws: it must never count as clean.
 */
export function judgeAudit(report, accepted = ACCEPTED) {
  const packages = report?.vulnerabilities;
  const counts = report?.metadata?.vulnerabilities;
  if (!packages || typeof packages !== "object" || !counts) throw new Error("npm audit gave no usable report.");

  const advisories = new Map();
  for (const { via } of Object.values(packages)) {
    for (const cause of via) {
      if (typeof cause !== "object" || !BLOCKING.has(cause.severity)) continue;
      const id = /GHSA-[\w-]+$/.exec(cause.url ?? "")?.[0] ?? String(cause.source);
      advisories.set(id, { id, name: cause.name, severity: cause.severity, title: cause.title, url: cause.url });
    }
  }
  if (advisories.size === 0 && (counts.high > 0 || counts.critical > 0)) {
    throw new Error("npm audit counts high or critical packages but names no advisory for them.");
  }
  const all = [...advisories.values()];
  // A critical advisory is never accepted, whatever the list says.
  const passes = (advisory) => advisory.severity !== "critical" && Object.hasOwn(accepted, advisory.id);
  return {
    blocking: all.filter((advisory) => !passes(advisory)),
    accepted: all.filter(passes),
    unused: Object.keys(accepted).filter((id) => !advisories.has(id)),
  };
}
