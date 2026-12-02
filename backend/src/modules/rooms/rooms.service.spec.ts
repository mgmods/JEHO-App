import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { RoomSeat, SeatStatus } from '../../database/entities/room-seat.entity';
import { RoomsService } from './rooms.service';

function serviceWithSeats(seats: any[]) {
  const service: any = Object.create(RoomsService.prototype);
  const manager = {
    query: async () => undefined,
    find: async () => seats,
    save: async (_entity: any, rows: any[]) => rows,
  };
  service.dataSource = {
    transaction: async (callback: (value: any) => Promise<any>) => callback(manager),
  };
  service.notifyRoomUpdated = () => undefined;
  service.realtimeGateway = { emitToRoom: () => undefined };
  return service as RoomsService;
}

test('self mic toggle rejects success when the user has no occupied seat', async () => {
  const service = serviceWithSeats([]);
  await assert.rejects(
    (service as any).setMic('room-1', 'user-1', false),
    /يجب الصعود على مقعد/,
  );
});

test('self mic mute and unmute keep seat status synchronized with mute flags', async () => {
  const seat: any = {
    roomId: 'room-1',
    userId: 'user-1',
    seatIndex: 1,
    isMuted: false,
    isModeratorMuted: false,
    status: SeatStatus.OCCUPIED,
  };
  const service = serviceWithSeats([seat]);

  await (service as any).setMic('room-1', 'user-1', true);
  assert.equal(seat.isMuted, true);
  assert.equal(seat.status, SeatStatus.MUTED);

  await (service as any).setMic('room-1', 'user-1', false);
  assert.equal(seat.isMuted, false);
  assert.equal(seat.status, SeatStatus.OCCUPIED);
});


test('reopening a room preserves the persisted smaller seat count and removes stale empty seats', async () => {
  const room: any = { id: 'room-1', seatCount: 11 };
  const seats: any[] = Array.from({ length: 31 }, (_, seatIndex) => ({
    roomId: 'room-1',
    seatIndex,
    isHostSeat: seatIndex === 0,
    userId: seatIndex === 0 ? 'host-1' : null,
    status: seatIndex === 0 ? SeatStatus.OCCUPIED : SeatStatus.EMPTY,
    isMuted: false,
    isModeratorMuted: false,
  }));
  const seatsRepo = {
    find: async () => seats,
    create: (value: any) => ({ ...value }),
    save: async (value: any) => value,
    remove: async (rows: any[]) => {
      for (const row of rows) {
        const index = seats.indexOf(row);
        if (index >= 0) seats.splice(index, 1);
      }
    },
  };
  const roomsRepo = {
    findOne: async () => room,
    save: async (value: any) => Object.assign(room, value),
  };
  const manager = {
    query: async () => undefined,
    getRepository: (entity: any) => entity === RoomSeat ? seatsRepo : roomsRepo,
    update: async (_entity: any, criteria: any, patch: any) => {
      for (const seat of seats) {
        if (seat.roomId === criteria.roomId && seat.userId === criteria.userId) {
          Object.assign(seat, patch);
        }
      }
    },
  };
  const service: any = Object.create(RoomsService.prototype);
  service.dataSource = {
    transaction: async (callback: (value: any) => Promise<any>) => callback(manager),
  };

  await service.occupyHostSeat('room-1', 'host-1');

  assert.equal(room.seatCount, 11);
  assert.equal(seats.length, 11);
  assert.deepEqual(seats.map((seat) => seat.seatIndex), Array.from({ length: 11 }, (_, i) => i));
  assert.equal(seats[0].userId, 'host-1');
});

test('permanent room ban is stored without expiry and removes current room access', async () => {
  const savedBans: any[] = [];
  const service: any = Object.create(RoomsService.prototype);
  service.assertModeratorPermission = async () => undefined;
  service.assertCanTargetUser = async () => undefined;
  service.bansRepo = {
    findOne: async () => null,
    create: (value: any) => ({ ...value }),
    save: async (value: any) => {
      savedBans.push(value);
      return value;
    },
  };
  service.leave = async () => ({ left: true });
  service.memberIdentity = async (userId: string) => ({ userId, displayName: 'Blocked user' });
  const emitted: any[] = [];
  service.emitRoomEventToUser = (_roomId: string, _userId: string, event: string, payload: any) => {
    emitted.push({ event, payload });
  };
  service.realtimeGateway = {
    emitToUser: (_userId: string, event: string, payload: any) => emitted.push({ event, payload }),
    ejectUserFromRoom: async () => undefined,
    broadcastRoomPresence: async () => undefined,
  };
  service.ejectRtcUser = async () => true;
  service.recordAgencyModerationAction = async () => undefined;

  const result = await service.ban('room-1', 'moderator-1', {
    userId: 'user-1',
    permanent: true,
    reason: 'permanent_room_ban',
  });

  assert.equal(savedBans.length, 1);
  assert.equal(savedBans[0].roomId, 'room-1');
  assert.equal(savedBans[0].userId, 'user-1');
  assert.equal(savedBans[0].expiresAt, null);
  assert.equal(result.expiresAt, null);
  assert.equal(result.userId, 'user-1');
  assert.equal(emitted.find((event) => event.event === 'room:banned')?.payload.reason,
    'تم حظرك من هذه الغرفة حتى يرفع المشرف الحظر');
  assert.equal(emitted.find((event) => event.event === 'moderation:force_exit')?.payload.reason,
    'تم حظرك من هذه الغرفة حتى يرفع المشرف الحظر');
});

test('room kick clears room access and sends a readable Arabic notice instead of an internal reason code', async () => {
  const events: any[] = [];
  let leaveCalled = false;
  const service: any = Object.create(RoomsService.prototype);
  service.assertModeratorPermission = async () => undefined;
  service.assertCanTargetUser = async () => undefined;
  service.leave = async () => { leaveCalled = true; return { left: true }; };
  service.memberIdentity = async (userId: string) => ({ userId, displayName: 'Kicked user' });
  service.emitRoomEventToUser = (_roomId: string, _userId: string, event: string, payload: any) => {
    events.push({ event, payload });
  };
  service.realtimeGateway = {
    emitToUser: (_userId: string, event: string, payload: any) => events.push({ event, payload }),
    ejectUserFromRoom: async () => undefined,
    broadcastRoomPresence: async () => undefined,
  };
  service.ejectRtcUser = async () => true;
  service.recordAgencyModerationAction = async () => undefined;

  const result = await service.kick('room-1', 'moderator-1', {
    userId: 'user-1',
    reason: 'moderator_kick',
  });

  assert.equal(leaveCalled, true);
  assert.equal(result.kicked, true);
  assert.equal(events.find((event) => event.event === 'room:kicked')?.payload.reason,
    'تم إخراجك من الغرفة بواسطة المشرف');
  assert.equal(events.find((event) => event.event === 'moderation:force_exit')?.payload.reason,
    'تم إخراجك من الغرفة بواسطة المشرف');
});
