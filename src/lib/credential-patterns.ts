export interface ContentRule {
  rule: string;
  pattern: RegExp;
}

export const pattern = (...parts: string[]): RegExp => new RegExp(parts.join(""), "gim");

// Keep signatures split across source literals so this checker does not report
// its own definitions. Findings deliberately omit matched values from output.
export const credentialRules: ContentRule[] = [
  {
    rule: "private-key",
    pattern: pattern("BEGIN ", "(?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY"),
  },
  { rule: "aws-access-key", pattern: pattern("(?:AK", "IA|AS", "IA)[0-9A-Z]{16}") },
  {
    rule: "github-token",
    pattern: pattern("(?:github_pat_", "[A-Za-z0-9_]+|gh[pousr]_", "[A-Za-z0-9]{30,})"),
  },
  { rule: "openai-api-key", pattern: pattern("sk-", "(?:proj-)?", "[A-Za-z0-9_-]{20,}") },
  { rule: "slack-token", pattern: pattern("xox", "[baprs]-", "[A-Za-z0-9-]{10,}") },
  { rule: "google-api-key", pattern: pattern("AI", "za", "[0-9A-Za-z_-]{30,}") },
  { rule: "stripe-live-key", pattern: pattern("[sr]k_", "live_", "[0-9A-Za-z]{16,}") },
  {
    rule: "jwt",
    pattern: pattern("eyJ", "[A-Za-z0-9_-]+\\.", "[A-Za-z0-9_-]+\\.", "[A-Za-z0-9_-]+"),
  },
];
