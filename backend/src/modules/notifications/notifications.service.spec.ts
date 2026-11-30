import { NotificationType } from '../../database/entities/notification.entity';
import { NotificationsService } from './notifications.service';

describe('NotificationsService lucky-win suppression', () => {
  const makeService = () => {
    const notifRepo = {
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ ...value, id: 'notification-1' })),
    };
    const devicesRepo = {
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    };
    const firebase = {
      isReady: jest.fn().mockReturnValue(true),
      sendToTokens: jest.fn(),
    };
    const realtime = { emitToUser: jest.fn() };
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
    return { service, notifRepo, devicesRepo, firebase, realtime };
  };

  it('does not persist, emit, or push a lucky-win inbox notification', async () => {
    const { service, notifRepo, devicesRepo, firebase, realtime } = makeService();

    const result = await service.create({
      userId: 'winner-123',
      type: NotificationType.SYSTEM,
      title: 'حظ سعيد!',
      body: 'مبروك حصلت على 1200 عملة',
      data: { luckyMultiplier: 12, luckyCoinsWon: 1200 },
    } as any);

    expect(result).toBeNull();
    expect(notifRepo.save).not.toHaveBeenCalled();
    expect(realtime.emitToUser).not.toHaveBeenCalled();
    expect(devicesRepo.find).not.toHaveBeenCalled();
    expect(firebase.sendToTokens).not.toHaveBeenCalled();
  });

  it('blocks lucky-win pushes even when called directly', async () => {
    const { service, devicesRepo, firebase } = makeService();

    const sent = await service.sendFcm('friend-123', 'حظ سعيد!', 'مبروك فاز صديقك', {
      luckyMultiplier: 12,
      luckyCoinsWon: 1200,
    });

    expect(sent).toBe(false);
    expect(devicesRepo.find).not.toHaveBeenCalled();
    expect(firebase.sendToTokens).not.toHaveBeenCalled();
  });

  it('keeps unrelated follow notifications working', async () => {
    const { service, notifRepo, realtime } = makeService();

    const result = await service.create({
      userId: 'user-123',
      type: NotificationType.FOLLOW,
      title: 'متابع جديد',
      body: 'بدأ مستخدم بمتابعتك',
      data: { source: 'follow' },
      sendPush: false,
    } as any);

    expect(result).not.toBeNull();
    expect(notifRepo.save).toHaveBeenCalledTimes(1);
    expect(realtime.emitToUser).toHaveBeenCalledTimes(1);
  });
});
