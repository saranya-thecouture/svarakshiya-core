import websocket, { type WebSocket } from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { authenticateToken } from '../../lib/rbac.js';

interface ConnectedClient {
  socket: WebSocket;
  userId: number;
  maxRank: number;
}

export interface ChannelAccessGate {
  channelId: string;
  requiredRank: number;
}

export type CommunityWsEvent =
  | {
      type: 'post:created';
      channelIds: string[];
      post: unknown;
    }
  | {
      type: 'post:policy_updated';
      postId: string;
      channelIds: string[];
    }
  | {
      type: 'comment:created';
      postId: string;
      comment: unknown;
    }
  | {
      type: 'like:toggled';
      targetType: 'post' | 'comment';
      targetId: string;
      likesCount: number;
      actorUserId: string;
      liked: boolean;
    }
  | {
      type: 'dm:created';
      threadId: string;
      senderUserId: string;
      message: unknown;
    }
  | {
      type: 'notification:created';
      notification: unknown;
    };

const clients = new Set<ConnectedClient>();

/**
 * Registers the `@fastify/websocket` plugin and authenticated `/ws` endpoint.
 */
export async function registerCommunityWebsocket(app: FastifyInstance): Promise<void> {
  if (process.env.VERCEL) {
    return;
  }

  await app.register(websocket);

  app.get('/ws', { websocket: true }, async (socket, request) => {
    const query = request.query as { token?: string };
    const token = query.token?.trim();

    if (!token) {
      socket.close(4001, 'Missing auth token');
      return;
    }

    let client: ConnectedClient | null = null;
    try {
      const user = await authenticateToken(token);
      client = {
        socket,
        userId: user.userId,
        maxRank: user.maxRank,
      };
      clients.add(client);

      socket.send(JSON.stringify({ type: 'connected', maxRank: user.maxRank }));

      socket.on('close', () => {
        if (client) clients.delete(client);
      });
      socket.on('error', () => {
        if (client) clients.delete(client);
      });
    } catch {
      socket.close(4001, 'Invalid auth token');
    }
  });
}

/**
 * Broadcasts a community event only to connected users whose rank grants access to at least one target channel.
 */
export function broadcastCommunityEvent(gates: ChannelAccessGate[], event: CommunityWsEvent): void {
  if (clients.size === 0 || gates.length === 0) return;

  for (const client of clients) {
    if (client.socket.readyState !== 1) continue;

    const visibleChannelIds = gates
      .filter((g) => client.maxRank >= g.requiredRank)
      .map((g) => g.channelId);

    if (visibleChannelIds.length === 0) continue;

    const scopedEvent = 'channelIds' in event ? { ...event, channelIds: visibleChannelIds } : event;

    try {
      client.socket.send(JSON.stringify(scopedEvent));
    } catch {
      // Ignore transient socket send failures; close handler cleans up disconnected clients
    }
  }
}

/**
 * Broadcasts a private event (such as a DM) only to specific connected user IDs.
 */
export function broadcastToUsers(userIds: number[], event: CommunityWsEvent): void {
  if (clients.size === 0 || userIds.length === 0) return;
  const targets = new Set(userIds);
  const payload = JSON.stringify(event);

  for (const client of clients) {
    if (client.socket.readyState !== 1 || !targets.has(client.userId)) continue;
    try {
      client.socket.send(payload);
    } catch {
      // Ignore transient socket send failures
    }
  }
}
