import { escapeHtml } from './brevo';
import { DEFAULT_APP_BASE_URL } from './app-url';

const BASE_STYLES = `
  #outlook a { padding: 0 }
  .ExternalClass { width: 100% }
  .ExternalClass, .ExternalClass p, .ExternalClass span,
  .ExternalClass font, .ExternalClass td, .ExternalClass div { line-height: 100% }
  body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100% }
  table, td { mso-table-lspace: 0; mso-table-rspace: 0 }
  img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none }
  a img { border: none }
  td img { vertical-align: top }
  table, table td { border-collapse: collapse }
  body { margin: 0; padding: 0; width: 100% !important }
  @media all and (max-width:639px) {
    .container { width: 100% !important; max-width: 600px !important }
    .mobile { width: auto !important; max-width: 100% !important; display: block !important }
  }
`;

const FOOTER_ROW = `
  <table cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:600px;">
    <tbody>
      <tr>
        <td style="padding:24px 32px 0;">
          <table cellpadding="0" cellspacing="0" border="0" width="100%">
            <tbody>
              <tr><td style="border-top:1px dashed #B7B8C2;font-size:0;line-height:0;">&nbsp;</td></tr>
            </tbody>
          </table>
        </td>
      </tr>
      <tr>
        <td style="padding:16px 32px 48px;font-family:Helvetica,Arial,sans-serif;font-size:13px;color:#747686;">
          &copy; 2026 Aplora
        </td>
      </tr>
    </tbody>
  </table>
`;

function wrapInShell(preheader: string, bodyContent: string): string {
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style type="text/css">${BASE_STYLES}</style>
  <!--[if mso]><style type="text/css">body,table,td,a{font-family:Arial,Helvetica,sans-serif!important;}</style><![endif]-->
</head>
<body style="font-family:Helvetica,Arial,sans-serif;margin:0;padding:0;background-color:#ffffff;">
  <div>
    <span style="color:transparent;display:none;height:0;max-height:0;max-width:0;opacity:0;overflow:hidden;visibility:hidden;width:0;">${escapeHtml(preheader)}</span>
  </div>
  <table cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;">
    <tbody>
      <tr>
        <td align="center" valign="top" style="vertical-align:top;line-height:1;padding:48px 32px 0;">
          <table cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:600px;">
            <tbody>
              <tr>
                <td align="left" valign="top" style="padding:16px 32px 8px 32px;">
                  <p style="padding:0;margin:0;font-family:Helvetica,Arial,sans-serif;color:#111827;font-size:18px;line-height:26px;font-weight:700;">Aplora</p>
                </td>
              </tr>
            </tbody>
          </table>
          <table cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:600px;border-collapse:separate;">
            <tbody>
              <tr>
                <td align="left" valign="top" bgcolor="#ffffff" style="vertical-align:top;line-height:1;background-color:#ffffff;border-radius:0;">
                  <table cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:separate;">
                    <tbody>
                      <tr>
                        <td align="left" valign="top" bgcolor="#ffffff" style="vertical-align:top;line-height:1;padding:32px 32px 48px;background-color:#ffffff;">
                          ${bodyContent}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </td>
              </tr>
            </tbody>
          </table>
          ${FOOTER_ROW}
        </td>
      </tr>
    </tbody>
  </table>
</body>
</html>`;
}

function darkButton(href: string, label: string): string {
  return `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:24px 0 0;">
    <tbody>
      <tr>
        <td align="center" valign="middle" bgcolor="#131316" style="border-radius:6px;padding:0;">
          <a target="_blank" href="${href}"
            style="display:inline-block;cursor:pointer;text-decoration:none;font-family:Helvetica,Arial,sans-serif;font-size:13px;font-weight:500;color:#ffffff;border-radius:6px;height:30px;line-height:30px;padding:0 14px;white-space:nowrap;background:linear-gradient(180deg,rgba(255,255,255,0.10) 45%,rgba(255,255,255,0.00) 55%),#131316;box-shadow:0 2px 3px 0 rgba(0,0,0,0.20),0 0 0 0.5px #131316,inset 0 1px 0 0 rgba(255,255,255,0.15);">
            ${escapeHtml(label)}
          </a>
        </td>
      </tr>
    </tbody>
  </table>`;
}

/**
 * Password-changed security notification email.
 * Sent from noreply@example.com after a successful self-service password
 * change (whether from the console app or Zitadel admin UI). Zitadel's own
 * built-in password-change notification is disabled in the bootstrap script
 * (passwordChange: false in the notification policy) precisely so this email
 * is the sole notification — it has the correct button URL pointing to
 * the product entry (APP_BASE_URL, app.example.com), not
 * auth.example.com/ui/console (which is protected
 * by Cloudflare Access and inaccessible to regular users).
 */
export function passwordChangedHtml(
  displayName: string,
  appUrl: string = DEFAULT_APP_BASE_URL
): string {
  const body = `
    <h1 align="left" style="padding:0;margin:0;font-style:normal;font-family:Helvetica,Arial,sans-serif;font-size:24px;line-height:32px;color:#111827;font-weight:700;">Password changed</h1>
    <p align="left" style="padding:0;margin:16px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      Hi ${escapeHtml(displayName)},
    </p>
    <p align="left" style="padding:0;margin:12px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      The password for your Aplora account was changed. If you made this change, you can safely ignore this email.
    </p>
    <p align="left" style="padding:0;margin:12px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      If you didn&rsquo;t make this change, please contact your organization admin immediately &mdash; your account may have been compromised.
    </p>
    ${darkButton(`${appUrl}`, 'Log in to Aplora')}
  `;
  return wrapInShell('Your Aplora password has been changed', body);
}

export function orgInviteHtml(
  displayName: string,
  orgName: string,
  role: 'org:admin' | 'org:member',
  appUrl: string = DEFAULT_APP_BASE_URL
): string {
  const roleLabel = role === 'org:admin' ? 'an admin' : 'a member';
  const body = `
    <h1 align="left" style="padding:0;margin:0;font-style:normal;font-family:Helvetica,Arial,sans-serif;font-size:24px;line-height:32px;color:#111827;font-weight:700;">You've been added to ${escapeHtml(orgName)}</h1>
    <p align="left" style="padding:0;margin:16px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      Hi ${escapeHtml(displayName)},
    </p>
    <p align="left" style="padding:0;margin:12px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      You've been added to <strong style="color:#111827;">${escapeHtml(orgName)}</strong> on Aplora as ${roleLabel}. You can now access the organization's projects and data.
    </p>
    ${darkButton(`${appUrl}`, 'Open Aplora')}
  `;
  return wrapInShell(`You've been added to ${orgName} on Aplora`, body);
}

export function roleChangedHtml(
  displayName: string,
  orgName: string,
  role: 'org:admin' | 'org:member',
  appUrl: string = DEFAULT_APP_BASE_URL
): string {
  const roleLabel = role === 'org:admin' ? 'Admin' : 'Member';
  const roleDesc =
    role === 'org:admin'
      ? 'You now have admin access, including the ability to manage members and organization settings.'
      : "Your access has been updated to member. You can still access the organization's projects and data.";
  const body = `
    <h1 align="left" style="padding:0;margin:0;font-style:normal;font-family:Helvetica,Arial,sans-serif;font-size:24px;line-height:32px;color:#111827;font-weight:700;">Your role has changed</h1>
    <p align="left" style="padding:0;margin:16px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      Hi ${escapeHtml(displayName)},
    </p>
    <p align="left" style="padding:0;margin:12px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      Your role in <strong style="color:#111827;">${escapeHtml(orgName)}</strong> has been updated to <strong style="color:#111827;">${roleLabel}</strong>. ${roleDesc}
    </p>
    ${darkButton(`${appUrl}`, 'Open Aplora')}
  `;
  return wrapInShell(`Your role in ${orgName} has changed`, body);
}

export function memberRemovedHtml(
  displayName: string,
  orgName: string,
  appUrl: string = DEFAULT_APP_BASE_URL
): string {
  const body = `
    <h1 align="left" style="padding:0;margin:0;font-style:normal;font-family:Helvetica,Arial,sans-serif;font-size:24px;line-height:32px;color:#111827;font-weight:700;">You've been removed from ${escapeHtml(orgName)}</h1>
    <p align="left" style="padding:0;margin:16px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      Hi ${escapeHtml(displayName)},
    </p>
    <p align="left" style="padding:0;margin:12px 0 0;font-family:Helvetica,Arial,sans-serif;color:#747686;font-size:14px;line-height:22px;">
      You've been removed from <strong style="color:#111827;">${escapeHtml(orgName)}</strong> and no longer have access to its projects and data. If you believe this was a mistake, please contact the organization admin.
    </p>
    ${darkButton(`${appUrl}`, 'Open Aplora')}
  `;
  return wrapInShell(`You've been removed from ${orgName}`, body);
}
