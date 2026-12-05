import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Optional,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, MoreThan, Repository } from 'typeorm';
import { tryAcquireJehoSchemaLock, releaseJehoSchemaLock } from '../../database/schema-migration-lock';
import * as bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';
import { ConfigService } from '@nestjs/config';
import { existsSync } from 'fs';
import { basename, join } from 'path';
import { Room, RoomAccessMode, RoomKind, RoomStatus, RoomType } from '../../database/entities/room.entity';
import { RoomSeat, SeatStatus } from '../../database/entities/room-seat.entity';
import {
  RoomSeatSignal,
  RoomSeatSignalKind,
} from '../../database/entities/room-seat-signal.entity';
import { RoomBan } from '../../database/entities/room-ban.entity';
import { RoomModerator, ModeratorRole } from '../../database/entities/room-moderator.entity';
import { RoomAccess, RoomAccessGrant } from '../../database/entities/room-access.entity';
import { RoomHostFollow } from '../../database/entities/room-host-follow.entity';
import { Follow } from '../../database/entities/follow.entity';
import { UserVip } from '../../database/entities/user-vip.entity';
import { User, UserStatus } from '../../database/entities/user.entity';
import { AppSetting } from '../../database/entities/app-setting.entity';
import { Wallet } from '../../database/entities/wallet.entity';
import {
  WalletTransaction,
  TransactionType,
  CurrencyType,
} from '../../database/entities/wallet-transaction.entity';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import {
  CreateRoomDto,
  JoinRoomDto,
  TakeSeatDto,
  KickBanDto,
  SetCohostDto,
  RoomMusicDto,
  ModeratorPermissionsDto,
  RoomUserReportDto,
} from './dto/rooms.dto';
import { Cosmetic } from '../../database/entities/cosmetic.entity';
import { ZegoTokenService } from '../zego/zego-token.service';
import { LiveKitTokenService } from '../livekit/livekit-token.service';
import { LiveKitSettingsService } from '../livekit/livekit-settings.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { TasksService } from '../tasks/tasks.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../../database/entities/notification.entity';
import { MediaCleanupService } from '../uploads/media-cleanup.service';
import { Agency, AgencyStatus } from '../../database/entities/agency.entity';
import {
  AgencyMember,
  AgencyMemberStatus,
  AgencyRole,
} from '../../database/entities/agency-member.entity';
import {
  Report,
  ReportStatus,
  ReportTargetType,
} from '../../database/entities/report.entity';
import { RoomMusicTrack } from '../../database/entities/room-music-track.entity';
import { effectiveVipLevel } from '../../common/vip-progress';
import { fixedVipFrameUrl, fixedVipHeadUrl, isStaticVipTouUrl } from '../../common/vip-visual';
import { ContentModerationService } from '../moderation/content-moderation.service';
import {
  normalizeStaffRole,
  staffRank,
  type PlatformStaffRole,
} from '../../common/staff-role';

const DEFAULT_ROOM_SEAT_COUNT = 11; // host stage + numbered seats 1..10

function moderationNoticeReason(reason: string | null | undefined, fallback: string): string {
  const value = String(reason || '').trim();
  if (value === 'moderator_kick') return 'تم إخراجك من الغرفة بواسطة المشرف';
  if (value === 'moderator_timed_room_ban') return 'تم حظرك مؤقتاً من هذه الغرفة';
  if (value === 'moderator_permanent_room_ban' || value === 'permanent_room_ban') {
    return 'تم حظرك من هذه الغرفة حتى يرفع المشرف الحظر';
  }
  return value || fallback;
}


/**
 * Room seat presets are expressed in the UI as guest mics: 10/15/20/30.
 * The persisted room count includes the fixed host seat at index 0, so the
 * authoritative totals are 11/16/21/31. Accept legacy persisted/API values
 * 10/15/20/30 by upgrading them once to the corresponding guest-mic total.
 */
function normalizeRoomSeatCount(value: unknown): number {
  const n = Math.floor(Number(value) || DEFAULT_ROOM_SEAT_COUNT);
  if (n === 10) return 11;
  if (n === 15) return 16;
  if (n === 20) return 21;
  if (n === 30) return 31;
  return Math.min(31, Math.max(2, n));
}

/** Visual guild banner tier 1–6 from lifetime agency diamonds (matches users/agencies). */
function agencyVisualBannerTier(totalDiamonds: number): number {
  const d = Math.max(0, Number(totalDiamonds) || 0);
  if (d >= 5_000_000) return 6;
  if (d >= 1_000_000) return 5;
  if (d >= 200_000) return 4;
  if (d >= 50_000) return 3;
  if (d >= 10_000) return 2;
  return 1;
}
@Injectable()
export class RoomsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(RoomsService.name);
  private chatAutoClearTimer: ReturnType<typeof setInterval> | null = null;
  private mysteriousPolicyCache: { row: AppSetting | null; failed: boolean; expiresAt: number } | null = null;
  private mysteriousPolicyLookup?: Promise<{ row: AppSetting | null; failed: boolean; expiresAt: number }>;
  // Serialize each room's full seat mutation + realtime broadcast lifecycle.
  // PostgreSQL advisory locks protect writes; this in-process queue also keeps
  // post-commit socket events/maps in the same order on the single Ghaymah instance.
  private readonly roomSeatMutationQueues = new Map<string, Promise<void>>();

  private async withRoomSeatMutationLock<T>(roomId: string, operation: () => Promise<T>): Promise<T> {
    const key = String(roomId);
    // Keep the queue lazily initialized as well: lightweight unit-test instances
    // created from the prototype do not execute class field initializers.
    const queues = this.roomSeatMutationQueues ||
      ((this as any).roomSeatMutationQueues = new Map<string, Promise<void>>());
    const previous = queues.get(key) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    queues.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    }
  }

  /** Default list/cover art when a room has no custom cover (backgrounds pack on disk). */
  private readonly roomCoverCards = [
    'backgrounds/bg_aurora_night',
    'backgrounds/bg_ocean_deep',
    'backgrounds/bg_mint_dream',
    'backgrounds/bg_sunset_lounge',
    'backgrounds/bg_violet_stage',
    'backgrounds/bg_golden_party',
    'backgrounds/bg_neon_city',
  ];

  constructor(
    @InjectRepository(Room) private readonly roomsRepo: Repository<Room>,
    @InjectRepository(RoomSeat) private readonly seatsRepo: Repository<RoomSeat>,
    @InjectRepository(RoomSeatSignal)
    private readonly seatSignalsRepo: Repository<RoomSeatSignal>,
    @InjectRepository(RoomBan) private readonly bansRepo: Repository<RoomBan>,
    @InjectRepository(RoomModerator) private readonly modsRepo: Repository<RoomModerator>,
    @InjectRepository(UserVip) private readonly userVipsRepo: Repository<UserVip>,
    @InjectRepository(User) private readonly usersRepo: Repository<User>,
    @InjectRepository(RoomAccess) private readonly accessRepo: Repository<RoomAccess>,
    @InjectRepository(Wallet) private readonly walletsRepo: Repository<Wallet>,
    @InjectRepository(WalletTransaction) private readonly txRepo: Repository<WalletTransaction>,
    @InjectRepository(Cosmetic) private readonly cosmeticsRepo: Repository<Cosmetic>,
    @InjectRepository(Follow) private readonly followsRepo: Repository<Follow>,
    @InjectRepository(RoomHostFollow) private readonly roomFollowsRepo: Repository<RoomHostFollow>,
    @InjectRepository(AppSetting) private readonly settingsRepo: Repository<AppSetting>,
    @InjectRepository(Agency) private readonly agenciesRepo: Repository<Agency>,
    @InjectRepository(AgencyMember)
    private readonly agencyMembersRepo: Repository<AgencyMember>,
    @InjectRepository(Report) private readonly reportsRepo: Repository<Report>,
    @InjectRepository(RoomMusicTrack)
    private readonly musicTracksRepo: Repository<RoomMusicTrack>,
    private readonly dataSource: DataSource,
    private readonly zegoTokenService: ZegoTokenService,
    private readonly liveKitTokenService: LiveKitTokenService,
    private readonly liveKitSettings: LiveKitSettingsService,
    private readonly realtimeGateway: RealtimeGateway,
    private readonly tasksService: TasksService,
    private readonly mediaCleanup: MediaCleanupService,
    private readonly configService: ConfigService,
    private readonly moderation: ContentModerationService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private async recordAgencyModerationAction(
    roomId: string,
    actorId: string,
    targetUserId: string,
    action: 'mute' | 'remove_mic' | 'kick' | 'ban',
    reason?: string | null,
    metadata: Record<string, unknown> = {},
  ) {
    try {
      await this.dataSource.query(
        `INSERT INTO agency_moderation_audit
          ("agencyId", "roomId", "actorId", "targetUserId", action, reason, metadata)
         SELECT r."agencyId", r.id, $2, $3, $4, $5, $6::jsonb
         FROM rooms r
         WHERE r.id = $1 AND r."agencyId" IS NOT NULL`,
        [roomId, actorId, targetUserId, action, reason || null, JSON.stringify(metadata || {})],
      );
    } catch (err) {
      this.log.warn(`record agency moderation action: ${(err as Error).message}`);
    }
  }

  onModuleInit(): void {
    // Never run room/user DDL on the request pool during Nest startup.
    // The entire additive migration uses one pinned connection and the global
    // JEHO schema lock shared with CP, agency, VIP and app bootstraps.
    void this.initializeRoomSchema();
    this.roomSchemaBootstrapTimer = setInterval(() => {
      void this.initializeRoomSchema();
    }, 30_000);
    this.roomSchemaBootstrapTimer.unref?.();

    // Personal live rooms remain open until the host or authorized staff explicitly ends them.
    // Auto-clear public chat for rooms with chatAutoClearMinutes > 0.
    this.chatAutoClearTimer = setInterval(() => {
      void this.sweepAutoChatClear().catch((err) =>
        this.log.warn(`chat auto-clear: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, 20_000);
    this.chatAutoClearTimer.unref?.();
  }

  private roomSchemaBootstrapTimer: ReturnType<typeof setInterval> | null = null;
  private roomSchemaBootstrapRunning = false;
  private roomSchemaBootstrapReady = false;

  private async initializeRoomSchema(): Promise<void> {
    if (this.roomSchemaBootstrapRunning || this.roomSchemaBootstrapReady) return;
    this.roomSchemaBootstrapRunning = true;
    const runner = this.dataSource.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      await runner.query("SET lock_timeout = '250ms'");
      await runner.query("SET statement_timeout = '20s'");
      locked = await tryAcquireJehoSchemaLock(runner);
      if (!locked) {
        this.log.warn('Room schema bootstrap deferred: another JEHO migration owns the shared lock.');
        return;
      }
          try {
            await runner.query(`
              CREATE TABLE IF NOT EXISTS agency_moderation_audit (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                "agencyId" uuid NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
                "roomId" uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
                "actorId" uuid REFERENCES users(id) ON DELETE SET NULL,
                "targetUserId" uuid REFERENCES users(id) ON DELETE SET NULL,
                action varchar(24) NOT NULL,
                reason text,
                metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
                "createdAt" timestamptz NOT NULL DEFAULT NOW()
              )
            `);
            await runner.query(`
              CREATE INDEX IF NOT EXISTS "IDX_agency_moderation_audit_agency_created"
              ON agency_moderation_audit ("agencyId", "createdAt" DESC)
            `);
          } catch (err) {
            this.log.warn(`ensure agency moderation audit deferred; retry will run: ${(err as Error).message}`);
            throw err;
          }
          try {
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "publicId" VARCHAR(6)`,
            );
            await runner.query(
              `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_rooms_publicId" ON rooms ("publicId") WHERE "publicId" IS NOT NULL`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "liveSessionStartedAt" TIMESTAMPTZ`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "emptySince" TIMESTAMPTZ`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "chatZoneEnabled" boolean NOT NULL DEFAULT true`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "charmEnabled" boolean NOT NULL DEFAULT true`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "bannerEnabled" boolean NOT NULL DEFAULT true`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "micInteractEnabled" boolean NOT NULL DEFAULT true`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "micRequestEnabled" boolean NOT NULL DEFAULT false`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "entryEffectsEnabled" boolean NOT NULL DEFAULT true`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "lowGiftEffectsEnabled" boolean NOT NULL DEFAULT true`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "chatClearedAt" TIMESTAMPTZ`,
            );
            await runner.query(
              `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS "chatAutoClearMinutes" integer NOT NULL DEFAULT 0`,
            );
            await runner.query(
              `ALTER TABLE users ADD COLUMN IF NOT EXISTS "staffRole" varchar(16) DEFAULT NULL`,
            );
            // Platform-owned support rooms have no user owner; preserve all existing room rows.
            await runner.query(`ALTER TABLE rooms ALTER COLUMN "hostId" DROP NOT NULL`);
            await runner.query(`ALTER TABLE room_moderators ALTER COLUMN "appointedById" DROP NOT NULL`);
          } catch (err) {
            this.log.warn(
              `rooms column ensure deferred; retry will run: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            throw err;
          }
          // Personal rooms are durable room identities, not temporary live-session records.
          // Repair older active personal rooms once at boot so a stale idle marker or a legacy
          // non-persistent flag can never make them disappear after the host disconnects.
          try {
            await runner.query(`
              UPDATE rooms
                 SET "isPersistent" = TRUE,
                     "emptySince" = NULL,
                     "activeHostId" = COALESCE("activeHostId", "hostId")
               WHERE "agencyId" IS NULL
                 AND "roomKind" = $1
                 AND status <> $2
                 AND "hostId" IS NOT NULL
               AND (
                 "isPersistent" IS DISTINCT FROM TRUE
                 OR "emptySince" IS NOT NULL
                 OR "activeHostId" IS NULL
               )
            `, [RoomKind.STANDARD, RoomStatus.CLOSED]);
          } catch (err) {
            this.log.warn(`ensure persistent personal rooms deferred; retry will run: ${err instanceof Error ? err.message : String(err)}`);
            throw err;
          }
      this.roomSchemaBootstrapReady = true;
      this.log.log('Room schema bootstrap completed under the shared JEHO migration lock.');
    } catch (err) {
      this.log.warn(`Room schema bootstrap deferred; retry will run: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (locked) {
        await releaseJehoSchemaLock(runner).catch(() => undefined);
      }
      await runner.query('RESET lock_timeout').catch(() => undefined);
      await runner.query('RESET statement_timeout').catch(() => undefined);
      await runner.release().catch(() => undefined);
      this.roomSchemaBootstrapRunning = false;
    }
  }

  onModuleDestroy() {
    if (this.roomSchemaBootstrapTimer) clearInterval(this.roomSchemaBootstrapTimer);
    this.roomSchemaBootstrapTimer = null;
    if (this.chatAutoClearTimer) {
      clearInterval(this.chatAutoClearTimer);
      this.chatAutoClearTimer = null;
    }
  }

  private isPersonalLiveRoom(room: Pick<Room, 'roomKind' | 'agencyId' | 'activeHostId' | 'status'>) {
    if (room.agencyId || room.roomKind === RoomKind.AGENCY) return false;
    if (room.roomKind === RoomKind.SUPPORT) return false;
    if (!room.activeHostId) return false;
    if (room.status === RoomStatus.CLOSED) return false;
    return true;
  }

  /** Anyone still "in" the room? Host muted on stage counts; away with empty room does not. */
  private async countLivePresence(roomId: string): Promise<number> {
    const [seated, sessions, room] = await Promise.all([
      this.seatsRepo
        .createQueryBuilder('s')
        .where('s.roomId = :roomId', { roomId })
        .andWhere('s.userId IS NOT NULL')
        .getCount(),
      this.accessRepo
        .createQueryBuilder('a')
        .where('a.roomId = :roomId', { roomId })
        .andWhere('a.grantType = :gt', { gt: RoomAccessGrant.SESSION })
        .andWhere('(a.expiresAt IS NULL OR a.expiresAt > NOW())')
        .getCount(),
      this.roomsRepo.findOne({
        where: { id: roomId },
        select: ['id', 'viewerCount'],
      }),
    ]);
    const viewers = Math.max(0, Number(room?.viewerCount || 0));
    return seated + sessions + viewers;
  }

  /**
   * Track emptySince for personal live rooms.
   * Presence = mic seats OR session joins OR realtime viewers.
   * Owner alone + muted mic still has seat/viewer → never auto-closed.
   */
  async syncPersonalRoomEmptyState(roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room || !this.isPersonalLiveRoom(room) || room.isPersistent) return;
    const presence = await this.countLivePresence(roomId);
    if (presence > 0) {
      if (room.emptySince) {
        room.emptySince = null;
        await this.saveRoomPreservingSeatCount(room);
      }
      return;
    }
    if (!room.emptySince) {
      room.emptySince = new Date();
      await this.saveRoomPreservingSeatCount(room);
    }
  }

  private async boolSetting(key: string, fallback: boolean): Promise<boolean> {
    const row = await this.settingsRepo.findOne({ where: { key } });
    if (!row?.value) return fallback;
    const s = String(row.value).trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  }

  /** When true, guests may take a mic seat without raise-hand / host approval. */
  private async micWithoutHostApproval(): Promise<boolean> {
    return this.boolSetting('rooms.mic_without_host_approval', true);
  }

  /**
   * Persist ordinary room settings without ever writing a stale seatCount snapshot.
   * Seat capacity is a separately serialized room-seat-map mutation; TypeORM save()
   * on an older Room entity can otherwise restore the previous capacity after a
   * concurrent resize. Undefined columns are intentionally omitted by TypeORM.
   */
  private async saveRoomPreservingSeatCount(room: Room): Promise<Room> {
    const seatCount = room.seatCount;
    (room as any).seatCount = undefined;
    try {
      return await this.roomsRepo.save(room);
    } finally {
      room.seatCount = seatCount;
    }
  }

  private notifyRoomUpdated(roomId: string) {
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:updated',
      payload: { roomId },
      at: new Date().toISOString(),
    });
  }

  private emitRoomEvent(
    roomId: string,
    event: string,
    payload: Record<string, unknown> = {},
  ) {
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event,
      payload: { roomId, ...payload },
      at: new Date().toISOString(),
    });
  }

  /** Broadcast a complete, freshly-read seat map after every seat mutation.
   * Clients must not infer the final roster from a partial seat-index event. */
  private async emitRoomSeatMap(roomId: string) {
    const room = await this.getRoom(roomId);
    this.emitRoomEvent(roomId, 'room:seat_map', {
      seatCount: room.seatCount,
      seats: room.seats || [],
    });
    return room;
  }

  /** Notify a single user (even if not fully joined channel yet) + room fans. */
  private emitRoomEventToUser(
    roomId: string,
    userId: string,
    event: string,
    payload: Record<string, unknown> = {},
  ) {
    const body = {
      roomId,
      event,
      payload: { roomId, ...payload },
      at: new Date().toISOString(),
    };
    this.realtimeGateway.emitToRoom(roomId, 'room:event', body);
    this.realtimeGateway.emitToUser(userId, 'room:event', body);
  }

  private async notifyStaffUpdated(roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) {
      this.notifyRoomUpdated(roomId);
      return;
    }
    const mods = await this.modsRepo.find({ where: { roomId } });
    this.emitRoomEvent(roomId, 'room:staff_updated', {
      cohostId: room.cohostId || null,
      hostId: room.hostId,
      activeHostId: room.activeHostId || null,
      moderatorIds: mods.map((m) => m.userId),
    });
    this.notifyRoomUpdated(roomId);
  }

  private notifyRoomClosed(roomId: string) {
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:closed',
      payload: { roomId, reason: 'host_closed' },
      at: new Date().toISOString(),
    });
  }

  async musicLibrary() {
    const items = await this.musicTracksRepo.find({
      where: { isActive: true },
      relations: { uploadedBy: true },
      order: { updatedAt: 'DESC' },
      take: 100,
    });
    return {
      items: items.map((track) => ({
        id: track.id,
        url: track.url,
        title: track.title,
        artist: track.artist,
        uploadedBy: track.uploadedBy?.displayName || track.uploadedBy?.username || null,
        updatedAt: track.updatedAt,
      })),
    };
  }

  async removeMusicTrack(trackId: string, actorId: string) {
    const [track, actor] = await Promise.all([
      this.musicTracksRepo.findOne({ where: { id: trackId } }),
      this.usersRepo.findOne({ where: { id: actorId } }),
    ]);
    if (!track) throw new NotFoundException('Music track not found');
    if (track.uploadedById !== actorId && !actor?.isAdmin) {
      throw new ForbiddenException('Only the uploader can remove this track');
    }
    track.isActive = false;
    await this.musicTracksRepo.save(track);
    return { removed: true, id: track.id };
  }

  async supporters(roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const selectTop = async (whereSql: string, params: unknown[]) => {
      const rows = await this.dataSource.query(
        `SELECT g."senderId" AS "userId",
                COALESCE(u."displayName", u.username, 'مستخدم') AS "displayName",
                u."avatarUrl" AS "avatarUrl",
                CASE WHEN EXISTS (
                  SELECT 1
                    FROM user_cosmetics owned
                    JOIN cosmetics cosmetic ON cosmetic.id = owned."cosmeticId"
                   WHERE owned."userId" = g."senderId"
                     AND owned.equipped = true
                     AND (owned."expiresAt" IS NULL OR owned."expiresAt" > NOW())
                     AND cosmetic."isActive" = true
                     AND (
                       cosmetic."previewUrl" = p."hostBadgeUrl"
                       OR cosmetic."animationUrl" = p."hostBadgeUrl"
                     )
                ) THEN p."hostBadgeUrl" ELSE NULL END AS "hostBadgeUrl",
                SUM(g."totalCoins")::bigint AS score
           FROM gift_sends g
           JOIN users u ON u.id = g."senderId"
      LEFT JOIN user_profiles p ON p."userId" = u.id
          WHERE ${whereSql}
       GROUP BY g."senderId", u."displayName", u.username, u."avatarUrl", p."hostBadgeUrl"
       ORDER BY score DESC
          LIMIT 30`,
        params,
      );
      const hiddenIds = await this.mysteriousModeUserIds(
        rows.map((row: Record<string, unknown>) => String(row.userId || '')),
      );
      return rows
        .filter((row: Record<string, unknown>) => !hiddenIds.has(String(row.userId || '')))
        .slice(0, 3)
        .map((row: Record<string, unknown>, index: number) => ({
          rank: index + 1,
          userId: row.userId,
          displayName: row.displayName,
          avatarUrl: row.avatarUrl,
          hostBadgeUrl: row.hostBadgeUrl,
          score: Number(row.score || 0),
        }));
    };
    // Room header tops are session-scoped: cleared when live ends.
    const roomTop =
      room.liveSessionStartedAt != null
        ? await selectTop(`g."roomId" = $1 AND g."createdAt" >= $2`, [
            roomId,
            room.liveSessionStartedAt,
          ])
        : [];
    const agencyTop = room.agencyId
      ? await selectTop(
          `g."roomId" IN (SELECT id FROM rooms WHERE "agencyId" = $1)`,
          [room.agencyId],
        )
      : [];
    return {
      roomId,
      agencyId: room.agencyId,
      room: roomTop,
      agency: agencyTop,
      dayGold: await this.roomDayGold(roomId),
    };
  }

  /**
   * Mikoo contribute board inside a room.
   * type = wealth|charm (or legacy day|week|month|wealth|charm)
   * period = day|week|month (used with wealth/charm)
   */
  async contribute(
    roomId: string,
    type = 'wealth',
    limit = 50,
    period?: string,
  ) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const n = Math.min(100, Math.max(1, Number(limit) || 50));
    const raw = String(type || 'wealth').toLowerCase();
    const periodRaw = String(period || '').toLowerCase();

    let category: 'wealth' | 'charm' = 'wealth';
    let periodKind: 'day' | 'week' | 'month' = 'day';

    if (raw === 'charm' || raw === 'wealth') {
      category = raw;
      periodKind =
        periodRaw === 'week' || periodRaw === 'month' || periodRaw === 'day'
          ? (periodRaw as 'day' | 'week' | 'month')
          : 'day';
    } else if (raw === 'day' || raw === 'week' || raw === 'month') {
      category = 'wealth';
      periodKind = raw;
    } else if (raw.includes('_')) {
      const [c, p] = raw.split('_');
      category = c === 'charm' ? 'charm' : 'wealth';
      periodKind =
        p === 'week' || p === 'month' || p === 'day'
          ? (p as 'day' | 'week' | 'month')
          : 'day';
    }

    const userCol = category === 'charm' ? 'g."receiverId"' : 'g."senderId"';
    const params: unknown[] = [roomId];
    let timeSql = '';
    if (periodKind === 'day') {
      timeSql = ` AND g."createdAt" >= date_trunc('day', NOW())`;
    } else if (periodKind === 'week') {
      timeSql = ` AND g."createdAt" >= NOW() - INTERVAL '7 days'`;
    } else if (periodKind === 'month') {
      timeSql = ` AND g."createdAt" >= NOW() - INTERVAL '30 days'`;
    }
    params.push(Math.min(500, n * 5));
    const rows = await this.dataSource.query(
      `SELECT ${userCol} AS "userId",
              COALESCE(u."displayName", u.username, 'مستخدم') AS "displayName",
              u."avatarUrl" AS "avatarUrl",
              SUM(g."totalCoins")::bigint AS score
         FROM gift_sends g
         JOIN users u ON u.id = ${userCol}
        WHERE g."roomId" = $1${timeSql}
     GROUP BY ${userCol}, u."displayName", u.username, u."avatarUrl"
     ORDER BY score DESC
        LIMIT $${params.length}`,
      params,
    );
    const hiddenIds = await this.mysteriousModeUserIds(
      rows.map((row: Record<string, unknown>) => String(row.userId || '')),
    );
    const items = rows
      .filter((row: Record<string, unknown>) => !hiddenIds.has(String(row.userId || '')))
      .slice(0, n)
      .map((row: Record<string, unknown>, index: number) => ({
        rank: index + 1,
        userId: row.userId,
        displayName: row.displayName,
        avatarUrl: row.avatarUrl,
        score: Number(row.score || 0),
      }));
    const dayGold = await this.roomDayGold(roomId);
    return {
      roomId,
      type: category,
      period: periodKind,
      dayGold,
      items,
    };
  }

  /** Mikoo RoomAdditional.dayGold — gift coins in this room since local midnight. */
  async roomDayGold(roomId: string): Promise<number> {
    const rows = await this.dataSource.query(
      `SELECT COALESCE(SUM(g."totalCoins"), 0)::bigint AS gold
         FROM gift_sends g
        WHERE g."roomId" = $1
          AND g."createdAt" >= date_trunc('day', NOW())`,
      [roomId],
    );
    return Number(rows?.[0]?.gold || 0);
  }

  async reportUser(roomId: string, reporterId: string, dto: RoomUserReportDto) {
    if (reporterId === dto.targetUserId) {
      throw new ForbiddenException('Cannot report yourself');
    }
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const [reporterAccess, reporterSeat, target, targetAccess, targetSeat] =
      await Promise.all([
      this.accessRepo.findOne({ where: { roomId, userId: reporterId } }),
      this.seatsRepo.findOne({ where: { roomId, userId: reporterId } }),
      this.usersRepo.findOne({ where: { id: dto.targetUserId } }),
      this.accessRepo.findOne({ where: { roomId, userId: dto.targetUserId } }),
      this.seatsRepo.findOne({ where: { roomId, userId: dto.targetUserId } }),
    ]);
    if (
      room.hostId !== reporterId &&
      !this.hasActiveAccess(reporterAccess) &&
      !reporterSeat
    ) {
      throw new ForbiddenException('Join the room before reporting a room user');
    }
    if (!target) throw new NotFoundException('Reported user not found');
    if (
      room.hostId !== dto.targetUserId &&
      !this.hasActiveAccess(targetAccess) &&
      !targetSeat
    ) {
      throw new BadRequestException('Reported user is not in this room');
    }
    const existing = await this.reportsRepo.findOne({
      where: {
        reporterId,
        targetType: ReportTargetType.USER,
        targetId: dto.targetUserId,
        roomId,
      },
      order: { createdAt: 'DESC' },
    });
    if (existing && existing.status === ReportStatus.PENDING) {
      return { submitted: true, reportId: existing.id, duplicate: true };
    }
    const report = await this.reportsRepo.save(
      this.reportsRepo.create({
        reporterId,
        targetType: ReportTargetType.USER,
        targetId: dto.targetUserId,
        roomId,
        reason: dto.reason,
        description: [`roomId=${roomId}`, dto.description?.trim()]
          .filter(Boolean)
          .join('\n'),
        evidenceUrls: null,
      }),
    );
    return { submitted: true, reportId: report.id };
  }

  private defaultRoomCover(room: {
    id?: string;
    hostId?: string;
    roomKind?: RoomKind;
    agencyId?: string | null;
  }) {
    if (room.roomKind === RoomKind.AGENCY || room.agencyId) {
      return '/assets/backgrounds/bg_royal_indigo.png?v=20260730c';
    }
    const key = String(room.id || room.hostId || 'room');
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
      hash = (hash * 31 + key.charCodeAt(i)) | 0;
    }
    const card = this.roomCoverCards[Math.abs(hash) % this.roomCoverCards.length];
    return `/assets/${card}.png?v=20260730c`;
  }

  private async allocateRoomPublicId(): Promise<string> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const candidate = String(100000 + Math.floor(Math.random() * 900000));
      const exists = await this.roomsRepo.exist({ where: { publicId: candidate } });
      if (!exists) return candidate;
    }
    throw new ConflictException('تعذر إنشاء آيدي روم فريد، حاول مرة أخرى');
  }

  async create(hostId: string, dto: CreateRoomDto) {
    const host = await this.usersRepo.findOne({
      where: { id: hostId },
      relations: ['profile'],
    });
    if (!host) throw new NotFoundException('Host not found');
    const displayName = (host.displayName || host.username || '').trim();
    if (!displayName) {
      throw new BadRequestException('Profile name is required before opening a room');
    }

    const membership = await this.agencyMembersRepo.findOne({
      where: {
        userId: hostId,
        status: AgencyMemberStatus.ACTIVE,
        isActive: true,
      },
      relations: ['agency'],
      order: { joinedAt: 'DESC' },
    });
    const isAgencyHost =
      !!membership &&
      membership.agency?.status === AgencyStatus.ACTIVE &&
      [AgencyRole.OWNER, AgencyRole.MANAGER].includes(membership.role);

    // Agency hosts keep a separate personal room when the client asks for it
    // ("My room") — agency live uses POST /agencies/:id/room/open instead.
    if (!isAgencyHost || dto.preferPersonal === true) {
      return this.createPersonalRoom(hostId, host, displayName, dto);
    }

    // Agency room title is ALWAYS the agency name — never the host's personal display name.
    const agencyName = String(membership!.agency.name || '').trim() || 'وكالة';
    const title = agencyName;
    const coverUrl = (
      dto.coverUrl ||
      membership!.agency?.logoUrl ||
      this.defaultRoomCover({
        hostId,
        roomKind: RoomKind.AGENCY,
        agencyId: membership!.agencyId,
      })
    ).trim();

    const existing = await this.roomsRepo.findOne({
      where: { agencyId: membership!.agencyId, hostId },
    });
    if (existing) {
      const hostCard =
        (host.profile as { roomCardUrl?: string | null } | undefined)?.roomCardUrl || null;
      await this.roomsRepo.update({ id: existing.id }, {
        // Patch only room presentation/lifecycle fields. Saving the stale entity
        // here could overwrite a seat-count change committed by another request.
        title: agencyName,
        coverUrl: existing.coverUrl || coverUrl,
        backgroundUrl:
          dto.backgroundUrl !== undefined
            ? dto.backgroundUrl || null
            : existing.backgroundUrl,
        roomCardUrl: existing.roomCardUrl || hostCard || null,
        roomCardEquippedById:
          existing.roomCardUrl || hostCard
            ? existing.roomCardEquippedById || hostId
            : null,
        status: RoomStatus.OPEN,
        activeHostId: hostId,
        liveSessionStartedAt: existing.liveSessionStartedAt || new Date(),
        roomKind: RoomKind.AGENCY,
        isPersistent: true,
        isPublic: true,
        accessMode: RoomAccessMode.FREE,
        entryFeeCoins: 0,
        hasPassword: false,
        passwordHash: null,
      });
      await this.occupyHostSeat(existing.id, hostId);
      return this.buildHostJoinPayload(hostId, existing.id);
    }

    const seatCount = normalizeRoomSeatCount(dto.seatCount);
    const hostCard =
      (host.profile as { roomCardUrl?: string | null } | undefined)?.roomCardUrl || null;
    const room = this.roomsRepo.create({
      publicId: await this.allocateRoomPublicId(),
      title,
      description: dto.description || null,
      coverUrl,
      backgroundUrl: dto.backgroundUrl || null,
      roomCardUrl: hostCard,
      roomCardEquippedById: hostCard ? hostId : null,
      type: dto.type || RoomType.VOICE,
      hostId,
      agencyId: membership!.agencyId,
      activeHostId: hostId,
      status: RoomStatus.OPEN,
      roomKind: RoomKind.AGENCY,
      isPersistent: true,
      seatCount,
      topic: dto.topic || null,
      isPublic: true,
      accessMode: RoomAccessMode.FREE,
      entryFeeCoins: 0,
      liveSessionStartedAt: new Date(),
      zegoRoomId: `room_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      hasPassword: false,
      passwordHash: null,
    });
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.save(room);
        const seats: RoomSeat[] = [];
        for (let i = 0; i < seatCount; i++) {
          seats.push(
            manager.create(RoomSeat, {
              roomId: room.id,
              seatIndex: i,
              isHostSeat: i === 0,
              status: i === 0 ? SeatStatus.OCCUPIED : SeatStatus.EMPTY,
              userId: i === 0 ? hostId : null,
            }),
          );
        }
        await manager.save(seats);
        room.viewerCount = 0;
        await manager.save(room);
      });
    } catch (error) {
      const raced = await this.roomsRepo.findOne({
        where: { agencyId: membership!.agencyId, hostId },
      });
      if (raced) return this.create(hostId, dto);
      throw error;
    }
    void this.notifyRoomOpened(hostId, room.id, title, displayName);
    void this.tasksService
      .recordProgress(hostId, 'host_room', 1, { agencyId: membership!.agencyId })
      .catch(() => undefined);
    return this.buildHostJoinPayload(hostId, room.id);
  }

  /** Personal voice room — no agency membership required. */
  private async createPersonalRoom(
    hostId: string,
    host: User,
    displayName: string,
    dto: CreateRoomDto,
  ) {
    const title = dto.title?.trim() || `${displayName}`;
    this.moderation.assertNoAgencyImpersonation(title, 'اسم الروم');
    if (dto.description !== undefined) {
      this.moderation.assertNoAgencyImpersonation(dto.description, 'وصف الروم');
    }
    const coverUrl = (
      dto.coverUrl ||
      this.defaultRoomCover({
        hostId,
        roomKind: RoomKind.STANDARD,
      })
    ).trim();

    const existing = await this.roomsRepo.findOne({
      where: { hostId, agencyId: IsNull(), roomKind: RoomKind.STANDARD },
      order: { createdAt: 'DESC' },
    });
    if (existing) {
      const hostCard =
        (host.profile as { roomCardUrl?: string | null } | undefined)?.roomCardUrl || null;
      await this.roomsRepo.update({ id: existing.id }, {
        // Keep permanent room name/cover once set — don't overwrite with host profile each open.
        // Use a partial update so a stale Room entity cannot restore an older seatCount.
        title: (existing.title && String(existing.title).trim()) || title,
        coverUrl: existing.coverUrl || coverUrl,
        backgroundUrl:
          dto.backgroundUrl !== undefined
            ? dto.backgroundUrl || null
            : existing.backgroundUrl,
        roomCardUrl: existing.roomCardUrl || hostCard || null,
        roomCardEquippedById:
          existing.roomCardUrl || hostCard
            ? existing.roomCardEquippedById || hostId
            : null,
        status: RoomStatus.OPEN,
        activeHostId: hostId,
        liveSessionStartedAt: existing.liveSessionStartedAt || new Date(),
        emptySince: null,
        isPersistent: true,
        isPublic: true,
        accessMode: RoomAccessMode.FREE,
        entryFeeCoins: 0,
        hasPassword: false,
        passwordHash: null,
      });
      await this.occupyHostSeat(existing.id, hostId);
      return this.buildHostJoinPayload(hostId, existing.id);
    }

    const seatCount = dto.seatCount || DEFAULT_ROOM_SEAT_COUNT;
    const hostCard =
      (host.profile as { roomCardUrl?: string | null } | undefined)?.roomCardUrl || null;
    const room = this.roomsRepo.create({
      publicId: await this.allocateRoomPublicId(),
      title,
      description: dto.description || null,
      coverUrl,
      backgroundUrl: dto.backgroundUrl || null,
      roomCardUrl: hostCard,
      roomCardEquippedById: hostCard ? hostId : null,
      type: dto.type || RoomType.VOICE,
      hostId,
      agencyId: null,
      activeHostId: hostId,
      status: RoomStatus.OPEN,
      roomKind: RoomKind.STANDARD,
      isPersistent: true,
      seatCount,
      topic: dto.topic || null,
      isPublic: true,
      accessMode: RoomAccessMode.FREE,
      entryFeeCoins: 0,
      liveSessionStartedAt: new Date(),
      zegoRoomId: `room_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      hasPassword: false,
      passwordHash: null,
    });
    await this.dataSource.transaction(async (manager) => {
      await manager.save(room);
      const seats: RoomSeat[] = [];
      for (let i = 0; i < seatCount; i++) {
        seats.push(
          manager.create(RoomSeat, {
            roomId: room.id,
            seatIndex: i,
            isHostSeat: i === 0,
            status: i === 0 ? SeatStatus.OCCUPIED : SeatStatus.EMPTY,
            userId: i === 0 ? hostId : null,
          }),
        );
      }
      await manager.save(seats);
      room.viewerCount = 0;
      await manager.save(room);
    });
    void this.notifyRoomOpened(hostId, room.id, title, displayName);
    void this.tasksService.recordProgress(hostId, 'host_room', 1).catch(() => undefined);
    return this.buildHostJoinPayload(hostId, room.id);
  }

  private async buildHostJoinPayload(hostId: string, roomId: string) {
    const full = await this.getRoom(roomId);
    return this.buildRtcJoinPayload(hostId, full, true);
  }

  /**
   * Unified Zego / LiveKit join payload. Clients switch engines via voiceProvider.
   * LiveKit = free self-hosted open source; Zego = existing cloud path.
   */
  private async buildRtcJoinPayload(
    userId: string,
    full: Awaited<ReturnType<RoomsService['getRoom']>>,
    canPublish: boolean,
  ) {
    const roomKey = full.zegoRoomId || full.id;
    const provider = await this.liveKitSettings.getProvider();

    if (provider === 'livekit') {
      const lk = await this.liveKitTokenService.generateToken(
        userId,
        roomKey,
        canPublish ? 3600 : 3600,
        canPublish,
      );
      return {
        room: full,
        voiceProvider: 'livekit' as const,
        token: lk.token,
        appId: 0,
        zegoRoomId: full.zegoRoomId,
        livekitUrl: lk.url,
        livekitRoomName: lk.roomName,
        userId,
        expireAt: lk.expireAt,
        canPublish,
      };
    }

    // Publish tokens must NOT be 60s: short TTL silently kills mic mid-room when
    // refresh races fail, so only a few seated users hear each other.
    // Default server TTL (~3600s) + client renew keeps Zego continuous.
    const zego = await this.zegoTokenService.generateToken(
      userId,
      full.zegoRoomId || undefined,
      canPublish ? 3600 : 3600,
      canPublish,
    );
    return {
      room: full,
      voiceProvider: 'zego' as const,
      token: zego.token,
      appId: zego.appId,
      zegoRoomId: full.zegoRoomId,
      livekitUrl: '',
      livekitRoomName: '',
      userId,
      expireAt: zego.expireAt,
      canPublish,
    };
  }

  /** End live session: clear host and mark closed (persistent rows stay). */
  async endLiveSession(room: Room) {
    return this.withRoomSeatMutationLock(room.id, () => this.endLiveSessionLocked(room));
  }

  private async endLiveSessionLocked(room: Room) {
    room.activeHostId = null;
    room.liveSessionStartedAt = null;
    room.emptySince = null;
    room.status = RoomStatus.CLOSED;
    room.viewerCount = 0;
    await this.saveRoomPreservingSeatCount(room);
    await this.seatsRepo.update(
      { roomId: room.id },
      {
        userId: null,
        status: SeatStatus.EMPTY,
        isMuted: false,
        isModeratorMuted: false,
      },
    );
    await this.seatSignalsRepo.delete({ roomId: room.id });
    await this.emitRoomSeatMap(room.id);
    this.realtimeGateway.emitToRoom(room.id, 'room:event', {
      roomId: room.id,
      event: 'room:seat_requests_cleared',
      payload: { roomId: room.id, reason: 'session_ended' },
      at: new Date().toISOString(),
    });
    this.realtimeGateway.emitToRoom(room.id, 'room:event', {
      roomId: room.id,
      event: 'room:supporters_cleared',
      payload: { roomId: room.id },
      at: new Date().toISOString(),
    });
    this.notifyRoomClosed(room.id);
    this.notifyRoomUpdated(room.id);
  }

  /** Close a host's agency room after leave / kick / demote. */
  async closeAgencyHostRoom(agencyId: string, hostUserId: string) {
    const room = await this.roomsRepo.findOne({
      where: { agencyId, hostId: hostUserId },
    });
    if (!room) return;
    await this.endLiveSession(room);
  }

  private async assertEligibleAgencyHost(agencyId: string, userId: string) {
    if ((await this.platformStaffRole(userId)) === 'super') return;
    const membership = await this.agencyMembersRepo.findOne({
      where: {
        agencyId,
        userId,
        status: AgencyMemberStatus.ACTIVE,
        isActive: true,
      },
    });
    if (
      !membership ||
      ![AgencyRole.OWNER, AgencyRole.MANAGER].includes(membership.role)
    ) {
      throw new ForbiddenException(
        'فتح بث الوكالة لمالك الوكالة أو الأدمن فقط',
      );
    }
  }

  /**
   * Super staff force-opens an agency permanent room as live host (any agency).
   */
  async forceOpenAgencyRoom(roomId: string, actorId: string) {
    if ((await this.platformStaffRole(actorId)) !== 'super') {
      throw new ForbiddenException('Super privileges required');
    }
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (!room.agencyId && room.roomKind !== RoomKind.AGENCY) {
      throw new BadRequestException('Not an agency room');
    }
    await this.roomsRepo.update({ id: roomId }, {
      status: RoomStatus.OPEN,
      activeHostId: actorId,
      emptySince: null,
      liveSessionStartedAt: room.liveSessionStartedAt || new Date(),
      isPublic: true,
    });
    await this.occupyHostSeat(room.id, actorId);
    this.notifyRoomUpdated(roomId);
    return this.buildHostJoinPayload(actorId, roomId);
  }

  private async occupyHostSeat(roomId: string, hostId: string) {
    return this.withRoomSeatMutationLock(roomId, async () => {
      await this.occupyHostSeatLocked(roomId, hostId);
      this.notifyRoomUpdated(roomId);
      return this.emitRoomSeatMap(roomId);
    });
  }

  private async occupyHostSeatLocked(roomId: string, hostId: string) {
    // Reopening a persistent room repairs the seat map from the latest persisted
    // room.seatCount. Never use a count captured before the transaction: a stale
    // host/join snapshot used to expand a room immediately after it was shrunk.
    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      const seatsRepo = manager.getRepository(RoomSeat);
      const roomsRepo = manager.getRepository(Room);
      const room = await roomsRepo.findOne({
        where: { id: roomId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!room) throw new NotFoundException('Room not found');
      const target = normalizeRoomSeatCount(room.seatCount);

      const existing = await seatsRepo.find({
        where: { roomId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const occupiedOutsideTarget = existing.filter(
        (seat) => seat.seatIndex >= target && !!seat.userId,
      );
      if (occupiedOutsideTarget.length) {
        throw new ConflictException(
          'توجد مقاعد مشغولة خارج العدد المحفوظ؛ لم يتم تغيير عدد المقاعد',
        );
      }
      const staleEmptySeats = existing.filter(
        (seat) => seat.seatIndex >= target && !seat.userId,
      );
      if (staleEmptySeats.length) await seatsRepo.remove(staleEmptySeats);
      const byIndex = new Map(existing.map((seat) => [Number(seat.seatIndex), seat]));
      const missing: RoomSeat[] = [];
      for (let index = 0; index < target; index++) {
        if (!byIndex.has(index)) {
          missing.push(seatsRepo.create({
            roomId,
            seatIndex: index,
            isHostSeat: index === 0,
            status: index === 0 ? SeatStatus.OCCUPIED : SeatStatus.EMPTY,
            userId: index === 0 ? hostId : null,
            isMuted: false,
            isModeratorMuted: false,
          }));
        }
      }
      if (missing.length) await seatsRepo.save(missing);

      const hostSeat = byIndex.get(0) || missing.find((seat) => seat.seatIndex === 0);
      if (!hostSeat) throw new ConflictException('تعذر تجهيز مقعد صاحب الغرفة');
      if (hostSeat.userId && hostSeat.userId !== hostId) {
        throw new ConflictException('مقعد صاحب الغرفة مشغول بحساب آخر؛ لم يتم نقل أو حذف أي مستخدم');
      }
      // Keep the host in the reserved index zero and remove any stale duplicate
      // host assignment elsewhere without touching other users' fixed indexes.
      await manager.update(
        RoomSeat,
        { roomId, userId: hostId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      hostSeat.userId = hostId;
      hostSeat.status = SeatStatus.OCCUPIED;
      hostSeat.isHostSeat = true;
      hostSeat.isMuted = false;
      hostSeat.isModeratorMuted = false;
      await seatsRepo.save(hostSeat);

      // The persisted room setting is authoritative, including when shrinking.
      room.seatCount = target;
      await roomsRepo.save(room);
    });
  }

  private async notifyRoomOpened(
    hostId: string,
    roomId: string,
    title: string,
    hostName: string,
  ) {
    if (!this.notifications) return;
    const recipientIds = new Set<string>();
    const social = await this.followsRepo.find({
      where: { followingId: hostId },
      take: 500,
    });
    for (const f of social) recipientIds.add(f.followerId);
    const roomFans = await this.roomFollowsRepo.find({
      where: { hostId },
      take: 500,
    });
    for (const f of roomFans) recipientIds.add(f.followerId);
    recipientIds.delete(hostId);
    for (const uid of recipientIds) {
      void this.notifications.notifyUser(
        uid,
        NotificationType.ROOM,
        `${hostName} فتح غرفة صوتية 🎙️`,
        title || 'انضم الآن',
        { type: 'room', roomId, hostId },
      );
    }
  }

  async followHostRoom(followerId: string, roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.hostId === followerId) throw new BadRequestException('Cannot follow your own room');
    const existing = await this.roomFollowsRepo.findOne({
      where: { followerId, hostId: room.hostId },
    });
    if (existing) return { following: true, hostId: room.hostId };
    await this.roomFollowsRepo.save(
      this.roomFollowsRepo.create({ followerId, hostId: room.hostId }),
    );
    return { following: true, hostId: room.hostId };
  }

  async unfollowHostRoom(followerId: string, roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    await this.roomFollowsRepo.delete({ followerId, hostId: room.hostId });
    return { following: false, hostId: room.hostId };
  }

  async isFollowingHostRoom(followerId: string, roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const row = await this.roomFollowsRepo.findOne({
      where: { followerId, hostId: room.hostId },
    });
    return { following: !!row, hostId: room.hostId };
  }

  /** Rooms and agency rooms followed by the current user, for Home > أنا. */
  async followingRooms(followerId: string) {
    const hostFollows = await this.roomFollowsRepo.find({ where: { followerId } });
    const hostIds = [...new Set(hostFollows.map((row) => row.hostId).filter(Boolean))];
    let agencyIds: string[] = [];
    try {
      const rows = (await this.dataSource.query(
        `SELECT "agencyId" FROM agency_follows WHERE "userId" = $1`,
        [followerId],
      )) as Array<{ agencyId?: string | null }>;
      const followedAgencyIds: string[] = rows
        .map((row) => String(row.agencyId || ''))
        .filter((id): id is string => id.length > 0);
      agencyIds = Array.from(new Set<string>(followedAgencyIds));
    } catch {
      // agency_follows may not exist on older installations until agency service initializes.
    }
    if (!hostIds.length && !agencyIds.length) return paginate([], 0, 1, 100);
    const qb = this.roomsRepo
      .createQueryBuilder('room')
      .leftJoinAndSelect('room.host', 'host')
      .leftJoinAndSelect('host.profile', 'hostProfile')
      .leftJoinAndSelect('room.seats', 'seats')
      .leftJoinAndSelect('seats.user', 'seatUser')
      .leftJoinAndSelect('seatUser.profile', 'seatProfile');
    const conditions: string[] = [];
    if (hostIds.length) {
      conditions.push('room."hostId" IN (:...hostIds)');
      qb.setParameter('hostIds', hostIds);
    }
    if (agencyIds.length) {
      conditions.push('room."agencyId" IN (:...agencyIds)');
      qb.setParameter('agencyIds', agencyIds);
    }
    qb.where(conditions.map((part) => `(${part})`).join(' OR '))
      .andWhere('room."status" != :closedStatus', { closedStatus: RoomStatus.CLOSED })
      .orderBy('room.updatedAt', 'DESC')
      .take(100);
    const rooms = this.dedupeRoomsById(await qb.getMany());
    const giftCoins = await this.roomGiftCoinTotals(rooms.map((room) => room.id));
    const items = await Promise.all(rooms.map(async (room) => ({
      ...(await this.decorateRoom(room)),
      roomLevel: this.computeRoomLevel(giftCoins.get(room.id) || 0, room.viewerCount || 0),
    })));
    return paginate(items, items.length, 1, 100);
  }

  private async wearMetaForUrl(url?: string | null) {
    if (!url) return null;
    const row = await this.cosmeticsRepo.findOne({ where: { previewUrl: url } });
    return (row?.meta as Record<string, unknown> | null) ?? null;
  }

  private async displayRankMapForUsers(userIds: string[]) {
    const ids = [...new Set((userIds || []).filter(Boolean))];
    const result = new Map<string, { customDisplayRankName: string | null; customDisplayRankImageUrl: string | null; customDisplayRankAnimated: boolean }>();
    if (!ids.length) return result;
    const rows = await this.dataSource.query(
      `SELECT DISTINCT ON (ub."userId")
              ub."userId" AS "userId", b.name AS "name",
              b."imageUrl" AS "imageUrl", b."isAnimated" AS "isAnimated"
         FROM user_badges ub
         JOIN badges b ON b.id = ub."badgeId"
        WHERE ub."userId" = ANY($1::uuid[])
          AND b.category = 'display_rank' AND b."isActive" = true
          AND (ub."expiresAt" IS NULL OR ub."expiresAt" > NOW())
        ORDER BY ub."userId", ub."grantedAt" DESC, b."sortOrder" ASC`,
      [ids],
    );
    for (const row of rows || []) result.set(String(row.userId), {
      customDisplayRankName: row.name ? String(row.name) : null,
      customDisplayRankImageUrl: row.imageUrl ? String(row.imageUrl) : null,
      customDisplayRankAnimated: row.isAnimated === true || row.isAnimated === 'true',
    });
    return result;
  }

  /**
   * First-paint room decoration. The initial join must not issue per-user cosmetic
   * ownership/meta queries (up to five extra DB round-trips per seat). Use the
   * profile's already-equipped visual fields and batched VIP/rank/name-style maps;
   * the normal detail refresh performs the full ownership verification afterward.
   */
  private attachFrameFast(
    user: any,
    vipLevel = 0,
    displayRank?: Record<string, unknown> | null,
    vipVisuals?: Record<string, unknown> | null,
  ) {
    if (!user) return null;
    const profile = user.profile || {};
    const level = Number(vipLevel || user.vipLevel || 0);
    const rawVip = profile.vipBadgeUrl ?? user.vipBadgeUrl ?? null;
    return {
      ...user,
      country: profile.country ?? user.country ?? null,
      hostBadgeUrl: profile.hostBadgeUrl ?? user.hostBadgeUrl ?? null,
      hostBadgeMeta: null,
      // Static VIP art is supplied through the fixed head/tou fields below.
      vipBadgeUrl: isStaticVipTouUrl(rawVip) ? null : rawVip,
      vipHeadUrl: vipVisuals?.badgeUrl || fixedVipHeadUrl(level),
      vipTouUrl: vipVisuals?.vipFrameUrl || fixedVipFrameUrl(level),
      levelBadgeUrl: profile.levelBadgeUrl ?? user.levelBadgeUrl ?? null,
      roomCardUrl: profile.roomCardUrl ?? user.roomCardUrl ?? null,
      vipLevel: level,
      nameStyle: vipVisuals?.nameStyle || null,
      vipFrameUrl: vipVisuals?.vipFrameUrl || null,
      vipCardUrl: vipVisuals?.vipCardUrl || null,
      profileCardUrl: vipVisuals?.profileCardUrl || vipVisuals?.vipCardUrl || profile.profileCardUrl || user.profileCardUrl || null,
      chatBubbleUrl: vipVisuals?.chatBubbleUrl || profile.chatBubbleUrl || user.chatBubbleUrl || null,
      nameplateUrl: vipVisuals?.nameplateUrl || null,
      // Equipped cosmetics are authoritative for room wear. Do not fall back to the
      // legacy user.voiceWaveUrl field, otherwise an old wave can reappear even after
      // the user equips a newer purchased voice-wave cosmetic.
      voiceWaveUrl: profile.voiceWaveUrl ?? null,
      ...(displayRank || {}),
      profile: undefined,
    };
  }

  private async attachFrame(user: any, vipLevel = 0, displayRank?: Record<string, unknown> | null, vipVisuals?: Record<string, unknown> | null) {
    if (!user) return null;
    const profile = user.profile || {};
    const rawHost = profile.hostBadgeUrl ?? user.hostBadgeUrl ?? null;
    const rawVip = profile.vipBadgeUrl ?? user.vipBadgeUrl ?? null;
    const rawLevel = profile.levelBadgeUrl ?? user.levelBadgeUrl ?? null;
    // Prefer owned+equipped URL, but never strip a profile-equipped host frame
    // (room stage/seats were losing the badge while profile/chat still showed it).
    // The profile fields are already the equipped visual references. The previous
    // ownership lookups fell back to these same raw URLs when no row matched, so
    // issuing three per-user DB queries here added latency without changing output.
    const hostBadgeUrl = rawHost;
    const level = Number(vipLevel || user.vipLevel || 0);
    // Equipped wear first (mall / SVGA). Static VIP art is vipTouUrl/vipHeadUrl only.
    let vipBadgeUrl = rawVip;
    if (isStaticVipTouUrl(vipBadgeUrl)) {
      vipBadgeUrl = await this.findEquippedMallHeadFrame(user.id);
    }
    const vipHeadUrl = vipVisuals?.badgeUrl || fixedVipHeadUrl(level);
    const vipTouUrl = vipVisuals?.vipFrameUrl || fixedVipFrameUrl(level);
    const levelBadgeUrl = rawLevel;
    const hostBadgeMeta = await this.wearMetaForUrl(hostBadgeUrl);
    return {
      ...user,
      country: profile.country ?? user.country ?? null,
      hostBadgeUrl,
      hostBadgeMeta,
      vipBadgeUrl,
      vipHeadUrl,
      vipTouUrl,
      levelBadgeUrl,
      roomCardUrl: profile.roomCardUrl ?? user.roomCardUrl ?? null,
      vipLevel: level,
      nameStyle: vipVisuals?.nameStyle || null,
      vipFrameUrl: vipVisuals?.vipFrameUrl || null,
      vipCardUrl: vipVisuals?.vipCardUrl || null,
      profileCardUrl: vipVisuals?.profileCardUrl || vipVisuals?.vipCardUrl || profile.profileCardUrl || user.profileCardUrl || null,
      chatBubbleUrl: vipVisuals?.chatBubbleUrl || profile.chatBubbleUrl || user.chatBubbleUrl || null,
      nameplateUrl: vipVisuals?.nameplateUrl || null,
      ...(displayRank || {}),
      profile: undefined,
    };
  }

  /** Equipped non-static VIP/head frame (SVGA/web mall art). */
  private async findEquippedMallHeadFrame(userId: string): Promise<string | null> {
    if (!userId) return null;
    const rows = await this.dataSource.query(
      `SELECT cosmetic."previewUrl" AS url, cosmetic."animationUrl" AS anim
         FROM user_cosmetics owned
         JOIN cosmetics cosmetic ON cosmetic.id = owned."cosmeticId"
        WHERE owned."userId" = $1
          AND owned.equipped = true
          AND cosmetic."isActive" = true
          AND cosmetic.type = 'vip_badge'
          AND (owned."expiresAt" IS NULL OR owned."expiresAt" > NOW())
          AND COALESCE(cosmetic."previewUrl", '') NOT LIKE '%ud_vip_tou_%'
          AND COALESCE(cosmetic."previewUrl", '') NOT LIKE '%vip_tou_fixed_%'
          AND COALESCE((COALESCE(NULLIF(cosmetic.meta, '')::jsonb, '{}'::jsonb) ->> 'fixedVipFrame'), '') <> 'true'
        ORDER BY owned."updatedAt" DESC NULLS LAST
        LIMIT 1`,
      [userId],
    );
    if (!rows?.length) return null;
    const anim = rows[0].anim != null ? String(rows[0].anim) : '';
    const url = rows[0].url != null ? String(rows[0].url) : '';
    return anim || url || null;
  }

  /**
   * Phone-uploaded room wallpapers are private upload assets, not Mall cosmetics.
   * Keep their server-generated UUID paths when decorating GET /rooms responses.
   */
  private isUploadedRoomImageUrl(url: string | null | undefined): boolean {
    const path = String(url || '').trim().split('?')[0];
    // Multer's default disk filename is 32 lowercase hex characters with no extension.
    // UploadsService returns that exact /uploads/<filename> path, so accept it as a
    // phone-uploaded wallpaper as well as UUID filenames that already include an image extension.
    return /^\/uploads\/(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|gif))$/i.test(path);
  }

  private async activeOwnedWearUrl(
    userId: string,
    url: string | null,
    requireEquipped = true,
  ) {
    if (!userId || !url) return null;
    const rows = await this.dataSource.query(
      `SELECT 1
         FROM cosmetics cosmetic
    LEFT JOIN user_cosmetics owned
           ON owned."cosmeticId" = cosmetic.id
          AND owned."userId" = $1
          AND (owned."expiresAt" IS NULL OR owned."expiresAt" > NOW())
        WHERE cosmetic."isActive" = true
          AND (
            cosmetic."previewUrl" = $2
            OR cosmetic."animationUrl" = $2
          )
          AND (
            (
              owned.id IS NOT NULL
              AND ($3 = false OR owned.equipped = true)
            )
            OR (
              COALESCE(cosmetic."coinPrice", 0) = 0
              AND COALESCE(cosmetic."minVipLevel", 0) = 0
              AND COALESCE(cosmetic."minUserLevel", 0) = 0
            )
          )
        LIMIT 1`,
      [userId, url, requireEquipped],
    );
    return rows.length ? url : null;
  }

  private async vipMapForUsers(userIds: string[]) {
    const ids = [...new Set(userIds.filter(Boolean))];
    const map = new Map<string, number>();
    if (!ids.length) return map;
    const rows = await this.userVipsRepo
      .createQueryBuilder('v')
      .select('v.userId', 'userId')
      .addSelect('MAX(v.level)', 'level')
      .where('v.userId IN (:...ids)', { ids })
      .andWhere('v.isActive = true')
      .andWhere('v.expiresAt > NOW()')
      .groupBy('v.userId')
      .getRawMany<{ userId: string; level: string }>();
    for (const row of rows) {
      map.set(row.userId, Number(row.level) || 0);
    }
    const users = await this.usersRepo.find({
      where: ids.map((id) => ({ id })),
      relations: ['profile'],
    });
    for (const user of users) {
      const base = map.get(user.id) || 0;
      map.set(user.id, effectiveVipLevel(base, Number((user as any).profile?.totalSentCoins || 0)));
    }
    return map;
  }

  /** All dashboard-controlled VIP visuals for room seats/host, batched by active subscription. */
  private async vipVisualMapForUsers(userIds: string[]) {
    const ids = [...new Set((userIds || []).filter(Boolean))];
    const map = new Map<string, Record<string, unknown>>();
    if (!ids.length) return map;
    const rows = await this.dataSource.query(
      `SELECT DISTINCT ON (uv."userId")
              uv."userId" AS "userId",
              vp."badgeUrl" AS "badgeUrl",
              COALESCE(NULLIF(vp.benefits, '')::jsonb, '{}'::jsonb)->'visuals' AS "visuals"
         FROM user_vips uv
         JOIN vip_plans vp ON vp.id = uv."vipPlanId"
        WHERE uv."userId" = ANY($1::uuid[])
          AND uv."isActive" = true
          AND uv."startsAt" <= NOW()
          AND uv."expiresAt" > NOW()
        ORDER BY uv."userId", uv.level DESC, uv."updatedAt" DESC`,
      [ids],
    ) as Array<{ userId: string; badgeUrl?: string | null; visuals: Record<string, unknown> | string | null }>;
    for (const row of rows || []) {
      let visuals: any = row.visuals;
      if (typeof visuals === 'string') {
        try { visuals = JSON.parse(visuals); } catch { visuals = {}; }
      }
      if (!visuals || typeof visuals !== 'object' || Array.isArray(visuals)) visuals = {};
      const nameStyle = visuals.nameStyle && typeof visuals.nameStyle === 'object'
        && visuals.nameStyle.enabled === true ? visuals.nameStyle : null;
      map.set(String(row.userId), {
        ...visuals,
        badgeUrl: row.badgeUrl || null,
        nameStyle,
      });
    }
    return map;
  }

  private collectViewerAvatars(room: any): string[] {
    const urls: string[] = [];
    const seen = new Set<string>();
    const push = (user: any) => {
      if (!user) return;
      const url = user.avatarUrl;
      const id = user.id || url;
      if (!url || seen.has(id)) return;
      seen.add(id);
      urls.push(url);
    };
    // Host first so home cards always show a face (Mikoo supporter row).
    if (room.host) push(room.host);
    for (const seat of room.seats || []) {
      if (urls.length >= 6) break;
      if (seat?.user) push(seat.user);
    }
    return urls;
  }

  private computeRoomLevel(totalCoins: number, viewerCount = 0): number {
    let level = 1;
    if (totalCoins >= 1_000_000) {
      level = 6 + Math.floor(Math.log10(Math.max(1, totalCoins / 1_000_000)));
    } else if (totalCoins >= 200_000) level = 5;
    else if (totalCoins >= 50_000) level = 4;
    else if (totalCoins >= 10_000) level = 3;
    else if (totalCoins >= 1_000) level = 2;
    level = Math.max(level, 1 + Math.floor(Math.max(0, viewerCount) / 25));
    return Math.min(99, level);
  }

  private async roomGiftCoinTotals(
    roomIds: string[],
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (!roomIds.length) return map;
    const rows: Array<{ roomId: string; coins: string }> =
      await this.dataSource.query(
        `SELECT "roomId" AS "roomId", COALESCE(SUM("totalCoins"), 0)::bigint AS coins
         FROM gift_sends
         WHERE "roomId" = ANY($1::uuid[])
         GROUP BY "roomId"`,
        [roomIds],
      );
    for (const row of rows) {
      map.set(row.roomId, Number(row.coins) || 0);
    }
    return map;
  }

  /** Cache the dashboard policy briefly; room rosters can contain many users. */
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

  /** Dashboard policy is authoritative; legacy plan benefits are only a pre-policy fallback. */
  private async isMysteriousModeEligible(user: User | null | undefined, vip: UserVip | null | undefined): Promise<boolean> {
    if (!user?.mysteriousMode || !vip || !vip.isActive) return false;
    if (vip.expiresAt && new Date(vip.expiresAt).getTime() <= Date.now()) return false;
    const level = Number(vip.level || 0);
    if (!Number.isInteger(level) || level < 1 || level > 7) return false;

    const currentPolicy = await this.mysteriousPolicy();
    if (currentPolicy.failed) return false;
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

  /** Resolve active mysterious-mode users in batches so ranking reads stay bounded. */
  private async mysteriousModeUserIds(userIds: string[]): Promise<Set<string>> {
    const ids = [...new Set((userIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return new Set<string>();
    const users = await this.usersRepo.find({
      where: { id: In(ids), mysteriousMode: true },
    });
    if (!users.length) return new Set<string>();
    const vipRows = await this.userVipsRepo.find({
      where: {
        userId: In(users.map((user) => user.id)),
        isActive: true,
        expiresAt: MoreThan(new Date()),
      },
      relations: ['vipPlan'],
      order: { level: 'DESC' },
    });
    const vipByUser = new Map<string, UserVip>();
    for (const vip of vipRows) {
      if (!vipByUser.has(vip.userId)) vipByUser.set(vip.userId, vip);
    }
    const hidden = new Set<string>();
    await Promise.all(users.map(async (user) => {
      if (await this.isMysteriousModeEligible(user, vipByUser.get(user.id))) {
        hidden.add(user.id);
      }
    }));
    return hidden;
  }

  /** Return room-only anonymous presentation only for an eligible, unexpired VIP. */
  private async mysteriousRoomIdentity(userId: string): Promise<Record<string, unknown> | null> {
    if (!userId) return null;
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user?.mysteriousMode) return null;
    const vip = await this.userVipsRepo.findOne({
      where: { userId, isActive: true, expiresAt: MoreThan(new Date()) },
      relations: ['vipPlan'],
      order: { level: 'DESC' },
    });
    if (!(await this.isMysteriousModeEligible(user, vip))) return null;
    const benefits = vip?.vipPlan?.benefits as any;
    const visuals = benefits?.visuals && typeof benefits.visuals === 'object' ? benefits.visuals : {};
    const customFrame = visuals.mysteriousManFrameMode === 'user' ? null : (visuals.mysteriousManFrameUrl || null);
    return {
      mysteriousMan: true,
      displayName: 'الرجل الغامض',
      username: 'mysterious_man',
      avatarUrl: null,
      publicId: null,
      ...(customFrame ? { vipBadgeUrl: customFrame, frameUrl: customFrame } : {}),
    };
  }

  private async roomSupportMedalMapForUsers(userIds: string[]) {
    const ids = [...new Set((userIds || []).filter(Boolean))];
    const result = new Map<string, { id: string; name: string; imageUrl: string; expiresAt: string | null }>();
    if (!ids.length) return result;
    const rows = await this.dataSource.query(
      'SELECT DISTINCT ON (ub."userId") ub."userId" AS "userId", b.id, b.name, b."imageUrl" AS "imageUrl", ub."expiresAt" AS "expiresAt" FROM user_badges ub JOIN badges b ON b.id = ub."badgeId" WHERE ub."userId" = ANY($1::uuid[]) AND b.category = \'room_support\' AND b."isActive" = true AND (ub."expiresAt" IS NULL OR ub."expiresAt" > NOW()) ORDER BY ub."userId", ub."grantedAt" DESC, b."sortOrder" ASC',
      [ids],
    );
    for (const row of rows || []) result.set(String(row.userId), {
      id: String(row.id), name: String(row.name || ''), imageUrl: String(row.imageUrl || ''),
      expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    });
    return result;
  }

  private async decorateRoom(room: any) {
    const userIds: string[] = [];
    if (room.hostId) userIds.push(room.hostId);
    for (const s of room.seats || []) {
      if (s.userId) userIds.push(s.userId);
      else if (s.user?.id) userIds.push(s.user.id);
    }
    const [vipMap, displayRanks, vipVisualsByUser, roomSupportMedals] = await Promise.all([
      this.vipMapForUsers(userIds),
      this.displayRankMapForUsers(userIds),
      this.vipVisualMapForUsers(userIds),
      this.roomSupportMedalMapForUsers(userIds),
    ]);
    const uploadedRoomBackground = this.isUploadedRoomImageUrl(room.backgroundUrl)
      ? String(room.backgroundUrl).trim()
      : null;
    const [equippedBackground] = await Promise.all([
      uploadedRoomBackground
        ? Promise.resolve(uploadedRoomBackground)
        : this.activeOwnedWearUrl(
            room.backgroundEquippedById || room.hostId,
            room.backgroundUrl,
            false,
          ),
    ]);
    // Prefer room-level frame; fall back to host profile / host DTO (mall equip).
    const fromRoom =
      typeof room.roomCardUrl === 'string' && room.roomCardUrl.trim()
        ? room.roomCardUrl.trim()
        : null;
    const hostProfile = room.host?.profile as { roomCardUrl?: string | null } | undefined;
    const isPlatformRoom = room.roomKind === RoomKind.SUPPORT;
    const fromHostProfile =
      !isPlatformRoom && typeof hostProfile?.roomCardUrl === 'string' && hostProfile.roomCardUrl.trim()
        ? hostProfile.roomCardUrl.trim()
        : null;
    const decoratedSeats = await Promise.all(
      (room.seats || []).map(async (s: any) => {
        const uid = s.userId || s.user?.id;
        const attached = await this.attachFrame(s.user, vipMap.get(uid) || 0, displayRanks.get(uid) || null, vipVisualsByUser.get(uid) || null);
        const anonymous = await this.mysteriousRoomIdentity(uid);
        return {
          ...s,
          user: anonymous && attached
            ? { ...attached, ...anonymous, roomSupportMedal: roomSupportMedals.get(uid) || null }
            : (attached ? { ...attached, roomSupportMedal: roomSupportMedals.get(uid) || null } : attached),
        };
      }),
    );
    // Official platform rooms have no user owner. Every ordinary room, including
    // the account owner's personal room, uses the same server-authoritative alias
    // whenever mysterious mode is enabled; there is no room-specific identity bypass.
    const attachedHost = isPlatformRoom ? null : await this.attachFrame(room.host, vipMap.get(room.hostId) || 0, displayRanks.get(room.hostId) || null, vipVisualsByUser.get(room.hostId) || null);
    const hostAnonymous = !isPlatformRoom && room.hostId
      ? await this.mysteriousRoomIdentity(room.hostId)
      : null;
    const hostDto = hostAnonymous && attachedHost
      ? { ...attachedHost, ...hostAnonymous, roomSupportMedal: roomSupportMedals.get(room.hostId) || null }
      : (attachedHost ? { ...attachedHost, roomSupportMedal: roomSupportMedals.get(room.hostId) || null } : attachedHost);
    const fromHostDto =
      hostDto && typeof (hostDto as any).roomCardUrl === 'string'
        ? String((hostDto as any).roomCardUrl).trim() || null
        : null;
    const roomCardUrl = fromRoom || fromHostProfile || fromHostDto || null;
    let finalRoomCardUrl = roomCardUrl;
    if (!room.publicId) {
      try {
        room.publicId = await this.allocateRoomPublicId();
        await this.roomsRepo.update({ id: room.id }, { publicId: room.publicId });
      } catch {
        // Keep the room visible even if ID allocation temporarily fails.
      }
    }
    const decorated = {
      ...room,
      roomCardUrl: finalRoomCardUrl,
      host: hostDto,
      seats: decoratedSeats,
    };
    const coverUrl = decorated.coverUrl?.trim()
      ? decorated.coverUrl.trim()
      : this.defaultRoomCover(decorated);
    const isAgency =
      decorated.roomKind === RoomKind.AGENCY || !!decorated.agencyId;
    const isSupport = decorated.roomKind === RoomKind.SUPPORT;
    // Room identity is permanent (title + coverUrl), separate from host profile.
    // Agency rooms always surface the agency name in the lobby (never host displayName).
    let listTitle =
      String(decorated.title || '').trim() ||
      String(decorated.host?.displayName || decorated.host?.username || '').trim() ||
      'غرفة';
    /** Agency room face uses agency brand (GID/logo/level) — never host publicId or host heart badge. */
    let agencyPublicId: string | null = null;
    let agencyLogoUrl: string | null = null;
    let agencyLevel = 1;
    let agencyTotalDiamonds = 0;
    let agencyIsVerified = false;
    if (isAgency && decorated.agencyId) {
      try {
        const agency = await this.agenciesRepo.findOne({
          where: { id: decorated.agencyId },
        });
        if (agency) {
          const agencyName = String(agency.name || '').trim();
          if (agencyName) listTitle = agencyName;
          agencyIsVerified = !!agency.isVerified;
          agencyLogoUrl = agency.logoUrl ? String(agency.logoUrl).trim() : null;
          // Room cover is often the actual brand photo when logoUrl was never set.
          if (!agencyLogoUrl && coverUrl) {
            const c = coverUrl.trim();
            if (
              c &&
              !c.toLowerCase().includes('backgrounds/bg_') &&
              !c.toLowerCase().includes('/assets/backgrounds')
            ) {
              agencyLogoUrl = c;
            }
          }
          agencyTotalDiamonds = Math.max(0, Number(agency.totalDiamonds) || 0);
          agencyLevel = agencyVisualBannerTier(agencyTotalDiamonds);
          agencyPublicId = agency.publicId ? String(agency.publicId).trim() : null;
          if (!agencyPublicId) {
            // Lazy-assign GID so room UI never falls back to owner user id.
            for (let i = 0; i < 12; i++) {
              const candidate = String(100000 + Math.floor(Math.random() * 900000));
              const clash = await this.agenciesRepo.findOne({
                where: { publicId: candidate },
              });
              if (!clash) {
                agency.publicId = candidate;
                await this.agenciesRepo.update(
                  { id: agency.id },
                  { publicId: candidate },
                );
                agencyPublicId = candidate;
                break;
              }
            }
            if (!agencyPublicId) {
              agencyPublicId = String(100000 + (Date.now() % 900000));
              await this.agenciesRepo.update(
                { id: agency.id },
                { publicId: agencyPublicId },
              );
            }
          }
          if (!finalRoomCardUrl && agency.exclusiveRoomCardCode) {
            const code = String(agency.exclusiveRoomCardCode).trim();
            if (code) {
              const cosmetic = await this.cosmeticsRepo.findOne({
                where: { code, isActive: true },
              });
              const kenar =
                cosmetic?.previewUrl?.trim() || cosmetic?.animationUrl?.trim();
              if (kenar) finalRoomCardUrl = kenar;
            }
          }
          decorated.roomCardUrl = finalRoomCardUrl;
        }
      } catch {
        /* keep listTitle */
      }
    }
    return {
      ...decorated,
      title: listTitle,
      coverUrl,
      backgroundUrl: equippedBackground,
      roomLabel: isSupport ? 'support' : isAgency ? 'agency' : 'personal',
      isSupport,
      // Room ID is independent from both the host account ID and agency ID.
      displayRoomId: decorated.publicId || null,
      agencyPublicId,
      agencyLogoUrl,
      agencyLevel,
      agencyTotalDiamonds,
      agencyIsVerified,
      viewerAvatars: this.collectViewerAvatars(decorated),
      moderatorIds: (room.moderators || []).map((m: any) => m.userId).filter(Boolean),
      moderatorPermissions: (room.moderators || []).map((m: RoomModerator) => ({
        userId: m.userId,
        // Strict true only — matches assertModeratorPermission (null/false = no power).
        canManageMusic: m.canManageMusic === true,
        canChangeFrames: m.canChangeFrames === true,
        canControlGames: m.canControlGames === true,
        canMute: m.canMute === true,
        canKick: m.canKick === true,
        canBan: m.canBan === true,
        canManageSeats: m.canManageSeats === true,
        canInvite: m.canInvite === true,
        canManageRoom: m.canManageRoom === true,
      })),
    };
  }

  private async memberIdentity(userId: string) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    const anonymous = await this.mysteriousRoomIdentity(userId);
    return {
      userId,
      displayName: anonymous ? 'الرجل الغامض' : (user?.displayName || user?.username || 'مستخدم'),
      username: anonymous ? 'mysterious_man' : (user?.username || null),
      avatarUrl: anonymous ? null : (user?.avatarUrl || null),
      publicId: anonymous ? null : (user?.publicId || null),
      mysteriousMan: !!anonymous,
      ...(anonymous || {}),
    };
  }

  private dedupeRoomsById(rooms: Room[]): Room[] {
    const map = new Map<string, Room>();
    for (const room of rooms) {
      if (!room?.id) continue;
      const prev = map.get(room.id);
      if (!prev) {
        map.set(room.id, room);
        continue;
      }
      const byIndex = new Map<number, RoomSeat>();
      for (const seat of [...(prev.seats || []), ...(room.seats || [])]) {
        if (seat?.seatIndex == null) continue;
        byIndex.set(seat.seatIndex, seat);
      }
      prev.seats = [...byIndex.values()];
    }
    return [...map.values()];
  }

  private applyPublicRoomListFilters(
    qb: ReturnType<Repository<Room>['createQueryBuilder']>,
    query: PaginationDto,
  ) {
    qb.leftJoin('room.agency', 'agency')
      .where('room.isPublic = true')
      // Live rooms, OR official customer-service rooms (always listable when open).
      .andWhere(
        `(room.activeHostId IS NOT NULL OR room.roomKind = :supportKind)`,
        { supportKind: RoomKind.SUPPORT },
      )
      .andWhere(
        '(room.status = :open OR (room.status = :locked AND room.hasPassword = true) OR room.roomKind = :supportKind)',
        { open: RoomStatus.OPEN, locked: RoomStatus.LOCKED, supportKind: RoomKind.SUPPORT },
      )
      .andWhere('(room.agencyId IS NULL OR agency.status = :agencyActive)', {
        agencyActive: AgencyStatus.ACTIVE,
      });
    // Live presence is already gated by activeHostId (except support rooms pinned by admin).
    const q = (query.search || '').trim();
    if (q) {
      // displayRoomId shown in-app is the host publicId — include it in search.
      qb.leftJoin('room.host', 'searchHost');
      qb.andWhere(
        '(LOWER(room.title) LIKE :q OR CAST(room.id AS text) LIKE :q OR searchHost.publicId = :exact OR CAST(searchHost.publicId AS text) LIKE :q OR LOWER(searchHost.displayName) LIKE :q OR LOWER(searchHost.username) LIKE :q)',
        { q: `%${q.toLowerCase()}%`, exact: q },
      );
    }
    return q;
  }

  /** Current daily/weekly room supporters used only for visual TOP frames on room cards. */
  private async roomCardTopRanks() {
    const keys = [
      'room_card_top.enabled',
      'room_card_top.period',
      'room_card_top.metric',
      'room_card_top.frame_1',
      'room_card_top.frame_2',
      'room_card_top.frame_3',
    ];
    const rows = await this.settingsRepo.find({ where: { key: In(keys) } });
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const enabled = values.get('room_card_top.enabled') === 'true';
    const period = values.get('room_card_top.period') === 'daily' ? 'daily' : 'weekly';
    const metric = values.get('room_card_top.metric') === 'coins' ? 'coins' : 'diamonds';
    const frames = [1, 2, 3].map((rank) => (values.get(`room_card_top.frame_${rank}`) || '').trim() || null);
    const ranks = new Map<string, number>();
    if (!enabled) return { enabled, period, metric, frames, ranks };

    const now = new Date();
    let start: Date;
    if (period === 'daily') {
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    } else {
      const day = now.getUTCDay() || 7;
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day + 1));
    }
    const scoreColumn = metric === 'coins' ? 'g."totalCoins"' : 'g."diamondsAwarded"';
    const leaders = await this.dataSource.query(
      `SELECT g."roomId" AS "roomId", COALESCE(SUM(${scoreColumn}), 0) AS score
         FROM gift_sends g
         INNER JOIN rooms r ON r.id = g."roomId"
        WHERE g."roomId" IS NOT NULL
          AND r."roomKind" <> $2
          AND g."createdAt" >= $1
        GROUP BY g."roomId"
        ORDER BY score DESC, g."roomId" ASC
        LIMIT 3`,
      [start, RoomKind.SUPPORT],
    );
    (leaders || []).forEach((row: any, index: number) => {
      if (row.roomId) ranks.set(String(row.roomId), index + 1);
    });
    return { enabled, period, metric, frames, ranks };
  }

  async list(query: PaginationDto) {
    const cardTop = await this.roomCardTopRanks();
    const countQb = this.roomsRepo.createQueryBuilder('room');
    this.applyPublicRoomListFilters(countQb, query);
    const total = await countQb.getCount();

    const qb = this.roomsRepo
      .createQueryBuilder('room')
      .leftJoinAndSelect('room.host', 'host')
      .leftJoinAndSelect('host.profile', 'hostProfile')
      .leftJoinAndSelect('room.seats', 'seats')
      .leftJoinAndSelect('seats.user', 'seatUser')
      .leftJoinAndSelect('seatUser.profile', 'seatProfile');
    this.applyPublicRoomListFilters(qb, query);
    // Hot / Explore: official CS rooms always first (pin), then heat.
    // TypeORM mis-parses raw CASE in orderBy() as an alias ("CASE WHEN r… not found").
    // Select as named columns, then orderBy those aliases.
    qb.addSelect(
      `(COALESCE(room."viewerCount", 0) * 500
        + COALESCE((
            SELECT COUNT(*)::int FROM room_seats rs
             WHERE rs."roomId" = room.id AND rs."userId" IS NOT NULL
          ), 0) * 250
        + COALESCE((
            SELECT SUM(gs."totalCoins") FROM gift_sends gs
             WHERE gs."roomId" = room.id
               AND gs."createdAt" > NOW() - INTERVAL '24 hours'
          ), 0) / 15.0
        + COALESCE((
            SELECT SUM(gs."totalCoins") FROM gift_sends gs
             WHERE gs."roomId" = room.id
          ), 0) / 80.0)`,
      'explore_heat',
    )
      .addSelect(
        `CASE WHEN room."roomKind" = :supportPinKind THEN 1 ELSE 0 END`,
        'support_pin',
      )
      .addSelect(
        `CASE
          WHEN room.id = :topRoom1 THEN 1
          WHEN room.id = :topRoom2 THEN 2
          WHEN room.id = :topRoom3 THEN 3
          ELSE NULL
        END`,
        'room_top_rank',
      )
      .setParameters({
        supportPinKind: RoomKind.SUPPORT,
        topRoom1: [...cardTop.ranks.entries()].find(([, rank]) => rank === 1)?.[0] || null,
        topRoom2: [...cardTop.ranks.entries()].find(([, rank]) => rank === 2)?.[0] || null,
        topRoom3: [...cardTop.ranks.entries()].find(([, rank]) => rank === 3)?.[0] || null,
      })
      .orderBy('support_pin', 'DESC')
      .addOrderBy('room_top_rank', 'ASC', 'NULLS LAST')
      .addOrderBy('explore_heat', 'DESC')
      .addOrderBy('room.viewerCount', 'DESC')
      .addOrderBy('room.updatedAt', 'DESC')
      .addOrderBy('room.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);

    const rawItems = await qb.getMany();
    const items = this.dedupeRoomsById(rawItems);
    const giftCoins = await this.roomGiftCoinTotals(items.map((room) => room.id));
    const enriched = await Promise.all(
      items.map(async (room, index) => {
        const roomTopRank = cardTop.ranks.get(room.id) || null;
        return {
          ...(await this.decorateRoom(room)),
          roomLevel: this.computeRoomLevel(
            giftCoins.get(room.id) || 0,
            room.viewerCount || 0,
          ),
          exploreRank: (query.skip || 0) + index + 1,
          challengeBadge: room.viewerCount >= 10 ? 'Hot 🔥' : null,
          roomTopRank,
          roomTopFrameUrl: roomTopRank ? (cardTop.frames[roomTopRank - 1] || null) : null,
          roomTopPeriod: cardTop.period,
        };
      }),
    );
    return paginate(enriched, total, query.page || 1, query.limit || 20);
  }

  async getRoom(id: string, options?: { fast?: boolean }) {
    // Load the room/host separately from the two one-to-many collections.
    // Joining seats and moderators in one TypeORM query multiplies rows
    // (seatCount × moderatorCount) and inflates every room-entry response.
    const room = await this.roomsRepo.findOne({
      where: { id },
      relations: ['host', 'host.profile'],
    });
    if (!room) throw new NotFoundException('Room not found');
    // Fast join responses bypass decorateRoom(), so legacy rooms without a
    // previously allocated public ID must be assigned one here as well.
    if (!room.publicId) {
      try {
        room.publicId = await this.allocateRoomPublicId();
        await this.roomsRepo.update({ id: room.id }, { publicId: room.publicId });
      } catch {
        // Keep room entry available; the ID can be repaired on the next read.
      }
    }
    const [loadedSeats, loadedModerators] = await Promise.all([
      this.seatsRepo.find({
        where: { roomId: id },
        relations: ['user', 'user.profile'],
        order: { seatIndex: 'ASC' },
      }),
      this.modsRepo.find({ where: { roomId: id } }),
    ]);
    // Read capacity after the seat rows so an older Room snapshot cannot make
    // this response resurrect a previous grid size after a concurrent resize.
    const persistedCapacity = await this.roomsRepo.findOne({
      where: { id },
      select: ['id', 'seatCount'],
    });
    if (persistedCapacity) room.seatCount = persistedCapacity.seatCount;
    const seatsByIndex = new Map<number, RoomSeat>();
    for (const seat of loadedSeats) seatsByIndex.set(Number(seat.seatIndex), seat);
    const maxSeatIndex = loadedSeats.reduce((max, seat) => Math.max(max, Number(seat.seatIndex) || 0), -1);
    const stableSeatCount = Math.max(maxSeatIndex + 1, loadedSeats.length, Math.max(0, Number(room.seatCount) || 0));
    room.seats = Array.from({ length: stableSeatCount }, (_, seatIndex) => {
      const existing = seatsByIndex.get(seatIndex);
      if (existing) return existing;
      return this.seatsRepo.create({
        roomId: id,
        seatIndex,
        isHostSeat: seatIndex === 0,
        status: SeatStatus.EMPTY,
        userId: null,
        isMuted: false,
        isModeratorMuted: false,
      });
    });
    room.moderators = loadedModerators;
    // Resolve the account-wide agency club identity once for every participant in this room.
    const clubUserIds = [...new Set([room.hostId, ...(loadedSeats || []).map((seat: any) => seat.userId)].filter(Boolean))];
    const clubBadgeRows = clubUserIds.length ? await this.dataSource.query(
      "SELECT DISTINCT ON (x.\"userId\") x.\"userId\", x.\"agencyId\", x.\"agencyName\", x.role, u.gender\nFROM (\n  SELECT a.\"ownerId\" AS \"userId\", a.id AS \"agencyId\", a.name AS \"agencyName\", 'owner' AS role, 0 AS priority\n  FROM agencies a WHERE a.\"ownerId\" = ANY($1::uuid[]) AND a.status = 'active'\n  UNION ALL\n  SELECT am.\"userId\", a.id AS \"agencyId\", a.name AS \"agencyName\",\n    CASE WHEN am.role = 'host' THEN 'host' WHEN am.role = 'owner' THEN 'owner'\n         WHEN am.role = 'manager' THEN 'manager' WHEN am.role = 'member' THEN 'member' ELSE 'staff' END AS role,\n    CASE WHEN am.role = 'host' THEN 1 WHEN am.role = 'owner' THEN 0\n         WHEN am.role = 'manager' THEN 2 WHEN am.role = 'member' THEN 3 ELSE 4 END AS priority\n  FROM agency_members am JOIN agencies a ON a.id = am.\"agencyId\"\n  WHERE am.\"userId\" = ANY($1::uuid[]) AND am.status = 'active'\n    AND am.\"isActive\" = true AND a.status = 'active' AND a.id = $2\n    AND am.role IN ('owner','manager','host','member')\n) x JOIN users u ON u.id = x.\"userId\"\nORDER BY x.\"userId\", x.priority",
      [clubUserIds, room.agencyId || null],
    ) : [];
    const clubBadgeMap = new Map<string, any>();
    for (const row of clubBadgeRows || []) {
      const sameAgencyRoom = !!room.agencyId && String(row.agencyId) === String(room.agencyId);
      const female = String(row.gender || '').toLowerCase() === 'female';
      let label: string | null = null;
      // Leaders keep their title in every room; host / supervisor labels are room-scoped.
      if (row.role === 'owner') {
        label = 'قائد وكالة ' + row.agencyName;
      } else if (sameAgencyRoom && row.role === 'host') {
        label = female ? 'مضيفة' : 'مضيف';
      } else if (sameAgencyRoom && (row.role === 'manager' || row.role === 'staff')) {
        label = female ? 'مشرفة' : 'مشرف';
      }
      clubBadgeMap.set(row.userId, {
        agencyId: row.agencyId, agencyName: row.agencyName,
        role: row.role, gender: row.gender || null, label,
      });
    }
    if (room.host) (room.host as any).agencyClub = clubBadgeMap.get(room.hostId) || null;
    for (const seat of loadedSeats as any[]) if (seat.user) seat.user.agencyClub = clubBadgeMap.get(seat.userId) || null;
    await this.assertAgencyRoomActive(room);
    // Respect host-configured size (guest mics + host seat). Never force back to default 11.
    // Normalize legacy counts with a compare-and-set update: a stale getRoom()
    // snapshot must not overwrite a newer resize committed while this request ran.
    let desiredSeatCount = normalizeRoomSeatCount(room.seatCount);
    if (room.seatCount !== desiredSeatCount) {
      const observedSeatCount = room.seatCount;
      await this.roomsRepo.update(
        { id, seatCount: observedSeatCount },
        { seatCount: desiredSeatCount },
      );
      const latest = await this.roomsRepo.findOne({
        where: { id },
        select: ['id', 'seatCount'],
      });
      desiredSeatCount = normalizeRoomSeatCount(latest?.seatCount ?? desiredSeatCount);
      room.seatCount = desiredSeatCount;
    }
    const existingIndices = new Set((room.seats || []).map((seat) => seat.seatIndex));
    const missingSeats: Partial<RoomSeat>[] = [];
    for (let index = 0; index < desiredSeatCount; index++) {
      if (!existingIndices.has(index)) {
        missingSeats.push({
          roomId: id,
          seatIndex: index,
          isHostSeat: index === 0,
          status: SeatStatus.EMPTY,
          userId: null,
        });
      }
    }
    if (missingSeats.length) {
      await this.seatsRepo
        .createQueryBuilder()
        .insert()
        .into(RoomSeat)
        .values(missingSeats)
        .orIgnore()
        .execute();
      room.seats = await this.seatsRepo.find({
        where: { roomId: id },
        relations: ['user', 'user.profile'],
        order: { seatIndex: 'ASC' },
      });
    }
    // Hide leftover seats outside the configured capacity (e.g. after shrink).
    if (Array.isArray(room.seats)) {
      room.seats = room.seats.filter(
        (seat: RoomSeat) => seat != null && seat.seatIndex < desiredSeatCount,
      );
    }
    const giftCoins = await this.roomGiftCoinTotals([id]);

    // Room entry is latency-sensitive. The normal room-details path decorates every
    // seat with multiple cosmetic/ownership queries, which can turn a simple join
    // into dozens of DB round-trips. For the initial join response, return the same
    // relational room graph without those optional decorations; the UI can hydrate
    // cosmetics from the realtime/detail refresh after it is visible.
    if (options?.fast) {
      const { passwordHash: _passwordHash, ...safeRoom } = room as any;
      // Keep the fast join path, but include each seated user's equipped avatar wear.
      // Without this, the first room payload contains the face only and loses the frame
      // until a later full room refresh (especially noticeable in agency rooms).
      const fastUserIds: string[] = [];
      if (room.hostId) fastUserIds.push(room.hostId);
      for (const seat of room.seats || []) {
        const uid = seat?.userId || seat?.user?.id;
        if (uid) fastUserIds.push(uid);
      }
      const [fastVipMap, fastRanks, fastVipVisuals] = await Promise.all([
        this.vipMapForUsers(fastUserIds),
        this.displayRankMapForUsers(fastUserIds),
        this.vipVisualMapForUsers(fastUserIds),
      ]);
      const fastSeats = await Promise.all((room.seats || []).map(async (seat: any) => {
        const uid = seat?.userId || seat?.user?.id;
        return { ...seat, user: this.attachFrameFast(seat.user, fastVipMap.get(uid) || 0, fastRanks.get(uid) || null, fastVipVisuals.get(uid) || null) };
      }));
      const fastHost = this.attachFrameFast(room.host, fastVipMap.get(room.hostId) || 0, fastRanks.get(room.hostId) || null, fastVipVisuals.get(room.hostId) || null);
      return {
        ...safeRoom,
        host: fastHost,
        seats: fastSeats,
        seatCount: desiredSeatCount,
        // The Android room header reads displayRoomId (not the raw DB publicId).
        // Include it on the first fast payload instead of waiting for a later
        // decorated refresh to make the room ID appear.
        displayRoomId: room.publicId || null,
        roomLevel: this.computeRoomLevel(
          giftCoins.get(id) || 0,
          room.viewerCount || 0,
        ),
      };
    }

    const decorated = await this.decorateRoom(room);
    return {
      ...decorated,
      seatCount: desiredSeatCount,
      roomLevel: this.computeRoomLevel(
        giftCoins.get(id) || 0,
        room.viewerCount || 0,
      ),
    };
  }

  async getRoomForViewer(id: string, userId: string) {
    const room = await this.roomsRepo.findOne({ where: { id } });
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    if (!(room.isPublic && !room.hasPassword) &&
      room.hostId !== userId && room.activeHostId !== userId && room.cohostId !== userId) {
      const [access, seat, moderator] = await Promise.all([
        this.accessRepo.findOne({ where: { roomId: id, userId } }),
        this.seatsRepo.findOne({ where: { roomId: id, userId } }),
        this.modsRepo.findOne({ where: { roomId: id, userId } }),
      ]);
      if (!this.hasActiveAccess(access) && !seat && !moderator) {
        throw new ForbiddenException('Join this room before viewing its participants');
      }
    }
    // Send effective permissions for this viewer, not only the moderator roster.
    // This keeps agency owners and platform staff controls visible and aligned with
    // the same authorization rules enforced by the mutation endpoints.
    const [payload, viewerPermissions] = await Promise.all([
      // Viewers need the complete room/seat payload without the expensive
      // per-seat cosmetic decoration pass on every room refresh.
      this.getRoom(id, { fast: true }),
      this.getViewerRoomPermissions(room, userId),
    ]);
    return { ...payload, viewerPermissions };
  }

  private async getViewerRoomPermissions(room: Room, userId: string) {
    const all = {
      canManageMusic: true, canChangeFrames: true, canControlGames: true,
      canMute: true, canKick: true, canBan: true, canManageSeats: true,
      canInvite: true, canManageRoom: true,
    };
    if (room.hostId === userId || room.cohostId === userId || room.activeHostId === userId) {
      return all;
    }
    const staff = await this.platformStaffRole(userId);
    if (staff === 'super') return all;
    if (staff === 'manager') {
      return {
        canManageMusic: false, canChangeFrames: false, canControlGames: false,
        canMute: true, canKick: true, canBan: true, canManageSeats: true,
        canInvite: true, canManageRoom: false,
      };
    }
    if (room.agencyId) {
      const [membership, agency] = await Promise.all([
        this.agencyMembersRepo.findOne({
          where: {
            agencyId: room.agencyId,
            userId,
            isActive: true,
            status: AgencyMemberStatus.ACTIVE,
          },
        }),
        this.agenciesRepo.findOne({ where: { id: room.agencyId } }),
      ]);
      // Match the mutation authorization path: an agency's actual owner retains
      // room moderation even when their membership row is missing or stale.
      if (agency?.ownerId === userId
          || (membership && [AgencyRole.OWNER, AgencyRole.MANAGER].includes(membership.role))) {
        return all;
      }
    }
    const moderator = await this.modsRepo.findOne({ where: { roomId: room.id, userId } });
    return {
      canManageMusic: moderator?.canManageMusic === true,
      canChangeFrames: moderator?.canChangeFrames === true,
      canControlGames: moderator?.canControlGames === true,
      canMute: moderator?.canMute === true,
      canKick: moderator?.canKick === true,
      canBan: moderator?.canBan === true,
      canManageSeats: moderator?.canManageSeats === true,
      canInvite: moderator?.canInvite === true,
      canManageRoom: moderator?.canManageRoom === true,
    };
  }

  async join(roomId: string, userId: string, dto: JoinRoomDto) {
    const room = await this.roomsRepo
      .createQueryBuilder('r')
      .addSelect('r.passwordHash')
      .where('r.id = :id', { id: roomId })
      .getOne();
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    if (room.status === RoomStatus.CLOSED) {
      // Only the room host may reopen a closed session (go live again).
      if (room.hostId !== userId) {
        throw new BadRequestException('Room is closed');
      }
    }

    if (room.status === RoomStatus.LOCKED && room.hostId !== userId) {
      if (room.hasPassword && room.passwordHash) {
        if (!dto.password) throw new ForbiddenException('Password required');
        const ok = await bcrypt.compare(dto.password, room.passwordHash);
        if (!ok) throw new ForbiddenException('Invalid room password');
      } else {
        throw new ForbiddenException('Room is locked by host');
      }
    }

    const [ban, existingAccess] = await Promise.all([
      this.bansRepo.findOne({ where: { roomId, userId } }),
      this.accessRepo.findOne({ where: { roomId, userId } }),
    ]);
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('You are banned from this room');
    }

    if (
      room.hasPassword &&
      room.hostId !== userId &&
      room.status !== RoomStatus.LOCKED
    ) {
      if (!dto.password || !room.passwordHash) {
        throw new ForbiddenException('Password required');
      }
      const ok = await bcrypt.compare(dto.password, room.passwordHash);
      if (!ok) throw new ForbiddenException('Invalid room password');
    }

    let priorAccess = existingAccess;
    if (
      priorAccess?.grantType === RoomAccessGrant.SESSION &&
      priorAccess.expiresAt &&
      priorAccess.expiresAt <= new Date()
    ) {
      await this.accessRepo.remove(priorAccess);
      priorAccess = null;
    }
    await this.chargeEntryFee(room, userId);
    const currentAccess =
      priorAccess ||
      (room.hostId !== userId
        ? await this.accessRepo.findOne({ where: { roomId, userId } })
        : null);
    if (currentAccess?.grantType === RoomAccessGrant.SESSION) {
      currentAccess.expiresAt = new Date(Date.now() + 12 * 60 * 60_000);
      await this.accessRepo.save(currentAccess);
    }
    if (!currentAccess && room.hostId !== userId) {
      await this.accessRepo.upsert(
        {
          roomId,
          userId,
          grantType: RoomAccessGrant.SESSION,
          coinsPaid: 0,
          expiresAt: new Date(Date.now() + 12 * 60 * 60_000),
        },
        ['roomId', 'userId'],
      );
    }

    // Socket.IO membership is the single source of truth for viewer counts.
    const seated = await this.seatsRepo.findOne({ where: { roomId, userId } });
    const isHost = room.hostId === userId;
    const canTakeHostSeat = isHost;

    // Host / active agency host owns seat 0 when joining/rejoining. Keep the
    // host seat repair and its broadcast inside the same room mutation queue as
    // guest seat changes so other clients never retain an old host-seat map.
    if (canTakeHostSeat) {
      await this.withRoomSeatMutationLock(roomId, async () => {
        if (room.agencyId || room.roomKind === RoomKind.AGENCY) {
          if (!room.agencyId) {
            throw new ForbiddenException('Agency room is unavailable');
          }
          await this.assertEligibleAgencyHost(room.agencyId, userId);
        }
        await this.occupyHostSeatLocked(roomId, userId);
        // Do not save the stale room snapshot loaded before the seat-map lock.
        await this.roomsRepo.update({ id: roomId }, {
          activeHostId: userId,
          status: RoomStatus.OPEN,
          emptySince: null,
          liveSessionStartedAt: room.liveSessionStartedAt || new Date(),
        });
        this.notifyRoomUpdated(roomId);
        await this.emitRoomSeatMap(roomId);
      });
    }

    const full = await this.getRoom(roomId, { fast: true });
    const canPublish =
      full.hostId === userId ||
      full.activeHostId === userId ||
      full.cohostId === userId ||
      (full.seats || []).some(
        (seat: RoomSeat) =>
          seat.userId === userId && !seat.isModeratorMuted,
      );
    // Real daily task: entered a voice room
    void this.tasksService
      .recordProgress(userId, 'rooms', 1, {
        roomId: room.id,
        agencyId: room.agencyId || undefined,
      })
      .catch(() => undefined);
    void this.tasksService
      .recordProgress(userId, 'host_visit', 1, {
        roomId: room.id,
        agencyId: room.agencyId || undefined,
      })
      .catch(() => undefined);
    // Agency host invite dwell: start timer if guest was invited today.
    if (!isHost) {
      void this.tasksService
        .maybeTrackRoomJoinForInvite({
          roomId: room.id,
          guestId: userId,
          roomHostId: room.hostId,
          activeHostId: room.activeHostId,
        })
        .catch(() => undefined);
      // Schedule completion check after dwell window (2 min).
      setTimeout(() => {
        void this.tasksService
          .tryCompleteRoomInviteReward({
            roomId: room.id,
            hostId: room.activeHostId || room.hostId,
            guestId: userId,
          })
          .catch(() => undefined);
      }, (120 + 2) * 1000);
    }
    void this.syncPersonalRoomEmptyState(roomId).catch(() => undefined);
    return this.buildRtcJoinPayload(userId, full, canPublish);
  }

  async issueZegoToken(roomId: string, userId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.status === RoomStatus.CLOSED) {
      throw new ForbiddenException('Room is closed');
    }
    await this.assertAgencyRoomActive(room);
    const [seat, access, ban] = await Promise.all([
      this.seatsRepo.findOne({ where: { roomId, userId } }),
      this.accessRepo.findOne({ where: { roomId, userId } }),
      this.bansRepo.findOne({ where: { roomId, userId } }),
    ]);
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('You are banned from this room');
    }
    const canEnter =
      room.hostId === userId ||
      room.activeHostId === userId ||
      room.cohostId === userId ||
      this.hasActiveAccess(access) ||
      !!seat;
    if (!canEnter) throw new ForbiddenException('Join the room before requesting an RTC token');
    const canPublish =
      room.hostId === userId ||
      room.activeHostId === userId ||
      room.cohostId === userId ||
      (!!seat && !seat.isModeratorMuted);
    const full = await this.getRoom(roomId);
    return this.buildRtcJoinPayload(userId, full, canPublish);
  }

  async setGiftSounds(roomId: string, actorId: string, enabled: boolean) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canManageRoom',
      'Room management permission is required',
    );
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    room.giftSoundsEnabled = enabled !== false;
    await this.saveRoomPreservingSeatCount(room);
    const payload = { roomId, giftSoundsEnabled: room.giftSoundsEnabled };
    this.realtimeGateway.emitToRoom(roomId, 'room:gift_sounds', payload);
    this.notifyRoomUpdated(roomId);
    return this.getRoom(roomId);
  }

  /** Mikoo RoomMore toggles that must sync for everyone in the room. */
  async setDisplaySettings(
    roomId: string,
    actorId: string,
    patch: {
      chatZoneEnabled?: boolean;
      charmEnabled?: boolean;
      bannerEnabled?: boolean;
      micInteractEnabled?: boolean;
      micRequestEnabled?: boolean;
      entryEffectsEnabled?: boolean;
      lowGiftEffectsEnabled?: boolean;
    },
  ) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canManageRoom',
      'Room management permission is required',
    );
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (typeof patch.micRequestEnabled === 'boolean' && room.hostId !== actorId) {
      throw new ForbiddenException('Only the room owner can change mic request mode');
    }
    if (typeof patch.chatZoneEnabled === 'boolean') {
      room.chatZoneEnabled = patch.chatZoneEnabled;
    }
    if (typeof patch.charmEnabled === 'boolean') {
      room.charmEnabled = patch.charmEnabled;
    }
    if (typeof patch.bannerEnabled === 'boolean') {
      room.bannerEnabled = patch.bannerEnabled;
    }
    if (typeof patch.micInteractEnabled === 'boolean') {
      room.micInteractEnabled = patch.micInteractEnabled;
    }
    if (typeof patch.micRequestEnabled === 'boolean') {
      room.micRequestEnabled = patch.micRequestEnabled;
    }
    if (typeof patch.entryEffectsEnabled === 'boolean') {
      room.entryEffectsEnabled = patch.entryEffectsEnabled;
    }
    if (typeof patch.lowGiftEffectsEnabled === 'boolean') {
      room.lowGiftEffectsEnabled = patch.lowGiftEffectsEnabled;
    }
    await this.saveRoomPreservingSeatCount(room);
    if (patch.micRequestEnabled === false) {
      await this.seatSignalsRepo.delete({ roomId, kind: RoomSeatSignalKind.REQUEST });
      this.realtimeGateway.emitToRoom(roomId, 'room:event', {
        roomId,
        event: 'room:seat_requests_cleared',
        payload: { roomId, reason: 'mic_request_disabled' },
        at: new Date().toISOString(),
      });
    }
    const payload = {
      roomId,
      chatZoneEnabled: room.chatZoneEnabled !== false,
      charmEnabled: room.charmEnabled !== false,
      bannerEnabled: room.bannerEnabled !== false,
      micInteractEnabled: room.micInteractEnabled !== false,
      micRequestEnabled: room.micRequestEnabled === true,
      entryEffectsEnabled: room.entryEffectsEnabled !== false,
      lowGiftEffectsEnabled: room.lowGiftEffectsEnabled !== false,
    };
    this.realtimeGateway.emitToRoom(roomId, 'room:display_settings', payload);
    this.notifyRoomUpdated(roomId);
    return this.getRoom(roomId);
  }

  private normalizeChatAutoClearMinutes(raw: unknown): number {
    const n = Math.floor(Number(raw));
    if (n === 1 || n === 5 || n === 10) return n;
    return 0;
  }

  /**
   * Staff wipe of the public chat screen for every device in the room.
   * Stamps DB chatClearedAt so late-joiners discard stale local caches.
   */
  async clearPublicChat(
    roomId: string,
    actorId: string,
    opts?: { auto?: boolean; displayName?: string | null },
  ) {
    if (!opts?.auto) {
      await this.assertModeratorPermission(
        roomId,
        actorId,
        'canManageRoom',
        'Room management permission is required',
      );
    }
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const now = new Date();
    room.chatClearedAt = now;
    await this.saveRoomPreservingSeatCount(room);

    let displayName = opts?.displayName || null;
    if (!displayName && actorId) {
      const actor = await this.usersRepo.findOne({ where: { id: actorId } });
      displayName =
        actor?.displayName || actor?.username || (opts?.auto ? 'النظام' : 'مشرف');
    }
    const payload = {
      userId: actorId || null,
      displayName: displayName || (opts?.auto ? 'النظام' : 'مشرف'),
      chatClearedAt: now.toISOString(),
      auto: !!opts?.auto,
      full: true,
    };
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:chat_cleared',
      payload,
      from: { userId: actorId || null, username: displayName || 'مشرف' },
      at: now.toISOString(),
    });
    this.notifyRoomUpdated(roomId);
    return {
      ok: true,
      roomId,
      chatClearedAt: now.toISOString(),
      chatAutoClearMinutes: room.chatAutoClearMinutes || 0,
    };
  }

  /** Cycle/set auto public-chat wipe interval (0 / 1 / 5 / 10 minutes). */
  async setChatAutoClearMinutes(
    roomId: string,
    actorId: string,
    minutes: number,
  ) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canManageRoom',
      'Room management permission is required',
    );
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    room.chatAutoClearMinutes = this.normalizeChatAutoClearMinutes(minutes);
    // Reset timer baseline so first auto wipe is after a full interval.
    if (room.chatAutoClearMinutes > 0) {
      room.chatClearedAt = new Date();
    }
    await this.saveRoomPreservingSeatCount(room);
    const payload = {
      roomId,
      chatAutoClearMinutes: room.chatAutoClearMinutes,
      chatClearedAt: room.chatClearedAt
        ? room.chatClearedAt.toISOString()
        : null,
    };
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:chat_auto_clear',
      payload,
      at: new Date().toISOString(),
    });
    this.notifyRoomUpdated(roomId);
    return this.getRoom(roomId);
  }

  /** Server-driven periodic wipe for rooms with chatAutoClearMinutes > 0. */
  private async sweepAutoChatClear() {
    if (!this.roomSchemaBootstrapReady) return;
    // This timer runs in every API replica. Use the shared JEHO maintenance lock
    // so room-chat cleanup cannot overlap schema changes on the same tables.
    const runner = this.dataSource.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      await runner.query("SET lock_timeout = '250ms'");
      await runner.query("SET statement_timeout = '15s'");
      locked = await tryAcquireJehoSchemaLock(runner);
      if (!locked) return;
      await this.sweepAutoChatClearOnce();
    } finally {
      if (locked) {
        await releaseJehoSchemaLock(runner).catch(() => undefined);
      }
      await runner.query('RESET lock_timeout').catch(() => undefined);
      await runner.query('RESET statement_timeout').catch(() => undefined);
      await runner.release().catch(() => undefined);
    }
  }

  private async sweepAutoChatClearOnce() {
    const rooms = await this.roomsRepo
      .createQueryBuilder('room')
      .select([
        'room.id',
        'room.chatAutoClearMinutes',
        'room.chatClearedAt',
        'room.activeHostId',
        'room.liveSessionStartedAt',
        'room.status',
      ])
      .where('room."chatAutoClearMinutes" > 0')
      .andWhere('room.status = :open', { open: RoomStatus.OPEN })
      .andWhere('room.activeHostId IS NOT NULL')
      .getMany();
    if (!rooms.length) return;
    const now = Date.now();
    for (const room of rooms) {
      const minutes = this.normalizeChatAutoClearMinutes(room.chatAutoClearMinutes);
      if (minutes <= 0) continue;

      // A room may remain marked OPEN with a stale activeHostId after everyone
      // has left. Do not stamp chatClearedAt or save the room in that state:
      // repeated idle writes create avoidable PostgreSQL dead tuples and WAL.
      // Presence uses the same seats + live session grants + viewer count
      // definition as the room empty-state lifecycle.
      const livePresence = await this.countLivePresence(room.id);
      if (livePresence <= 0) continue;

      const base = room.chatClearedAt
        ? room.chatClearedAt.getTime()
        : room.liveSessionStartedAt
          ? room.liveSessionStartedAt.getTime()
          : 0;
      if (base <= 0) {
        // First enable without baseline: stamp now so next tick waits full interval.
        await this.roomsRepo.update(room.id, { chatClearedAt: new Date(now) });
        continue;
      }
      if (now - base < minutes * 60_000) continue;
      try {
        await this.clearPublicChat(room.id, room.activeHostId || '', {
          auto: true,
          displayName: 'تنظيف تلقائي',
        });
      } catch (err) {
        this.log.warn(
          `auto clear ${room.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async setPassword(roomId: string, actorId: string, locked: boolean, password?: string) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canManageRoom',
      'Room management permission is required',
    );
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.roomKind === RoomKind.AGENCY || room.agencyId) {
      throw new ForbiddenException('Agency rooms are always public and password-free');
    }
    if (locked) {
      if (!password || !String(password).trim()) {
        throw new BadRequestException('أدخل كلمة سر لقفل الغرفة');
      }
      room.status = RoomStatus.LOCKED;
      room.hasPassword = true;
      room.passwordHash = await bcrypt.hash(String(password).trim(), 10);
    } else {
      room.status = RoomStatus.OPEN;
      room.hasPassword = false;
      room.passwordHash = null;
    }
    await this.saveRoomPreservingSeatCount(room);
    this.emitRoomEvent(roomId, 'room:lock_changed', {
      locked: !!locked,
      hasPassword: !!room.hasPassword,
      status: room.status,
    });
    this.notifyRoomUpdated(roomId);
    return this.getRoom(roomId);
  }

  async lockSeat(roomId: string, actorId: string, seatIndex: number, locked: boolean) {
    return this.withRoomSeatMutationLock(roomId, () =>
      this.lockSeatLocked(roomId, actorId, seatIndex, locked),
    );
  }

  private async lockSeatLocked(roomId: string, actorId: string, seatIndex: number, locked: boolean) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canManageSeats',
      'Seat management permission is required',
    );
    const seat = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      const current = await manager.findOne(RoomSeat, {
        where: { roomId, seatIndex },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current) throw new NotFoundException('Seat not found');
      if (current.isHostSeat || current.seatIndex === 0) {
        throw new ForbiddenException('Host seat cannot be locked or cleared');
      }
      if (locked) {
        if (current.userId && current.userId !== actorId) {
          throw new ConflictException('Cannot lock occupied seat');
        }
        current.userId = null;
        current.isMuted = false;
        current.isModeratorMuted = false;
        current.status = SeatStatus.LOCKED;
      } else {
        current.status = SeatStatus.EMPTY;
      }
      return manager.save(RoomSeat, current);
    });
    this.emitRoomEvent(roomId, 'room:seat_locked', {
      seatIndex,
      locked,
      status: seat.status,
      userId: seat.userId,
    });
    this.notifyRoomUpdated(roomId);
    return this.getRoom(roomId);
  }

  async resizeSeats(roomId: string, actorId: string, seatCount: number) {
    return this.withRoomSeatMutationLock(roomId, () => this.resizeSeatsLocked(roomId, actorId, seatCount));
  }

  private async resizeSeatsLocked(roomId: string, actorId: string, seatCount: number) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canManageRoom',
      'Room management permission is required',
    );
    const target = normalizeRoomSeatCount(seatCount);

    // Resizing changes the grid, not a member's microphone session. Keep all
    // occupants when they fit, compact them in stable order (host first), and
    // reject a capacity smaller than the occupied-seat count without evicting anyone.
    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      const seatsRepo = manager.getRepository(RoomSeat);
      const roomsRepo = manager.getRepository(Room);
      const managedRoom = await roomsRepo.findOne({
        where: { id: roomId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!managedRoom) throw new NotFoundException('Room not found');

      const existing = await seatsRepo.find({
        where: { roomId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const occupied = existing
        .filter((seat) => !!seat.userId)
        .sort((a, b) => {
          if (a.userId === managedRoom.hostId) return -1;
          if (b.userId === managedRoom.hostId) return 1;
          return Number(a.seatIndex) - Number(b.seatIndex);
        });
      if (occupied.length > target) {
        throw new ConflictException(
          'لا يمكن تقليل المقاعد إلى أقل من عدد المستخدمين الجالسين حالياً',
        );
      }

      // Keep every occupant on their current microphone whenever that index
      // still exists in the resized grid. Only users on removed indexes move,
      // and they move to the lowest available non-locked seats in stable order.
      const byIndex = new Map(existing.map((seat) => [Number(seat.seatIndex), seat]));
      const reservedIndexes = new Set(
        occupied
          .map((seat) => Number(seat.seatIndex))
          .filter((index) => index >= 0 && index < target),
      );
      const availableIndexes = existing
        .filter((seat) => Number(seat.seatIndex) < target
          && !reservedIndexes.has(Number(seat.seatIndex))
          && seat.status !== SeatStatus.LOCKED)
        .map((seat) => Number(seat.seatIndex))
        .sort((a, b) => a - b);
      const assignments = occupied.map((seat) => {
        const currentIndex = Number(seat.seatIndex);
        const seatIndex = currentIndex >= 0 && currentIndex < target
          ? currentIndex
          : availableIndexes.shift();
        if (seatIndex == null) {
          throw new ConflictException(
            'لا توجد مقاعد متاحة لنقل جميع المستخدمين بعد تقليل السعة',
          );
        }
        // Snapshot values before clearing user IDs to satisfy the unique index.
        return {
          userId: seat.userId!,
          isMuted: !!seat.isMuted,
          isModeratorMuted: !!seat.isModeratorMuted,
          status: seat.status,
          seatIndex,
        };
      });
      for (let index = 0; index < target; index++) {
        if (!byIndex.has(index)) {
          const created = seatsRepo.create({
            roomId,
            seatIndex: index,
            isHostSeat: index === 0,
            status: SeatStatus.EMPTY,
            userId: null,
            isMuted: false,
            isModeratorMuted: false,
          });
          existing.push(created);
          byIndex.set(index, created);
        }
      }
      existing.sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));

      // Clear IDs and persist first to respect the room/user unique index while
      // occupants are moved. Their mute flags and mic intent are restored below.
      for (const seat of existing) {
        seat.userId = null;
        seat.isMuted = false;
        seat.isModeratorMuted = false;
        seat.isHostSeat = Number(seat.seatIndex) === 0;
        if (seat.status !== SeatStatus.LOCKED) seat.status = SeatStatus.EMPTY;
      }
      await seatsRepo.save(existing);

      for (const assignment of assignments) {
        const seat = byIndex.get(assignment.seatIndex)!;
        seat.userId = assignment.userId;
        seat.isMuted = assignment.isMuted;
        seat.isModeratorMuted = assignment.isModeratorMuted;
        seat.isHostSeat = assignment.seatIndex === 0;
        seat.status = assignment.isMuted || assignment.isModeratorMuted
          || assignment.status === SeatStatus.MUTED
          ? SeatStatus.MUTED
          : SeatStatus.OCCUPIED;
      }
      await seatsRepo.save(existing.filter((seat) => Number(seat.seatIndex) < target));
      const remove = existing.filter((seat) => Number(seat.seatIndex) >= target);
      if (remove.length) await seatsRepo.remove(remove);

      managedRoom.seatCount = target;
      await roomsRepo.save(managedRoom);
    });

    // A single committed authoritative snapshot updates every client. No
    // seat_left event is emitted for users whose seat index was compacted.
    this.emitRoomEvent(roomId, 'room:seats_resized', { seatCount: target });
    this.notifyRoomUpdated(roomId);
    return this.emitRoomSeatMap(roomId);
  }

  private async seatRequestItems(roomId: string) {
    await this.seatSignalsRepo
      .createQueryBuilder()
      .delete()
      .where('"roomId" = :roomId', { roomId })
      .andWhere('"expiresAt" <= NOW()')
      .execute();
    const rows = await this.seatSignalsRepo.find({
      where: { roomId, kind: RoomSeatSignalKind.REQUEST },
      order: { createdAt: 'ASC' },
    });
    const users = await Promise.all(
      rows.map((row) => this.usersRepo.findOne({ where: { id: row.userId } })),
    );
    return rows.map((row, index) => ({
      userId: row.userId,
      seatIndex: row.seatIndex,
      displayName: row.displayName || users[index]?.displayName || users[index]?.username || 'Guest',
      avatarUrl: users[index]?.avatarUrl || null,
      at: row.createdAt.toISOString(),
    }));
  }

  private async assertMicRequestPermission(roomId: string, actorId: string, message: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const permissions = await this.getViewerRoomPermissions(room, actorId);
    if (!permissions.canInvite && !permissions.canManageSeats) {
      throw new ForbiddenException(message);
    }
  }

  async listSeatRequests(roomId: string, actorId: string) {
    await this.assertMicRequestPermission(
      roomId,
      actorId,
      'Mic invitation permission is required',
    );
    return { items: await this.seatRequestItems(roomId) };
  }

  async inviteToSeat(
    roomId: string,
    actorId: string,
    targetUserId: string,
    requestedSeatIndex?: number | null,
  ) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canInvite',
      'Mic invitation permission is required',
    );
    await this.assertCanTargetUser(roomId, actorId, targetUserId);
    const [occupied, access, room, ban] = await Promise.all([
      this.seatsRepo.findOne({ where: { roomId, userId: targetUserId } }),
      this.accessRepo.findOne({ where: { roomId, userId: targetUserId } }),
      this.roomsRepo.findOne({ where: { id: roomId } }),
      this.bansRepo.findOne({ where: { roomId, userId: targetUserId } }),
    ]);
    if (!room) throw new NotFoundException('Room not found');
    if (!this.hasActiveAccess(access) && !occupied && room.hostId !== targetUserId) {
      throw new ForbiddenException('User is not currently joined to this room');
    }
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('User is banned from this room');
    }
    if (occupied) throw new ConflictException('User is already on a seat');
    let seat = requestedSeatIndex != null
      ? await this.seatsRepo.findOne({ where: { roomId, seatIndex: requestedSeatIndex } })
      : null;
    if (!seat) {
      seat = await this.seatsRepo
        .createQueryBuilder('seat')
        .where('seat.roomId = :roomId', { roomId })
        .andWhere('seat.userId IS NULL')
        .andWhere('seat.status != :locked', { locked: SeatStatus.LOCKED })
        .andWhere('seat.isHostSeat = false')
        .orderBy('seat.seatIndex', 'ASC')
        .getOne();
    }
    if (
      !seat ||
      seat.isHostSeat ||
      seat.seatIndex === 0 ||
      seat.userId ||
      seat.status === SeatStatus.LOCKED
    ) {
      throw new BadRequestException('No free seat available');
    }
    let invite = await this.seatSignalsRepo.findOne({
      where: { roomId, userId: targetUserId, kind: RoomSeatSignalKind.INVITE },
    });
    if (!invite) {
      invite = this.seatSignalsRepo.create({
        roomId,
        userId: targetUserId,
        kind: RoomSeatSignalKind.INVITE,
      });
    }
    invite.seatIndex = seat.seatIndex;
    invite.createdById = actorId;
    invite.displayName = null;
    invite.expiresAt = new Date(Date.now() + 60_000);
    invite = await this.seatSignalsRepo.save(invite);
    this.realtimeGateway.emitToUser(targetUserId, 'room:event', {
      roomId,
      event: 'room:seat_invited',
      payload: { roomId, userId: targetUserId, seatIndex: seat.seatIndex },
      at: new Date().toISOString(),
    });
    // Also fan-out on the room channel so in-room clients never miss the invite.
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:seat_invited',
      payload: { roomId, userId: targetUserId, seatIndex: seat.seatIndex },
      at: new Date().toISOString(),
    });
    return {
      invited: true,
      userId: invite.userId,
      seatIndex: invite.seatIndex,
      invitedBy: invite.createdById,
      expiresAt: invite.expiresAt,
    };
  }

  async respondToSeatInvite(roomId: string, userId: string, accept: boolean) {
    const invite = await this.seatSignalsRepo.findOne({
      where: { roomId, userId, kind: RoomSeatSignalKind.INVITE },
    });
    if (!invite || invite.expiresAt.getTime() < Date.now()) {
      if (invite) await this.seatSignalsRepo.remove(invite);
      throw new BadRequestException('Seat invitation expired');
    }
    await this.seatSignalsRepo.remove(invite);
    if (!accept) return this.getRoom(roomId);
    if (!invite.createdById) throw new BadRequestException('Invalid seat invitation');
    return this.approveSeat(roomId, invite.createdById, userId, invite.seatIndex, true);
  }

  async raiseHand(
    roomId: string,
    userId: string,
    raised: boolean,
    seatIndex?: number | null,
  ) {
    const room = await this.getRoom(roomId);
    const [access, occupied, ban] = await Promise.all([
      this.accessRepo.findOne({ where: { roomId, userId } }),
      this.seatsRepo.findOne({ where: { roomId, userId } }),
      this.bansRepo.findOne({ where: { roomId, userId } }),
    ]);
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('You are banned from this room');
    }
    if (!this.hasActiveAccess(access) && !occupied && room.hostId !== userId) {
      throw new ForbiddenException('Join the room before requesting a mic seat');
    }
    if (!raised) {
      await this.seatSignalsRepo.delete({
        roomId,
        userId,
        kind: RoomSeatSignalKind.REQUEST,
      });
      this.realtimeGateway.emitToRoom(roomId, 'room:event', {
        roomId,
        event: 'room:hand_lowered',
        payload: { roomId, userId },
        at: new Date().toISOString(),
      });
      return {
        roomId,
        userId,
        raised: false,
        requests: await this.seatRequestItems(roomId),
      };
    }

    if (room.hostId === userId) {
      return { roomId, userId, raised: false, message: 'Host does not need to request a seat' };
    }
    if (occupied) {
      throw new ConflictException('User is already on a seat');
    }

    const user = await this.usersRepo.findOne({ where: { id: userId } });
    const displayName = user?.displayName || user?.username || 'Guest';
    let saved = await this.seatSignalsRepo.findOne({
      where: { roomId, userId, kind: RoomSeatSignalKind.REQUEST },
    });
    if (!saved) {
      saved = this.seatSignalsRepo.create({
        roomId,
        userId,
        kind: RoomSeatSignalKind.REQUEST,
      });
    }
    saved.seatIndex =
      seatIndex != null && Number.isFinite(Number(seatIndex)) ? Number(seatIndex) : null;
    saved.displayName = displayName;
    saved.createdById = userId;
    saved.expiresAt = new Date(Date.now() + 10 * 60_000);
    saved = await this.seatSignalsRepo.save(saved);
    const req = {
      userId,
      seatIndex: saved.seatIndex,
      displayName,
      at: saved.createdAt.toISOString(),
    };
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:hand_raised',
      payload: { roomId, ...req },
      at: req.at,
    });
    return {
      roomId,
      userId,
      raised: true,
      request: req,
      requests: await this.seatRequestItems(roomId),
    };
  }

  async approveSeat(
    roomId: string,
    actorId: string,
    targetUserId: string,
    seatIndex?: number | null,
    invited = false,
  ) {
    return this.withRoomSeatMutationLock(roomId, () =>
      this.approveSeatLocked(roomId, actorId, targetUserId, seatIndex, invited),
    );
  }

  private async approveSeatLocked(
    roomId: string,
    actorId: string,
    targetUserId: string,
    seatIndex?: number | null,
    invited = false,
  ) {
    await this.assertMicRequestPermission(
      roomId,
      actorId,
      'Mic request approval permission is required',
    );
    const pending = await this.seatSignalsRepo.findOne({
      where: { roomId, userId: targetUserId, kind: RoomSeatSignalKind.REQUEST },
    });
    if (!pending && !invited) {
      throw new BadRequestException('No pending mic request for this user');
    }
    const [targetAccess, existingSeat, room] = await Promise.all([
      this.accessRepo.findOne({ where: { roomId, userId: targetUserId } }),
      this.seatsRepo.findOne({ where: { roomId, userId: targetUserId } }),
      this.roomsRepo.findOne({ where: { id: roomId } }),
    ]);
    if (!room) throw new NotFoundException('Room not found');
    if (
      !this.hasActiveAccess(targetAccess) &&
      !existingSeat &&
      room.hostId !== targetUserId
    ) {
      throw new ForbiddenException('User is no longer in this room');
    }
    const preferred =
      seatIndex != null && Number.isFinite(Number(seatIndex))
        ? Number(seatIndex)
        : pending?.seatIndex ?? null;

    // Resolve identity before the locked write; post-commit profile I/O can reorder
    // approved-seat events relative to a user's immediate seat switch or leave.
    const approvedIdentity = await this.memberIdentity(targetUserId);
    const target = await this.dataSource.transaction(async (manager) => {
      // Approval/assignment must serialize with the target user's own seat and mic writes.
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${targetUserId}`],
      );
      const seats = await manager.find(RoomSeat, {
        where: { roomId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      // Preserve the user's prior mute intent on a seat switch. A first-time
      // invitation has no previous seat and therefore starts with an open mic.
      const previousSeats = seats.filter((seat) => seat.userId === targetUserId);
      const preserveMuted = previousSeats.some((seat) => seat.isMuted);
      const preserveModeratorMuted = previousSeats.some((seat) => seat.isModeratorMuted);
      let selected =
        preferred != null ? seats.find((seat) => seat.seatIndex === preferred) : null;
      if (
        !selected ||
        selected.isHostSeat ||
        selected.seatIndex === 0 ||
        selected.status === SeatStatus.LOCKED ||
        (selected.userId && selected.userId !== targetUserId)
      ) {
        selected =
          seats.find(
            (seat) =>
              seat.seatIndex !== 0 &&
              !seat.isHostSeat &&
              seat.status !== SeatStatus.LOCKED &&
              (!seat.userId || seat.userId === targetUserId),
          ) || null;
      }
      if (!selected) throw new BadRequestException('No free seat available');
      await manager.update(
        RoomSeat,
        { roomId, userId: targetUserId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      selected.userId = targetUserId;
      selected.status = SeatStatus.OCCUPIED;
      selected.isMuted = preserveMuted;
      selected.isModeratorMuted = preserveModeratorMuted;
      selected.status = preserveMuted || preserveModeratorMuted
        ? SeatStatus.MUTED
        : SeatStatus.OCCUPIED;
      return manager.save(RoomSeat, selected);
    });
    this.notifyRoomUpdated(roomId);
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:seat_approved',
      payload: {
        roomId,
        ...approvedIdentity,
        userId: targetUserId,
        seatIndex: target.seatIndex,
        status: target.status,
        isMuted: !!target.isMuted,
        isModeratorMuted: !!target.isModeratorMuted,
      },
      at: new Date().toISOString(),
    });
    void this.seatSignalsRepo.delete({ roomId, userId: targetUserId }).catch(() => undefined);
    return this.emitRoomSeatMap(roomId);
  }

  async rejectSeat(roomId: string, actorId: string, targetUserId: string) {
    await this.assertMicRequestPermission(
      roomId,
      actorId,
      'Mic request approval permission is required',
    );
    await this.seatSignalsRepo.delete({
      roomId,
      userId: targetUserId,
      kind: RoomSeatSignalKind.REQUEST,
    });
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:seat_rejected',
      payload: { roomId, userId: targetUserId },
      at: new Date().toISOString(),
    });
    return {
      rejected: true,
      userId: targetUserId,
      requests: await this.seatRequestItems(roomId),
    };
  }

  async setMic(roomId: string, actorId: string, muted: boolean, targetUserId?: string) {
    return this.withRoomSeatMutationLock(roomId, () => this.setMicLocked(roomId, actorId, muted, targetUserId));
  }

  private async setMicLocked(roomId: string, actorId: string, muted: boolean, targetUserId?: string) {
    const effectiveUserId =
      targetUserId && String(targetUserId).trim() ? String(targetUserId).trim() : actorId;
    const moderatingOther = effectiveUserId !== actorId;
    if (moderatingOther) {
      await this.assertModeratorPermission(
        roomId,
        actorId,
        'canMute',
        'لا تملك صلاحية كتم المايك',
      );
      await this.assertCanTargetUser(roomId, actorId, effectiveUserId);
    }
    // Serialize mute writes with takeSeat/leaveSeat for this exact user. Without
    // the shared advisory lock, saving a stale RoomSeat entity can resurrect the
    // user's previous seat after a concurrent seat hop.
    const seat = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${effectiveUserId}`],
      );
      const currentSeats = await manager.find(RoomSeat, {
        where: { roomId, userId: effectiveUserId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (currentSeats.length === 0) {
        // Never report a successful mic toggle for an audience member. The Android
        // client can otherwise show "mic on" while no authoritative seat exists.
        if (moderatingOther) {
          throw new BadRequestException('المستخدم ليس على المايك حالياً');
        }
        throw new BadRequestException('يجب الصعود على مقعد قبل فتح أو كتم المايك');
      }
      if (!moderatingOther && !muted
          && currentSeats.some((currentSeat) => currentSeat.isModeratorMuted)) {
        throw new ForbiddenException('يحتاج المضيف أو المشرف لفك كتم المايك أولاً');
      }
      // Repair duplicate stale rows and keep both persisted state fields aligned.
      // The client uses status as well as isMuted when drawing occupied/muted seats.
      for (const currentSeat of currentSeats) {
        if (moderatingOther) {
          // Moderator mute is a separate restriction, not the user's own mute.
          // Preserve isMuted so opening the moderator restriction never forces
          // a user who chose silence to publish audio unexpectedly.
          currentSeat.isModeratorMuted = !!muted;
        } else {
          currentSeat.isMuted = !!muted;
        }
        if (currentSeat.status !== SeatStatus.LOCKED) {
          currentSeat.status = currentSeat.isMuted || currentSeat.isModeratorMuted
            ? SeatStatus.MUTED
            : SeatStatus.OCCUPIED;
        }
      }
      const savedSeats = await manager.save(RoomSeat, currentSeats);
      return savedSeats[0] ?? null;
    });
    if (!seat) {
      if (moderatingOther) {
        throw new BadRequestException('المستخدم ليس على المايك حالياً');
      }
      return { roomId, userId: effectiveUserId, muted: !!muted };
    }
    if (moderatingOther && muted) {
      await this.recordAgencyModerationAction(roomId, actorId, effectiveUserId, 'mute', 'moderator_mute');
    }
    // Admin mute is flag-only — do not eject from Zego (kick/ban still eject).
    this.notifyRoomUpdated(roomId);
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:mic_changed',
      payload: {
        roomId,
        userId: effectiveUserId,
        muted: !!seat.isMuted,
        moderatorMuted: !!seat.isModeratorMuted,
      },
      at: new Date().toISOString(),
    });
    return {
      roomId,
      userId: effectiveUserId,
      muted: !!seat.isMuted,
      moderatorMuted: !!seat.isModeratorMuted,
    };
  }

  async leave(roomId: string, userId: string) {
    return this.withRoomSeatMutationLock(roomId, () => this.leaveLocked(roomId, userId));
  }

  private async leaveLocked(roomId: string, userId: string) {
    const roomBefore = await this.roomsRepo.findOne({ where: { id: roomId } });
    const wasSeated = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      const currentSeat = await manager.findOne(RoomSeat, {
        where: { roomId, userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (currentSeat) {
        currentSeat.userId = null;
        currentSeat.status = SeatStatus.EMPTY;
        currentSeat.isMuted = false;
        currentSeat.isModeratorMuted = false;
        await manager.save(RoomSeat, currentSeat);
      }
      return currentSeat ? { seatIndex: currentSeat.seatIndex } : null;
    });
    await this.seatSignalsRepo.delete({ roomId, userId });
    await this.accessRepo.delete({
      roomId,
      userId,
      grantType: RoomAccessGrant.SESSION,
    });
    const room = roomBefore || (await this.roomsRepo.findOne({ where: { id: roomId } }));
    if (room) {
      const priorActiveHostId = room.activeHostId;
      if (room.activeHostId === userId) {
        // Host left the app UI / mic — keep the live session alive.
        // Only POST /rooms/:id/close (إنهاء البث) clears activeHostId.
        // Client already logs out of Zego so minutes are not billed.
        this.realtimeGateway.emitToRoom(roomId, 'room:event', {
          roomId,
          event: 'room:host_away',
          payload: { roomId, userId, activeHostId: room.activeHostId },
          at: new Date().toISOString(),
        });
        this.notifyRoomUpdated(roomId);
      }
      // Complete invite reward if guest already fulfilled dwell before leaving.
      if (room.hostId !== userId) {
        void this.tasksService
          .maybeCompleteInviteOnLeave({
            roomId,
            guestId: userId,
            roomHostId: room.hostId,
            activeHostId: priorActiveHostId,
          })
          .catch(() => undefined);
      }
    }
    this.notifyRoomUpdated(roomId);
    if (wasSeated) {
      const leavingIdentity = await this.memberIdentity(userId);
      this.realtimeGateway.emitToRoom(roomId, 'room:event', {
        roomId,
        event: 'room:seat_left',
        payload: { roomId, ...leavingIdentity, userId, seatIndex: wasSeated.seatIndex },
        at: new Date().toISOString(),
      });
    }
    // Top-level + nested leave so Android viewer strip updates without waiting for poll.
    this.realtimeGateway.emitToRoom(roomId, 'room:user_left', {
      roomId,
      userId,
    });
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:user_left',
      payload: { roomId, userId },
      at: new Date().toISOString(),
    });
    // Leaving/kicking a seated member is a seat-map mutation too. Send the
    // complete committed roster after the immediate partial leave event.
    if (wasSeated) await this.emitRoomSeatMap(roomId);
    void this.realtimeGateway.broadcastRoomPresence(roomId).catch(() => undefined);
    void this.syncPersonalRoomEmptyState(roomId).catch(() => undefined);
    return { left: true };
  }

  /**
   * Hostess invites a new male into her room for the 40◆ / 2-minute dwell reward.
   */
  async inviteGuestForTaskReward(roomId: string, hostId: string, guestId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    const isRoomHost =
      room.hostId === hostId ||
      room.activeHostId === hostId ||
      room.cohostId === hostId;
    if (!isRoomHost) {
      throw new ForbiddenException('فقط مضيفة الغرفة يمكنها الدعوة للمهمة');
    }
    const access = await this.accessRepo.findOne({ where: { roomId, userId: guestId } });
    const seated = await this.seatsRepo.findOne({ where: { roomId, userId: guestId } });
    const alreadyIn = !!seated || this.hasActiveAccess(access);
    return this.tasksService.inviteGuestForRoomReward({
      roomId,
      hostId,
      guestId,
      guestAlreadyInRoom: alreadyIn,
    });
  }

  /** Room owner/moderator directly assigns an in-room audience member to a mic. */
  async assignSeat(roomId: string, actorId: string, targetUserId: string, seatIndex?: number | null) {
    await this.assertMicRequestPermission(
      roomId,
      actorId,
      'Mic seat management permission is required',
    );
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const [access, existingSeat, ban] = await Promise.all([
      this.accessRepo.findOne({ where: { roomId, userId: targetUserId } }),
      this.seatsRepo.findOne({ where: { roomId, userId: targetUserId } }),
      this.bansRepo.findOne({ where: { roomId, userId: targetUserId } }),
    ]);
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('المستخدم محظور من هذه الغرفة');
    }
    if (!this.hasActiveAccess(access) && !existingSeat && room.hostId !== targetUserId) {
      throw new ForbiddenException('يجب أن يكون المستخدم داخل الغرفة أولاً');
    }
    // Reuse the same transactional seat assignment and realtime event path as approval.
    return this.approveSeat(roomId, actorId, targetUserId, seatIndex ?? null, true);
  }

  async takeSeat(roomId: string, userId: string, dto: TakeSeatDto) {
    return this.withRoomSeatMutationLock(roomId, () => this.takeSeatLocked(roomId, userId, dto));
  }

  private async takeSeatLocked(roomId: string, userId: string, dto: TakeSeatDto) {
    // Already joined via /join — do not re-require password (that blocked seat switches).
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    if (room.status === RoomStatus.CLOSED) throw new BadRequestException('Room is closed');
    const ban = await this.bansRepo.findOne({ where: { roomId, userId } });
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('You are banned from this room');
    }

    const isHost = room.hostId === userId;
    const alreadySeated = await this.seatsRepo.findOne({ where: { roomId, userId } });
    const viewerMicPermissions = room.micRequestEnabled === true
      ? await this.getViewerRoomPermissions(room, userId)
      : null;
    const canBypassMicRequest = isHost || (
      room.micRequestEnabled === true && (
        room.cohostId === userId || room.activeHostId === userId
        || viewerMicPermissions?.canInvite === true
        || viewerMicPermissions?.canManageSeats === true
      )
    );
    if (room.micRequestEnabled === true && !alreadySeated && !canBypassMicRequest) {
      throw new ForbiddenException('This room requires approval before taking a mic seat');
    }
    // Guests may only switch seats if already on mic; first seat requires host approval
    // unless the dashboard enables free mic (rooms.mic_without_host_approval).
    if (!isHost && !alreadySeated) {
      // Active agency members may take an open guest seat in their own agency room,
      // even when the global free-mic setting is disabled.
      let agencyMemberCanSit = false;
      if (room.agencyId || room.roomKind === RoomKind.AGENCY) {
        if (room.agencyId) {
          const membership = await this.dataSource.query(
            `SELECT id FROM agency_members
             WHERE "agencyId" = $1 AND "userId" = $2
               AND status = 'active' AND "isActive" = true
             LIMIT 1`,
            [room.agencyId, userId],
          );
          agencyMemberCanSit = membership.length > 0;
        }
      }
      // The room owner's request gate overrides agency membership and the global
      // free-mic setting. Only the host and explicitly authorized mic managers bypass it.
      const freeMic = room.micRequestEnabled === true
        ? canBypassMicRequest
        : (agencyMemberCanSit || await this.micWithoutHostApproval());
      if (!freeMic) {
        throw new ForbiddenException('Request mic access and wait for host approval');
      }
    }

    // Resolve profile data before acquiring the seat mutation slot. Awaiting this
    // lookup after commit allowed a later seat hop to broadcast first, then an older
    // seat event to arrive last and visually undo the latest position.
    const member = await this.memberIdentity(userId);
    const seated = await this.dataSource.transaction(async (manager) => {
      // A user can only occupy one seat; serialize concurrent hops across target rows.
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      // Read every stale/duplicate row under the same per-user lock. findOne() could
      // pick an arbitrary old seat and restore the wrong mute state during a rapid hop.
      const previousSeats = await manager.find(RoomSeat, {
        where: { roomId, userId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const preserveMuted = previousSeats.some((previousSeat) => previousSeat.isMuted);
      const preserveModeratorMuted = previousSeats.some(
        (previousSeat) => previousSeat.isModeratorMuted,
      );
      const seat = await manager.findOne(RoomSeat, {
        where: { roomId, seatIndex: dto.seatIndex },
        lock: { mode: 'pessimistic_write' },
      });
      if (!seat) throw new NotFoundException('Seat not found');
      if (!isHost && (seat.isHostSeat || seat.seatIndex === 0)) {
        throw new ForbiddenException('Host seat is reserved');
      }
      // Room owner may take any seat (including guest seats).
      if (seat.status === SeatStatus.LOCKED) {
        throw new ForbiddenException('Seat is locked');
      }
      if (seat.userId && seat.userId !== userId) {
        throw new ConflictException('Seat occupied');
      }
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
      seat.userId = userId;
      // A seat hop is not an implicit unmute or a moderator-unmute action.
      seat.isMuted = preserveMuted;
      seat.isModeratorMuted = preserveModeratorMuted;
      seat.status = preserveMuted || preserveModeratorMuted
        ? SeatStatus.MUTED
        : SeatStatus.OCCUPIED;
      return manager.save(RoomSeat, seat);
    });
    // Broadcast immediately after the committed seat mutation. Any secondary
    // room metadata write happens only after clients have received the seat event.
    this.emitRoomEvent(roomId, 'room:seat_taken', {
      ...member,
      userId,
      seatIndex: seated.seatIndex,
      status: seated.status,
      isMuted: !!seated.isMuted,
      isModeratorMuted: !!seated.isModeratorMuted,
    });
    this.notifyRoomUpdated(roomId);
    // Owner remains the live host for permissions; seat change only moves stage presence.
    if (isHost && room.activeHostId && room.activeHostId !== room.hostId) {
      room.activeHostId = room.hostId;
      await this.saveRoomPreservingSeatCount(room);
    }
    void this.seatSignalsRepo.delete({ roomId, userId }).catch(() => undefined);
    void this.syncPersonalRoomEmptyState(roomId).catch(() => undefined);
    // Mic time task: each seat take counts toward mic_N
    void this.tasksService
      .recordProgress(userId, 'mic', 1, {
        roomId: room.id,
        agencyId: room.agencyId || undefined,
      })
      .catch(() => undefined);
    void this.tasksService
      .recordProgress(userId, 'host_mic', 1, {
        roomId: room.id,
        agencyId: room.agencyId || undefined,
      })
      .catch(() => undefined);
    return this.emitRoomSeatMap(roomId);
  }

  private async ensureAccess(roomId: string, userId: string, dto: JoinRoomDto) {
    const room = await this.roomsRepo
      .createQueryBuilder('r')
      .addSelect('r.passwordHash')
      .where('r.id = :id', { id: roomId })
      .getOne();
    if (!room) throw new NotFoundException('Room not found');
    if (room.status === RoomStatus.CLOSED) throw new BadRequestException('Room is closed');
    if (room.status === RoomStatus.LOCKED && room.hostId !== userId) {
      throw new ForbiddenException('Room is locked by host');
    }
    const ban = await this.bansRepo.findOne({ where: { roomId, userId } });
    if (ban && (!ban.expiresAt || ban.expiresAt > new Date())) {
      throw new ForbiddenException('You are banned from this room');
    }
    if (room.hasPassword && room.hostId !== userId) {
      if (!dto.password || !room.passwordHash) throw new ForbiddenException('Password required');
      const ok = await bcrypt.compare(dto.password, room.passwordHash);
      if (!ok) throw new ForbiddenException('Invalid room password');
    }
    return room;
  }

  private async chargeEntryFee(room: Room, userId: string) {
    if (room.hostId === userId) return;
    const mode = room.accessMode || RoomAccessMode.FREE;
    const fee = Math.max(0, Number(room.entryFeeCoins || 0));
    if (mode === RoomAccessMode.FREE || fee <= 0) return;

    await this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      const existing = await manager.findOne(RoomAccess, {
        where: { roomId: room.id, userId },
      });
      if (mode === RoomAccessMode.PERMANENT && existing) return;
      if (
        mode === RoomAccessMode.PAID &&
        existing?.grantType === RoomAccessGrant.SESSION
      ) {
        return;
      }
      if (!wallet || Number(wallet.coins) < fee) {
        throw new BadRequestException('Insufficient coins for room entry');
      }
      wallet.coins = Number(wallet.coins) - fee;
      await manager.save(wallet);
      await manager.save(
        manager.create(WalletTransaction, {
          userId,
          type: TransactionType.ROOM_ENTRY,
          currency: CurrencyType.COINS,
          amount: -fee,
          balanceAfter: Number(wallet.coins),
          referenceType: 'room_entry',
          referenceId: room.id,
          description: `Room entry: ${room.title}`,
        }),
      );
      const hostWallet = await manager.findOne(Wallet, {
        where: { userId: room.hostId },
        lock: { mode: 'pessimistic_write' },
      });
      if (hostWallet) {
        hostWallet.coins = Number(hostWallet.coins) + fee;
        await manager.save(hostWallet);
        await manager.save(
          manager.create(WalletTransaction, {
            userId: room.hostId,
            type: TransactionType.ROOM_ENTRY,
            currency: CurrencyType.COINS,
            amount: fee,
            balanceAfter: Number(hostWallet.coins),
            referenceType: 'room_entry',
            referenceId: room.id,
            description: `Room entry revenue`,
          }),
        );
      }
      if (!existing) {
        await manager.save(
          manager.create(RoomAccess, {
            roomId: room.id,
            userId,
            grantType:
              mode === RoomAccessMode.PERMANENT
                ? RoomAccessGrant.PERMANENT
                : RoomAccessGrant.SESSION,
            coinsPaid: fee,
            expiresAt:
              mode === RoomAccessMode.PERMANENT
                ? null
                : new Date(Date.now() + 12 * 60 * 60_000),
          }),
        );
      } else if (mode === RoomAccessMode.PAID) {
        existing.coinsPaid = Number(existing.coinsPaid || 0) + fee;
        await manager.save(existing);
      }
    });
  }

  async leaveSeat(roomId: string, userId: string) {
    return this.withRoomSeatMutationLock(roomId, () => this.leaveSeatLocked(roomId, userId));
  }

  private async leaveSeatLocked(roomId: string, userId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    // Resolve identity before the mutation so no asynchronous profile lookup can
    // let a subsequent takeSeat broadcast overtake this committed leave event.
    const member = await this.memberIdentity(userId);
    // Owner may leave a seat when switching; closing the room is a separate path.
    const previousSeatIndex = await this.clearUserSeat(roomId, userId);
    this.notifyRoomUpdated(roomId);
    // A duplicate/stale leave request for a user who is already in the audience
    // must not emit a seat_left event with a null index. Android treats seat_left
    // as an explicit self-mic removal; a delayed null-index event could therefore
    // evict a newer seat the user has just taken.
    if (previousSeatIndex !== null) {
      this.realtimeGateway.emitToRoom(roomId, 'room:event', {
        roomId,
        event: 'room:seat_left',
        payload: { roomId, ...member, userId, seatIndex: previousSeatIndex },
        at: new Date().toISOString(),
      });
    }
    void this.syncPersonalRoomEmptyState(roomId).catch(() => undefined);
    return this.emitRoomSeatMap(roomId);
  }

  /** Force a seated user into audience (keeps room access). Used by auto-mod + host/mod. */
  async forceLeaveSeat(roomId: string, userId: string, reason?: string) {
    return this.withRoomSeatMutationLock(roomId, () => this.forceLeaveSeatLocked(roomId, userId, reason));
  }

  private async forceLeaveSeatLocked(roomId: string, userId: string, reason?: string) {
    // Resolve identity before the serialized removal; profile I/O after commit can
    // reorder this forced leave behind a newer seat assignment for the same user.
    const member = await this.memberIdentity(userId);
    // Serialize moderator removal with the target user's own seat/mic mutations.
    const removal = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      const seat = await manager.findOne(RoomSeat, {
        where: { roomId, userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!seat) return null;
      const updateResult = await manager.update(
        RoomSeat,
        { roomId, userId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      const persistedSeat = await manager.findOne(RoomSeat, {
        where: { roomId, seatIndex: seat.seatIndex },
      });
      if (
        (updateResult.affected ?? 0) < 1 ||
        !persistedSeat ||
        persistedSeat.userId === userId
      ) {
        throw new BadRequestException('تعذر تحديث المقعد، حاول مرة أخرى');
      }
      return { seatIndex: seat.seatIndex };
    });
    if (!removal) return { left: false, userId };
    await this.seatSignalsRepo.delete({ roomId, userId });

    this.notifyRoomUpdated(roomId);
    // Broadcast to the room and directly to the affected user. The Android target
    // handles this direct room:event too, so removal works even if its room channel
    // subscription is stale.
    const seatLeftPayload = {
      ...member,
      userId,
      seatIndex: removal.seatIndex,
      forced: true,
      reason: reason || 'moderator',
    };
    // Broadcast the forced seat removal to every room participant. A room snapshot
    // refresh alone can be delayed or missed by clients with stale socket state.
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:seat_left',
      payload: seatLeftPayload,
      at: new Date().toISOString(),
    });
    // Also notify the removed user directly so their RTC publishing stops even
    // if their room-channel subscription is stale.
    this.emitRoomEventToUser(roomId, userId, 'room:seat_left', seatLeftPayload);
    await this.emitRoomSeatMap(roomId);
    void this.syncPersonalRoomEmptyState(roomId).catch(() => undefined);
    return { left: true, userId };
  }

  /**
   * Dedicated moderation path for removing a seated member while keeping them in the room.
   * Shares the authoritative permission checks and seat/event handling with the legacy route.
   */
  async removeMemberFromMic(roomId: string, actorId: string, targetUserId: string, reason?: string) {
    return this.forceLeaveSeatByModerator(roomId, actorId, targetUserId, reason || 'moderator_remove_mic');
  }

  /** Host/moderator: remove someone from mic without kicking them from the room. */
  async forceLeaveSeatByModerator(
    roomId: string,
    actorId: string,
    targetUserId: string,
    reason?: string,
  ) {
    const uid = String(targetUserId || '').trim();
    if (!uid) throw new BadRequestException('معرّف المستخدم مطلوب');
    try {
      await this.assertModeratorPermission(
        roomId,
        actorId,
        'canManageSeats',
        'لا تملك صلاحية إنزال المستخدمين من المايك',
      );
    } catch (permissionError) {
      try {
        // Explicit room-kick permission also permits mic-only removal.
        await this.assertModeratorPermission(
          roomId,
          actorId,
          'canKick',
          'لا تملك صلاحية إنزال المستخدمين من المايك',
        );
      } catch (kickPermissionError) {
        // Support existing appointed room moderators whose older permission rows
        // do not have canManageSeats synchronized, while still requiring an active room.
        const room = await this.roomsRepo.findOne({ where: { id: roomId } });
        if (!room) throw new NotFoundException('Room not found');
        await this.assertAgencyRoomActive(room);
        const appointedModerator = await this.modsRepo.findOne({ where: { roomId, userId: actorId } });
        const staff = await this.platformStaffRole(actorId);
        const privilegedHost = room.hostId === actorId || room.cohostId === actorId || room.activeHostId === actorId;
        if (!appointedModerator && !privilegedHost && staff !== 'manager' && staff !== 'admin' && staff !== 'super') {
          throw kickPermissionError;
        }
      }
    }
    // Removing someone from the microphone is not a room kick/ban.
    // Keep platform-staff hierarchy and self/room-owner protections, but do not
    // block a mic-only action merely because the target is a cohost or room moderator.
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (actorId === uid) {
      throw new ForbiddenException('لا يمكنك إنزال نفسك بهذه الطريقة');
    }
    const actorStaff = await this.platformStaffRole(actorId);
    const targetStaff = await this.platformStaffRole(uid);
    if (
      staffRank(targetStaff) > 0 &&
      staffRank(actorStaff) < staffRank(targetStaff)
    ) {
      throw new ForbiddenException('لا يمكن استهداف طاقم المنصة الأعلى رتبة');
    }
    if (
      staffRank(targetStaff) > 0 &&
      staffRank(actorStaff) === staffRank(targetStaff) &&
      actorStaff !== 'super'
    ) {
      throw new ForbiddenException('لا يمكن لمشرف المنصة استهداف زميل بنفس الرتبة');
    }
    if (actorStaff !== 'super' && room.hostId === uid) {
      throw new ForbiddenException('لا يمكن إنزال صاحب الغرفة من المايك');
    }
    // Room moderators cannot override the host/cohost or another appointed
    // moderator, but platform managers and the room owner can perform mic-only removal.
    if (actorStaff !== 'super' && actorStaff !== 'admin' && actorStaff !== 'manager' && room.hostId !== actorId) {
      if (room.cohostId === uid) {
        throw new ForbiddenException('لا يمكن للمشرف استهداف المضيف المساعد');
      }
      const targetModerator = await this.modsRepo.findOne({
        where: { roomId, userId: uid },
      });
      if (targetModerator) {
        throw new ForbiddenException('لا يمكن لمشرف إنزال مشرف آخر من المايك');
      }
    }
    const seat = await this.seatsRepo.findOne({ where: { roomId, userId: uid } });
    if (!seat) {
      throw new BadRequestException('المستخدم ليس على المايك حالياً');
    }
    const result = await this.forceLeaveSeat(roomId, uid, reason || 'moderator');
    await this.recordAgencyModerationAction(roomId, actorId, uid, 'remove_mic', reason || 'moderator_remove_mic');
    return result;
  }

  private async clearUserSeat(roomId: string, userId: string): Promise<number | null> {
    // Use the same per-user lock as takeSeat and setMic so leave cannot race
    // with a seat hop or a mute write and restore an obsolete seat row.
    const previousSeatIndex = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      const previousSeats = await manager.find(RoomSeat, {
        where: { roomId, userId },
        order: { seatIndex: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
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
      return previousSeats.length ? Number(previousSeats[0].seatIndex) : null;
    });
    await this.seatSignalsRepo.delete({ roomId, userId });
    return previousSeatIndex;
  }

  async setCohost(roomId: string, hostId: string, dto: SetCohostDto) {
    await this.assertRoomOwner(roomId, hostId);
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (dto.userId === hostId) {
      throw new BadRequestException('Room owner cannot be assigned as cohost');
    }
    const [user, access, seat] = await Promise.all([
      this.usersRepo.findOne({ where: { id: dto.userId } }),
      this.accessRepo.findOne({ where: { roomId, userId: dto.userId } }),
      this.seatsRepo.findOne({ where: { roomId, userId: dto.userId } }),
    ]);
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new NotFoundException('Active user not found');
    }
    if (!this.hasActiveAccess(access) && !seat && room.activeHostId !== dto.userId) {
      throw new ForbiddenException('User must join the room before becoming cohost');
    }
    if (room.agencyId) {
      const membership = await this.agencyMembersRepo.findOne({
        where: {
          agencyId: room.agencyId,
          userId: dto.userId,
          isActive: true,
          status: AgencyMemberStatus.ACTIVE,
        },
      });
      if (
        !membership ||
        ![AgencyRole.OWNER, AgencyRole.MANAGER].includes(membership.role)
      ) {
        throw new ForbiddenException('Cohost must be an agency owner or manager');
      }
    }
    room.cohostId = dto.userId || null;
    await this.saveRoomPreservingSeatCount(room);
    await this.notifyStaffUpdated(roomId);
    return this.getRoom(roomId);
  }

  async kick(roomId: string, actorId: string, dto: KickBanDto) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canKick',
      'لا تملك صلاحية الإخراج من الغرفة',
    );
    await this.assertCanTargetUser(roomId, actorId, dto.userId);
    await this.leave(roomId, dto.userId);
    const member = await this.memberIdentity(dto.userId);
    this.emitRoomEventToUser(roomId, dto.userId, 'room:kicked', {
      ...member,
      reason: moderationNoticeReason(dto.reason, 'تم إخراجك من الغرفة بواسطة المشرف'),
    });
    this.realtimeGateway.emitToUser(dto.userId, 'moderation:force_exit', {
      roomId,
      action: 'kick',
      reason: moderationNoticeReason(dto.reason, 'تم إخراجك من الغرفة بواسطة المشرف'),
    });
    await this.realtimeGateway.ejectUserFromRoom(roomId, dto.userId);
    void this.ejectRtcUser(roomId, dto.userId, 'Kicked from voice room');
    void this.realtimeGateway.broadcastRoomPresence(roomId).catch(() => undefined);
    await this.recordAgencyModerationAction(roomId, actorId, dto.userId, 'kick', dto.reason || null);
    return { kicked: true, userId: dto.userId };
  }

  /** Auto-moderation: mute mic without requiring a human moderator. */
  async systemMuteMic(roomId: string, userId: string, reason?: string) {
    return this.withRoomSeatMutationLock(roomId, () =>
      this.systemMuteMicLocked(roomId, userId, reason),
    );
  }

  private async systemMuteMicLocked(roomId: string, userId: string, reason?: string) {
    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat-map:${roomId}`],
      );
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`room-seat:${roomId}:${userId}`],
      );
      const seats = await manager.find(RoomSeat, {
        where: { roomId, userId },
        lock: { mode: 'pessimistic_write' },
      });
      for (const seat of seats) {
        seat.isMuted = true;
        seat.isModeratorMuted = true;
      }
      if (seats.length) await manager.save(RoomSeat, seats);
    });
    this.notifyRoomUpdated(roomId);
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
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
    return { muted: true, userId };
  }

  /** Auto-moderation: kick (and optionally short ban) without mod permission. */
  async systemKick(
    roomId: string,
    userId: string,
    reason?: string,
    options?: { banMinutes?: number },
  ) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) return { kicked: false, userId };
    // Never auto-kick room owner / active host / cohost.
    if (
      room.hostId === userId ||
      room.activeHostId === userId ||
      room.cohostId === userId
    ) {
      return { kicked: false, userId, skipped: 'host' };
    }
    const banMinutes = Math.max(0, Number(options?.banMinutes || 0));
    if (banMinutes > 0) {
      const expiresAt = new Date(Date.now() + banMinutes * 60 * 1000);
      const existing = await this.bansRepo.findOne({ where: { roomId, userId } });
      if (existing) {
        existing.reason = reason || existing.reason;
        existing.expiresAt = expiresAt;
        existing.bannedById = room.hostId;
        await this.bansRepo.save(existing);
      } else {
        await this.bansRepo.save(
          this.bansRepo.create({
            roomId,
            userId,
            bannedById: room.hostId,
            reason: reason || 'auto_moderation',
            expiresAt,
          }),
        );
      }
    }
    await this.leave(roomId, userId);
    const member = await this.memberIdentity(userId);
    const eventName = banMinutes > 0 ? 'room:banned' : 'room:kicked';
    this.emitRoomEventToUser(roomId, userId, eventName, {
      ...member,
      reason: reason || 'auto_moderation',
      auto: true,
    });
    this.realtimeGateway.emitToUser(userId, 'moderation:action', {
      roomId,
      action: banMinutes > 0 ? 'ban' : 'kick',
      reason: reason || 'محتوى مخالف في الدردشة',
    });
    await this.realtimeGateway.ejectUserFromRoom(roomId, userId);
    void this.ejectRtcUser(roomId, userId, reason || 'Auto-moderation kick');
    void this.realtimeGateway.broadcastRoomPresence(roomId).catch(() => undefined);
    return { kicked: true, userId, banMinutes };
  }

  async ban(roomId: string, actorId: string, dto: KickBanDto) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canBan',
      'لا تملك صلاحية الطرد من الغرفة',
    );
    await this.assertCanTargetUser(roomId, actorId, dto.userId);
    const permanent = dto.permanent === true;
    const allowedDurations = [10, 30, 150 * 24 * 60];
    if (!permanent && (!dto.durationMinutes || !allowedDurations.includes(dto.durationMinutes))) {
      throw new BadRequestException('Allowed ban durations are 10, 30, or 216000 minutes, or permanent=true');
    }
    // A permanent room blacklist entry has no expiry. It remains enforced by
    // join() and issueZegoToken() until an authorized moderator explicitly unbans it.
    const expiresAt = permanent
      ? null
      : new Date(Date.now() + (dto.durationMinutes ?? 0) * 60 * 1000);
    const existing = await this.bansRepo.findOne({
      where: { roomId, userId: dto.userId },
    });
    let saved: RoomBan;
    if (existing) {
      existing.reason = dto.reason || existing.reason;
      existing.expiresAt = expiresAt;
      existing.bannedById = actorId;
      saved = await this.bansRepo.save(existing);
    } else {
      saved = await this.bansRepo.save(
        this.bansRepo.create({
          roomId,
          userId: dto.userId,
          bannedById: actorId,
          reason: dto.reason || null,
          expiresAt,
        }),
      );
    }
    await this.leave(roomId, dto.userId);
    const member = await this.memberIdentity(dto.userId);
    this.emitRoomEventToUser(roomId, dto.userId, 'room:banned', {
      ...member,
      reason: moderationNoticeReason(saved.reason, 'تم حظرك من هذه الغرفة'),
      expiresAt: saved.expiresAt,
    });
    this.realtimeGateway.emitToUser(dto.userId, 'moderation:force_exit', {
      roomId,
      action: 'ban',
      reason: moderationNoticeReason(saved.reason, 'تم حظرك من هذه الغرفة'),
      expiresAt: saved.expiresAt,
    });
    await this.realtimeGateway.ejectUserFromRoom(roomId, dto.userId);
    void this.ejectRtcUser(roomId, dto.userId, 'Banned from voice room');
    void this.realtimeGateway.broadcastRoomPresence(roomId).catch(() => undefined);
    await this.recordAgencyModerationAction(roomId, actorId, dto.userId, 'ban', saved.reason || null, {
      durationMinutes: permanent ? null : (dto.durationMinutes ?? null),
      permanent,
      expiresAt: saved.expiresAt,
    });
    return saved;
  }

  async banStatus(roomId: string, actorId: string, targetUserId: string) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canBan',
      'لا تملك صلاحية الطرد من الغرفة',
    );
    const ban = await this.bansRepo.findOne({ where: { roomId, userId: targetUserId } });
    const active = !!(ban && (!ban.expiresAt || ban.expiresAt > new Date()));
    return { banned: active, expiresAt: active ? ban?.expiresAt ?? null : null };
  }

  async listBans(roomId: string, actorId: string) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canBan',
      'لا تملك صلاحية الطرد من الغرفة',
    );
    const rows = await this.bansRepo.find({
      where: { roomId },
      relations: ['user'],
      order: { createdAt: 'DESC' },
      take: 100,
    });
    const now = new Date();
    const banItems = rows
      .filter((b) => !b.expiresAt || b.expiresAt > now)
      .map((b) => ({
        id: b.id,
        kind: 'ban' as const,
        userId: b.userId,
        reason: b.reason,
        expiresAt: b.expiresAt,
        createdAt: b.createdAt,
        user: b.user
          ? {
              id: b.user.id,
              publicId: b.user.publicId,
              username: b.user.username,
              displayName: b.user.displayName,
              avatarUrl: b.user.avatarUrl,
            }
          : null,
      }));

    const muteRows = await this.moderation.listActiveChatMutes(roomId);
    const muteUserIds = muteRows.map((m) => m.userId);
    const muteUsers =
      muteUserIds.length > 0
        ? await this.usersRepo.find({ where: { id: In(muteUserIds) } })
        : [];
    const muteById = new Map(muteUsers.map((u) => [u.id, u]));
    const bannedIds = new Set(banItems.map((b) => b.userId));
    const muteItems = muteRows
      .filter((m) => !bannedIds.has(m.userId))
      .map((m) => {
        const u = muteById.get(m.userId);
        return {
          id: m.id,
          kind: 'chat_mute' as const,
          userId: m.userId,
          reason: `كتم الدردشة · مخالفة ${m.strikeCount || 0}`,
          expiresAt: m.chatMutedUntil,
          createdAt: m.updatedAt || m.createdAt,
          user: u
            ? {
                id: u.id,
                publicId: u.publicId,
                username: u.username,
                displayName: u.displayName,
                avatarUrl: u.avatarUrl,
              }
            : null,
        };
      });

    return { items: [...banItems, ...muteItems] };
  }

  async unban(roomId: string, actorId: string, targetUserId: string) {
    await this.assertModeratorPermission(
      roomId,
      actorId,
      'canBan',
      'لا تملك صلاحية الطرد من الغرفة',
    );
    await this.bansRepo.delete({ roomId, userId: targetUserId });
    await this.moderation.clearRoomChatPenalty(roomId, targetUserId);
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:unbanned',
      payload: { roomId, userId: targetUserId, clearedChatMute: true },
      at: new Date().toISOString(),
    });
    this.realtimeGateway.emitToUser(targetUserId, 'moderation:action', {
      roomId,
      action: 'unmute',
      reason: 'تم رفع العقوبة من القائمة السوداء',
    });
    return { banned: false, userId: targetUserId, chatMuted: false };
  }

  async addModerator(roomId: string, hostId: string, userId: string) {
    await this.assertRoomOwner(roomId, hostId);
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (userId === hostId) {
      throw new BadRequestException('Room owner already has all permissions');
    }
    const [user, access, seat] = await Promise.all([
      this.usersRepo.findOne({ where: { id: userId } }),
      this.accessRepo.findOne({ where: { roomId, userId } }),
      this.seatsRepo.findOne({ where: { roomId, userId } }),
    ]);
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new NotFoundException('Active user not found');
    }
    if (
      !this.hasActiveAccess(access) &&
      !seat &&
      room.cohostId !== userId &&
      room.activeHostId !== userId
    ) {
      throw new ForbiddenException('User must join the room before becoming a moderator');
    }
    const existing = await this.modsRepo.findOne({ where: { roomId, userId } });
    if (existing) {
      await this.notifyStaffUpdated(roomId);
      return existing;
    }
    const saved = await this.modsRepo.save(
      this.modsRepo.create({
        roomId,
        userId,
        role: ModeratorRole.MOD,
        appointedById: hostId,
        // Mikoo-style: appointed مشرف gets full host operational control.
        // Owner can still revoke individual flags via PATCH permissions.
        canMute: true,
        canKick: true,
        canBan: true,
        canManageSeats: true,
        canInvite: true,
        canControlGames: true,
        canManageMusic: true,
        canChangeFrames: true,
        canManageRoom: true,
      }),
    );
    await this.notifyStaffUpdated(roomId);
    return saved;
  }

  async removeModerator(roomId: string, hostId: string, userId: string) {
    await this.assertRoomOwner(roomId, hostId);
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const existing = await this.modsRepo.findOne({ where: { roomId, userId } });
    if (existing) await this.modsRepo.remove(existing);
    if (room.cohostId === userId) {
      room.cohostId = null;
      await this.saveRoomPreservingSeatCount(room);
    }
    await this.notifyStaffUpdated(roomId);
    return { removed: true, userId };
  }

  async updateModeratorPermissions(
    roomId: string,
    ownerId: string,
    userId: string,
    dto: ModeratorPermissionsDto,
  ) {
    await this.assertRoomOwner(roomId, ownerId);
    const moderator = await this.modsRepo.findOne({ where: { roomId, userId } });
    if (!moderator) throw new NotFoundException('Moderator not found');
    if (dto.canManageMusic !== undefined) moderator.canManageMusic = dto.canManageMusic;
    if (dto.canChangeFrames !== undefined) moderator.canChangeFrames = dto.canChangeFrames;
    if (dto.canControlGames !== undefined) moderator.canControlGames = dto.canControlGames;
    if (dto.canMute !== undefined) moderator.canMute = dto.canMute;
    if (dto.canKick !== undefined) moderator.canKick = dto.canKick;
    if (dto.canBan !== undefined) moderator.canBan = dto.canBan;
    if (dto.canManageSeats !== undefined) moderator.canManageSeats = dto.canManageSeats;
    if (dto.canInvite !== undefined) moderator.canInvite = dto.canInvite;
    if (dto.canManageRoom !== undefined) moderator.canManageRoom = dto.canManageRoom;
    const saved = await this.modsRepo.save(moderator);
    await this.notifyStaffUpdated(roomId);
    return saved;
  }

    async close(roomId: string, hostId: string) {
    return this.withRoomSeatMutationLock(roomId, () => this.closeLocked(roomId, hostId));
  }

  private async closeLocked(roomId: string, hostId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const staff = await this.platformStaffRole(hostId);
    // Super may force-end any live room. Host/owner still may close their own.
    if (room.hostId !== hostId && staff !== 'super') {
      throw new ForbiddenException('Only host can close room');
    }

    // End the live session for everyone (agency rooms stay in DB; reopen via create/open).
    await this.seatsRepo.update(
      { roomId },
      {
        userId: null,
        status: SeatStatus.EMPTY,
        isMuted: false,
        isModeratorMuted: false,
      },
    );
    // Cancel every pending mic request / invite when the room closes.
    await this.seatSignalsRepo.delete({ roomId });
    await this.emitRoomSeatMap(roomId);
    room.activeHostId = null;
    room.liveSessionStartedAt = null;
    room.emptySince = null;
    room.viewerCount = 0;
    room.status = RoomStatus.CLOSED;
    await this.saveRoomPreservingSeatCount(room);
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:seat_requests_cleared',
      payload: { roomId, reason: 'room_closed' },
      at: new Date().toISOString(),
    });
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:supporters_cleared',
      payload: { roomId },
      at: new Date().toISOString(),
    });
    this.notifyRoomClosed(roomId);
    this.notifyRoomUpdated(roomId);
    return { closed: true, deleted: false, id: roomId };
  }

  async update(
    roomId: string,
    hostId: string,
    dto: {
      title?: string;
      description?: string;
      coverUrl?: string;
      backgroundUrl?: string;
      accessMode?: RoomAccessMode;
      entryFeeCoins?: number;
    },
  ) {
    await this.assertModeratorPermission(
      roomId,
      hostId,
      'canManageRoom',
      'Room management permission is required',
    );
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const isAgencyRoom = room.roomKind === RoomKind.AGENCY || !!room.agencyId;
    if (!isAgencyRoom) {
      if (dto.title !== undefined) {
        this.moderation.assertNoAgencyImpersonation(dto.title, 'اسم الروم');
      }
      if (dto.description !== undefined && dto.description) {
        this.moderation.assertNoAgencyImpersonation(dto.description, 'وصف الروم');
      }
    }
    if (dto.title !== undefined) room.title = dto.title;
    if (dto.description !== undefined) room.description = dto.description || null;
    if (dto.coverUrl !== undefined) {
      this.mediaCleanup.replaceUpload(room.coverUrl, dto.coverUrl || null);
      room.coverUrl = dto.coverUrl || null;
      // Keep agency profile face in sync — cover often IS the brand image.
      if (room.agencyId && room.coverUrl && String(room.coverUrl).trim()) {
        const next = String(room.coverUrl).trim();
        const generic =
          next.toLowerCase().includes('backgrounds/bg_') ||
          next.toLowerCase().includes('/assets/backgrounds');
        if (!generic) {
          try {
            const ag = await this.agenciesRepo.findOne({
              where: { id: room.agencyId },
              select: ['id', 'logoUrl'],
            });
            if (ag && (!ag.logoUrl || !String(ag.logoUrl).trim())) {
              await this.agenciesRepo.update(
                { id: room.agencyId },
                { logoUrl: next.slice(0, 512) },
              );
            }
          } catch {
            /* non-fatal */
          }
        }
      }
    }
    if (dto.backgroundUrl !== undefined) {
      // Room wallpapers are shared catalog URLs (/assets or /uploads cosmetics).
      // Never delete the previous file when switching — that wiped admin uploads.
      const nextBackground = dto.backgroundUrl?.trim() || null;
      if (nextBackground) {
        await this.assertOwnedRoomCosmetic(
          hostId,
          'room_background',
          nextBackground,
        );
      }
      room.backgroundUrl = nextBackground;
      room.backgroundEquippedById = nextBackground ? hostId : null;
    }
    if (room.roomKind === RoomKind.AGENCY || room.agencyId) {
      room.status = RoomStatus.OPEN;
      room.isPublic = true;
      room.hasPassword = false;
      room.passwordHash = null;
      room.accessMode = RoomAccessMode.FREE;
      room.entryFeeCoins = 0;
    }
    await this.saveRoomPreservingSeatCount(room);
    return this.getRoom(roomId);
  }

  async setBackground(roomId: string, actorId: string, backgroundUrl: string | null) {
    await this.assertCanChangeFrames(roomId, actorId);
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const next = backgroundUrl?.trim() || null;
    if (next) {
      // Room owners may upload a private wallpaper from their phone. Only accept
      // server-generated /uploads UUID image paths here; catalog URLs still need
      // to pass the existing owned/free cosmetic check.
      if (!this.isUploadedRoomImageUrl(next)) {
        await this.assertOwnedRoomCosmetic(actorId, 'room_background', next);
      }
    }
    // Do NOT mediaCleanup.replaceUpload here: backgrounds can be shared catalog
    // media or an uploaded room wallpaper; replacing it must not delete old media.
    room.backgroundUrl = next;
    room.backgroundEquippedById = next ? actorId : null;
    await this.saveRoomPreservingSeatCount(room);
    const payload = { roomId, backgroundUrl: room.backgroundUrl };
    this.realtimeGateway.emitToRoom(roomId, 'room:background', payload);
    return payload;
  }

  async setFrame(roomId: string, actorId: string, roomCardUrl: string | null) {
    await this.assertCanChangeFrames(roomId, actorId);
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const next = roomCardUrl?.trim() || null;
    if (next) {
      await this.assertOwnedRoomCosmetic(actorId, 'room_card', next);
    }
    room.roomCardUrl = next;
    room.roomCardEquippedById = next ? actorId : null;
    await this.saveRoomPreservingSeatCount(room);
    const payload = { roomId, roomCardUrl: room.roomCardUrl };
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:frame',
      payload,
      at: new Date().toISOString(),
    });
    this.notifyRoomUpdated(roomId);
    return payload;
  }

  private async assertOwnedRoomCosmetic(
    userId: string,
    type: 'room_background' | 'room_card',
    previewUrl: string,
  ) {
    const wanted = String(previewUrl || '').trim();
    const wantedBase = wanted.split('?')[0];
    const rows = await this.dataSource.query(
      `SELECT c.id
         FROM cosmetics c
    LEFT JOIN user_cosmetics owned
           ON owned."cosmeticId" = c.id
          AND owned."userId" = $1
          AND (owned."expiresAt" IS NULL OR owned."expiresAt" > NOW())
        WHERE c.type::text = $2
          AND (
            c."previewUrl" = $3
            OR c."animationUrl" = $3
            OR split_part(COALESCE(c."previewUrl", ''), '?', 1) = $4
            OR split_part(COALESCE(c."animationUrl", ''), '?', 1) = $4
          )
          AND c."isActive" = true
          AND (
            owned.id IS NOT NULL
            OR (
              COALESCE(c."coinPrice", 0) = 0
              AND COALESCE(c."minVipLevel", 0) = 0
              AND COALESCE(c."minUserLevel", 0) = 0
            )
          )
        LIMIT 1`,
      [userId, type, wanted, wantedBase],
    );
    if (!rows.length) {
      throw new ForbiddenException('Own this room cosmetic before applying it');
    }
  }

  async updateMusic(roomId: string, actorId: string, dto: RoomMusicDto) {
    await this.assertCanManageMusic(roomId, actorId);
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const currentPosition =
      room.musicStatus === 'playing' && room.musicStartedAt
        ? Number(room.musicPositionMs || 0) + Date.now() - room.musicStartedAt.getTime()
        : Number(room.musicPositionMs || 0);
    const safeCurrentPosition = Math.min(
      86_400_000,
      Math.max(0, currentPosition),
    );
    if (dto.action === 'load') {
      if (!dto.url?.trim()) throw new BadRequestException('Music URL is required');
      const musicUrl = dto.url.trim();
      const isLocalOnly = /^local:\/\//i.test(musicUrl);
      const isYoutubeRef = /^yt:\/\/[A-Za-z0-9_-]{6,20}$/i.test(musicUrl);
      const isAppUpload =
        /^\/uploads\/[^/?#]+\.(mp3|m4a|aac|wav)$/i.test(musicUrl);
      // Direct HTTP(S) audio files — not YouTube watch pages.
      const isRemoteAudio =
        /^https?:\/\/.+\.(mp3|m4a|aac|wav)(\?|#|$)/i.test(musicUrl);
      if (!isLocalOnly) {
        if (/youtu\.be\/|youtube\.com\//i.test(musicUrl)) {
          throw new BadRequestException(
            'Use in-app internet search, not a raw YouTube page link',
          );
        }
        if (!isYoutubeRef && !isAppUpload && !isRemoteAudio) {
          throw new ForbiddenException(
            'Music must be local, uploaded, yt://id, or a direct audio URL',
          );
        }
        if (isAppUpload) {
          const uploadDir =
            this.configService.get<string>('app.uploadDir') || './uploads';
          const musicFile = join(uploadDir, basename(musicUrl));
          if (!existsSync(musicFile)) {
            throw new NotFoundException('Uploaded music file was not found');
          }
        }
      }
      room.musicUrl = musicUrl;
      room.musicTitle = (dto.title?.trim() || 'موسيقى').slice(0, 180);
      room.musicArtist = dto.artist?.trim().slice(0, 180) || null;
      room.musicPositionMs = 0;
      room.musicStatus = 'playing';
      room.musicStartedAt = new Date();
    } else if (dto.action === 'play') {
      if (!room.musicUrl) throw new BadRequestException('No music selected');
      room.musicPositionMs = dto.positionMs ?? safeCurrentPosition;
      room.musicStatus = 'playing';
      room.musicStartedAt = new Date();
    } else if (dto.action === 'pause') {
      room.musicPositionMs = dto.positionMs ?? safeCurrentPosition;
      room.musicStatus = 'paused';
      room.musicStartedAt = null;
    } else if (dto.action === 'seek') {
      room.musicPositionMs = dto.positionMs ?? 0;
      room.musicStartedAt = room.musicStatus === 'playing' ? new Date() : null;
    } else {
      room.musicPositionMs = 0;
      room.musicStatus = 'stopped';
      room.musicStartedAt = null;
    }
    await this.saveRoomPreservingSeatCount(room);
    if (
      dto.action === 'load' &&
      room.musicUrl &&
      !/^local:\/\//i.test(room.musicUrl) &&
      !/^yt:\/\//i.test(room.musicUrl)
    ) {
      await this.musicTracksRepo.upsert(
        {
          uploadedById: actorId,
          url: room.musicUrl,
          title: room.musicTitle || 'موسيقى',
          artist: room.musicArtist,
          isActive: true,
        },
        ['url'],
      );
    }
    const payload = {
      roomId,
      url: room.musicUrl,
      title: room.musicTitle,
      artist: room.musicArtist,
      status: room.musicStatus,
      positionMs: Number(room.musicPositionMs || 0),
      startedAt: room.musicStartedAt?.toISOString() || null,
      serverTime: new Date().toISOString(),
      updatedBy: actorId,
    };
    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:music',
      payload,
      at: new Date().toISOString(),
    });
    return payload;
  }

  private async assertModeratorPermission(
    roomId: string,
    actorId: string,
    permission:
      | 'canMute'
      | 'canKick'
      | 'canBan'
      | 'canManageSeats'
      | 'canInvite'
      | 'canManageRoom',
    message: string,
  ) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    // Host / cohost / active host keep moderation even if agency status is odd.
    if (
      room.hostId === actorId ||
      room.cohostId === actorId ||
      room.activeHostId === actorId
    ) {
      return;
    }
    // Platform staff permissions are explicit and independent of room appointment:
    // Super = full room powers; Admin = room moderation/configuration actions;
    // Manager = mic mute, mic removal, and room kick only (never room ban/invite/config).
    const staff = await this.platformStaffRole(actorId);
    if (staff === 'super' || staff === 'admin') return;
    if (
      staff === 'manager' &&
      ['canMute', 'canKick', 'canManageSeats'].includes(permission)
    ) {
      return;
    }
    if (staff === 'manager') {
      throw new ForbiddenException('صلاحية المانجر تقتصر على كتم المايك وإنزال المستخدم أو إخراجه من الروم');
    }
    await this.assertAgencyRoomActive(room);
    // Active agency owners/managers can moderate rooms belonging to their agency.
    if (room.agencyId) {
      const membership = await this.agencyMembersRepo.findOne({
        where: {
          agencyId: room.agencyId,
          userId: actorId,
          isActive: true,
          status: AgencyMemberStatus.ACTIVE,
        },
      });
      if (membership && [AgencyRole.OWNER, AgencyRole.MANAGER].includes(membership.role)) return;
      const agency = await this.agenciesRepo.findOne({ where: { id: room.agencyId } });
      if (agency?.ownerId === actorId) return;
    }
    const moderator = await this.modsRepo.findOne({
      where: { roomId, userId: actorId },
    });
    // Moderator permissions are explicit and must match the dashboard flags.
    // Room owner/cohost/platform staff were handled above; appointed moderators
    // only receive canManageRoom when that permission is enabled.
    if (!moderator || moderator[permission] !== true) {
      throw new ForbiddenException(message);
    }
  }

  private async assertCanManageMusic(roomId: string, actorId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    if (
      room.hostId === actorId ||
      room.cohostId === actorId ||
      room.activeHostId === actorId
    ) {
      return;
    }
    const staffRole = await this.platformStaffRole(actorId);
    if (staffRole === 'super' || staffRole === 'admin' || staffRole === 'manager') return;
    const mod = await this.modsRepo.findOne({ where: { roomId, userId: actorId } });
    if (!mod?.canManageMusic) {
      throw new ForbiddenException('Music permission is required');
    }
  }

  private async assertCanChangeFrames(roomId: string, actorId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    if (
      room.hostId === actorId ||
      room.cohostId === actorId ||
      room.activeHostId === actorId
    ) {
      return;
    }
    if ((await this.platformStaffRole(actorId)) === 'super') return;
    const mod = await this.modsRepo.findOne({ where: { roomId, userId: actorId } });
    if (!mod?.canChangeFrames) {
      throw new ForbiddenException('Frame permission is required');
    }
  }

  private async assertRoomOwner(roomId: string, actorId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    await this.assertAgencyRoomActive(room);
    if ((await this.platformStaffRole(actorId)) === 'super') return;
    if (room.hostId !== actorId) {
      throw new ForbiddenException('Only the room owner can manage moderators');
    }
  }

  private async platformStaffRole(userId: string): Promise<PlatformStaffRole> {
    if (!userId) return 'none';
    try {
      const user = await this.usersRepo.findOne({
        where: { id: userId },
        select: ['id', 'isAdmin', 'staffRole'] as any,
      });
      return normalizeStaffRole(user as any);
    } catch {
      return 'none';
    }
  }

  private async assertAgencyRoomActive(room: Pick<Room, 'agencyId' | 'roomKind'>) {
    if (!room.agencyId && room.roomKind !== RoomKind.AGENCY) return;
    if (!room.agencyId) throw new ForbiddenException('Agency room is unavailable');
    const agency = await this.agenciesRepo.findOne({ where: { id: room.agencyId } });
    if (!agency || agency.status !== AgencyStatus.ACTIVE) {
      throw new ForbiddenException('Agency is suspended or inactive');
    }
  }

  private hasActiveAccess(access: RoomAccess | null | undefined) {
    if (!access) return false;
    if (access.grantType === RoomAccessGrant.PERMANENT) return true;
    return !access.expiresAt || access.expiresAt > new Date();
  }

  private async ejectRtcUser(
    roomId: string,
    userId: string,
    reason: string,
  ) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) return false;
    return this.zegoTokenService.kickUser(
      room.zegoRoomId || room.id,
      userId,
      reason,
    );
  }

  /**
   * Mods/cohosts cannot kick/ban the room owner or themselves.
   * Super admin may target anyone except equal/higher platform staff.
   */
  private async assertCanTargetUser(roomId: string, actorId: string, targetUserId: string) {
    if (!targetUserId) throw new BadRequestException('معرّف المستخدم مطلوب');
    if (actorId === targetUserId) {
      throw new ForbiddenException('لا يمكنك طرد نفسك');
    }
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');

    const actorStaff = await this.platformStaffRole(actorId);
    const targetStaff = await this.platformStaffRole(targetUserId);
    if (staffRank(targetStaff) > 0 && staffRank(actorStaff) < staffRank(targetStaff)) {
      throw new ForbiddenException('لا يمكن استهداف طاقم المنصة الأعلى رتبة');
    }
    if (
      staffRank(targetStaff) > 0 &&
      staffRank(actorStaff) === staffRank(targetStaff) &&
      actorStaff !== 'super'
    ) {
      throw new ForbiddenException('لا يمكن لمشرف المنصة استهداف زميل بنفس الرتبة');
    }

    // Super admin may moderate even the room owner.
    if (actorStaff === 'super') return;

    if (room.hostId === targetUserId) {
      throw new ForbiddenException('لا يمكن طرد صاحب الغرفة');
    }
    if (room.hostId !== actorId) {
      if (room.cohostId === targetUserId) {
        throw new ForbiddenException('لا يمكن للمشرف استهداف المضيف المساعد');
      }
      const targetModerator = await this.modsRepo.findOne({
        where: { roomId, userId: targetUserId },
      });
      if (targetModerator) {
        throw new ForbiddenException('لا يمكن لمشرف طرد مشرف آخر');
      }
    }
  }
}
