import { BRAND_NAME, BRAND_NAME_UPPER } from '../../config/brand.js';

export interface DefaultTemplateSeed {
  key: string;
  name: string;
  channel: 'email' | 'sms' | 'whatsapp';
  subject: string;
  bodyHtml: string;
  bodyText: string;
  variables: string[];
}

export const DEFAULT_REGISTRATION_WELCOME_HTML = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Welcome to ${BRAND_NAME}</title>
</head>
<body style="margin:0;padding:0;background-color:#FAF5F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#3D2530;">
  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#FAF5F0;">
    Your ${BRAND_NAME} account is ready.
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;">
    <tr>
      <td align="center" style="padding:36px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;background-color:#FFFFFF;border:1px solid #E5D5C0;border-radius:14px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td align="center" style="background:linear-gradient(135deg,#4E122B 0%,#7B1C42 100%);background-color:#4E122B;padding:32px 28px;border-bottom:3px solid #C98A1E;">
              <p style="margin:0 0 8px 0;font-size:11px;line-height:16px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#F3C26B;">
                ${BRAND_NAME_UPPER}
              </p>
              <h1 style="margin:0;font-size:22px;line-height:30px;font-weight:700;color:#FFFFFF;">
                Welcome to Svarakshiya &#10024;
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px;background-color:#FFFFFF;">
              <p style="margin:0 0 14px 0;font-size:15px;line-height:24px;font-weight:600;color:#4E122B;">
                Dear {{student_name}},
              </p>
              <p style="margin:0 0 22px 0;font-size:15px;line-height:24px;color:#3D2530;">
                You have successfully registered with <strong style="color:#4E122B;">${BRAND_NAME}</strong>. Your account is now active and ready for courses, live workshops, and community discussions.
              </p>

              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;border-left:4px solid #B8336A;border-radius:8px;margin-bottom:26px;">
                <tr>
                  <td style="padding:20px 22px;">
                    <p style="margin:0 0 12px 0;font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#966716;">
                      ACCOUNT DETAILS
                    </p>
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                      <tr>
                        <td width="34%" style="padding:6px 10px 6px 0;font-size:14px;font-weight:600;color:#4E122B;border-bottom:1px solid #E5D5C0;">Email</td>
                        <td width="66%" style="padding:6px 0;font-size:14px;color:#3D2530;border-bottom:1px solid #E5D5C0;">{{email}}</td>
                      </tr>
                      <tr>
                        <td width="34%" style="padding:10px 10px 0 0;font-size:14px;font-weight:600;color:#4E122B;">Username</td>
                        <td width="66%" style="padding:10px 0 0 0;font-size:14px;color:#3D2530;">@{{username}}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 24px auto;">
                <tr>
                  <td align="center" bgcolor="#B8336A" style="border-radius:8px;">
                    <a href="{{app_url}}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 30px;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;background-color:#B8336A;border-radius:8px;">
                      Open Learning Portal
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin:0;padding-top:20px;border-top:1px solid #E5D5C0;font-size:14px;line-height:22px;color:#3D2530;">
                Warm regards,<br />
                <strong style="color:#4E122B;">Saranya &amp; Team</strong><br />
                <span style="font-size:12px;color:#735663;">${BRAND_NAME}</span>
              </p>
            </td>
          </tr>
        </table>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;">
          <tr>
            <td align="center" style="padding:20px 16px 0 16px;font-size:12px;line-height:19px;color:#735663;">
              Need help? Write to us at <a href="mailto:{{support_email}}" style="color:#4E122B;text-decoration:underline;">{{support_email}}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

export const DEFAULT_PURCHASE_SUCCESS_HTML = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Enrollment Confirmed — ${BRAND_NAME}</title>
</head>
<body style="margin:0;padding:0;background-color:#FAF5F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#3D2530;">
  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#FAF5F0;">
    Your enrollment in {{program_name}} is confirmed.
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;">
    <tr>
      <td align="center" style="padding:36px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;background-color:#FFFFFF;border:1px solid #E5D5C0;border-radius:14px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td align="center" style="background:linear-gradient(135deg,#4E122B 0%,#7B1C42 100%);background-color:#4E122B;padding:32px 28px;border-bottom:3px solid #C98A1E;">
              <p style="margin:0 0 8px 0;font-size:11px;line-height:16px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#F3C26B;">
                ${BRAND_NAME_UPPER}
              </p>
              <h1 style="margin:0;font-size:22px;line-height:30px;font-weight:700;color:#FFFFFF;">
                Enrollment Confirmed &#10024;
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px;background-color:#FFFFFF;">
              <p style="margin:0 0 14px 0;font-size:15px;line-height:24px;font-weight:600;color:#4E122B;">
                Dear {{student_name}},
              </p>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:24px;color:#3D2530;">
                Welcome to <strong style="color:#4E122B;">{{program_name}}</strong>! Your payment and enrollment are officially confirmed. Thank you for investing in yourself and your craft.
              </p>

              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;border-left:4px solid #C98A1E;border-radius:8px;margin-bottom:26px;">
                <tr>
                  <td style="padding:22px 22px;">
                    <p style="margin:0 0 14px 0;font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#966716;">
                      ENROLLMENT SUMMARY
                    </p>
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                      <tr>
                        <td width="34%" style="padding:0 10px 10px 0;border-bottom:1px solid #E5D5C0;font-size:14px;font-weight:600;color:#4E122B;">Program</td>
                        <td width="66%" style="padding:0 0 10px 0;border-bottom:1px solid #E5D5C0;font-size:14px;color:#3D2530;">{{program_name}}</td>
                      </tr>
                      <tr>
                        <td width="34%" style="padding:10px 10px 10px 0;border-bottom:1px solid #E5D5C0;font-size:14px;font-weight:600;color:#4E122B;">Amount Paid</td>
                        <td width="66%" style="padding:10px 0 10px 0;border-bottom:1px solid #E5D5C0;font-size:14px;font-weight:600;">
                          <span style="color:#966716;">{{amount_paid}}</span>
                          <span style="color:#1F6E43;"> (Payment Confirmed)</span>
                        </td>
                      </tr>
                      <tr>
                        <td width="34%" style="padding:10px 10px 10px 0;border-bottom:1px solid #E5D5C0;font-size:14px;font-weight:600;color:#4E122B;">Included</td>
                        <td width="66%" style="padding:10px 0 10px 0;border-bottom:1px solid #E5D5C0;font-size:14px;color:#3D2530;">{{included_items}}</td>
                      </tr>
                      <tr>
                        <td width="34%" style="padding:10px 10px 0 0;font-size:14px;font-weight:600;color:#4E122B;">Start Date</td>
                        <td width="66%" style="padding:10px 0 0 0;font-size:14px;font-weight:600;color:#3D2530;">{{start_date}}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 14px auto;">
                <tr>
                  <td align="center" bgcolor="#B8336A" style="border-radius:8px;">
                    <a href="{{cta_url}}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 30px;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;background-color:#B8336A;border-radius:8px;">
                      {{cta_label}}
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px 0;text-align:center;font-size:12px;color:#735663;word-break:break-all;">
                If the button doesn&rsquo;t work, open: <a href="{{cta_url}}" style="color:#4E122B;">{{cta_url}}</a>
              </p>

              <p style="margin:0;padding-top:20px;border-top:1px solid #E5D5C0;font-size:14px;line-height:22px;color:#3D2530;">
                Warm regards,<br />
                <strong style="color:#4E122B;">Saranya_thecouture</strong><br />
                <span style="font-size:12px;color:#735663;">${BRAND_NAME}</span>
              </p>
            </td>
          </tr>
        </table>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;">
          <tr>
            <td align="center" style="padding:20px 16px 0 16px;font-size:12px;line-height:19px;color:#735663;">
              Need help? Reply to <a href="mailto:{{support_email}}" style="color:#4E122B;text-decoration:underline;">{{support_email}}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

export const DEFAULT_WORKSHOP_CONFIRMED_HTML = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Enrollment Confirmed — ${BRAND_NAME}</title>
</head>
<body style="margin:0;padding:0;background-color:#FAF5F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#3D2530;">
  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#FAF5F0;">
    Your seat for {{program_name}} ({{pass_id}}) is confirmed.
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;">
    <tr>
      <td align="center" style="padding:36px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;background-color:#FFFFFF;border:1px solid #E5D5C0;border-radius:14px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td align="center" style="background:linear-gradient(135deg,#4E122B 0%,#7B1C42 100%);background-color:#4E122B;padding:32px 28px;border-bottom:3px solid #C98A1E;">
              <p style="margin:0 0 8px 0;font-size:11px;line-height:16px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#F3C26B;">
                ${BRAND_NAME_UPPER}
              </p>
              <h1 style="margin:0;font-size:22px;line-height:30px;font-weight:700;color:#FFFFFF;">
                Enrollment Confirmed &#10024;
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px;background-color:#FFFFFF;">
              <p style="margin:0 0 14px 0;font-size:15px;line-height:24px;font-weight:600;color:#4E122B;">
                Dear {{student_name}},
              </p>
              <p style="margin:0 0 22px 0;font-size:15px;line-height:24px;color:#3D2530;">
                Your seat for <strong style="color:#4E122B;">{{program_name}}</strong> is officially confirmed. The live session joining link will be shared prior to the session.
              </p>

              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;border-left:4px solid #B8336A;border-radius:8px;margin-bottom:26px;">
                <tr>
                  <td style="padding:20px 22px;">
                    <p style="margin:0 0 12px 0;font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#966716;">
                      ENROLLMENT DETAILS
                    </p>
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                      <tr>
                        <td width="38%" style="padding:6px 10px 6px 0;font-size:14px;font-weight:600;color:#4E122B;border-bottom:1px solid #E5D5C0;">Pass ID</td>
                        <td width="62%" style="padding:6px 0;font-size:14px;font-weight:700;color:#3D2530;border-bottom:1px solid #E5D5C0;">{{pass_id}}</td>
                      </tr>
                      <tr>
                        <td width="38%" style="padding:8px 10px 8px 0;font-size:14px;font-weight:600;color:#4E122B;border-bottom:1px solid #E5D5C0;">Amount Paid</td>
                        <td width="62%" style="padding:8px 0;font-size:14px;color:#3D2530;border-bottom:1px solid #E5D5C0;">{{amount_paid}}</td>
                      </tr>
                      <tr>
                        <td width="38%" style="padding:8px 10px 8px 0;font-size:14px;font-weight:600;color:#4E122B;border-bottom:1px solid #E5D5C0;">Razorpay Payment ID</td>
                        <td width="62%" style="padding:8px 0;font-size:13px;color:#3D2530;border-bottom:1px solid #E5D5C0;word-break:break-all;">{{payment_id}}</td>
                      </tr>
                      <tr>
                        <td width="38%" style="padding:10px 10px 0 0;font-size:14px;font-weight:600;color:#4E122B;">WhatsApp</td>
                        <td width="62%" style="padding:10px 0 0 0;font-size:14px;color:#3D2530;">{{whatsapp}}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 24px auto;">
                <tr>
                  <td align="center" bgcolor="#B8336A" style="border-radius:8px;">
                    <a href="{{cta_url}}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 30px;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;background-color:#B8336A;border-radius:8px;">
                      {{cta_label}}
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin:0;padding-top:20px;border-top:1px solid #E5D5C0;font-size:14px;line-height:22px;color:#3D2530;">
                Warm regards,<br />
                <strong style="color:#4E122B;">Saranya &amp; Team</strong><br />
                <span style="font-size:12px;color:#735663;">${BRAND_NAME}</span>
              </p>
            </td>
          </tr>
        </table>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;">
          <tr>
            <td align="center" style="padding:20px 16px 0 16px;font-size:12px;line-height:19px;color:#735663;">
              Need help? Write to us at <a href="mailto:{{support_email}}" style="color:#4E122B;text-decoration:underline;">{{support_email}}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

export const DEFAULT_SIGNUP_OTP_HTML = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Confirm your email</title>
</head>
<body style="margin:0;padding:0;background-color:#FAF5F0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#3D2530;">
  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#FAF5F0;">
    Your confirmation code is {{code}}.
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FAF5F0;">
    <tr>
      <td align="center" style="padding:36px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;background-color:#FFFFFF;border:1px solid #E5D5C0;border-radius:14px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td align="center" style="background:linear-gradient(135deg,#4E122B 0%,#7B1C42 100%);background-color:#4E122B;padding:32px 28px;border-bottom:3px solid #C98A1E;">
              <p style="margin:0 0 8px 0;font-size:11px;line-height:16px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#F3C26B;">
                ${BRAND_NAME_UPPER}
              </p>
              <h1 style="margin:0;font-size:22px;line-height:30px;font-weight:700;color:#FFFFFF;">
                Confirm your email
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px;background-color:#FFFFFF;">
              <p style="margin:0 0 14px 0;font-size:15px;line-height:24px;color:#3D2530;">
                Dear {{student_name}},
              </p>
              <p style="margin:0 0 22px 0;font-size:15px;line-height:24px;color:#3D2530;">
                Enter this code to finish setting up your account.
              </p>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td align="center" style="padding:4px 0 22px 0;">
                    <div style="display:inline-block;padding:16px 28px;border:1px solid #E5D5C0;border-radius:12px;background-color:#FAF5F0;font-size:30px;line-height:36px;font-weight:700;letter-spacing:8px;color:#4E122B;">
                      {{code}}
                    </div>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 14px 0;font-size:14px;line-height:22px;color:#6B5560;">
                The code is good for {{minutes}} minutes. If it expires, ask for a new one from the signup page.
              </p>
              <p style="margin:0;font-size:14px;line-height:22px;color:#6B5560;">
                If you did not try to create an account, you can ignore this email &mdash; nothing has been set up, and nobody can use the address without this code. Questions? Write to {{support_email}}.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

export const DEFAULT_TEMPLATE_SEEDS: DefaultTemplateSeed[] = [
  {
    key: 'email_signup_otp',
    name: 'Signup Email Confirmation Code',
    channel: 'email',
    subject: `{{code}} is your ${BRAND_NAME} confirmation code`,
    bodyHtml: DEFAULT_SIGNUP_OTP_HTML,
    bodyText: `Dear {{student_name}},\n\nYour ${BRAND_NAME} confirmation code is {{code}}.\nIt is good for {{minutes}} minutes.\n\nIf you did not try to create an account, ignore this email.\n\nNeed help? Contact {{support_email}}`,
    variables: ['student_name', 'code', 'minutes', 'support_email'],
  },
  {
    key: 'email_registration_welcome',
    name: 'Registration Welcome Email',
    channel: 'email',
    subject: `Welcome to ${BRAND_NAME}!`,
    bodyHtml: DEFAULT_REGISTRATION_WELCOME_HTML,
    bodyText: `Dear {{student_name}},\n\nYou have successfully registered with ${BRAND_NAME}.\nEmail: {{email}}\nUsername: @{{username}}\n\nOpen Learning Portal: {{app_url}}\n\nNeed help? Contact {{support_email}}`,
    variables: ['student_name', 'email', 'username', 'app_url', 'support_email'],
  },
  {
    key: 'email_purchase_success',
    name: 'Course / Masterclass Purchase Confirmation',
    channel: 'email',
    subject: 'Enrollment Confirmed — {{program_name}} | Svarakshiya',
    bodyHtml: DEFAULT_PURCHASE_SUCCESS_HTML,
    bodyText:
      'Dear {{student_name}},\n\nYour enrollment in {{program_name}} is confirmed!\nAmount Paid: {{amount_paid}}\nIncluded: {{included_items}}\nStart Date: {{start_date}}\n\n{{cta_label}}: {{cta_url}}\n\nNeed help? Contact {{support_email}}',
    variables: [
      'student_name',
      'program_name',
      'amount_paid',
      'included_items',
      'start_date',
      'cta_url',
      'cta_label',
      'support_email',
    ],
  },
  {
    key: 'email_workshop_confirmed',
    name: 'Live Workshop Registration Confirmation',
    channel: 'email',
    subject: 'Enrollment Confirmed — {{program_name}} ({{pass_id}})',
    bodyHtml: DEFAULT_WORKSHOP_CONFIRMED_HTML,
    bodyText: `Dear {{student_name}},\n\nYour seat for {{program_name}} is officially confirmed!\n\nPass ID: {{pass_id}}\nAmount Paid: {{amount_paid}}\nRazorpay Payment ID: {{payment_id}}\nWhatsApp: {{whatsapp}}\n\n{{cta_label}}: {{cta_url}}\n\nNeed help? Contact {{support_email}}`,
    variables: [
      'student_name',
      'program_name',
      'pass_id',
      'amount_paid',
      'payment_id',
      'whatsapp',
      'cta_url',
      'cta_label',
      'support_email',
    ],
  },
];
