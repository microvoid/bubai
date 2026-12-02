/** Serialize native process ownership across React renders and account changes. */
export class DesktopBridgeSession {
  private desiredKey: string | null = null;
  private activeKey: string | null = null;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly stop: () => Promise<void>) {}

  setSession(key: string | null, start?: () => Promise<void>): Promise<void> {
    if (key === this.desiredKey) return this.pending;
    this.desiredKey = key;
    this.pending = this.pending.catch(() => {}).then(async () => {
      if (key !== this.desiredKey || key === this.activeKey) return;
      await this.stop();
      this.activeKey = null;
      if (key === null || key !== this.desiredKey) return;
      await start?.();
      this.activeKey = key;
    }).catch(error => {
      if (this.desiredKey === key) this.desiredKey = this.activeKey;
      throw error;
    });
    return this.pending;
  }
}
