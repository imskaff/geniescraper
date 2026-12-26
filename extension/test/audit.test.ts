import { describe, expect, it } from "vitest";
import { ACCEPTED, judgeAudit } from "../scripts/lib/audit.mjs";

const KNOWN = "GHSA-aaaa-bbbb-cccc";
const OTHER = "GHSA-dddd-eeee-ffff";
const LIST = { [KNOWN]: "a tool" };

const advisory = (id: string, severity: string, name = "pkg") => ({
  source: 1,
  name,
  severity,
  title: `${name} is broken`,
  url: `https://github.com/advisories/${id}`,
});

function report(...via: unknown[]) {
  const high = via.length;
  return {
    vulnerabilities: { pkg: { via }, parent: { via: ["pkg"] } },
    metadata: { vulnerabilities: { high, critical: 0 } },
  };
}
const CLEAN = { vulnerabilities: {}, metadata: { vulnerabilities: { high: 0, critical: 0 } } };

const ids = (list: { id: string }[]): string[] => list.map(({ id }) => id);

describe("the dependency audit", () => {
  it("blocks a high or critical advisory that is not listed", () => {
    expect(ids(judgeAudit(report(advisory(OTHER, "high")), LIST).blocking)).toEqual([OTHER]);
    expect(ids(judgeAudit(report(advisory(OTHER, "critical")), LIST).blocking)).toEqual([OTHER]);
  });

  it("lets a listed advisory through, but not another one of the same package", () => {
    const { blocking, accepted } = judgeAudit(report(advisory(KNOWN, "high"), advisory(OTHER, "high")), LIST);
    expect(ids(accepted)).toEqual([KNOWN]);
    expect(ids(blocking)).toEqual([OTHER]);
  });

  it("blocks a listed advisory once it is critical, and any without the list", () => {
    expect(ids(judgeAudit(report(advisory(KNOWN, "critical")), LIST).blocking)).toEqual([KNOWN]);
    expect(ids(judgeAudit(report(advisory(KNOWN, "high")), {}).blocking)).toEqual([KNOWN]);
  });

  it("ignores lower severities, as before", () => {
    const low = { ...report(advisory(OTHER, "moderate")), metadata: { vulnerabilities: { high: 0, critical: 0 } } };
    expect(judgeAudit(low, LIST).blocking).toEqual([]);
  });

  it("names the exceptions that are no longer needed", () => {
    expect(judgeAudit(CLEAN, LIST)).toEqual({ blocking: [], accepted: [], unused: [KNOWN] });
  });

  it("never takes a missing or strange report for a clean one", () => {
    expect(() => judgeAudit({ error: { code: "ENOTFOUND" } })).toThrow("no usable report");
    expect(() => judgeAudit(null)).toThrow("no usable report");
    expect(() => judgeAudit({ ...CLEAN, metadata: { vulnerabilities: { high: 1, critical: 0 } } })).toThrow("names no");
  });

  it("gives a reason for every exception", () => {
    for (const [id, reason] of Object.entries(ACCEPTED)) {
      expect(id).toMatch(/^GHSA(-[a-z0-9]{4}){3}$/);
      expect(reason).not.toBe("");
    }
  });
});
