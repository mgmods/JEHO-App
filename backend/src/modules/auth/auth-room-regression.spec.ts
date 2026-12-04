import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { UserStatus } from '../../database/entities/user.entity';
import { AuthService } from './auth.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

test('Google social login verifies the ID token and links the verified subject', async () => {
  const verified = {
    sub: 'google-subject-123',
    email: 'member@example.test',
    name: 'Verified Member',
    picture: 'https://example.test/avatar.png',
  };
  const user: any = {
    id: 'user-1',
    username: 'member',
    email: 'member@example.test',
    publicId: '123456',
    status: UserStatus.ACTIVE,
    displayName: 'guest_old',
    avatarUrl: null,
  };
  const saved: any[] = [];
  const service: any = Object.create(AuthService.prototype);
  service.verifyGoogleIdToken = async (token: string) => {
    assert.equal(token, 'valid-google-id-token');
    return verified;
  };
  service.usersRepo = {
    findOne: async (options: any) => {
      if (options.where.googleId) return null;
      if (options.where.email) return user;
      return null;
    },
    save: async (value: any) => { saved.push({ ...value }); return value; },
  };
  service.issueTokens = async (value: any) => ({ userId: value.id, issued: true });

  const result = await service.socialLogin({
    provider: 'google',
    token: 'valid-google-id-token',
    email: 'untrusted@example.test',
    displayName: 'Untrusted name',
  });

  assert.deepEqual(result, { userId: 'user-1', issued: true });
  assert.equal(user.googleId, verified.sub);
  assert.equal(user.email, verified.email);
  assert.equal(user.displayName, verified.name);
  assert.equal(user.avatarUrl, verified.picture);
  assert.equal(user.emailVerified, true);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].googleId, verified.sub);
  assert.ok(saved[1].lastOnlineAt instanceof Date);
});

test('Google social login rejects a failed token verification before account lookup', async () => {
  const service: any = Object.create(AuthService.prototype);
  let accountLookups = 0;
  service.verifyGoogleIdToken = async () => {
    throw { status: 401, message: 'signature rejected' };
  };
  service.usersRepo = {
    findOne: async () => { accountLookups += 1; return null; },
  };

  await assert.rejects(
    service.socialLogin({ provider: 'google', token: 'invalid-google-id-token' }),
    (error: any) => error?.status === 401,
  );
  assert.equal(accountLookups, 0);
});

test('realtime connection rejects clients without a valid JWT', async () => {
  const gateway: any = Object.create(RealtimeGateway.prototype);
  gateway.jwtService = { verifyAsync: async () => { throw new Error('invalid'); } };
  gateway.configService = { get: () => 'test-secret' };
  gateway.usersRepo = { findOne: async () => null };
  const client: any = {
    id: 'socket-1',
    handshake: { auth: { token: 'bad-token' }, headers: {} },
    data: {},
    disconnectCalls: 0,
    disconnect() { this.disconnectCalls += 1; },
  };

  await gateway.handleConnection(client);
  assert.equal(client.disconnectCalls, 1);
  assert.equal(client.userId, undefined);
});

test('realtime room join refuses a room that has already been closed', async () => {
  const gateway: any = Object.create(RealtimeGateway.prototype);
  gateway.roomDisconnectCleanupTimers = new Map();
  gateway.roomsRepo = { findOne: async () => ({ id: 'room-1', status: 'closed' }) };
  const client: any = {
    userId: 'user-1',
    data: { roomProfiles: {} },
    joinCalls: [],
    join(room: string) { this.joinCalls.push(room); },
  };

  const result = await gateway.onRoomJoin(client, { roomId: 'room-1' });
  assert.deepEqual(result, { error: 'Room is closed' });
  assert.deepEqual(client.joinCalls, []);
});

test('realtime room leave retains global advertisement membership while another room remains', async () => {
  const events: any[] = [];
  const gateway: any = Object.create(RealtimeGateway.prototype);
  gateway.roomsRepo = { findOne: async () => ({ id: 'room-1', activeHostId: 'other-user' }) };
  const seatManager = {
    query: async () => undefined,
    findOne: async () => null,
    find: async () => [],
    update: async () => undefined,
  };
  gateway.roomSeats = {
    findOne: async () => null,
    update: async () => undefined,
    manager: {
      transaction: async (callback: (manager: any) => Promise<any>) => callback(seatManager),
    },
  };
  gateway.roomAccess = { findOne: async () => null, remove: async () => undefined };
  gateway.ejectUserFromRoom = RealtimeGateway.prototype.ejectUserFromRoom.bind(gateway);
  gateway.emitRoomMembers = async () => ({ viewerCount: 1 });
  gateway.server = {
    in: () => ({ fetchSockets: async () => [client] }),
    to: (room: string) => ({
      emit: (event: string, payload: any) => events.push({ room, event, payload }),
    }),
  };
  const client: any = {
    userId: 'user-1',
    username: 'member',
    data: {
      userId: 'user-1',
      roomProfiles: {
        'room-1': { userId: 'user-1' },
        'room-2': { userId: 'user-1' },
      },
    },
    leaveCalls: [],
    leave(room: string) { this.leaveCalls.push(room); },
    to: (room: string) => ({
      emit: (event: string, payload: any) => events.push({ room, event, payload }),
    }),
  };

  const result = await gateway.onRoomLeave(client, { roomId: 'room-1' });

  assert.deepEqual(result, { left: 'room-1', viewerCount: 1, seatFreed: false });
  assert.deepEqual(client.leaveCalls, ['room:room-1']);
  assert.equal(client.data.roomProfiles['room-1'], undefined);
  assert.ok(client.data.roomProfiles['room-2']);
});

test('realtime room leave removes the socket and broadcasts the updated count', async () => {
  const events: any[] = [];
  const gateway: any = Object.create(RealtimeGateway.prototype);
  gateway.roomsRepo = { findOne: async () => ({ id: 'room-1', activeHostId: 'other-user' }) };
  const seatManager = {
    query: async () => undefined,
    findOne: async () => null,
    find: async () => [],
    update: async () => undefined,
  };
  gateway.roomSeats = {
    findOne: async () => null,
    update: async () => undefined,
    manager: {
      transaction: async (callback: (manager: any) => Promise<any>) => callback(seatManager),
    },
  };
  gateway.roomAccess = { findOne: async () => null, remove: async () => undefined };
  gateway.ejectUserFromRoom = RealtimeGateway.prototype.ejectUserFromRoom.bind(gateway);
  gateway.emitRoomMembers = async () => ({ viewerCount: 2 });
  gateway.server = {
    in: () => ({ fetchSockets: async () => [client] }),
    to: (room: string) => ({
      emit: (event: string, payload: any) => events.push({ room, event, payload }),
    }),
  };
  const client: any = {
    userId: 'user-1',
    username: 'member',
    data: { userId: 'user-1', roomProfiles: { 'room-1': { userId: 'user-1' } } },
    leaveCalls: [],
    leave(room: string) { this.leaveCalls.push(room); },
    to: (room: string) => ({
      emit: (event: string, payload: any) => events.push({ room, event, payload }),
    }),
  };

  const result = await gateway.onRoomLeave(client, { roomId: 'room-1' });
  assert.deepEqual(result, { left: 'room-1', viewerCount: 2, seatFreed: false });
  assert.deepEqual(client.leaveCalls, ['room:room-1', 'rooms:all']);
  assert.equal(client.data.roomProfiles['room-1'], undefined);
  assert.equal(events.length, 3);
  assert.equal(events[0].event, 'room:user_left');
  assert.equal(events[1].event, 'room:event');
  assert.equal(events[2].event, 'room:event');
});


test('stale room leave from an old socket preserves the active socket microphone seat', async () => {
  const gateway: any = Object.create(RealtimeGateway.prototype);
  const oldSocket: any = {
    id: 'old-socket',
    userId: 'user-1',
    username: 'member',
    data: { userId: 'user-1', roomProfiles: { 'room-1': { userId: 'user-1' } } },
    rooms: new Set(['room:room-1', 'user:user-1']),
    leaveCalls: [],
    leave(room: string) { this.leaveCalls.push(room); },
  };
  const activeSocket: any = {
    id: 'new-socket',
    data: { userId: 'user-1', roomProfiles: { 'room-1': { userId: 'user-1' } } },
    rooms: new Set(['room:room-1', 'user:user-1']),
  };
  gateway.roomsRepo = { findOne: async () => ({ id: 'room-1', activeHostId: 'host-1' }) };
  gateway.roomSeats = {
    manager: {
      transaction: async (callback: (manager: any) => Promise<any>) => callback({
        query: async () => undefined,
        findOne: async () => { throw new Error('must not inspect or clear a live seat'); },
        find: async () => { throw new Error('must not rebuild a live seat map'); },
        update: async () => { throw new Error('must not clear a live seat'); },
      }),
    },
  };
  gateway.roomAccess = { findOne: async () => null, remove: async () => undefined };
  gateway.server = {
    in: () => ({ fetchSockets: async () => [oldSocket, activeSocket] }),
  };
  gateway.emitRoomMembers = async () => ({ viewerCount: 1 });

  const result = await gateway.onRoomLeave(oldSocket, { roomId: 'room-1' });

  assert.deepEqual(result, {
    left: 'room-1',
    viewerCount: 1,
    seatFreed: false,
    preservedSeat: true,
  });
  assert.deepEqual(oldSocket.leaveCalls, ['room:room-1', 'rooms:all']);
  assert.ok(activeSocket.rooms.has('room:room-1'));
  assert.ok(activeSocket.data.roomProfiles['room-1']);
});
