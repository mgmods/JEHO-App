import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { GiftsService } from './gifts.service';

describe('GiftsService lucky-win celebration scope', () => {
  it('sends the celebration only to the room, never to all users', async () => {
    const service = Object.create(GiftsService.prototype) as any;
    const roomEvents: any[] = [];
    let globalEvents = 0;
    service.settingsRepo = {
      findOne: async () => ({
        value: JSON.stringify({ highWinMinMultiplier: 10, highWinMinCoins: 1000 }),
      }),
    };
    service.realtime = {
      emitToRoom: (...args: any[]) => roomEvents.push(args),
      emitToAll: () => { globalEvents += 1; },
    };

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

    assert.equal(roomEvents.length, 1);
    assert.equal(roomEvents[0][0], 'room-123');
    assert.equal(roomEvents[0][1], 'celebration:toast');
    assert.equal(roomEvents[0][2].kind, 'lucky_hit');
    assert.equal(roomEvents[0][2].userId, 'winner-123');
    assert.equal(roomEvents[0][2].roomId, 'room-123');
    assert.equal(roomEvents[0][2].id, 'lucky-event-123');
    assert.equal(globalEvents, 0);
  });

  it('does not broadcast a lucky celebration without a room', async () => {
    const service = Object.create(GiftsService.prototype) as any;
    let roomEvents = 0;
    let globalEvents = 0;
    service.settingsRepo = {
      findOne: async () => ({
        value: JSON.stringify({ highWinMinMultiplier: 10, highWinMinCoins: 1000 }),
      }),
    };
    service.realtime = {
      emitToRoom: () => { roomEvents += 1; },
      emitToAll: () => { globalEvents += 1; },
    };

    await service.broadcastLuckyCelebration({
      senderId: 'winner-123',
      coinPrice: 100,
      quantity: 1,
      luckyMultiplier: 12,
      luckyCoinsWon: 1200,
    });

    assert.equal(roomEvents, 0);
    assert.equal(globalEvents, 0);
  });
});
