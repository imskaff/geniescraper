export interface Advisory {
  id: string;
  name: string;
  severity: string;
  title: string;
  url: string;
}

/** Advisory id: why it is accepted for now. */
export const ACCEPTED: Readonly<Record<string, string>>;

/** Splits the high and critical advisories of an `npm audit --json` report; throws when it is not a usable report. */
export function judgeAudit(
  report: unknown,
  accepted?: Readonly<Record<string, string>>,
): { blocking: Advisory[]; accepted: Advisory[]; unused: string[] };
