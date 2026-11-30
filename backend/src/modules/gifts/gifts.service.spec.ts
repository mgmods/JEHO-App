import { GiftsService } from './gifts.service';

describe('GiftsService lucky-win celebration scope', () => {
  it('sends the celebration only to the room, never to all users', async () => {
    const service = Object.create(GiftsService.prototype) as any;
    const emitToRoom = jest.fn();
    const emitToAll = jest.fn();
    service.settingsRepo = {
      findOne: jest.fn().mockResolvedValue({
        value: JSON.stringify({ highWinMinMultiplier: 10, highWinMinCoins: 1000 }),
      }),
    };
    service.realtime = { emitToRoom, emitToAll };

    await service.broadcastLuckyCelebration({
      roomId: 'room-123',
      senderId: 'winner-123',
      displayName: 'Winner',
      coinPrice: 100,
      quantity: 1,
      luckyMultiplier: 12,
      luckyCoinsWon: 1200,
      eventId: 'lucky-event-123',
    });

    expect(emitToRoom).toHaveBeenCalledWith(
      'room-123',
      'celebration:toast',
      expect.objectContaining({
        kind: 'lucky_hit',
        userId: 'winner-123',
        roomId: 'room-123',
        id: 'lucky-event-123',
      }),
    );
    expect(emitToAll).not.toHaveBeenCalled();
  });

  it('does not broadcast a lucky celebration without a room', async () => {
    const service = Object.create(GiftsService.prototype) as any;
    const emitToRoom = jest.fn();
    const emitToAll = jest.fn();
    service.settingsRepo = {
      findOne: jest.fn().mockResolvedValue({
        value: JSON.stringify({ highWinMinMultiplier: 10, highWinMinCoins: 1000 }),
      }),
    };
    service.realtime = { emitToRoom, emitToAll };

    await service.broadcastLuckyCelebration({
      senderId: 'winner-123',
      coinPrice: 100,
      quantity: 1,
      luckyMultiplier: 12,
      luckyCoinsWon: 1200,
    });

    expect(emitToRoom).not.toHaveBeenCalled();
    expect(emitToAll).not.toHaveBeenCalled();
  });
});
