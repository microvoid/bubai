import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

export interface ProactiveTargetSelector {
  bindingId?: string;
  externalChatId?: string;
  chatName?: string;
  chat?: string;
}

export interface ProactiveTargetBindingLike {
  id: string;
  installationId: string;
  platform: string;
  externalChatId: string;
  externalChatName: string | null;
}

@Injectable()
export class ImBridgeProactivePolicy {
  static matchesBotOrg(
    profile: { organizationId: string | null } | null,
    installationOrgId: string | null,
    authRequired: boolean,
  ): boolean {
    if (!profile) return true;
    if (!installationOrgId) return authRequired ? !profile.organizationId : true;
    return authRequired
      ? profile.organizationId === installationOrgId
      : !profile.organizationId || profile.organizationId === installationOrgId;
  }

  static buildFeishuDeliveryUuid(deliveryId: string): string {
    return deliveryId.length <= 50
      ? deliveryId
      : createHash('sha256').update(deliveryId).digest('hex').slice(0, 48);
  }

  static resolveTargetCandidate<T extends { binding: ProactiveTargetBindingLike }>(
    candidates: readonly T[],
    input: ProactiveTargetSelector,
  ): T {
    const bindingId = input.bindingId?.trim();
    const externalChatId = input.externalChatId?.trim();
    const chatName = input.chatName?.trim();
    const chatRef = input.chat?.trim();
    if (!bindingId && !externalChatId && !chatName && !chatRef) {
      throw new BadRequestException('Target chat is required (bindingId, externalChatId, chatName, or chat)');
    }

    let matches: T[] = [];
    if (bindingId) {
      matches = candidates.filter((c) => c.binding.id === bindingId);
    } else if (externalChatId) {
      matches = candidates.filter((c) => c.binding.externalChatId === externalChatId);
    } else if (chatName) {
      matches = candidates.filter((c) => c.binding.externalChatName === chatName);
      if (matches.length === 0) {
        const lower = chatName.toLowerCase();
        matches = candidates.filter((c) => c.binding.externalChatName?.trim().toLowerCase() === lower);
      }
    } else if (chatRef) {
      matches = candidates.filter((c) => c.binding.id === chatRef);
      if (matches.length === 0) matches = candidates.filter((c) => c.binding.externalChatId === chatRef);
      if (matches.length === 0) matches = candidates.filter((c) => c.binding.externalChatName === chatRef);
      if (matches.length === 0) {
        const lower = chatRef.toLowerCase();
        matches = candidates.filter((c) => c.binding.externalChatName?.trim().toLowerCase() === lower);
      }
    }

    if (matches.length === 0) throw new NotFoundException('Authorized IM chat binding not found');
    if (matches.length > 1) {
      const candidateList = matches.map((m) => ({
        id: m.binding.id,
        externalChatId: m.binding.externalChatId,
        name: m.binding.externalChatName?.trim() || m.binding.externalChatId,
        platform: m.binding.platform,
        installationId: m.binding.installationId,
      }));
      const summary = candidateList
        .map((c) => `${c.name} (externalChatId=${c.externalChatId}, id=${c.id})`)
        .join(', ');
      throw new BadRequestException({
        message: `Ambiguous chat target; multiple authorized bindings matched: ${summary}. Specify externalChatId or bindingId.`,
        candidates: candidateList,
      });
    }
    return matches[0]!;
  }
}
