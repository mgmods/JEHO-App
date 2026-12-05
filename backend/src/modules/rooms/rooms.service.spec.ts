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

test('room seat mutation queue keeps each committed mutation and broadcast in order', async () => {
  const service: any = Object.create(RoomsService.prototype);
  service.roomSeatMutationQueues = new Map<string, Promise<void>>();
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const first = service.withRoomSeatMutationLock('room-1', async () => {
    events.push('first-start');
    await firstGate;
    events.push('first-broadcast');
  });
  const second = service.withRoomSeatMutationLock('room-1', async () => {
    events.push('second-start');
    events.push('second-broadcast');
  });

  await Promise.resolve();
  assert.deepEqual(events, ['first-start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, [
    'first-start',
    'first-broadcast',
    'second-start',
    'second-broadcast',
  ]);
});

test('seat mutations in different rooms do not block each other', async () => {
  const service: any = Object.create(RoomsService.prototype);
  service.roomSeatMutationQueues = new Map<string, Promise<void>>();
  const events: string[] = [];
  let releaseRoomOne!: () => void;
  const roomOneGate = new Promise<void>((resolve) => { releaseRoomOne = resolve; });

  const roomOne = service.withRoomSeatMutationLock('room-1', async () => {
    events.push('room-1-start');
    await roomOneGate;
    events.push('room-1-end');
  });
  const roomTwo = service.withRoomSeatMutationLock('room-2', async () => {
    events.push('room-2-start');
    events.push('room-2-end');
  });

  await roomTwo;
  assert.deepEqual(events, ['room-1-start', 'room-2-start', 'room-2-end']);
  releaseRoomOne();
  await roomOne;
  assert.deepEqual(events, [
    'room-1-start',
    'room-2-start',
    'room-2-end',
    'room-1-end',
  ]);
});

test('leaveSeat does not broadcast a phantom seat-left event when the user is already in the audience', async () => {
  const emitted: any[] = [];
  const service: any = Object.create(RoomsService.prototype);
  service.roomsRepo = { findOne: async () => ({ id: 'room-1' }) };
  service.clearUserSeat = async () => null;
  service.notifyRoomUpdated = () => undefined;
  service.memberIdentity = async () => ({ userId: 'user-1' });
  service.realtimeGateway = {
    emitToRoom: (_roomId: string, event: string, payload: any) => emitted.push({ event, payload }),
  };
  service.syncPersonalRoomEmptyState = async () => undefined;
  service.emitRoomSeatMap = async () => ({ id: 'room-1' });

  await service.leaveSeat('room-1', 'user-1');

  assert.equal(emitted.some((item) => item.payload?.event === 'room:seat_left'), false);
});

test('ordinary room settings saves cannot overwrite a newer persisted seat capacity', async () => {
  const room: any = { id: 'room-1', seatCount: 21, title: 'Updated title' };
  let persisted: any = null;
  const service: any = Object.create(RoomsService.prototype);
  service.roomsRepo = {
    save: async (value: any) => {
      persisted = { ...value };
      return value;
    },
  };

  await service.saveRoomPreservingSeatCount(room);

  assert.equal(persisted.title, 'Updated title');
  assert.equal(persisted.seatCount, undefined);
  assert.equal(room.seatCount, 21);
});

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


test('moderator can mute and then reopen a seated user microphone', async () => {
  const seat: any = {
    roomId: 'room-1',
    userId: 'target-user',
    seatIndex: 2,
    isMuted: false,
    isModeratorMuted: false,
    status: SeatStatus.OCCUPIED,
  };
  const service: any = serviceWithSeats([seat]);
  service.assertModeratorPermission = async () => undefined;
  service.assertCanTargetUser = async () => undefined;
  service.recordAgencyModerationAction = async () => undefined;

  const muted = await service.setMic('room-1', 'moderator-user', true, 'target-user');
  assert.equal(muted.muted, false);
  assert.equal(muted.moderatorMuted, true);
  assert.equal(seat.isMuted, false);
  assert.equal(seat.isModeratorMuted, true);
  assert.equal(seat.status, SeatStatus.MUTED);

  const reopened = await service.setMic('room-1', 'moderator-user', false, 'target-user');
  assert.equal(reopened.muted, false);
  assert.equal(reopened.moderatorMuted, false);
  assert.equal(seat.isMuted, false);
  assert.equal(seat.isModeratorMuted, false);
  assert.equal(seat.status, SeatStatus.OCCUPIED);

  // Reopening the moderator restriction must not override a user's own mute.
  seat.isMuted = true;
  seat.isModeratorMuted = true;
  seat.status = SeatStatus.MUTED;
  const reopenedSelfMuted = await service.setMic('room-1', 'moderator-user', false, 'target-user');
  assert.equal(reopenedSelfMuted.muted, true);
  assert.equal(reopenedSelfMuted.moderatorMuted, false);
  assert.equal(seat.isMuted, true);
  assert.equal(seat.isModeratorMuted, false);
  assert.equal(seat.status, SeatStatus.MUTED);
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
  // occupyHostSeat now emits an update and an authoritative seat snapshot
  // after the serialized repair; keep those collaborators explicit in this
  // isolated service test rather than relying on constructor initialization.
  service.realtimeGateway = { emitToRoom: () => undefined };
  service.emitRoomSeatMap = async () => ({ roomId: 'room-1', seatCount: room.seatCount, seats });

  await service.occupyHostSeat('room-1', 'host-1');

  assert.equal(room.seatCount, 11);
  assert.equal(seats.length, 11);
  assert.deepEqual(seats.map((seat) => seat.seatIndex), Array.from({ length: 11 }, (_, i) => i));
  assert.equal(seats[0].userId, 'host-1');
});

test('shrinking room capacity compacts occupied users without dropping their microphone seats', async () => {
  const room: any = { id: 'room-1', hostId: 'host-1', seatCount: 31 };
  const seats: any[] = Array.from({ length: 31 }, (_, seatIndex) => ({
    roomId: 'room-1',
    seatIndex,
    isHostSeat: seatIndex === 0,
    userId: seatIndex === 0 ? 'host-1'
      : seatIndex === 3 ? 'user-3'
      : seatIndex === 25 ? 'user-25' : null,
    status: seatIndex === 0 || seatIndex === 3 || seatIndex === 25
      ? SeatStatus.OCCUPIED : SeatStatus.EMPTY,
    isMuted: false,
    isModeratorMuted: false,
  }));
  const seatsRepo = {
    find: async () => seats,
    create: (value: any) => ({ ...value }),
    save: async (rows: any) => {
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        const index = seats.findIndex((item) => item.seatIndex === row.seatIndex);
        if (index >= 0) Object.assign(seats[index], row);
        else seats.push(row);
      }
      return rows;
    },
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
  };
  const emitted: any[] = [];
  const service: any = Object.create(RoomsService.prototype);
  service.assertModeratorPermission = async () => undefined;
  service.dataSource = {
    transaction: async (callback: (value: any) => Promise<any>) => callback(manager),
  };
  service.realtimeGateway = {
    emitToRoom: (_roomId: string, event: string, payload: any) => emitted.push({ event, payload }),
  };
  service.notifyRoomUpdated = () => undefined;
  service.getRoom = async () => ({ id: room.id, seatCount: room.seatCount, seats });

  const result = await service.resizeSeats('room-1', 'host-1', 20);

  assert.equal(result.seatCount, 21);
  assert.equal(room.seatCount, 21);
  assert.equal(seats.length, 21);
  assert.equal(seats[0].userId, 'host-1');
  // A user already inside the new capacity must not be shifted just because
  // another user had to move from a seat removed by the resize.
  assert.equal(seats[3].userId, 'user-3');
  assert.equal(seats[3].status, SeatStatus.OCCUPIED);
  assert.equal(seats[1].userId, 'user-25');
  assert.equal(seats[1].status, SeatStatus.OCCUPIED);
  assert.equal(seats.some((seat) => seat.userId === 'user-25' && seat.seatIndex === 25), false);
  assert.equal(emitted.some((item) => item.event === 'room:event'
    && item.payload.event === 'room:seat_left'), false);
  assert.ok(emitted.some((item) => item.event === 'room:event'
    && item.payload.event === 'room:seats_resized'));
  const seatMap = emitted.find((item) => item.event === 'room:event'
    && item.payload.event === 'room:seat_map');
  assert.ok(seatMap);
  assert.equal(seatMap.payload.payload.seatCount, 21);
  assert.equal(seatMap.payload.payload.seats.length, 21);
  assert.equal(seatMap.payload.payload.seats[1].userId, 'user-25');
});

test('expanding room capacity preserves every seated users microphone index', async () => {
  const room: any = { id: 'room-1', hostId: 'host-1', seatCount: 11 };
  const seats: any[] = Array.from({ length: 11 }, (_, seatIndex) => ({
    roomId: 'room-1',
    seatIndex,
    isHostSeat: seatIndex === 0,
    userId: seatIndex === 0 ? 'host-1' : seatIndex === 8 ? 'user-8' : null,
    status: seatIndex === 0 || seatIndex === 8 ? SeatStatus.OCCUPIED : SeatStatus.EMPTY,
    isMuted: false,
    isModeratorMuted: false,
  }));
  const seatsRepo = {
    find: async () => seats,
    create: (value: any) => ({ ...value }),
    save: async (rows: any) => {
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        const index = seats.findIndex((item) => item.seatIndex === row.seatIndex);
        if (index >= 0) Object.assign(seats[index], row);
        else seats.push(row);
      }
      return rows;
    },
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
  };
  const service: any = Object.create(RoomsService.prototype);
  service.assertModeratorPermission = async () => undefined;
  service.dataSource = {
    transaction: async (callback: (value: any) => Promise<any>) => callback(manager),
  };
  service.realtimeGateway = { emitToRoom: () => undefined };
  service.notifyRoomUpdated = () => undefined;
  service.getRoom = async () => ({ id: room.id, seatCount: room.seatCount, seats });

  const result = await service.resizeSeats('room-1', 'host-1', 15);

  assert.equal(result.seatCount, 16);
  assert.equal(seats.length, 16);
  assert.equal(seats[0].userId, 'host-1');
  assert.equal(seats[8].userId, 'user-8');
  assert.equal(seats[8].status, SeatStatus.OCCUPIED);
  assert.equal(seats[1].userId, null);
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


test('auto chat cleanup does not write or clear an empty room with a stale active host', async () => {
  const room: any = {
    id: 'empty-room',
    chatAutoClearMinutes: 1,
    chatClearedAt: new Date(Date.now() - 5 * 60_000),
    activeHostId: 'former-host',
    liveSessionStartedAt: new Date(Date.now() - 60 * 60_000),
    status: 'open',
  };
  let updateCalls = 0;
  let clearCalls = 0;
  const service: any = Object.create(RoomsService.prototype);
  service.roomsRepo = {
    createQueryBuilder: () => {
      const query: any = {
        select: () => query,
        where: () => query,
        andWhere: () => query,
        getMany: async () => [room],
      };
      return query;
    },
    update: async () => { updateCalls += 1; },
  };
  service.countLivePresence = async () => 0;
  service.clearPublicChat = async () => { clearCalls += 1; };

  await service.sweepAutoChatClearOnce();

  assert.equal(updateCalls, 0);
  assert.equal(clearCalls, 0);
});

test('auto chat cleanup still clears an occupied room after its configured interval', async () => {
  const room: any = {
    id: 'occupied-room',
    chatAutoClearMinutes: 1,
    chatClearedAt: new Date(Date.now() - 5 * 60_000),
    activeHostId: 'host-1',
    liveSessionStartedAt: new Date(Date.now() - 60 * 60_000),
    status: 'open',
  };
  const clearCalls: any[] = [];
  const service: any = Object.create(RoomsService.prototype);
  service.roomsRepo = {
    createQueryBuilder: () => {
      const query: any = {
        select: () => query,
        where: () => query,
        andWhere: () => query,
        getMany: async () => [room],
      };
      return query;
    },
  };
  service.countLivePresence = async () => 1;
  service.clearPublicChat = async (...args: any[]) => { clearCalls.push(args); };

  await service.sweepAutoChatClearOnce();

  assert.equal(clearCalls.length, 1);
  assert.equal(clearCalls[0][0], 'occupied-room');
  assert.equal(clearCalls[0][1], 'host-1');
  assert.equal(clearCalls[0][2]?.auto, true);
});
