// Fails when a dependency has a known high or critical advisory. As `npm audit --audit-level=high`, except for the few
// advisories listed in lib/audit.mjs, which have no fix yet. Used by CI.
//
//   node scripts/audit.mjs
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACCEPTED, judgeAudit } from "./lib/audit.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function audit(args) {
  // One fixed command line: npm is a batch file on Windows, which only runs through a shell.
  const { stdout, stderr } = spawnSync(["npm audit --json", ...args].join(" "), {
    cwd: root,
    encoding: "utf-8",
    shell: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`npm audit gave no report. ${stderr}`);
  }
}

// What goes to users gets no exceptions.
const shipped = judgeAudit(audit(["--omit=dev"]), {});
const { blocking, accepted, unused } = judgeAudit(audit([]));

for (const { id, name, severity } of accepted) console.log(`Accepted: ${severity} ${name} ${id} (${ACCEPTED[id]})`);
for (const id of unused) console.log(`No longer reported, remove it from scripts/lib/audit.mjs: ${id}`);

const problems = [...new Map([...shipped.blocking, ...blocking].map((advisory) => [advisory.id, advisory])).values()];
if (problems.length > 0) {
  console.error("\nHigh or critical advisories:");
  for (const { severity, name, title, url } of problems) console.error(`  - ${severity} ${name}: ${title} (${url})`);
  process.exit(1);
}
console.log("No other high or critical advisories.");
