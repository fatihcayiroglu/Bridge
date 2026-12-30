import type express from 'express';
import { channelContentAvailability } from './channelContentAvailability';

/** Answers the request and returns false unless the channel can still be read and written to. */
export async function requireLiveChannelContent(channelId: string, serverId: string, res: express.Response): Promise<boolean> {
  const availability = await channelContentAvailability(channelId, serverId);
  if (availability === 'live') return true;
  if (availability === 'unavailable') {
    res.status(503).json({ error: 'Channel availability could not be verified' });
  } else {
    res.status(404).json({ error: 'Channel not found' });
  }
  return false;
}
