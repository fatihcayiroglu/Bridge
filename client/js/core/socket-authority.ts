export const CONNECTION_LIMIT_UNAVAILABLE = 'CONNECTION_LIMIT_UNAVAILABLE';

export function isConnectionAuthorityError(payload: unknown): boolean {
  return (payload as { code?: unknown } | null | undefined)?.code === CONNECTION_LIMIT_UNAVAILABLE;
}
