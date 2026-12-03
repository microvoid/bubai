import { describe, expect, it } from 'vitest';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';

const mockConfig = {
  workshopVaultMasterKey: 'test-master-key-32-chars-minimum',
  workshopVaultKeyVersion: 1,
  workshopAllowPrivateWebhooks: false,
} as never;

describe('SecretVaultService', () => {
  const vault = new SecretVaultService({} as never, mockConfig);

  it('encrypts and decrypts secrets roundtrip with AES-256-GCM', () => {
    const plaintext = 'whsec_super_secret_token_987654321';
    const encrypted = vault.encrypt(plaintext);
    expect(encrypted.ciphertext).not.toContain(plaintext);
    expect(encrypted.maskedValue).toBe('****4321');
    expect(vault.decrypt(encrypted)).toBe(plaintext);
  });

  it('masks short secrets safely', () => {
    expect(vault.maskValue('123456')).toBe('****');
    expect(vault.maskValue('')).toBe('');
  });
});

describe('SafeOutboundHttpService', () => {
  const http = new SafeOutboundHttpService(mockConfig);

  it('blocks non-HTTPS and private/loopback/metadata addresses by default', async () => {
    const cases = [
      'http://example.com/hook',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/hook',
      'https://192.168.1.10/hook',
      'https://[::1]/hook',
    ];
    for (const url of cases) {
      const res = await http.validateUrl(url, false);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
  });

  it('allows private HTTP when allowPrivateOverride is explicitly true', async () => {
    const res = await http.validateUrl('http://127.0.0.1:8787/bub/webhook', true);
    expect(res.ok).toBe(true);
  });
});
