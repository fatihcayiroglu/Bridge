// client/js/core/e2ee/post.ts — the delivery routes of encrypted conversations (server/routes/e2ee.ts), as the
// courier asks for them. Every request carries the device it is for; the server knows it only for this session.

import { apiFetch } from '../api-fetch.ts';
import { PostError, type Post, type SealedAppend, type SealedConversation, type SealedInvitation, type SealedLine, type SealedState } from './courier.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const BASE = '/api/e2ee';

export function serverPost(device: string, fetcher: Fetch = apiFetch): Post {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetcher(`${BASE}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Device': device },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const refusal = await response.json().catch(() => null) as { code?: unknown } | null;
      throw new PostError(response.status, typeof refusal?.code === 'string' ? refusal.code : null);
    }
    return await response.json() as T;
  };
  const room = (conversation: string) => `/conversations/${encodeURIComponent(conversation)}`;
  return {
    register: async (packages, lastResort) =>
      (await call<{ packages: number }>('PUT', `/devices/${encodeURIComponent(device)}`, { packages, lastResort })).packages,
    invitations: async () => (await call<{ invitations: SealedInvitation[] }>('GET', '/invitations')).invitations,
    invitationDone: async (conversation) => { await call('DELETE', `/invitations/${encodeURIComponent(conversation)}`); },
    conversation: (conversation) => call<SealedConversation>('GET', room(conversation)),
    packages: async (conversation, devices) =>
      (await call<{ packages: Array<{ deviceId: string; package: string }> }>('POST', `${room(conversation)}/packages`, { devices })).packages,
    log: (conversation, after) => call<{ lines: SealedLine[]; state: SealedState | null }>('GET', `${room(conversation)}/log?after=${after}`),
    append: async (conversation, what: SealedAppend) => (await call<{ position: number }>('POST', `${room(conversation)}/log`, what)).position,
  };
}
