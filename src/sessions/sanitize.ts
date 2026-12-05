import path from "node:path";

const SECRET_REPLACEMENTS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END [^-]+-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_OPENAI_KEY]"],
  [/\bsk-ant-(?:api03-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_ANTHROPIC_KEY]"],
  [/\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}\b/g, "[REDACTED_STRIPE_KEY]"],
  [/\bwhsec_[0-9a-zA-Z]{24,}\b/g, "[REDACTED_WEBHOOK_SECRET]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED_GOOGLE_KEY]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{15,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_JWT]"],
  [
    /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s'"]+:[^@\s'"]{6,}@(?!localhost\b|127\.0\.0\.1\b)[^\s'"]+/g,
    "$1://[REDACTED_CREDENTIALS]",
  ],
];

const USER_HOME_PATH_RE =
  /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|C:\\Users\\[A-Za-z0-9._-]+)/g;

const GENERIC_SECRET_ASSIGN_RE =
  /((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|signing[_-]?secret)\s*[:=]\s*['"])([A-Za-z0-9_/+=-]{20,})(['"])/gi;

/**
 * Scrubs API keys, tokens, credentials, and local user home paths from text
 * extracted out of coding agent session transcripts so exported prompts,
 * debriefs, and trajectories pass `evalkit audit --strict`.
 */
export function sanitizeSessionText(input: string, repoRoot?: string | null): string {
  if (!input) return "";
  let out = input;

  if (repoRoot) {
    const normalizedRoot = path.resolve(repoRoot);
    const escaped = normalizedRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${escaped}[/\\\\]?`, "g"), "");
  }

  for (const [re, replacement] of SECRET_REPLACEMENTS) {
    out = out.replace(re, replacement);
  }

  out = out.replace(GENERIC_SECRET_ASSIGN_RE, "$1[REDACTED_SECRET]$3");
  out = out.replace(USER_HOME_PATH_RE, "~");

  return out;
}

/**
 * Converts an absolute file path observed in a session into a clean repo-relative
 * path (or redacted home-relative path) with zero local username leakage.
 */
export function normalizeSessionFilePath(
  rawPath: string,
  repoRoot?: string | null,
  sessionCwd?: string | null
): string {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return "";

  const roots = [repoRoot, sessionCwd].filter((r): r is string => Boolean(r)).map((r) => path.resolve(r));
  for (const root of roots) {
    if (trimmed === root) return ".";
    if (trimmed.startsWith(`${root}${path.sep}`) || trimmed.startsWith(`${root}/`)) {
      return path.relative(root, trimmed).replace(/\\/g, "/");
    }
  }

  return sanitizeSessionText(trimmed, repoRoot).replace(/\\/g, "/");
}
