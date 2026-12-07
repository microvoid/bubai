export const WORKSPACE_ENTRY_PATH = '/app';

export function normalizeHomePathname(pathname: string): string {
  const cleaned = (pathname || '/').replace(/\/+$/, '');
  return cleaned || '/';
}

export function isHomePathname(pathname: string): boolean {
  return normalizeHomePathname(pathname) === '/';
}

export function isLoginPathname(pathname: string): boolean {
  return normalizeHomePathname(pathname) === '/login';
}
