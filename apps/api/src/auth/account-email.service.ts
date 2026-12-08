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
      `<p class="action" style="display:inline-block;margin:0;padding:10px 18px;border-radius:24px;background-color:#202124;color:white;font:bold 26px/32px monospace;letter-spacing:3px;white-space:nowrap">${this.escapeHtml(otp)}</p>`,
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
      `<p style="margin:0"><a class="action" href="${href}" style="display:inline-block;padding:12px 20px;background-color:#202124;color:white;border-radius:24px;font:600 15px/20px Arial,sans-serif;text-decoration:none">${this.escapeHtml(button)}</a></p>
    <p class="copy" style="margin:20px 0 6px;font-size:14px;line-height:1.5">${this.escapeHtml(expiry)}</p><p class="copy" style="margin:0;font-size:13px;line-height:1.5;overflow-wrap:anywhere;word-break:break-all">${this.escapeHtml(copyFallback)}<br>${href}</p>`,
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
    const publicBase = this.config.betterAuthBaseUrl || 'https://bubai.app';
    const logo = this.escapeHtml(new URL('/email/bubai.png', publicBase).href);
    const safeTitle = this.escapeHtml(title);
    const safePreview = this.escapeHtml(preview);
    const safeBody = this.escapeHtml(body);
    const safeFooter = this.escapeHtml(footer);
    return {
      subject,
      text: ['BubAI', title, body, plainAction, footer].join('\n\n'),
      html: `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<style>
@media (prefers-color-scheme: dark) {
  .sheet { background-color:#2b2b2a !important; color:#f5f5f5 !important; }
  .card { background-color:#202124 !important; color:#f5f5f5 !important; }
  .copy, .foot { color:#c5c5c5 !important; }
  .foot { border-color:#505154 !important; }
  .action { background-color:#ffffff !important; color:#202124 !important; }
}
</style></head><body style="margin:0;padding:0;font-family:Arial,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${safePreview}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;table-layout:fixed">
<tr><td class="sheet" bgcolor="#f3f3f1" style="padding:32px 24px;color:#202124;font-family:Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="table-layout:fixed">
<tr><td style="padding-bottom:28px;font-size:17px;font-weight:bold"><img src="${logo}" width="28" height="28" alt="" style="vertical-align:middle;border:0">&nbsp; BubAI</td></tr>
<tr><td class="card" bgcolor="#ffffff" style="padding:24px;border-radius:16px;color:#202124">
<h1 style="margin:0 0 10px;font-size:24px;line-height:1.25">${safeTitle}</h1>
<p class="copy" style="margin:0 0 24px;color:#505154;font-size:16px;line-height:1.55">${safeBody}</p>${action}</td></tr>
<tr><td style="padding-top:32px"><p class="foot" style="margin:0;border-top:1px solid #c9c9c7;padding-top:20px;color:#57585a;font-size:14px;line-height:1.55">${safeFooter}</p></td></tr>
</table></td></tr></table></td></tr></table></body></html>`,
    };
  }
}
