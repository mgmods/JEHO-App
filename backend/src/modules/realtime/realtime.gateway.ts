import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import {
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Repository } from 'typeorm';
import { Server, Socket } from 'socket.io';
import { ChatParticipant } from '../../database/entities/chat-participant.entity';
import { RoomSeat, SeatStatus } from '../../database/entities/room-seat.entity';
import { RoomModerator } from '../../database/entities/room-moderator.entity';
import { Room, RoomStatus, RoomKind } from '../../database/entities/room.entity';
import { RoomBan } from '../../database/entities/room-ban.entity';
import {
  RoomAccess,
  RoomAccessGrant,
} from '../../database/entities/room-access.entity';
import { Agency, AgencyStatus } from '../../database/entities/agency.entity';
import { User, UserStatus } from '../../database/entities/user.entity';
import { UserProfile } from '../../database/entities/user-profile.entity';
import { UserVip } from '../../database/entities/user-vip.entity';
import { GiftSend } from '../../database/entities/gift-send.entity';
import { AppSetting } from '../../database/entities/app-setting.entity';
import { Cosmetic } from '../../database/entities/cosmetic.entity';
import { levelFromScore, MAX_ECONOMY_LEVEL } from '../../common/pricing-catalog';
import { effectiveVipLevel } from '../../common/vip-progress';
import { normalizeStaffRole } from '../../common/staff-role';
import { ContentModerationService } from '../moderation/content-moderation.service';
import { ZegoTokenService } from '../zego/zego-token.service';

interface AuthSocket extends Socket {
  userId?: string;
  username?: string;
}

const ALLOWED_ROOM_EVENTS = new Set([
  'room:typing',
  'room:reaction',
  'lucky:opened',
  'room:like',
  'chat:message',
  'room:summon',
  'room:chat_cleared',
  'room:music_volume',
  'challenge:wheel:spin',
  'challenge:wheel:close',
]);

const CHALLENGE_WHEEL_ITEMS = [
  'فقرة تحدي الالغاز',
  'فقرة رسالة من مجهول',
  'فقرة الاسئلة',
  'فقرة تحدي الاجابة السريعة بين شخصين',
  'فقرة كرسي الإعتراف',
  'فقرة احزر الاغنية او اكمل المثل التالي',
  'فقرة المايك المفخخ',
  'فقرة صراحة ام جراءة',
  'فقرة الحزازير',
  'فقرة حقيقتان وكذبة',
] as const;

@WebSocketGateway({
  cors: { origin: '*' },
  namespace: '/realtime',
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly onlineUsers = new Map<string, Set<string>>();
  /** Delay disconnect cleanup so brief network/socket reconnects do not eject room members. */
  private readonly roomDisconnectCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static readonly ROOM_RECONNECT_GRACE_MS = 30_000;
  /** Live-session music gain; defaults to full volume and does not alter mic gain. */
  private readonly roomMusicVolumes = new Map<string, number>();
  /** Prevent two staff members from starting overlapping challenge-wheel spins. */
  private readonly roomChallengeWheelLocks = new Map<string, number>();
  private mysteriousPolicyCache: { row: AppSetting | null; failed: boolean; expiresAt: number } | null = null;
  private mysteriousPolicyLookup?: Promise<{ row: AppSetting | null; failed: boolean; expiresAt: number }>;
  /** Last server-authoritative room alias per connected account; refreshed on join/toggle. */
  private readonly mysteriousIdentityCache = new Map<string, {
    displayName: string;
    username: string;
    frameUrl: string | null;
  }>();

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @InjectRepository(ChatParticipant)
    private readonly chatParticipants: Repository<ChatParticipant>,
    @InjectRepository(RoomSeat)
    private readonly roomSeats: Repository<RoomSeat>,
    @InjectRepository(RoomModerator)
    private readonly roomModerators: Repository<RoomModerator>,
    @InjectRepository(Room)
    private readonly roomsRepo: Repository<Room>,
    @InjectRepository(RoomBan)
    private readonly roomBans: Repository<RoomBan>,
    @InjectRepository(RoomAccess)
    private readonly roomAccess: Repository<RoomAccess>,
    @InjectRepository(Agency)
    private readonly agenciesRepo: Repository<Agency>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(UserProfile)
    private readonly profilesRepo: Repository<UserProfile>,
    @InjectRepository(UserVip)
    private readonly userVipRepo: Repository<UserVip>,
    @InjectRepository(GiftSend)
    private readonly giftSendsRepo: Repository<GiftSend>,
    @InjectRepository(AppSetting)
    private readonly settingsRepo: Repository<AppSetting>,
    private readonly moderation: ContentModerationService,
    private readonly zegoTokenService: ZegoTokenService,
  ) {}

  /** Cache the tiny dashboard policy briefly to avoid a database read for every chat message. */
  private async mysteriousPolicy(): Promise<{ row: AppSetting | null; failed: boolean; expiresAt: number }> {
    const now = Date.now();
    if (this.mysteriousPolicyCache && this.mysteriousPolicyCache.expiresAt > now) {
      return this.mysteriousPolicyCache;
    }
    if (this.mysteriousPolicyLookup) return this.mysteriousPolicyLookup;
    this.mysteriousPolicyLookup = this.settingsRepo.findOne({ where: { key: 'mysterious_man_config' } })
      .then((row) => ({ row, failed: false, expiresAt: Date.now() + 5_000 }))
      .catch(() => ({ row: null, failed: true, expiresAt: Date.now() + 2_000 }))
      .then((result) => {
        this.mysteriousPolicyCache = result;
        return result;
      })
      .finally(() => { this.mysteriousPolicyLookup = undefined; });
    return this.mysteriousPolicyLookup;
  }

  /** Keep realtime identity in lockstep with VIP status and the dashboard's live policy. */
  private async isMysteriousModeEligible(user: User | null | undefined, vip: UserVip | null | undefined): Promise<boolean> {
    if (!user?.mysteriousMode || !vip || !vip.isActive) return false;
    if (vip.expiresAt && new Date(vip.expiresAt).getTime() <= Date.now()) return false;
    const level = Number(vip.level || 0);
    if (!Number.isInteger(level) || level < 1 || level > 7) return false;

    const currentPolicy = await this.mysteriousPolicy();
    if (currentPolicy.failed) return false; // fail closed when eligibility cannot be verified
    const policyRow = currentPolicy.row;
    const benefits = vip.vipPlan?.benefits as any;
    if (policyRow) {
      let policy: any = {};
      try {
        policy = typeof policyRow.value === 'string'
          ? JSON.parse(policyRow.value)
          : (policyRow.value || {});
      } catch {
        return false;
      }
      const levels = Array.isArray(policy.eligibleVipLevels)
        ? policy.eligibleVipLevels.map(Number).filter((n: number) =>
            Number.isInteger(n) && n >= 1 && n <= 7)
        : [];
      return policy.enabled === true && levels.includes(level);
    }
    const extra = Array.isArray(benefits) ? benefits : benefits?.extra;
    return Array.isArray(extra) && extra.includes('mysterious_man');
  }

  async handleConnection(client: AuthSocket) {
    try {
      const token =
        (client.handshake.auth?.token as string) ||
        (client.handshake.headers?.authorization as string)?.replace('Bearer ', '');
      if (!token) {
        client.disconnect();
        return;
      }
      const payload = await this.jwtService.verifyAsync(token, {
        secret: this.configService.get<string>('app.jwt.secret'),
      });
      const user = await this.usersRepo.findOne({ where: { id: payload.sub } });
      if (!user || user.status !== UserStatus.ACTIVE) {
        client.disconnect();
        return;
      }
      client.userId = user.id;
      client.username = user.username;
      client.data.userId = user.id;
      client.data.username = user.username;
      client.data.roomProfiles = {};
      if (!this.onlineUsers.has(user.id)) {
        this.onlineUsers.set(user.id, new Set());
      }
      this.onlineUsers.get(user.id)!.add(client.id);
      client.join(`user:${user.id}`);
      this.logger.log(`Connected ${user.username} (${client.id})`);
    } catch {
      client.disconnect();
    }
  }

  async handleDisconnect(client: AuthSocket) {
    if (!client.userId) return;
    const joinedRoomIds = Object.keys(client.data.roomProfiles || {});
    const sockets = this.onlineUsers.get(client.userId);
    if (sockets) {
      sockets.delete(client.id);
      if (sockets.size === 0) {
        this.onlineUsers.delete(client.userId);
      }
    }
    const remainingSockets = await this.server
      .in(`user:${client.userId}`)
      .fetchSockets();
    this.logger.log(
      `Disconnected ${client.username || client.userId} (${client.id}); remainingSockets=${remainingSockets.length}`,
    );
    if (remainingSockets.length === 0) {
      // Give mobile clients time to reconnect after brief network changes or app backgrounding.
      // A successful room:join cancels this timer, so users are not removed during reconnect.
      for (const roomId of joinedRoomIds) {
        this.scheduleDisconnectCleanup(client.userId, roomId);
      }
    }
    for (const roomId of joinedRoomIds) {
      await this.emitRoomMembers(roomId);
    }
  }

  private disconnectCleanupKey(userId: string, roomId: string): string {
    return `${userId}:${roomId}`;
  }

  private cancelDisconnectCleanup(userId: string, roomId: string): void {
    const key = this.disconnectCleanupKey(userId, roomId);
    const timer = this.roomDisconnectCleanupTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.roomDisconnectCleanupTimers.delete(key);
    }
  }

  private scheduleDisconnectCleanup(userId: string, roomId: string): void {
    const key = this.disconnectCleanupKey(userId, roomId);
    this.cancelDisconnectCleanup(userId, roomId);
    const timer = setTimeout(async () => {
      this.roomDisconnectCleanupTimers.delete(key);
      try {
        // A reconnect on any socket cancels cleanup, including reconnects across tabs/devices.
        const sockets = await this.server.in(`user:${userId}`).fetchSockets();
        if (sockets.length > 0) return;
        await this.autoLeaveSeatOnDisconnect(userId, roomId);
      } catch (err) {
        this.logger.warn(
          `Delayed disconnect cleanup failed for ${userId}/${roomId}: ${(err as Error).message}`,
        );
      }
    }, RealtimeGateway.ROOM_RECONNECT_GRACE_MS);
    this.roomDisconnectCleanupTimers.set(key, timer);
  }

  /** When the user's last socket drops, free any voice-room mic seat they occupied. */
  private async autoLeaveSeatOnDisconnect(userId: string, roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    const leaveIdentity = room
      ? await this.buildJoinPayload(userId, roomId, room.hostId)
      : null;

    // Disconnect cleanup must serialize with every seat mutation. A reconnect
    // can happen after the grace timer starts, so re-check sockets only after
    // acquiring the same room-wide + per-user locks used by take/leave/mute/resize.
    const cleanup = await this.roomSeats.manager.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      const activeSockets = await this.server.in(`user:${userId}`).fetchSockets();
      if (activeSockets.length > 0) return null;

      const seated = await manager.findOne(RoomSeat, {
        where: { roomId, userId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (!seated) return {
        seatIndex: null as number | null,
        seatCount: null as number | null,
        seats: null as RoomSeat[] | null,
      };

      await manager.update(
        RoomSeat,
        { roomId, userId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      const [seats, capacity] = await Promise.all([
        manager.find(RoomSeat, {
          where: { roomId },
          relations: ['user', 'user.profile'],
          order: { seatIndex: 'ASC' },
        }),
        manager.findOne(Room, {
          where: { id: roomId },
          select: ['id', 'seatCount'],
        }),
      ]);
      return {
        seatIndex: Number(seated.seatIndex),
        seatCount: Number(capacity?.seatCount || seats.length),
        seats,
      };
    });

    // A socket reconnected while cleanup was waiting for the seat lock.
    if (!cleanup) return;

    const sessionAccess = await this.roomAccess.findOne({
      where: { roomId, userId, grantType: RoomAccessGrant.SESSION },
    });
    if (sessionAccess) await this.roomAccess.remove(sessionAccess);

    if (cleanup.seatIndex != null) {
      this.server.to(`room:${roomId}`).emit('room:event', {
        roomId,
        event: 'room:seat_left',
        payload: {
          roomId,
          userId,
          seatIndex: cleanup.seatIndex,
          displayName: leaveIdentity?.displayName || null,
          username: leaveIdentity?.username || null,
          avatarUrl: leaveIdentity?.avatarUrl || null,
          mysteriousMan: leaveIdentity?.mysteriousMan === true,
        },
        at: new Date().toISOString(),
      });
      // Send a complete snapshot after the committed disconnect mutation so
      // clients cannot retain an occupied seat after a missed partial event.
      this.server.to(`room:${roomId}`).emit('room:event', {
        roomId,
        event: 'room:seat_map',
        payload: {
          roomId,
          seatCount: cleanup.seatCount || cleanup.seats?.length || 0,
          seats: cleanup.seats || [],
        },
        at: new Date().toISOString(),
      });
    }

    // Never auto-close the room on socket drop (network blip / background / reconnect).
    // HTTP leave() already keeps live sessions open; only POST /rooms/:id/close ends the stream.
    if (room?.activeHostId === userId) {
      this.server.to(`room:${roomId}`).emit('room:event', {
        roomId,
        event: 'room:host_away',
        payload: { roomId, userId, activeHostId: room.activeHostId, reason: 'host_disconnected' },
        at: new Date().toISOString(),
      });
    }
    this.server.to(`room:${roomId}`).emit('room:event', {
      roomId,
      event: 'room:user_left',
      payload: { roomId, userId },
      at: new Date().toISOString(),
    });
    void this.emitRoomMembers(roomId);
  }

  /** Resolve a user's currently joined voice room from authenticated Socket.IO presence. */
  async activeRoomForUser(userId: string): Promise<string | null> {
    if (!userId) return null;
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
      const profiles = (socket.data as any)?.roomProfiles || {};
      for (const roomId of Object.keys(profiles)) {
        if (!socket.rooms.has(`room:${roomId}`)) continue;
        const room = await this.roomsRepo.findOne({
          where: { id: roomId },
          select: ['id', 'status'],
        });
        if (room && room.status !== RoomStatus.CLOSED) return room.id;
      }
    }
    return null;
  }

  /** Resolve the active room and its public title for privacy-approved presence display. */
  async activeRoomDetailsForUser(userId: string): Promise<{ roomId: string; roomName: string } | null> {
    if (!userId) return null;
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
      const profiles = (socket.data as any)?.roomProfiles || {};
      for (const roomId of Object.keys(profiles)) {
        if (!socket.rooms.has(`room:${roomId}`)) continue;
        const room = await this.roomsRepo.findOne({
          where: { id: roomId },
          select: ['id', 'title', 'status'],
        });
        if (room && room.status !== RoomStatus.CLOSED) {
          return { roomId: room.id, roomName: room.title || 'غرفة صوتية' };
        }
      }
    }
    return null;
  }

  @SubscribeMessage('room:join')
  async onRoomJoin(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody()
    data: {
      roomId: string;
      displayName?: string;
      avatarUrl?: string;
      vipLevel?: number;
      userLevel?: number;
    },
  ) {
    if (!data?.roomId || !client.userId) return;

    // A successful room rejoin cancels pending cleanup from an earlier socket drop.
    this.cancelDisconnectCleanup(client.userId, data.roomId);
    const room = await this.roomsRepo.findOne({ where: { id: data.roomId } });
    if (!room) return { error: 'Room not found' };
    if (room.status === RoomStatus.CLOSED) return { error: 'Room is closed' };
    if (room.agencyId) {
      const agency = await this.agenciesRepo.findOne({ where: { id: room.agencyId } });
      if (!agency || agency.status !== AgencyStatus.ACTIVE) {
        return { error: 'Agency is suspended or inactive' };
      }
    }
    const ban = await this.roomBans.findOne({
      where: { roomId: data.roomId, userId: client.userId },
    });
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      return { error: 'You are banned from this room' };
    }
    const [seat, access] = await Promise.all([
      this.roomSeats.findOne({ where: { roomId: data.roomId, userId: client.userId } }),
      this.roomAccess.findOne({ where: { roomId: data.roomId, userId: client.userId } }),
    ]);
    const privileged =
      room.hostId === client.userId ||
      room.activeHostId === client.userId ||
      room.cohostId === client.userId ||
      !!seat;
    if (!privileged && !this.hasActiveAccess(access)) {
      return { error: 'HTTP room authorization required' };
    }
    const profilePayload = await this.buildJoinPayload(client.userId, data.roomId, room.hostId);

    // Avoid replaying club-entry announcements on socket rejoin, duplicate tabs,
    // or a second device. Only announce a real transition from absent to present.
    const roomChannel = `room:${data.roomId}`;
    const alreadyInRoomOnThisSocket = client.rooms.has(roomChannel);
    const existingRoomSockets = alreadyInRoomOnThisSocket
      ? []
      : await this.server.in(roomChannel).fetchSockets();
    const userAlreadyPresent = alreadyInRoomOnThisSocket ||
      existingRoomSockets.some((socket) => socket.data?.userId === client.userId);

    client.data.roomProfiles = client.data.roomProfiles || {};
    client.data.roomProfiles[data.roomId] = profilePayload;
    client.join(roomChannel);
    // Voice-room advertising is globally synchronized across active room clients.
    client.join('rooms:all');
    const musicVolume = this.roomMusicVolumes.get(data.roomId);
    if (musicVolume !== undefined) {
      client.emit('room:event', {
        roomId: data.roomId,
        event: 'room:music_volume',
        payload: { volume: musicVolume },
        at: new Date().toISOString(),
      });
    }
    this.server.to(`room:${data.roomId}`).emit('room:user_joined', {
      roomId: data.roomId,
      ...profilePayload,
    });

    // Legacy supporter-club announcements are disabled because this relation is not in the current schema.

    const membersPayload = await this.emitRoomMembers(data.roomId);
    this.server.to(`room:${data.roomId}`).emit('room:event', {
      roomId: data.roomId,
      event: 'room:viewer_count',
      payload: { viewerCount: membersPayload?.viewerCount ?? 0 },
      from: { userId: client.userId, username: client.username },
      at: new Date().toISOString(),
    });

    return { joined: data.roomId, profile: profilePayload };
  }

  private async buildJoinPayload(userId: string, roomId: string, hostId: string) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    const profile = await this.profilesRepo.findOne({ where: { userId } });
    // Room presence payloads must carry the active recharge-agent capability too;
    // otherwise seat/chat clients cannot render the configured identity until a
    // separate profile request happens.
    const activeRechargeAgentRows = await this.profilesRepo.manager.query(
      `SELECT 1 FROM recharge_agents
        WHERE "userId" = $1 AND status = 'active'
        LIMIT 1`,
      [userId],
    );
    const isRechargeAgent = activeRechargeAgentRows.length > 0;
    // Resolve approved agency identity independently from room staff permissions.
    // Legacy supporter-club relation is not part of the current schema.
    const agencyClub = null;
    const activeCosmeticRows: Array<{
      type: string;
      previewUrl: string | null;
      animationUrl: string | null;
    }> = await this.profilesRepo.manager.query(
      `SELECT cosmetic.type AS type,
              cosmetic."previewUrl" AS "previewUrl",
              cosmetic."animationUrl" AS "animationUrl"
         FROM user_cosmetics owned
         JOIN cosmetics cosmetic ON cosmetic.id = owned."cosmeticId"
        WHERE owned."userId" = $1
          AND owned.equipped = true
          AND (owned."expiresAt" IS NULL OR owned."expiresAt" > NOW())
          AND cosmetic."isActive" = true`,
      [userId],
    );
    const normalizeUrl = (url: string | null | undefined) => {
      if (!url) return '';
      let u = String(url).trim();
      if (!u) return '';
      // Compare by path only — profile may store absolute CDN while catalog is relative.
      u = u.replace(/^https?:\/\/[^/]+/i, '');
      const q = u.indexOf('?');
      if (q >= 0) u = u.slice(0, q);
      return u;
    };
    const activeCosmeticUrls = new Set<string>();
    const activeNormalized = new Set<string>();
    for (const row of activeCosmeticRows) {
      for (const raw of [row.previewUrl, row.animationUrl]) {
        if (!raw) continue;
        activeCosmeticUrls.add(raw);
        const n = normalizeUrl(raw);
        if (n) activeNormalized.add(n);
      }
    }
    const activeUrl = (url: string | null | undefined) => {
      if (!url) return null;
      if (activeCosmeticUrls.has(url)) return url;
      const n = normalizeUrl(url);
      return n && activeNormalized.has(n) ? url : null;
    };
    const playableCosmeticUrl = (preview: string | null, animation: string | null) => {
      const pick = (u: string | null) => {
        if (!u) return null;
        const lower = u.toLowerCase();
        if (lower.includes('runtime.html') || lower.endsWith('.html') || lower.endsWith('.json')) {
          return null;
        }
        return u;
      };
      return pick(animation) || pick(preview) || null;
    };
    // Prefer currently equipped entry_effect / join_toast rows (authoritative).
    const entryRow =
      activeCosmeticRows.find((r) => r.type === 'entry_effect') ||
      activeCosmeticRows.find((r) => r.type === 'join_toast') ||
      null;
    const vip = await this.userVipRepo.findOne({
      where: { userId, isActive: true, expiresAt: MoreThan(new Date()) },
      relations: ['vipPlan'],
      order: { level: 'DESC' },
    });
    const vipLevel = effectiveVipLevel(
      Number(vip?.level || 0),
      Number(profile?.totalSentCoins || 0),
    );
    const benefits = vip?.vipPlan?.benefits as any;
    const mysteriousMode = await this.isMysteriousModeEligible(user, vip);
    const visuals = benefits?.visuals && typeof benefits.visuals === 'object' ? benefits.visuals : {};
    const mysteriousFrameUrl = visuals.mysteriousManFrameMode === 'user' ? null : (visuals.mysteriousManFrameUrl || null);
    if (mysteriousMode) {
      this.mysteriousIdentityCache.set(userId, {
        displayName: 'الرجل الغامض',
        username: 'mysterious_man',
        frameUrl: mysteriousFrameUrl || null,
      });
    } else {
      this.mysteriousIdentityCache.delete(userId);
    }
    const spent = await this.roomSpendCoins(userId, roomId);
    const supporterTier = await this.resolveSupporterTier(vipLevel, spent);
    const displayName = mysteriousMode ? 'الرجل الغامض' : (user?.displayName || user?.username || 'User');
    const avatarUrl = mysteriousMode ? null : (user?.avatarUrl || null);
    const entryEffectUrl =
      (entryRow ? entryRow.previewUrl : null) ||
      activeUrl(profile?.entryEffectUrl) ||
      null;
    const entryAnimationUrl =
      (entryRow
        ? playableCosmeticUrl(entryRow.previewUrl, entryRow.animationUrl)
        : null) ||
      activeUrl(profile?.entryAnimationUrl) ||
      playableCosmeticUrl(entryEffectUrl, null) ||
      null;
    const roomCardUrl = activeUrl(profile?.roomCardUrl) ?? profile?.roomCardUrl ?? null;
    // Prefer active catalog match, but never strip a profile-equipped frame/badge.
    const vipBadgeUrl = activeUrl(profile?.vipBadgeUrl) ?? profile?.vipBadgeUrl ?? null;
    const levelBadgeUrl = activeUrl(profile?.levelBadgeUrl) ?? profile?.levelBadgeUrl ?? null;
    const hostBadgeUrl = activeUrl(profile?.hostBadgeUrl) ?? profile?.hostBadgeUrl ?? null;
    const totalSentCoins = Math.max(0, Number(profile?.totalSentCoins || 0));
    const totalReceived = Math.max(0, Number(profile?.totalReceivedDiamonds || 0));
    const wealthLevel = Math.min(MAX_ECONOMY_LEVEL, levelFromScore(totalSentCoins));
    const charmLevel = Math.min(MAX_ECONOMY_LEVEL, levelFromScore(totalReceived));
    const isHost = hostId === userId;
    const cosmeticUrls = [entryEffectUrl, entryAnimationUrl].filter(
      (url): url is string => !!url,
    );
    const cosmetics = cosmeticUrls.length
      ? await this.profilesRepo.manager.getRepository(Cosmetic).find({
          where: [
            { previewUrl: In(cosmeticUrls) },
            { animationUrl: In(cosmeticUrls) },
          ],
        })
      : [];
    const metaFor = (previewUrl: string | null, animationUrl: string | null) =>
      (cosmetics.find(
        (c) =>
          c.previewUrl === previewUrl ||
          c.animationUrl === animationUrl ||
          c.previewUrl === animationUrl ||
          c.animationUrl === previewUrl ||
          normalizeUrl(c.previewUrl) === normalizeUrl(previewUrl) ||
          normalizeUrl(c.animationUrl) === normalizeUrl(animationUrl),
      )?.meta as Record<string, unknown> | null) ?? null;
    const rawEntryEffectMeta = metaFor(entryEffectUrl, entryAnimationUrl);
    // Private-entry ownership and admin-only notes must never be broadcast to the room.
    // Keep only the visual playback hints the existing room renderer understands.
    const entryEffectMeta = rawEntryEffectMeta?.privateEntry === true
      ? {
          effectPriority: rawEntryEffectMeta.effectPriority,
          renderMode: rawEntryEffectMeta.renderMode,
          aspectRatio: rawEntryEffectMeta.aspectRatio,
          textSafeArea: rawEntryEffectMeta.textSafeArea,
          durationMs: rawEntryEffectMeta.privateVideoDurationMs ?? rawEntryEffectMeta.durationMs,
        }
      : rawEntryEffectMeta;
    const cosmeticMeta =
      entryEffectUrl || entryAnimationUrl ? entryEffectMeta : null;
    const metadataPriority = Number(cosmeticMeta?.effectPriority);
    const tierPriority =
      supporterTier === 'legendary'
        ? 100
        : supporterTier === 'supporter'
          ? 80
          : vipLevel > 0
            ? 60
            : 20;

    return {
      userId,
      agencyClub,
      isRechargeAgent,
      username: mysteriousMode ? 'mysterious_man' : (user?.username || displayName),
      displayName,
      avatarUrl,
      vipLevel,
      userLevel: Math.max(1, Number(user?.level || 1)),
      entryEffectUrl,
      entryAnimationUrl,
      animationUrl: entryAnimationUrl,
      roomCardUrl,
      vipBadgeUrl: mysteriousMode ? (mysteriousFrameUrl || vipBadgeUrl) : vipBadgeUrl,
      frameUrl: mysteriousMode ? (mysteriousFrameUrl || vipBadgeUrl) : vipBadgeUrl,
      mysteriousMan: mysteriousMode,
      levelBadgeUrl,
      hostBadgeUrl,
      isHost,
      supporterTier,
      roomSpendCoins: spent,
      wealthScore: wealthLevel,
      wealthLevel,
      charmScore: charmLevel,
      charmLevel,
      totalSentCoins,
      totalReceivedDiamonds: totalReceived,
      effectPriority: Number.isFinite(metadataPriority) ? metadataPriority : tierPriority,
      entryEffectMeta,
      cosmeticMeta,
      renderMode: this.metaString(cosmeticMeta, 'renderMode'),
      aspectRatio: this.metaNumber(cosmeticMeta, 'aspectRatio'),
      textSafeArea: cosmeticMeta?.textSafeArea ?? null,
      durationMs: this.metaNumber(cosmeticMeta, 'durationMs'),
    };
  }

  private metaString(meta: Record<string, unknown> | null, key: string) {
    const value = meta?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private metaNumber(meta: Record<string, unknown> | null, key: string) {
    const raw = meta?.[key];
    let value = Number(raw);
    if (typeof raw === 'string' && raw.includes(':')) {
      const [width, height] = raw.split(':').map(Number);
      value = width > 0 && height > 0 ? width / height : Number.NaN;
    }
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  private async roomSpendCoins(userId: string, roomId: string): Promise<number> {
    const raw = await this.giftSendsRepo
      .createQueryBuilder('g')
      .select('COALESCE(SUM(g.totalCoins), 0)', 'total')
      .where('g.senderId = :userId', { userId })
      .andWhere('g.roomId = :roomId', { roomId })
      .getRawOne<{ total: string }>();
    return Math.max(0, Number(raw?.total || 0));
  }

  private async resolveSupporterTier(vipLevel: number, spent: number) {
    const supporterMin = await this.settingNumber('room.supporter_min_coins', 10000);
    const legendaryMin = await this.settingNumber('room.legendary_min_coins', 50000);
    if (spent >= legendaryMin) return 'legendary';
    if (spent >= supporterMin) return 'supporter';
    if (vipLevel > 0) return 'vip';
    return 'normal';
  }

  private async settingNumber(key: string, fallback: number) {
    const row = await this.settingsRepo.findOne({ where: { key } });
    const n = Number(row?.value);
    return Number.isFinite(n) ? n : fallback;
  }

  @SubscribeMessage('room:leave')
  async onRoomLeave(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody() data: { roomId: string },
  ) {
    if (!data?.roomId || !client.userId) return;
    const roomId = data.roomId;
    const userId = client.userId;
    const channel = `room:${roomId}`;
    const profile = client.data.roomProfiles?.[roomId] || {};
    const [room, sessionAccess] = await Promise.all([
      this.roomsRepo.findOne({ where: { id: roomId } }),
      this.roomAccess.findOne({ where: { roomId, userId, grantType: RoomAccessGrant.SESSION } }),
    ]);

    // A delayed room:leave from an old socket must not clear the seat owned by a
    // newer socket/session for the same account. A duplicate socket leave is not
    // a seat leave. Serialize with HTTP seat/mic mutations and re-check other room
    // sockets while holding the same database locks, before any seat row is cleared.
    const cleanup = await this.roomSeats.manager.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      const activeSockets = await this.server.in(`user:${userId}`).fetchSockets();
      const otherRoomSockets = activeSockets.filter(
        (socket) => socket.id !== client.id && socket.rooms.has(channel),
      );
      if (otherRoomSockets.length > 0) {
        return { preservedSeat: true, seated: null as RoomSeat | null, seats: null as RoomSeat[] | null, seatCount: 0 };
      }

      const seated = await manager.findOne(RoomSeat, {
        where: { roomId, userId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (seated) {
        await manager.update(
          RoomSeat,
          { roomId, userId },
          {
            userId: null,
            status: SeatStatus.EMPTY,
            isMuted: false,
            isModeratorMuted: false,
          },
        );
      }
      const [seats, capacity] = await Promise.all([
        manager.find(RoomSeat, {
          where: { roomId },
          relations: ['user', 'user.profile'],
          order: { seatIndex: 'ASC' },
        }),
        manager.findOne(Room, {
          where: { id: roomId },
          select: ['id', 'seatCount'],
        }),
      ]);
      return {
        preservedSeat: false,
        seated,
        seats,
        seatCount: Number(capacity?.seatCount || seats.length),
      };
    });

    if (cleanup.preservedSeat) {
      // Only detach the stale socket. The active socket remains in the room and
      // keeps the user's committed microphone seat intact.
      if (client.data.roomProfiles) delete client.data.roomProfiles[roomId];
      await client.leave(channel);
      if (Object.keys(client.data.roomProfiles || {}).length === 0) {
        await client.leave('rooms:all');
      }
      const membersPayload = await this.emitRoomMembers(roomId);
      return {
        left: roomId,
        viewerCount: membersPayload?.viewerCount ?? 0,
        seatFreed: false,
        preservedSeat: true,
      };
    }

    // No other socket owns this room session: this is a final leave.
    if (sessionAccess) await this.roomAccess.remove(sessionAccess);
    await this.ejectUserFromRoom(roomId, userId);

    if (room?.activeHostId === userId) {
      this.server.to(channel).emit('room:event', {
        roomId,
        event: 'room:host_away',
        payload: { roomId, userId, activeHostId: room.activeHostId, reason: 'host_left_room' },
        at: new Date().toISOString(),
      });
    }
    if (cleanup.seated) {
      this.server.to(channel).emit('room:event', {
        roomId,
        event: 'room:seat_left',
        payload: {
          roomId,
          userId,
          seatIndex: cleanup.seated.seatIndex,
          displayName: profile.displayName || profile.username || client.username || null,
          username: profile.username || client.username || null,
        },
        at: new Date().toISOString(),
      });
      this.server.to(channel).emit('room:event', {
        roomId,
        event: 'room:seat_map',
        payload: {
          roomId,
          seatCount: cleanup.seatCount,
          seats: cleanup.seats || [],
        },
        at: new Date().toISOString(),
      });
    }
    const leavePayload = {
      roomId,
      userId,
      displayName: profile.displayName || profile.username || client.username || null,
      username: profile.username || client.username || null,
    };
    this.server.to(channel).emit('room:user_left', leavePayload);
    this.server.to(channel).emit('room:event', {
      roomId,
      event: 'room:user_left',
      payload: leavePayload,
      at: new Date().toISOString(),
    });

    const membersPayload = await this.emitRoomMembers(roomId);
    const viewerCount = membersPayload?.viewerCount ?? 0;
    this.server.to(channel).emit('room:event', {
      roomId,
      event: 'room:viewer_count',
      payload: { viewerCount },
      from: { userId, username: client.username },
      at: new Date().toISOString(),
    });
    return { left: roomId, viewerCount, seatFreed: !!cleanup.seated };
  }

  private async emitRoomMembers(roomId: string) {
    const sockets = await this.server.in(`room:${roomId}`).fetchSockets();
    const unique = new Map<string, Record<string, unknown>>();
    for (const socket of sockets) {
      const member = socket.data?.roomProfiles?.[roomId];
      if (member?.userId) unique.set(member.userId, member);
    }
    const members = Array.from(unique.values());
    await this.roomsRepo.update(
      { id: roomId },
      { viewerCount: members.length, updatedAt: new Date() },
    );
    void this.syncPersonalEmptySince(roomId, members.length);
    this.server.to(`room:${roomId}`).emit('room:members', {
      roomId,
      members,
      viewerCount: members.length,
    });
    this.server.to(`room:${roomId}`).emit('room:event', {
      roomId,
      event: 'room:viewer_count',
      payload: { viewerCount: members.length, roomId },
      at: new Date().toISOString(),
    });
    return { roomId, members, viewerCount: members.length };
  }

  /** Public rebroadcast of live members / viewer count (HTTP leave, kick, ban). */
  async broadcastRoomPresence(roomId: string) {
    return this.emitRoomMembers(roomId);
  }

  /**
   * Personal rooms only: start/stop empty timer based on realtime presence.
   * Host alone (muted) still has a socket member → emptySince cleared.
   */
  private async syncPersonalEmptySince(roomId: string, viewerCount: number) {
    try {
      const room = await this.roomsRepo.findOne({ where: { id: roomId } });
      if (!room?.activeHostId) return;
      if (room.agencyId || room.roomKind === RoomKind.AGENCY) return;
      if (room.roomKind === RoomKind.SUPPORT) return;
      if (room.status === RoomStatus.CLOSED) return;
      const [seated, sessions] = await Promise.all([
        this.roomSeats
          .createQueryBuilder('s')
          .where('s.roomId = :roomId', { roomId })
          .andWhere('s.userId IS NOT NULL')
          .getCount(),
        this.roomAccess
          .createQueryBuilder('a')
          .where('a.roomId = :roomId', { roomId })
          .andWhere('a.grantType = :gt', { gt: RoomAccessGrant.SESSION })
          .andWhere('(a.expiresAt IS NULL OR a.expiresAt > NOW())')
          .getCount(),
      ]);
      const occupied = seated > 0 || sessions > 0 || viewerCount > 0;
      if (occupied) {
        if (room.emptySince) {
          await this.roomsRepo.update({ id: roomId }, { emptySince: null });
        }
      } else if (!room.emptySince) {
        await this.roomsRepo.update(
          { id: roomId },
          { emptySince: new Date() },
        );
      }
    } catch (err) {
      this.logger.warn(
        `syncPersonalEmptySince ${roomId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  @SubscribeMessage('room:event')
  async onRoomEvent(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody() data: { roomId: string; event: string; payload?: unknown },
  ) {
    if (!data?.roomId || !data?.event || !client.userId) return;
    if (!ALLOWED_ROOM_EVENTS.has(data.event)) return { error: 'Event not allowed' };
    if (!client.rooms.has(`room:${data.roomId}`)) {
      return { error: 'Join the realtime room first' };
    }

    const allowed = await this.canAccessRoom(data.roomId, client.userId);
    if (!allowed) return { error: 'Not a room member' };

    if (data.event === 'room:summon' || data.event === 'room:chat_cleared') {
      const room = await this.roomsRepo.findOne({ where: { id: data.roomId } });
      const isRoomLead =
        !!room &&
        (room.hostId === client.userId ||
          room.activeHostId === client.userId ||
          room.cohostId === client.userId);
      let isStaff = isRoomLead;
      if (!isStaff && room) {
        const mod = await this.roomModerators.findOne({
          where: { roomId: data.roomId, userId: client.userId },
        });
        isStaff =
          !!mod &&
          (mod.canManageRoom === true ||
            mod.canKick === true ||
            mod.canBan === true);
      }
      if (!isStaff) {
        return {
          error:
            data.event === 'room:chat_cleared'
              ? 'Only room staff can clear chat'
              : 'Only room host can summon',
        };
      }
    }

    const profile = client.data.roomProfiles?.[data.roomId] || {};
    const incoming =
      data.payload &&
      typeof data.payload === 'object' &&
      !Array.isArray(data.payload)
        ? (data.payload as Record<string, unknown>)
        : {};
    if (JSON.stringify(incoming).length > 16_000) {
      return { error: 'Event payload is too large' };
    }
    let payload: Record<string, unknown> = { ...incoming, userId: client.userId };
    if (data.event === 'challenge:wheel:spin' || data.event === 'challenge:wheel:close') {
      const room = await this.roomsRepo.findOne({ where: { id: data.roomId } });
      const isRoomLead =
        !!room &&
        (room.hostId === client.userId ||
          room.activeHostId === client.userId ||
          room.cohostId === client.userId);
      let canManageWheel = isRoomLead;
      if (!canManageWheel) {
        const user = await this.usersRepo.findOne({
          where: { id: client.userId },
          select: ['id', 'staffRole', 'isAdmin'],
        });
        const platformRole = normalizeStaffRole(user);
        canManageWheel = platformRole === 'manager' ||
          platformRole === 'admin' ||
          platformRole === 'super';
      }
      if (!canManageWheel) {
        const mod = await this.roomModerators.findOne({
          where: { roomId: data.roomId, userId: client.userId },
        });
        canManageWheel = mod?.canManageRoom === true ||
          mod?.canKick === true ||
          mod?.canBan === true;
      }
      if (!canManageWheel) return { error: 'Only room staff can manage the challenge wheel' };

      if (data.event === 'challenge:wheel:close') {
        this.roomChallengeWheelLocks.delete(data.roomId);
        this.server.to(`room:${data.roomId}`).emit('room:event', {
          roomId: data.roomId,
          event: 'challenge:wheel:closed',
          payload: { roomId: data.roomId, userId: client.userId, closedAt: new Date().toISOString() },
          from: { userId: client.userId, username: String(profile.username || client.username || '') },
          at: new Date().toISOString(),
        });
        return { ok: true, closed: true };
      }

      // The server chooses the outcome; clients only animate this authoritative result.
      const now = Date.now();
      const lockedUntil = this.roomChallengeWheelLocks.get(data.roomId) || 0;
      if (lockedUntil > now) return { error: 'The challenge wheel is already spinning' };
      const index = Math.floor(Math.random() * CHALLENGE_WHEEL_ITEMS.length);
      const startAt = now + 1200;
      this.roomChallengeWheelLocks.set(data.roomId, startAt + 6200);
      const wheelPayload = {
        userId: client.userId,
        index,
        label: CHALLENGE_WHEEL_ITEMS[index],
        spinId: `${Date.now()}-${client.userId}`,
        startAt,
      };
      this.server.to(`room:${data.roomId}`).emit('room:event', {
        roomId: data.roomId,
        event: 'challenge:wheel:result',
        payload: wheelPayload,
        from: { userId: client.userId, username: String(profile.username || client.username || '') },
        at: new Date().toISOString(),
      });
      return { ok: true, ...wheelPayload };
    } else if (data.event === 'room:music_volume') {
      const room = await this.roomsRepo.findOne({ where: { id: data.roomId } });
      if (!room) return { error: 'Room not found' };
      let canControlMusic =
        room.hostId === client.userId ||
        room.activeHostId === client.userId ||
        room.cohostId === client.userId;
      if (!canControlMusic) {
        const mod = await this.roomModerators.findOne({
          where: { roomId: data.roomId, userId: client.userId },
        });
        canControlMusic = mod?.canManageMusic === true;
      }
      if (!canControlMusic) return { error: 'Music permission is required' };
      const rawVolume = Number(incoming.volume);
      if (!Number.isFinite(rawVolume)) return { error: 'Invalid music volume' };
      const volume = Math.max(0, Math.min(1, rawVolume));
      this.roomMusicVolumes.set(data.roomId, volume);
      payload = { userId: client.userId, volume };
    } else if (data.event === 'room:summon') {
      payload = {
        userId: client.userId,
        hostId: client.userId,
        message: 'صاحب الغرفة يستدعيك — ارجع للغرفة',
      };
    } else if (data.event === 'room:chat_cleared') {
      const now = new Date();
      try {
        await this.roomsRepo.update(
          { id: data.roomId },
          { chatClearedAt: now },
        );
      } catch {
        /* ignore stamp failures — still broadcast */
      }
      payload = {
        userId: client.userId,
        displayName: profile.displayName || client.username || 'مشرف',
        chatClearedAt: now.toISOString(),
        auto: false,
        full: true,
      };
    }
    if (data.event === 'chat:message') {
      const text = String(incoming.text || '').trim().slice(0, 1000);
      if (!text) return { error: 'Message is empty' };
      const chatMute = await this.moderation.getActiveChatMute(
        data.roomId,
        client.userId!,
      );
      if (chatMute.muted) {
        const untilIso = chatMute.until ? chatMute.until.toISOString() : null;
        client.emit('moderation:blocked', {
          roomId: data.roomId,
          code: 'CHAT_MUTED',
          reason: 'أنت مكتوم من الدردشة مؤقتاً',
          action: 'mute',
          until: untilIso,
          strikes: chatMute.strikes,
        });
        return {
          error: 'أنت مكتوم من الدردشة مؤقتاً',
          code: 'CHAT_MUTED',
          action: 'mute',
          until: untilIso,
        };
      }
      const mod = await this.moderation.inspectText(text);
      if (!mod.ok) {
        const resolution = await this.moderation.resolveRoomChatStrike(
          data.roomId,
          client.userId!,
          mod.reason,
        );
        client.emit('moderation:blocked', {
          roomId: data.roomId,
          code: mod.code,
          reason: resolution.reason,
          action: resolution.action,
          strikes: resolution.strikes,
          until: resolution.muteUntil
            ? resolution.muteUntil.toISOString()
            : null,
          muteMinutes: resolution.muteMinutes,
        });
        void this.enforceChatViolation(
          data.roomId,
          client.userId!,
          resolution.reason,
          resolution.action,
          {
            muteUntil: resolution.muteUntil,
            muteMinutes: resolution.muteMinutes,
            strikes: resolution.strikes,
          },
        );
        return {
          error: resolution.reason,
          code: mod.code,
          action: resolution.action,
        };
      }
      const wealthScore = Math.max(
        0,
        Number(profile.wealthLevel || profile.wealthScore || profile.totalSentCoins || incoming.wealthScore || 0),
      );
      const charmScore = Math.max(
        0,
        Number(profile.charmLevel || profile.charmScore || incoming.charmScore || 0),
      );
      const wealthLevel = Math.min(MAX_ECONOMY_LEVEL, levelFromScore(
        Number(profile.totalSentCoins || incoming.totalSentCoins || wealthScore || 0),
      ));
      const charmLevel = Math.min(MAX_ECONOMY_LEVEL, levelFromScore(
        Number(profile.totalReceivedDiamonds || incoming.totalReceivedDiamonds || charmScore || 0),
      ));
      const roomMeta = await this.roomsRepo.findOne({
        where: { id: data.roomId },
        select: ['id', 'agencyId'],
      });
      const agencyRoom = !!roomMeta?.agencyId;
      const vipBadgeUrl =
        (typeof profile.vipBadgeUrl === 'string' && profile.vipBadgeUrl) ||
        (typeof incoming.vipBadgeUrl === 'string' && incoming.vipBadgeUrl) ||
        null;
      const hostBadgeUrl =
        (typeof profile.hostBadgeUrl === 'string' && profile.hostBadgeUrl) ||
        (typeof incoming.hostBadgeUrl === 'string' && incoming.hostBadgeUrl) ||
        null;
      // Agency rooms → host signal; personal rooms → VIP frame.
      const frameUrl =
        (agencyRoom ? hostBadgeUrl : vipBadgeUrl) ||
        (typeof incoming.frameUrl === 'string' && incoming.frameUrl) ||
        null;
      const senderUser = await this.usersRepo.findOne({ where: { id: client.userId! } });
      const senderVip = await this.userVipRepo.findOne({
        where: { userId: client.userId!, isActive: true, expiresAt: MoreThan(new Date()) },
        relations: ['vipPlan'],
        order: { level: 'DESC' },
      });
      const senderBenefits = senderVip?.vipPlan?.benefits as any;
      const mysteriousMan = await this.isMysteriousModeEligible(senderUser, senderVip);
      const roomDisplayName = mysteriousMan
        ? 'الرجل الغامض'
        : (profile.displayName || client.username || 'User');
      payload = {
        text,
        userId: client.userId,
        name: roomDisplayName,
        displayName: roomDisplayName,
        avatarUrl: mysteriousMan ? null : (profile.avatarUrl || null),
        mysteriousMan,
        vipLevel: Number(profile.vipLevel || 0),
        userLevel: Math.max(1, Number(profile.userLevel || 1)),
        wealthScore: wealthLevel,
        wealthLevel,
        totalSentCoins: Number(profile.totalSentCoins || incoming.totalSentCoins || 0),
        charmScore: charmLevel,
        charmLevel,
        frameUrl: mysteriousMan ? null : frameUrl,
        vipBadgeUrl: mysteriousMan ? null : vipBadgeUrl,
        hostBadgeUrl: mysteriousMan ? null : hostBadgeUrl,
        isHost: mysteriousMan ? false : !!profile.isHost,
      };
    } else if (data.event === 'room:like') {
      const finite = (value: unknown) => {
        const number = Number(value);
        return Number.isFinite(number)
          ? Math.max(0, Math.min(4000, number))
          : null;
      };
      payload = {
        userId: client.userId,
        x: finite(incoming.x),
        y: finite(incoming.y),
      };
    } else if (data.event === 'room:reaction') {
      const emojiKey = String(incoming.emojiKey || '').toLowerCase().trim();
      let stickerUrl = '';
      try {
        const {
          getCachedSeatStickers,
          sanitizeSeatStickersConfig,
          defaultSeatStickersConfig,
          resolveActiveStickerUrl,
          rememberSeatStickersCache,
        } = await import('../config/seat-stickers.util');
        let cfg = getCachedSeatStickers();
        if (!cfg) {
          const row = await this.settingsRepo.findOne({ where: { key: 'seat_stickers' } });
          if (row?.value) {
            try {
              cfg = sanitizeSeatStickersConfig(JSON.parse(row.value));
            } catch {
              cfg = sanitizeSeatStickersConfig(row.value);
            }
          } else {
            cfg = defaultSeatStickersConfig();
          }
          rememberSeatStickersCache(cfg);
        }
        if (!cfg || cfg.enabled === false) {
          return { error: 'Seat stickers are disabled' };
        }
        const sticker = (cfg.items || []).find((item) =>
          item && item.isActive !== false && item.key === emojiKey && item.url);
        if (!sticker) return { error: 'Invalid reaction' };
        const category = (cfg.categories || []).find((item) => item.id === sticker.categoryId && item.isActive !== false);
        if (!category) return { error: 'Sticker category is unavailable' };
        const requiredAudience = category.audience !== 'all' ? category.audience : sticker.audience;
        if (requiredAudience === 'male' || requiredAudience === 'female') {
          const user = await this.usersRepo.findOne({
            where: { id: client.userId },
            select: ['id', 'gender', 'genderVerified'],
          });
          if (!user || user.gender !== requiredAudience ||
              (requiredAudience === 'female' && user.genderVerified !== true)) {
            return { error: 'This sticker is not available for this account' };
          }
        }
        const requiredVipLevel = Math.max(
          Number(sticker.requiredVipLevel) || 1,
          Number(category.requiredVipLevel) || 1,
        );
        if (sticker.accessType === 'vip' || category.accessType === 'vip' || requiredVipLevel > 1) {
          const vip = await this.userVipRepo.findOne({
            where: { userId: client.userId, isActive: true },
          });
          const vipLevel = effectiveVipLevel(Number(vip?.level || 0));
          if (!vip || (vip.expiresAt && new Date(vip.expiresAt).getTime() <= Date.now()) ||
              vipLevel < Math.max(1, requiredVipLevel)) {
            return { error: 'VIP level required' };
          }
        }
        if (sticker.accessType === 'cp' || category.accessType === 'cp' ||
            sticker.requiresCp || category.requiresCp) {
          const activeCp = await this.profilesRepo.manager.query(
            `SELECT id FROM cp_relationships
              WHERE status = 'active'
                AND ("userAId" = $1 OR "userBId" = $1)
              LIMIT 1`,
            [client.userId],
          );
          if (!activeCp?.length) return { error: 'An active CP relationship is required' };
          const cpEnabled = await this.settingsRepo.findOne({ where: { key: 'cp.enabled.relationship' } });
          if (cpEnabled && !['true', '1', 'on', 'enabled'].includes(String(cpEnabled.value).toLowerCase())) {
            return { error: 'CP is disabled' };
          }
        }
        if (sticker.accessType === 'paid' || category.accessType === 'paid') {
          return { error: 'Purchase is required for this sticker' };
        }
        stickerUrl = resolveActiveStickerUrl(cfg, emojiKey) || '';
      } catch {
        return { error: 'Unable to validate seat sticker' };
      }
      if (!stickerUrl) return { error: 'Invalid reaction' };
      payload = {
        userId: client.userId,
        emojiKey,
        ...(stickerUrl ? { url: stickerUrl } : {}),
      };
    } else if (data.event === 'lucky:opened') {
      // Preserve the dashboard-uploaded video for every room member. A shared
      // server clock lets each client compensate for local device clock drift.
      const serverNow = Date.now();
      payload = {
        userId: client.userId,
        displayName: profile.displayName || client.username || 'User',
        username: profile.username || 'mysterious_man',
        avatarUrl: profile.avatarUrl || null,
        mysteriousMan: profile.mysteriousMan === true,
        rewardLabel: String(incoming.rewardLabel || 'جائزة').slice(0, 80),
        openId: String(incoming.openId || '').slice(0, 80),
        videoUrl: typeof incoming.videoUrl === 'string'
          ? incoming.videoUrl.trim().slice(0, 1024)
          : null,
        serverNow,
        playAt: serverNow + 2200,
      };
    } else if (data.event === 'room:typing') {
      payload = { userId: client.userId, isTyping: incoming.isTyping === true };
    }

    this.server.to(`room:${data.roomId}`).emit('room:event', {
      roomId: data.roomId,
      event: data.event,
      payload,
      from: { userId: client.userId, username: String(profile.username || client.username || '') },
      at: new Date().toISOString(),
    });

    return { ok: true };
  }

  @SubscribeMessage('chat:typing')
  async onTyping(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody() data: { conversationId: string; isTyping: boolean },
  ) {
    if (!data?.conversationId || !client.userId) return;
    if (!(await this.isConversationMember(client.userId, data.conversationId))) {
      return { error: 'Not a participant' };
    }
    client.to(`conv:${data.conversationId}`).emit('chat:typing', {
      conversationId: data.conversationId,
      userId: client.userId,
      username: client.username,
      isTyping: !!data.isTyping,
    });
  }

  @SubscribeMessage('chat:join')
  async onChatJoin(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody() data: { conversationId: string },
  ) {
    if (!data?.conversationId || !client.userId) return;
    if (!(await this.isConversationMember(client.userId, data.conversationId))) {
      return { error: 'Not a participant' };
    }
    for (const room of [...client.rooms]) {
      if (
        typeof room === 'string' &&
        room.startsWith('conv:') &&
        room !== `conv:${data.conversationId}`
      ) {
        client.leave(room);
      }
    }
    client.join(`conv:${data.conversationId}`);
    return { joined: data.conversationId };
  }

  @SubscribeMessage('chat:leave')
  onChatLeave(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody() data: { conversationId: string },
  ) {
    if (!data?.conversationId) return;
    client.leave(`conv:${data.conversationId}`);
    return { left: data.conversationId };
  }

  @SubscribeMessage('presence:check')
  async onPresenceCheck(
    @ConnectedSocket() client: AuthSocket,
    @MessageBody() data: { userId: string },
  ) {
    if (!data?.userId) return { online: false };
    if (data.userId === client.userId) {
      return { userId: data.userId, online: true };
    }
    const targetSockets = await this.server
      .in(`user:${data.userId}`)
      .fetchSockets();
    const requesterRooms = new Set(
      Object.keys(client.data.roomProfiles || {}).map((id) => `room:${id}`),
    );
    const sharesRoom = targetSockets.some((socket) =>
      [...socket.rooms].some((room) => requesterRooms.has(room)),
    );
    return {
      userId: data.userId,
      online: sharesRoom && targetSockets.length > 0,
    };
  }

  @SubscribeMessage('chat:message')
  onChatMessage() {
    return { error: 'Use REST API to send messages' };
  }

  @SubscribeMessage('presence:ping')
  onPing(@ConnectedSocket() client: AuthSocket) {
    return {
      online: true,
      userId: client.userId,
      onlineCount: this.onlineUsers.size,
    };
  }

  private async isConversationMember(userId: string, conversationId: string) {
    const row = await this.chatParticipants.findOne({
      where: { userId, conversationId },
    });
    return !!row;
  }

  private async canAccessRoom(roomId: string, userId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room || room.status === RoomStatus.CLOSED) return false;
    const ban = await this.roomBans.findOne({ where: { roomId, userId } });
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) return false;
    if (
      room.hostId === userId ||
      room.activeHostId === userId ||
      room.cohostId === userId
    ) {
      return true;
    }
    const [seated, access] = await Promise.all([
      this.roomSeats.findOne({ where: { roomId, userId } }),
      this.roomAccess.findOne({ where: { roomId, userId } }),
    ]);
    if (seated) return true;
    return this.hasActiveAccess(access);
  }

  private hasActiveAccess(access: RoomAccess | null | undefined) {
    if (!access) return false;
    if (access.grantType === RoomAccessGrant.PERMANENT) return true;
    return !access.expiresAt || access.expiresAt > new Date();
  }

  isOnline(userId: string): boolean {
    return this.onlineUsers.has(userId);
  }

  async isOnlineGlobal(userId: string): Promise<boolean> {
    if (!this.server) return this.isOnline(userId);
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    return sockets.length > 0;
  }

  emitToUser(userId: string, event: string, payload: unknown) {
    this.server.to(`user:${userId}`).emit(event, payload);
  }

  /**
   * Rebuild authoritative room-profile snapshots after dashboard changes.
   * This avoids stale cached VIP/cosmetic data on the user's own client and on
   * every other participant currently viewing that user in a room.
   */
  async refreshUserProfile(userId: string, reason = 'admin_update') {
    if (!this.server || !userId) return;
    const userSockets = await this.server.in(`user:${userId}`).fetchSockets();
    const roomIds = new Set<string>();
    for (const socket of userSockets) {
      for (const roomId of Object.keys(socket.data?.roomProfiles || {})) {
        roomIds.add(roomId);
      }
    }

    for (const roomId of roomIds) {
      const room = await this.roomsRepo.findOne({ where: { id: roomId } });
      if (!room) continue;
      const payload = await this.buildJoinPayload(userId, roomId, room.hostId);
      const roomSockets = await this.server.in(`room:${roomId}`).fetchSockets();
      for (const socket of roomSockets) {
        if (socket.data?.userId !== userId) continue;
        socket.data.roomProfiles = socket.data.roomProfiles || {};
        socket.data.roomProfiles[roomId] = payload;
      }
      this.emitToRoom(roomId, 'room:user_joined', {
        roomId,
        ...payload,
        profileUpdated: true,
        updateReason: reason,
        at: new Date().toISOString(),
      });
      await this.emitRoomMembers(roomId);
    }

    const event = { userId, reason, at: new Date().toISOString() };
    this.emitToUser(userId, 'user:profile_updated', event);
    // Public, non-sensitive invalidation event: clients can reload this user's
    // profile/card data even when they are not sharing a room with them.
    this.emitToAll('user:profile_updated', event);
  }

  private async enforceChatViolation(
    roomId: string,
    userId: string,
    reason: string,
    action: 'block' | 'mute' | 'kick' | 'ban',
    meta?: { muteUntil?: Date | null; muteMinutes?: number; strikes?: number },
  ) {
    if (!userId || !roomId) return;
    try {
      const room = await this.roomsRepo.findOne({ where: { id: roomId } });
      if (!room) return;
      const isRoomLead =
        room.hostId === userId ||
        room.activeHostId === userId ||
        room.cohostId === userId;

      // Always force off seat + mic mute for non-leads (even on chat mute).
      if (!isRoomLead) {
        const seat = await this.roomSeats.findOne({ where: { roomId, userId } });
        if (seat) {
          await this.roomSeats.update(
            { roomId, userId },
            {
              userId: null,
              status: SeatStatus.EMPTY,
              isMuted: false,
              isModeratorMuted: false,
            },
          );
          const identity = await this.buildJoinPayload(userId, roomId, room.hostId);
          this.emitToRoom(roomId, 'room:event', {
            roomId,
            event: 'room:seat_left',
            payload: {
              roomId,
              userId,
              username: identity.username || null,
              displayName: identity.displayName || 'مستخدم',
              avatarUrl: identity.avatarUrl || null,
              mysteriousMan: identity.mysteriousMan === true,
              forced: true,
              reason: reason || 'auto_moderation',
            },
            at: new Date().toISOString(),
          });
          this.emitToRoom(roomId, 'room:event', {
            roomId,
            event: 'room:mic_changed',
            payload: {
              roomId,
              userId,
              muted: true,
              moderatorMuted: true,
              reason: reason || 'auto_moderation',
            },
            at: new Date().toISOString(),
          });
        }
      }

      if (action === 'mute' || action === 'block') {
        this.emitToUser(userId, 'moderation:action', {
          roomId,
          action: 'mute',
          reason: reason || 'محتوى مخالف في الدردشة',
          until: meta?.muteUntil ? meta.muteUntil.toISOString() : null,
          muteMinutes: meta?.muteMinutes || 0,
          strikes: meta?.strikes || 0,
        });
        this.emitToRoom(roomId, 'room:event', {
          roomId,
          event: 'room:chat_muted',
          payload: {
            roomId,
            userId,
            until: meta?.muteUntil ? meta.muteUntil.toISOString() : null,
            muteMinutes: meta?.muteMinutes || 0,
            strikes: meta?.strikes || 0,
            reason: reason || 'auto_moderation',
          },
          at: new Date().toISOString(),
        });
        return;
      }

      // Never auto-kick room owner / active host / cohost.
      if (isRoomLead) return;

      if (action === 'ban') {
        const banMinutes = Math.max(10, Number(meta?.muteMinutes || 30));
        const expiresAt = new Date(Date.now() + banMinutes * 60 * 1000);
        const existing = await this.roomBans.findOne({ where: { roomId, userId } });
        if (existing) {
          existing.reason = reason || existing.reason;
          existing.expiresAt = expiresAt;
          existing.bannedById = room.hostId;
          await this.roomBans.save(existing);
        } else {
          await this.roomBans.save(
            this.roomBans.create({
              roomId,
              userId,
              bannedById: room.hostId,
              reason: reason || 'auto_moderation',
              expiresAt,
            }),
          );
        }
      }

      await this.roomSeats.update(
        { roomId, userId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      await this.roomAccess.delete({ roomId, userId });

      const user = await this.usersRepo.findOne({ where: { id: userId } });
      const eventName = action === 'ban' ? 'room:banned' : 'room:kicked';
      this.emitToRoom(roomId, 'room:event', {
        roomId,
        event: eventName,
        payload: {
          roomId,
          userId,
          username: user?.username || null,
          displayName: user?.displayName || user?.username || null,
          reason: reason || 'auto_moderation',
          auto: true,
          strikes: meta?.strikes || 0,
        },
        at: new Date().toISOString(),
      });
      this.emitToUser(userId, 'moderation:action', {
        roomId,
        action,
        reason: reason || 'محتوى مخالف في الدردشة',
        strikes: meta?.strikes || 0,
      });
      await this.ejectUserFromRoom(roomId, userId);
      void this.zegoTokenService.kickUser(
        room.zegoRoomId || room.id,
        userId,
        reason || 'Auto-moderation',
      );
    } catch (err) {
      this.logger.warn(
        `Auto-moderation enforce failed: ${(err as Error).message}`,
      );
    }
  }

  async ejectUserEverywhere(userId: string, reason: string) {
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
      socket.emit('account:restricted', { reason });
      socket.disconnect(true);
    }
  }

  /**
   * Sanitize every room/global event from the current server-side identity cache.
   * This is the final guard for event types emitted by independent modules (gifts,
   * games, seats, PK, lucky wins, and room notices), not just chat messages.
   */
  private maskMysteriousEventValue(value: any): any {
    if (Array.isArray(value)) return value.map((item) => this.maskMysteriousEventValue(item));
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    const output: Record<string, any> = {};
    for (const [key, child] of Object.entries(value)) {
      output[key] = this.maskMysteriousEventValue(child);
    }
    const identityFor = (id: unknown) =>
      typeof id === 'string' && id ? this.mysteriousIdentityCache.get(id) : undefined;
    const applyActor = (identity: { displayName: string; username: string; frameUrl: string | null }) => {
      if ('displayName' in output) output.displayName = identity.displayName;
      if ('name' in output) output.name = identity.displayName;
      if ('username' in output) output.username = identity.username;
      if ('avatarUrl' in output) output.avatarUrl = null;
      if ('avatar' in output) output.avatar = null;
      if ('imageUrl' in output) output.imageUrl = null;
      if ('image' in output) output.image = null;
      if ('photoUrl' in output) output.photoUrl = null;
      if ('photo' in output) output.photo = null;
      if ('profileImageUrl' in output) output.profileImageUrl = null;
      if ('mysteriousMan' in output) output.mysteriousMan = true;
      if ('frameUrl' in output) output.frameUrl = identity.frameUrl;
      if ('vipBadgeUrl' in output) output.vipBadgeUrl = identity.frameUrl;
      if ('hostBadgeUrl' in output) output.hostBadgeUrl = null;
      if ('isHost' in output) output.isHost = false;
    };
    const actor = identityFor(output.userId);
    if (actor) applyActor(actor);
    const sender = identityFor(output.senderId);
    if (sender) {
      if ('senderName' in output) output.senderName = sender.displayName;
      if ('senderAvatarUrl' in output) output.senderAvatarUrl = null;
      if ('senderAvatar' in output) output.senderAvatar = null;
      if ('senderImageUrl' in output) output.senderImageUrl = null;
      if ('senderMysteriousMan' in output) output.senderMysteriousMan = true;
      if ('senderHostBadgeUrl' in output) output.senderHostBadgeUrl = null;
      if ('senderVipBadgeUrl' in output) output.senderVipBadgeUrl = sender.frameUrl;
    }
    const receiver = identityFor(output.receiverId);
    if (receiver) {
      if ('receiverName' in output) output.receiverName = receiver.displayName;
      if ('receiverAvatarUrl' in output) output.receiverAvatarUrl = null;
      if ('receiverAvatar' in output) output.receiverAvatar = null;
      if ('receiverImageUrl' in output) output.receiverImageUrl = null;
      if ('receiverMysteriousMan' in output) output.receiverMysteriousMan = true;
      if ('receiverHostBadgeUrl' in output) output.receiverHostBadgeUrl = null;
      if ('receiverVipBadgeUrl' in output) output.receiverVipBadgeUrl = receiver.frameUrl;
    }
    return output;
  }

  emitToRoom(roomId: string, event: string, payload: unknown) {
    this.server.to(`room:${roomId}`).emit(event, this.maskMysteriousEventValue(payload));
  }

  /** Fan-out to every connected socket. Room celebrations must use emitToRoom instead. */
  emitToAll(event: string, payload: unknown) {
    this.server.emit(event, this.maskMysteriousEventValue(payload));
  }

  async ejectRoom(roomId: string, reason: string) {
    const channel = `room:${roomId}`;
    this.server.to(channel).emit('room:event', {
      roomId,
      event: 'room:suspended',
      payload: { roomId, reason },
      at: new Date().toISOString(),
    });
    const sockets = await this.server.in(channel).fetchSockets();
    for (const socket of sockets) {
      if (socket.data.roomProfiles) delete socket.data.roomProfiles[roomId];
      await socket.leave(channel);
      if (Object.keys(socket.data.roomProfiles || {}).length === 0) {
        await socket.leave('rooms:all');
      }
    }
  }

  async ejectUserFromRoom(roomId: string, userId: string) {
    const channel = `room:${roomId}`;
    const sockets = await this.server.in(channel).fetchSockets();
    const targetUserId = String(userId || '').trim().toLowerCase();
    for (const socket of sockets) {
      // Socket metadata can be serialized/re-hydrated with a different primitive
      // representation; normalize both sides so a valid kick/ban never leaves
      // a stale socket subscribed to the room because of a strict-type mismatch.
      const socketUserId = String(socket.data?.userId || '').trim().toLowerCase();
      if (!targetUserId || socketUserId !== targetUserId) continue;
      if (socket.data.roomProfiles) delete socket.data.roomProfiles[roomId];
      await socket.leave(channel);
      if (Object.keys(socket.data.roomProfiles || {}).length === 0) {
        await socket.leave('rooms:all');
      }
    }
    await this.emitRoomMembers(roomId);
  }

  emitToConversation(conversationId: string, event: string, payload: unknown) {
    this.server.to(`conv:${conversationId}`).emit(event, payload);
  }

  /** True when the user has an open socket joined to this DM (chat:join). */
  async isUserInConversation(userId: string, conversationId: string): Promise<boolean> {
    if (!userId || !conversationId || !this.server) return false;
    try {
      const sockets = await this.server.in(`user:${userId}`).fetchSockets();
      const room = `conv:${conversationId}`;
      return sockets.some((s) => s.rooms.has(room));
    } catch {
      return false;
    }
  }
}
