import nodemailer, { type Transporter } from 'nodemailer';
import { BRAND_NAME } from '../../config/brand.js';
import { env } from '../../config/env.js';
import { getActiveTemplateByKey, getPreferenceString } from '../config/config.service.js';
import { DEFAULT_TEMPLATE_SEEDS } from '../config/email-templates.defaults.js';

export interface SendMailInput {
  to: string;
  subject: string;
  html?: string | null;
  text: string;
  from?: string;
  replyTo?: string;
}

let cachedTransporter: Transporter | null = null;

function getSmtpTransporter(): Transporter | null {
  if (env.MAIL_PROVIDER !== 'smtp' || !env.SMTP_USER || !env.SMTP_PASS) {
    return null;
  }
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: {
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
      },
    });
  }
  return cachedTransporter;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderTemplateString(
  template: string,
  variables: Record<string, string | number | undefined>,
  escapeValues: boolean,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    const raw = variables[key];
    if (raw === undefined || raw === null) return '';
    const str = String(raw);
    return escapeValues ? escapeHtml(str) : str;
  });
}

export async function sendMail(
  input: SendMailInput,
): Promise<{ delivered: boolean; mode: string }> {
  const fromAddress =
    input.from ?? (await getPreferenceString('email_from_address', env.MAIL_FROM_DEFAULT));
  const fromName = await getPreferenceString('email_from_name', BRAND_NAME);
  const formattedFrom = fromAddress.includes('<') ? fromAddress : `${fromName} <${fromAddress}>`;

  const transporter = getSmtpTransporter();
  if (!transporter) {
    console.info(
      `[mail:console] to=${input.to} from="${formattedFrom}" subject="${input.subject}"`,
    );
    // The body too: without it a signup code sent in a console-mail
    // environment would be unreadable, and nobody could finish signing up.
    console.info(`[mail:console] body:\n${input.text}`);
    return { delivered: true, mode: 'console' };
  }

  await transporter.sendMail({
    from: formattedFrom,
    to: input.to,
    replyTo: input.replyTo ?? fromAddress,
    subject: input.subject,
    text: input.text,
    html: input.html ?? undefined,
  });

  return { delivered: true, mode: 'smtp' };
}

export async function sendTemplatedEmail(params: {
  to: string;
  templateKey: string;
  variables: Record<string, string | number | undefined>;
  from?: string;
}): Promise<{ delivered: boolean; mode: string; templateKey: string }> {
  const dbTpl = await getActiveTemplateByKey(params.templateKey);
  const fallbackTpl = DEFAULT_TEMPLATE_SEEDS.find((t) => t.key === params.templateKey);

  const tpl = dbTpl ?? fallbackTpl;
  if (!tpl) {
    throw new Error(`Email template "${params.templateKey}" not found or inactive`);
  }

  const supportEmail = await getPreferenceString('support_contact_email', env.MAIL_FROM_DEFAULT);
  const mergedVars: Record<string, string | number | undefined> = {
    app_url: env.APP_PUBLIC_URL,
    support_email: supportEmail,
    ...params.variables,
  };

  const subject = renderTemplateString(
    tpl.subject ?? 'Message from Svarakshiya',
    mergedVars,
    false,
  );
  const text = renderTemplateString(tpl.bodyText, mergedVars, false);
  const html = tpl.bodyHtml ? renderTemplateString(tpl.bodyHtml, mergedVars, true) : null;

  const res = await sendMail({
    to: params.to,
    from: params.from,
    subject,
    text,
    html,
  });

  return { ...res, templateKey: params.templateKey };
}
