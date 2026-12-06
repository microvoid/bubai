import { Injectable } from '@nestjs/common';
import {
  callTencentTc3Api,
  signTencentTc3Headers,
  type TencentApiRequest,
} from './tencent-tc3.core.js';

export type { TencentApiRequest };

@Injectable()
export class TencentTc3Service {
  signHeaders(req: TencentApiRequest): Record<string, string> {
    return signTencentTc3Headers(req);
  }

  async call<T>(req: TencentApiRequest): Promise<T> {
    return callTencentTc3Api<T>(req);
  }
}
