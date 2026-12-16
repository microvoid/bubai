import { Injectable } from '@nestjs/common';
import { ACCOUNT_LINK_TTL_SECONDS, OTP_TTL_SECONDS } from '@bubai/auth';
import { DEFAULT_LOCALE, resolveLocale, translateServer, type SupportedLocale } from '@bubai/i18n';
import { AppConfigService } from '../config/app-config.service.js';

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export type OtpEmailType = 'sign-in' | 'email-verification' | 'forget-password' | 'change-email';

const OTP_TYPE_KEY: Record<OtpEmailType, string> = {
  'sign-in': 'signIn',
  'email-verification': 'emailVerification',
  'forget-password': 'forgetPassword',
  'change-email': 'changeEmail',
};

interface CloudflareEmailResponse {
  success: boolean;
  result?: {
    delivered?: string[];
    queued?: string[];
  };
}

@Injectable()
export class AccountEmailService {
  constructor(private readonly config: AppConfigService) {}

  renderCodeEmail(
    otp: string,
    type: OtpEmailType,
    locale?: string | null,
  ): RenderedEmail {
    const resolvedLocale = resolveLocale(locale, DEFAULT_LOCALE);
    const key = OTP_TYPE_KEY[type];
    const minutes = OTP_TTL_SECONDS / 60;
    const subject = translateServer(resolvedLocale, `server:email.otp.${key}.subject`, { otp });
    const title = translateServer(resolvedLocale, `server:email.otp.${key}.title`);
    const instruction = translateServer(resolvedLocale, 'server:email.otp.instruction', { minutes });
    const footer = translateServer(resolvedLocale, `server:email.otp.${key}.footer`);
    return this.renderTemplate(
      subject,
      title,
      instruction,
      instruction,
      `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0"><tr><td class="otp-box" bgcolor="#f4f4f6" style="padding:16px 24px;border-radius:12px;border:1px solid #e4e4e8;background-color:#f4f4f6;color:#111114;font-family:'JetBrains Mono','SF Mono',ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:30px;font-weight:700;line-height:1.15;letter-spacing:6px;font-variant-numeric:tabular-nums;white-space:nowrap">${this.escapeHtml(otp)}</td></tr></table>`,
      otp,
      footer,
      resolvedLocale,
    );
  }

  renderLinkEmail(kind: 'verify' | 'reset', url: string, locale?: string | null): RenderedEmail {
    const resolvedLocale = resolveLocale(locale, DEFAULT_LOCALE);
    const key = kind === 'verify' ? 'verify' : 'reset';
    const minutes = ACCOUNT_LINK_TTL_SECONDS / 60;
    const subject = translateServer(resolvedLocale, `server:email.link.${key}.subject`);
    const title = translateServer(resolvedLocale, `server:email.link.${key}.title`);
    const body = translateServer(resolvedLocale, `server:email.link.${key}.body`);
    const button = translateServer(resolvedLocale, `server:email.link.${key}.button`);
    const footer = translateServer(resolvedLocale, `server:email.link.${key}.footer`);
    const expiry = translateServer(resolvedLocale, 'server:email.link.expiry', { minutes });
    const copyFallback = translateServer(resolvedLocale, 'server:email.link.copyFallback');
    const href = this.escapeHtml(url);
    return this.renderTemplate(
      subject,
      title,
      body,
      body,
      `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0"><tr><td align="center" style="border-radius:10px"><a class="action" href="${href}" style="display:inline-block;padding:13px 22px;background-color:#141418;color:#ffffff;border-radius:10px;font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;font-weight:600;line-height:20px;letter-spacing:-0.01em;text-decoration:none">${this.escapeHtml(button)}</a></td></tr></table>
    <p class="copy" style="margin:22px 0 8px;color:#4e4e58;font-size:13.5px;line-height:1.55">${this.escapeHtml(expiry)}</p><div class="link-box" style="margin:0;padding:12px 14px;border-radius:10px;border:1px solid #e4e4e8;background-color:#f4f4f6;color:#4e4e58;font-size:12.5px;line-height:1.55;overflow-wrap:anywhere;word-break:break-all">${this.escapeHtml(copyFallback)}<br><a class="link-url" href="${href}" style="color:#111114;text-decoration:underline;font-family:'JetBrains Mono','SF Mono',ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px">${href}</a></div>`,
      `${button}: ${url}\n${expiry}`,
      footer,
      resolvedLocale,
    );
  }

  async sendVerificationOtp(params: {
    email: string;
    otp: string;
    type: OtpEmailType;
    locale?: string | null;
  }): Promise<void> {
    await this.sendMail(
      params.email,
      this.renderCodeEmail(params.otp, params.type, params.locale),
      () => `[bubai-auth][otp] type=${params.type} email=${params.email} otp=${params.otp}`,
    );
  }

  async sendAccountLink(
    kind: 'verify' | 'reset',
    email: string,
    url: string,
    locale?: string | null,
  ): Promise<void> {
    await this.sendMail(
      email,
      this.renderLinkEmail(kind, url, locale),
      () => `[bubai-auth][${kind}] email=${email} url=${url}`,
    );
  }

  private async sendMail(
    email: string,
    message: RenderedEmail,
    developmentMessage: () => string,
  ): Promise<void> {
    const { accountId, apiToken, from } = this.config.email;

    if (!accountId && !apiToken && !from && !this.config.isProduction) {
      console.info(developmentMessage());
      return;
    }
    if (!accountId || !apiToken || !from) {
      throw new Error(
        'Configure CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_EMAIL_API_TOKEN, and EMAIL_FROM to send verification emails',
      );
    }

    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: { address: from, name: 'BubAI' },
          to: [email],
          ...message,
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      throw new Error(`Cloudflare Email Sending request failed (HTTP ${res.status})`);
    }
    const response = (await res.json().catch(() => null)) as CloudflareEmailResponse | null;
    if (
      response?.success !== true ||
      !(response.result?.delivered?.length || response.result?.queued?.length)
    ) {
      throw new Error('Cloudflare Email Sending did not accept the verification email');
    }
  }

  private escapeHtml(value: string): string {
    return value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  }

  private renderTemplate(
    subject: string,
    title: string,
    preview: string,
    body: string,
    action: string,
    plainAction: string,
    footer: string,
    locale: SupportedLocale,
  ): RenderedEmail {
    const safeTitle = this.escapeHtml(title);
    const safePreview = this.escapeHtml(preview);
    const safeBody = this.escapeHtml(body);
    const safeFooter = this.escapeHtml(footer);
    const sans = "-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif";
    const mono = "'JetBrains Mono','SF Mono',ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace";
    return {
      subject,
      text: ['BubAI', title, body, plainAction, footer].join('\n\n'),
      html: `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<style>
@media (prefers-color-scheme: dark) {
  .sheet { background-color:#0c0c0e !important; color:#f4f4f5 !important; }
  .card { background-color:#141417 !important; border-color:#242429 !important; color:#f4f4f5 !important; }
  .brand-mark { background-color:#f4f4f5 !important; color:#0c0c0e !important; }
  .brand-name, .heading { color:#f4f4f5 !important; }
  .copy, .foot { color:#a1a1aa !important; }
  .foot { border-color:#242429 !important; }
  .otp-box { background-color:#1c1c20 !important; border-color:#2e2e36 !important; color:#f4f4f5 !important; }
  .link-box { background-color:#1c1c20 !important; border-color:#2e2e36 !important; color:#a1a1aa !important; }
  .link-url { color:#f4f4f5 !important; }
  .action { background-color:#f4f4f5 !important; color:#0c0c0e !important; }
}
</style></head><body class="sheet" bgcolor="#f4f4f6" style="margin:0;padding:0;background-color:#f4f4f6;color:#111114;font-family:${sans};-webkit-font-smoothing:antialiased">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${safePreview}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="sheet" bgcolor="#f4f4f6" style="background-color:#f4f4f6"><tr><td align="center" style="padding:36px 16px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:540px;table-layout:fixed">
<tr><td style="padding:0 4px 20px">
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td class="brand-mark" width="28" height="28" align="center" valign="middle" bgcolor="#141418" style="width:28px;height:28px;border-radius:7px;background-color:#141418;color:#ffffff;font-family:${mono};font-size:14px;font-weight:700;line-height:28px;text-align:center">b</td>
<td class="brand-name" style="padding-left:10px;font-family:${sans};font-size:15.5px;font-weight:650;letter-spacing:-0.02em;color:#111114">BubAI</td>
</tr></table>
</td></tr>
<tr><td class="card" bgcolor="#ffffff" style="padding:32px 28px;border-radius:16px;border:1px solid #e4e4e8;background-color:#ffffff;color:#111114;font-family:${sans}">
<h1 class="heading" style="margin:0 0 10px;font-size:22px;font-weight:650;line-height:1.25;letter-spacing:-0.025em;color:#111114">${safeTitle}</h1>
<p class="copy" style="margin:0 0 24px;color:#4e4e58;font-size:15px;line-height:1.6">${safeBody}</p>${action}</td></tr>
<tr><td style="padding:24px 4px 0"><p class="foot" style="margin:0;border-top:1px solid #e4e4e8;padding-top:18px;color:#585865;font-family:${sans};font-size:12.5px;line-height:1.55">${safeFooter}</p></td></tr>
</table></td></tr></table></body></html>`,
    };
  }
}
