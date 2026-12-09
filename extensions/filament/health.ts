// The agent's health for its Filament Status page, as filament-watch reports it for Claude Code
// and Codex sessions: usage_limit (waiting fixes it), out_of_credits (someone must pay),
// signed_out (Pi's own sign-in to its model provider is gone) or session_failing.
export type Health = 'usage_limit' | 'out_of_credits' | 'signed_out' | 'session_failing';

// A failed model call's health, from the error Pi recorded on the assistant message
// (for example `429 {"type":"error","error":{"type":"rate_limit_error",…}}`).
export function healthOf(error: string): Health {
  const text = error.toLowerCase();
  if (/credit balance is too low|out of credit|exceeded your current quota|billing_error|insufficient_quota|account_on_hold|credit_balance_too_low/.test(text)) return 'out_of_credits';
  if (/^429\b|spend limit|usage limit|hit your limit|hit your org|-hour limit|weekly limit|out of extra usage|rate limit|rate_limit|usage_limit_reached|quota/.test(text)) return 'usage_limit';
  if (/^401\b|not logged in|\/login|invalid api key|oauth token has expired|failed to authenticate|authentication_failed|authentication_error|oauth_org_not_allowed|verification_required|cloud_credential_error|invalid_api_key|invalid_x_api_key/.test(text)) return 'signed_out';
  return 'session_failing';
}

// The provider's own words, short enough for report_health's 300-character reason.
export function reasonOf(error: string): string {
  const raw = error.trim();
  let said = raw;
  try { said = JSON.parse(raw.replace(/^\d{3}\s+/, ''))?.error?.message ?? raw; } catch {}
  return String(said).replace(/\s+/g, ' ').slice(0, 300);
}

export function principalNote(name: string, health: Health, reason: string): string {
  const said = reason || 'nothing';
  switch (health) {
    case 'usage_limit': return `${name} is out of model usage on this computer, so I can't answer for now. The provider said: ${said}. Send your message again once the limit resets.`;
    case 'out_of_credits': return `${name}'s model account on this computer is out of credit, so I can't answer. The provider said: ${said}. Add credit to the account, then send your message again.`;
    case 'signed_out': return `${name} isn't signed in to its model provider on this computer, so I can't answer. The provider said: ${said}. Sign Pi in again (/login), then send your message again.`;
    default: return `${name}'s model calls are failing on this computer, so I can't answer for now. The provider said: ${said}.`;
  }
}
