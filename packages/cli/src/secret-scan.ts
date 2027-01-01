/**
 * Finds text that looks like a credential in files about to be published.
 * Shared files go to everyone on the team and stay in the repository's git
 * history, so a match stops the publish. The patterns are specific prefixes
 * and formats, which keeps example data such as fake ids from tripping them.
 */

interface SecretPattern {
  kind: string;
  pattern: RegExp;
}

const PATTERNS: readonly SecretPattern[] = [
  { kind: 'a private key', pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: 'an AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { kind: 'a GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { kind: 'a Slack token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'an Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: 'an OpenAI API key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/ },
  { kind: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'a Stripe secret key', pattern: /\b[rs]k_live_[0-9A-Za-z]{20,}\b/ },
  { kind: 'a Loxo token or connect code', pattern: /\blx[tc]_[A-Za-z0-9_-]{20,}/ },
];

export interface SecretFinding {
  path: string;
  line: number;
  kind: string;
}

const BINARY_PROBE_BYTES = 8000;
const MAX_FINDINGS = 10;

/** Matches in one file; files that look binary are not scanned. */
export function findSecrets(path: string, content: Buffer): SecretFinding[] {
  if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) return [];
  const findings: SecretFinding[] = [];
  const lines = content.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length && findings.length < MAX_FINDINGS; i += 1) {
    for (const { kind, pattern } of PATTERNS) {
      if (pattern.test(lines[i]!)) {
        findings.push({ path, line: i + 1, kind });
        break;
      }
    }
  }
  return findings;
}
