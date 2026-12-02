import { Injectable } from '@nestjs/common';
import {
  describeBotmuxTurnFailure,
  isIdleLocalAntigravitySession,
  isLocalAntigravitySession,
  readAntigravityTurnOutcome,
} from '@bubx/bot-adapters/runtimes/botmux/client';

@Injectable()
export class AntigravityResultService {
  describeBotmuxTurnFailure(
    ...args: Parameters<typeof describeBotmuxTurnFailure>
  ): ReturnType<typeof describeBotmuxTurnFailure> {
    return describeBotmuxTurnFailure(...args);
  }

  isLocalAntigravitySession(
    ...args: Parameters<typeof isLocalAntigravitySession>
  ): ReturnType<typeof isLocalAntigravitySession> {
    return isLocalAntigravitySession(...args);
  }

  isIdleLocalAntigravitySession(
    ...args: Parameters<typeof isIdleLocalAntigravitySession>
  ): ReturnType<typeof isIdleLocalAntigravitySession> {
    return isIdleLocalAntigravitySession(...args);
  }

  readAntigravityTurnOutcome(
    ...args: Parameters<typeof readAntigravityTurnOutcome>
  ): ReturnType<typeof readAntigravityTurnOutcome> {
    return readAntigravityTurnOutcome(...args);
  }
}
