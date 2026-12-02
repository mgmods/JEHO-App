import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { NotificationType } from '../../database/entities/notification.entity';
import { NotificationsService } from './notifications.service';

describe('NotificationsService lucky-win suppression', () => {
  const makeService = (registeredDevices: Array<{ fcmToken: string }> = []) => {
    const state = {
      saved: 0,
      realtimeEmits: 0,
      deviceLookups: 0,
      firebaseSends: 0,
      sentTokens: [] as string[],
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
        return registeredDevices;
      },
      update: async () => undefined,
    };
    const firebase = {
      isReady: () => true,
      sendToTokens: async (tokens: string[]) => {
        state.firebaseSends += 1;
        state.sentTokens.push(...tokens);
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

  it('suppresses legacy lucky alerts with no payout metadata for any recipient', async () => {
    for (const userId of ['friend-123', 'follower-456', 'ordinary-user-789']) {
      const { service, state } = makeService();
      const result = await service.create({
        userId,
        type: NotificationType.SYSTEM,
        title: 'حظ سعيد',
        body: 'تم تفعيل حظ سعيد',
        data: { event: 'lucky_hit_normal' },
      } as any);
      assert.equal(result, null);
      assert.equal(state.saved, 0);
      assert.equal(state.realtimeEmits, 0);
      assert.equal(state.deviceLookups, 0);
      assert.equal(state.firebaseSends, 0);
    }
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

  it('persists and routes agent withdrawal alerts with payout metadata', async () => {
    const { service, state } = makeService();

    const result = await service.create({
      userId: 'agent-user-123',
      type: NotificationType.CHAT,
      title: 'طلب سحب جديد عبر وكيل الشحن',
      body: 'طلب سحب من مستخدم بقيمة 12.50',
      data: {
        action: 'agent_withdraw_request',
        notificationKind: 'agent_withdraw_request',
        deepLink: 'agent_withdraw',
        withdrawId: 'withdraw-123',
        amountFiat: 12.5,
        netPayoutFiat: 12,
        commissionFiat: 0.5,
        diamonds: 250000,
      },
    } as any);

    assert.ok(result);
    assert.equal(state.saved, 1);
    assert.equal(state.realtimeEmits, 1);
    // FCM is attempted for the assigned agent; this harness has no device token.
    assert.equal(state.deviceLookups, 1);
    assert.equal(state.firebaseSends, 0);
  });

  it('sends agent withdrawal FCM to the registered agent device token', async () => {
    const { service, state } = makeService([{ fcmToken: 'registered-agent-device-token' }]);

    const result = await service.notifyUser(
      'agent-user-123',
      NotificationType.CHAT,
      'طلب سحب جديد عبر وكيل الشحن',
      'طلب سحب من مستخدم بقيمة 12.50',
      {
        action: 'agent_withdraw_request',
        notificationKind: 'agent_withdraw_request',
        deepLink: 'agent_withdraw',
        withdrawId: 'withdraw-123',
        amountFiat: 12.5,
        netPayoutFiat: 12,
        commissionFiat: 0.5,
        diamonds: 250000,
      },
    );

    assert.ok(result);
    assert.equal(state.realtimeEmits, 1);
    assert.equal(state.deviceLookups, 1);
    assert.equal(state.firebaseSends, 1);
    assert.deepEqual(state.sentTokens, ['registered-agent-device-token']);
    // One save for the inbox row and one to mark successful FCM delivery.
    assert.equal(state.saved, 2);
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
