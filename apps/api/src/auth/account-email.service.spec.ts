import { describe, expect, it } from 'vitest';
import type { AppConfigService } from '../config/app-config.service.js';
import { AccountEmailService } from './account-email.service.js';

describe('AccountEmailService', () => {
  it('renders OTP code and verification link emails with escaped HTML', () => {
    const service = new AccountEmailService({
      email: { accountId: '', apiToken: '', from: '' },
    } as AppConfigService);

    const codeEmail = service.renderCodeEmail('123456', 'sign-in');
    expect(codeEmail.subject).toContain('123456');
    expect(codeEmail.html).toContain('123456');

    const linkEmail = service.renderLinkEmail('verify', 'https://bubai.test/verify?a=1&b=2');
    expect(linkEmail.subject).toContain('验证');
    expect(linkEmail.html).toContain('https://bubai.test/verify?a=1&amp;b=2');
  });
});
