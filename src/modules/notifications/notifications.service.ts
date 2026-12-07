import { db } from '../../db/index.js';
import { notifications } from '../../db/schema.js';
import { broadcastToUsers } from '../community/community.ws.js';

export interface CreateNotificationInput {
  userId: number;
  type: 'dm' | 'comment' | 'reply' | 'like' | 'post' | 'system';
  title: string;
  body?: string | null;
  linkPath?: string | null;
}

/**
 * Persists notifications and pushes them live over WebSocket to connected recipients.
 */
export async function createAndBroadcastNotifications(
  items: CreateNotificationInput[],
): Promise<void> {
  if (items.length === 0) return;

  const inserted = await db
    .insert(notifications)
    .values(
      items.map((item) => ({
        userId: item.userId,
        type: item.type,
        title: item.title,
        body: item.body ?? null,
        linkPath: item.linkPath ?? null,
      })),
    )
    .returning();

  for (const row of inserted) {
    broadcastToUsers([row.userId], {
      type: 'notification:created',
      notification: {
        id: row.publicId,
        type: row.type,
        title: row.title,
        body: row.body,
        linkPath: row.linkPath,
        isRead: row.isRead,
        createdAt: row.createdAt.toISOString(),
      },
    });
  }
}
