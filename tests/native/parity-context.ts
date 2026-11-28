export type ParityContext = {
  strictUrl: string;
  openUrl: string;
  platform: 'ios' | 'android';
  owner: { token: string; userId: string; email: string; organizationId: string };
  readMail: () => string;
  onCleanup: (callback: () => void | Promise<void>) => void;
};
