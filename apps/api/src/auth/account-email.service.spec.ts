import { describe, expect, it } from 'vitest';
import type { AppConfigService } from '../config/app-config.service.js';
import { AccountEmailService } from './account-email.service.js';

describe('AccountEmailService', () => {
  const service = new AccountEmailService({
    email: { accountId: '', apiToken: '', from: '' },
    betterAuthBaseUrl: 'https://bubai.test',
  } as AppConfigService);

  it('renders default English OTP and verification link emails with escaped HTML and ICU plurals', () => {
    const codeEmail = service.renderCodeEmail('123456', 'sign-in');
    expect(codeEmail.subject).toBe('123456 is your BubAI sign-in code');
    expect(codeEmail.html).toContain('<html lang="en">');
    expect(codeEmail.html).toContain('123456');
    expect(codeEmail.html).toContain('5 minutes');
    expect(codeEmail.html).not.toContain('{minutes');

    const escapedOtpEmail = service.renderCodeEmail('<12&34>', 'sign-in');
    expect(escapedOtpEmail.html).toContain('&lt;12&amp;34&gt;');
    expect(escapedOtpEmail.html).not.toContain('<12&34>');

    const linkEmail = service.renderLinkEmail(
      'verify',
      'https://bubai.test/verify?a=1&b=2&tag=<x>',
    );
    expect(linkEmail.subject).toBe('Verify your email to finish signing up for BubAI');
    expect(linkEmail.html).toContain('<html lang="en">');
    expect(linkEmail.html).toContain('60 minutes');
    expect(linkEmail.html).not.toContain('{minutes');
    expect(linkEmail.html).toContain('https://bubai.test/verify?a=1&amp;b=2&amp;tag=&lt;x&gt;');
  });

  it.each([
    {
      locale: 'zh-CN',
      expectedLang: 'zh-CN',
      otpSubject: '654321 是你的 BubAI 登录验证码',
      otpExpiry: '5 分钟',
      linkSubject: '验证你的邮箱，完成 BubAI 注册',
      linkExpiry: '60 分钟',
    },
    {
      locale: 'ja',
      expectedLang: 'ja',
      otpSubject: '654321 は BubAI のサインイン認証コードです',
      otpExpiry: '5 分',
      linkSubject: 'メールアドレスを確認して BubAI の登録を完了してください',
      linkExpiry: '60 分',
    },
    {
      locale: 'ru',
      expectedLang: 'ru',
      otpSubject: '654321 — ваш код для входа в BubAI',
      otpExpiry: '5 минут',
      linkSubject: 'Подтвердите почту, чтобы завершить регистрацию в BubAI',
      linkExpiry: '60 минут',
    },
  ])(
    'renders localized OTP and verification link emails for $locale',
    ({ locale, expectedLang, otpSubject, otpExpiry, linkSubject, linkExpiry }) => {
      const codeEmail = service.renderCodeEmail('654321', 'sign-in', locale);
      expect(codeEmail.subject).toBe(otpSubject);
      expect(codeEmail.html).toContain(`<html lang="${expectedLang}">`);
      expect(codeEmail.html).toContain(otpExpiry);
      expect(codeEmail.html).not.toContain('{minutes');

      const linkEmail = service.renderLinkEmail(
        'verify',
        'https://bubai.test/verify?a=1&b=2',
        locale,
      );
      expect(linkEmail.subject).toBe(linkSubject);
      expect(linkEmail.html).toContain(`<html lang="${expectedLang}">`);
      expect(linkEmail.html).toContain(linkExpiry);
      expect(linkEmail.html).not.toContain('{minutes');
      expect(linkEmail.html).toContain('https://bubai.test/verify?a=1&amp;b=2');
    },
  );
});
