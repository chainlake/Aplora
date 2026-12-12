import type { Env } from '../types';

/**
 * Sends a transactional email directly via Brevo's own API
 * (POST https://api.brevo.com/v3/smtp/email, `api-key` header for auth,
 * `sender`/`to`/`subject`/`htmlContent` in the body -- endpoint path,
 * auth header name, and body shape confirmed from developers.brevo.com
 * today, not recalled from training data).
 *
 * Exists specifically to give different Aplora features their own
 * sender identity (invitations@example.com, notifications@example.com,
 * noreply@example.com), matching what Clerk did. Zitadel's own
 * notification system only supports ONE active SMTP provider/sender at a
 * time (confirmed from zitadel.com/docs: "Only one provider can be
 * active"), so it can't do this for anything Zitadel triggers natively
 * (registration verification, password reset via its own login UI) --
 * this helper is only for emails THIS APP decides to send itself (e.g.
 * org invitations, see org-admin.ts's handleAddOrgMember), not a
 * replacement for Zitadel's notification system as a whole.
 *
 * Best-effort by design at every call site that uses this -- a failed
 * email send should essentially never roll back or fail the underlying
 * action it's attached to (e.g. an org invite's actual access grant
 * already succeeded by the time this runs); callers should catch/log,
 * not propagate, unless sending the email IS the entire point of the
 * request.
 */
export interface SendBrevoEmailInput {
  senderEmail: string;
  senderName: string;
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
}

export async function sendBrevoEmail(
  env: Env,
  input: SendBrevoEmailInput
): Promise<{ ok: boolean; error?: string }> {
  if (!env.BREVO_API_KEY) {
    return { ok: false, error: 'BREVO_API_KEY is not configured.' };
  }

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      sender: { email: input.senderEmail, name: input.senderName },
      to: [{ email: input.toEmail, name: input.toName }],
      subject: input.subject,
      htmlContent: input.htmlContent
    })
  });

  if (!response.ok) {
    let errorMessage = `Brevo API returned ${response.status}.`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body.message) errorMessage = body.message;
    } catch {
      // best-effort
    }
    return { ok: false, error: errorMessage };
  }

  return { ok: true };
}

/** Escapes a string for safe interpolation into htmlContent. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
