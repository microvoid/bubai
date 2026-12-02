import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AsksChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import type { AnswerAskDto } from '../dto/ask.dto.js';
import { SessionAccessPolicy } from '../policies/session-access.policy.js';

@Injectable()
export class AsksService {
  constructor(
    private readonly events: EventEmitter2,
    private readonly sessionAccess: SessionAccessPolicy,
    private readonly dispatcher: AgentDispatcherService,
  ) {}

  async listPendingAsks(organizationId: string | null, userId: string) {
    const asks = await this.sessionAccess.listAsksForOrg(organizationId, userId);
    return { asks };
  }

  async answerAsk(
    authOrgId: string | null,
    viewerId: string,
    authUserId: string | null,
    body: AnswerAskDto,
  ) {
    const allowed = await this.sessionAccess.listAsksForOrg(authOrgId, viewerId);
    const ask = allowed.find(
      (item) => item.askId === body.askId && item.larkAppId === body.larkAppId,
    );
    if (!ask) {
      throw new NotFoundException('Ask not found');
    }
    const owner = ask.permissionOwnerId;
    if (owner && owner !== authUserId) {
      throw new ForbiddenException('Forbidden');
    }
    if (
      owner &&
      (!Array.isArray(body.selections) ||
        body.selections.length !== 1 ||
        !Array.isArray(body.selections[0]) ||
        body.selections[0].length !== 1 ||
        !['allow_once', 'reject'].includes(body.selections[0][0]!))
    ) {
      throw new BadRequestException('Invalid permission answer');
    }
    const result = await this.dispatcher.answerAsk(
      {
        askId: ask.askId,
        larkAppId: ask.larkAppId,
        selections: body.selections ?? [],
        by: owner || body.by,
      },
      owner,
    );
    const asks = await this.dispatcher.getPendingAsks();
    this.events.emit(EventNames.AsksChanged, new AsksChangedEvent(asks));
    return { status: result.status, body: result.body as Record<string, unknown> };
  }
}
