import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { NotificationType } from '../../database/entities/notification.entity';
import { NotificationsService } from './notifications.service';

describe('NotificationsService lucky-win suppression', () => {
  const makeService = () => {
    const state = {
      saved: 0,
      realtimeEmits: 0,
      deviceLookups: 0,
      firebaseSends: 0,
    };
    const notifRepo = {
      create: (value: any) => value,
      save: async (value: any) => {
        state.saved += 1;
        return { ...value, id: 'notification-1' };
      },
    };
    const devicesRepo = {
      find: async () => {
        state.deviceLookups += 1;
        return [];
      },
      update: async () => undefined,
    };
    const firebase = {
      isReady: () => true,
      sendToTokens: async () => {
        state.firebaseSends += 1;
        return { success: 1, failure: 0, invalidTokens: [] };
      },
    };
    const realtime = { emitToUser: () => { state.realtimeEmits += 1; } };
    const service = new NotificationsService(
      notifRepo as any,
      devicesRepo as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      firebase as any,
      realtime as any,
    );
    return { service, state };
  };

  it('does not persist, emit, or push a lucky-win inbox notification', async () => {
    const { service, state } = makeService();

    const result = await service.create({
      userId: 'winner-123',
      type: NotificationType.SYSTEM,
      title: 'حظ سعيد!',
      body: 'مبروك حصلت على 1200 عملة',
      data: { luckyMultiplier: 12, luckyCoinsWon: 1200 },
    } as any);

    assert.equal(result, null);
    assert.equal(state.saved, 0);
    assert.equal(state.realtimeEmits, 0);
    assert.equal(state.deviceLookups, 0);
    assert.equal(state.firebaseSends, 0);
  });

  it('blocks lucky-win pushes even when called directly', async () => {
    const { service, state } = makeService();

    const sent = await service.sendFcm('friend-123', 'حظ سعيد!', 'مبروك فاز صديقك', {
      luckyMultiplier: 12,
      luckyCoinsWon: 1200,
    });

    assert.equal(sent, false);
    assert.equal(state.deviceLookups, 0);
    assert.equal(state.firebaseSends, 0);
  });

  it('keeps unrelated follow notifications working', async () => {
    const { service, state } = makeService();

    const result = await service.create({
      userId: 'user-123',
      type: NotificationType.FOLLOW,
      title: 'متابع جديد',
      body: 'بدأ مستخدم بمتابعتك',
      data: { source: 'follow' },
      sendPush: false,
    } as any);

    assert.ok(result);
    assert.equal(state.saved, 1);
    assert.equal(state.realtimeEmits, 1);
  });
});
