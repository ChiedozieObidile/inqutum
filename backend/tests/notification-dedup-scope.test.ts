/**
 * Deduplication scoping for notifications (#478).
 *
 * The same logical event can be delivered to more than one wallet (seller and
 * payer), so a dedup key must be unique per recipient - not globally - while a
 * replay for one recipient must still be suppressed.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MemoryNotificationStore,
  type Notification,
} from '../src/notifications/notification-service.ts';

function notification(over: Partial<Notification> = {}): Notification {
  return {
    id: 'n-1',
    recipient: 'G' + 'A'.repeat(55),
    type: 'invoice.paid',
    severity: 'success',
    title: 'Invoice paid',
    message: 'Payment verified.',
    deepLink: '/invoice/inv-1',
    dedupKey: 'inv-1:invoice.paid',
    entityId: 'inv-1',
    data: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    readAt: null,
    ...over,
  };
}

describe('notification deduplication scope', () => {
  it('delivers one event to each recipient even when the dedup key matches', () => {
    const store = new MemoryNotificationStore();
    const first = store.insert(notification());
    const second = store.insert(notification({ id: 'n-2', recipient: 'G' + 'B'.repeat(55) }));

    assert.equal(first.created, true);
    assert.equal(second.created, true, 'a different recipient must not be suppressed');
    assert.equal(second.notification.id, 'n-2');
  });

  it('suppresses a replay for the same recipient and returns the original', () => {
    const store = new MemoryNotificationStore();
    const first = store.insert(notification());
    const replay = store.insert(notification({ id: 'n-2' }));

    assert.equal(replay.created, false);
    assert.equal(replay.notification.id, first.notification.id);
  });

  it('exposes the recipient-scoped lookup', () => {
    const store = new MemoryNotificationStore();
    const recipient = 'G' + 'A'.repeat(55);
    store.insert(notification());

    assert.equal(store.getByDedupKey(recipient, 'inv-1:invoice.paid')?.id, 'n-1');
    assert.equal(store.getByDedupKey('G' + 'B'.repeat(55), 'inv-1:invoice.paid'), undefined);
    assert.equal(store.getByDedupKey(recipient, 'other-key'), undefined);
  });

  it('keeps distinct keys for the same recipient separate', () => {
    const store = new MemoryNotificationStore();
    assert.equal(store.insert(notification()).created, true);
    assert.equal(store.insert(notification({ id: 'n-2', dedupKey: 'inv-1:invoice.expired' })).created, true);
  });

  it('does not collide when recipient and dedup-key boundaries contain separators', () => {
    const store = new MemoryNotificationStore();
    assert.equal(store.insert(notification({ recipient: 'wallet:one', dedupKey: 'event' })).created, true);
    assert.equal(store.insert(notification({ id: 'n-2', recipient: 'wallet', dedupKey: 'one:event' })).created, true);
  });
});
