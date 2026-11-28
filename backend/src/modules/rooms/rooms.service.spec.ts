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
