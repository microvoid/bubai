import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { Inject, Injectable } from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';

export interface MaskedSecretSummary {
  key: string;
  maskedValue: string;
  keyVersion: number;
  rotatedAt: Date | null;
  updatedAt: Date;
}

@Injectable()
export class SecretVaultService {
  private readonly masterKey: Buffer;
  private readonly keyVersion: number;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    config: AppConfigService,
  ) {
    this.masterKey = createHash('sha256').update(config.workshopVaultMasterKey, 'utf8').digest();
    this.keyVersion = config.workshopVaultKeyVersion;
  }

  maskValue(plaintext: string): string {
    const trimmed = plaintext.trim();
    if (!trimmed) return '';
    if (trimmed.length <= 6) return '****';
    return `****${trimmed.slice(-4)}`;
  }

  encrypt(plaintext: string): {
    ciphertext: string;
    iv: string;
    authTag: string;
    keyVersion: number;
    maskedValue: string;
  } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      keyVersion: this.keyVersion,
      maskedValue: this.maskValue(plaintext),
    };
  }

  decrypt(payload: { ciphertext: string; iv: string; authTag: string }): string {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.masterKey,
      Buffer.from(payload.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  generateSigningSecret(): string {
    return `whsec_${randomBytes(24).toString('hex')}`;
  }

  async putSecret(params: {
    organizationId: string | null;
    installationId: string;
    secretKey: string;
    plaintext: string;
    rotated?: boolean;
  }): Promise<MaskedSecretSummary> {
    const enc = this.encrypt(params.plaintext);
    const now = new Date();
    const row = await this.prisma.workshopSecret.upsert({
      where: {
        installationId_secretKey: {
          installationId: params.installationId,
          secretKey: params.secretKey,
        },
      },
      create: {
        organizationId: params.organizationId,
        installationId: params.installationId,
        secretKey: params.secretKey,
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        keyVersion: enc.keyVersion,
        maskedValue: enc.maskedValue,
        rotatedAt: params.rotated ? now : null,
      },
      update: {
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        keyVersion: enc.keyVersion,
        maskedValue: enc.maskedValue,
        rotatedAt: params.rotated ? now : undefined,
        updatedAt: now,
      },
    });
    return {
      key: row.secretKey,
      maskedValue: row.maskedValue,
      keyVersion: row.keyVersion,
      rotatedAt: row.rotatedAt,
      updatedAt: row.updatedAt,
    };
  }

  async getSecret(installationId: string, secretKey: string): Promise<string | null> {
    const row = await this.prisma.workshopSecret.findUnique({
      where: {
        installationId_secretKey: { installationId, secretKey },
      },
    });
    if (!row) return null;
    return this.decrypt({
      ciphertext: row.ciphertext,
      iv: row.iv,
      authTag: row.authTag,
    });
  }

  async listMaskedSecrets(installationId: string): Promise<MaskedSecretSummary[]> {
    const rows = await this.prisma.workshopSecret.findMany({
      where: { installationId },
      orderBy: { secretKey: 'asc' },
    });
    return rows.map((row) => ({
      key: row.secretKey,
      maskedValue: row.maskedValue,
      keyVersion: row.keyVersion,
      rotatedAt: row.rotatedAt,
      updatedAt: row.updatedAt,
    }));
  }

  async rotateSigningSecret(
    organizationId: string | null,
    installationId: string,
  ): Promise<{ plaintext: string; summary: MaskedSecretSummary }> {
    const plaintext = this.generateSigningSecret();
    const summary = await this.putSecret({
      organizationId,
      installationId,
      secretKey: 'signingSecret',
      plaintext,
      rotated: true,
    });
    return { plaintext, summary };
  }
}
