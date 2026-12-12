import { Injectable, NotFoundException, UnauthorizedException, BadRequestException, ForbiddenException, ConflictException, InternalServerErrorException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThan, Not, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { User, UserStatus } from '../../database/entities/user.entity';
import { UserProfile } from '../../database/entities/user-profile.entity';
import {
  Room,
  RoomAccessMode,
  RoomKind,
  RoomStatus,
  RoomType,
} from '../../database/entities/room.entity';
import { RoomSeat, SeatStatus } from '../../database/entities/room-seat.entity';
import { RoomModerator, ModeratorRole } from '../../database/entities/room-moderator.entity';
import { RoomAccess } from '../../database/entities/room-access.entity';
import { Gift } from '../../database/entities/gift.entity';
import { Cosmetic } from '../../database/entities/cosmetic.entity';
import { Badge } from '../../database/entities/badge.entity';
import { Wallet } from '../../database/entities/wallet.entity';
import { RechargeOrder, RechargeStatus } from '../../database/entities/recharge-order.entity';
import { WithdrawRequest, WithdrawStatus } from '../../database/entities/withdraw-request.entity';
import {
  Report,
  ReportStatus,
  ReportTargetType,
} from '../../database/entities/report.entity';
import { AdminRole, AdminUser } from '../../database/entities/admin-user.entity';
import { AppSetting } from '../../database/entities/app-setting.entity';
import { AbuseLog, AbuseSeverity } from '../../database/entities/abuse-log.entity';
import { WalletTransaction, TransactionType, CurrencyType } from '../../database/entities/wallet-transaction.entity';
import { VipPlan } from '../../database/entities/vip-plan.entity';
import { Agency, AgencyStatus } from '../../database/entities/agency.entity';
import {
  AgencyMember,
  AgencyMemberStatus,
  AgencyRole,
} from '../../database/entities/agency-member.entity';
import {
  AgencyApplication,
  AgencyApplicationStatus,
} from '../../database/entities/agency-application.entity';
import { Notification, NotificationType } from '../../database/entities/notification.entity';
import { UserVip } from '../../database/entities/user-vip.entity';
import { UserCosmetic } from '../../database/entities/user-cosmetic.entity';
import { UserGameItem } from '../../database/entities/user-game-item.entity';
import { ChatMessage, MessageType } from '../../database/entities/chat-message.entity';
import { ChatParticipant } from '../../database/entities/chat-participant.entity';
import { WalletService } from '../wallet/wallet.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../users/users.service';
import { GiftsService } from '../gifts/gifts.service';
import { invalidateRoomPkEnabledCache } from '../contests/room-pk-feature';
import { AgenciesService } from '../agencies/agencies.service';
import { CosmeticsService } from '../cosmetics/cosmetics.service';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import { purgeRoomReferencesBeforeDelete } from '../../common/room-delete-sql';
import {
  generateActivationCode,
} from '../agencies/agency-activation';
import {
  isValidAgencyPublicId,
  normalizeAgencyPublicId,
} from '../agencies/agency-perks';
import {
  IsString,
  IsOptional,
  IsBoolean,
  IsInt,
  IsEnum,
  IsObject,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { GiftType } from '../../database/entities/gift.entity';
import { v4 as uuidv4 } from 'uuid';
import {
  normalizeStaffRole,
  isDashboardSuper,
  hasDashboardAccess,
  isDashboardOperator,
  staffRank,
  type PlatformStaffRole,
} from '../../common/staff-role';
import {
  DASHBOARD_MODULES,
  fullPermissions,
  hasAnyPermission,
  normalizePermissions,
  type PermissionsMap,
} from '../../common/dashboard-permissions';
import { SecurityShieldService } from '../../common/security/security-shield.service';

/** Reasonable monthly VIP coin prices (not explosion formula). */
export function vipPriceForLevel(level: number): number {
  const l = Math.max(1, Math.min(100, Math.floor(Number(level) || 1)));
  if (l <= 10) return [0, 299, 499, 799, 1199, 1799, 2499, 3499, 4999, 6999, 9999][l];
  if (l <= 20) return Math.round(9_999 + Math.pow(l - 10, 1.18) * 2_100);
  if (l <= 40) return Math.round(38_000 + Math.pow(l - 20, 1.24) * 5_600);
  if (l <= 60) return Math.round(150_000 + Math.pow(l - 40, 1.28) * 11_500);
  if (l <= 80) return Math.round(430_000 + Math.pow(l - 60, 1.32) * 21_000);
  return Math.round(1_000_000 + Math.pow(l - 80, 1.36) * 48_000);
}

export class AdminAdjustWalletDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  coinsDelta?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  diamondsDelta?: number;

  @ApiPropertyOptional({ description: 'Silver coins (domino / in-game silver)' })
  @IsOptional()
  @IsInt()
  silverCoinsDelta?: number;

  @ApiPropertyOptional({ description: 'Game points (activity / domino points)' })
  @IsOptional()
  @IsInt()
  gamePointsDelta?: number;

  /** Alias used by dashboard form */
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  amount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}

export class UpsertGiftDto {
  @ApiProperty()
  @IsString()
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty()
  @IsString()
  iconUrl!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  animationUrl?: string;

  @ApiProperty()
  @IsInt()
  coinPrice!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  diamondValue?: number;

  @ApiPropertyOptional({ enum: GiftType })
  @IsOptional()
  @IsEnum(GiftType)
  type?: GiftType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  sortOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  luckyConfig?: { minMultiplier: number; maxMultiplier: number; winChance: number };

  /** Gift branded for an agency (logo/name on send payload) — admin only */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  brandAgencyId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional({ description: 'CP relationship type for gifts in the CP category' })
  @IsOptional()
  @IsString()
  cpRelationshipType?: string;

  @ApiPropertyOptional({ description: 'CP relationship points awarded per gift unit' })
  @IsOptional()
  @IsInt()
  cpPoints?: number;
}

export class UpdateUserStatusDto {
  @ApiProperty({ enum: UserStatus })
  @IsEnum(UserStatus)
  status!: UserStatus;
}

export class ReviewWithdrawDto {
  @ApiProperty({ enum: WithdrawStatus })
  @IsEnum(WithdrawStatus)
  status!: WithdrawStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  adminNote?: string;
}

@Injectable()
export class AdminService {
  private staffRoleColumnReady = false;
  private dashboardPermissionsColumnReady = false;
  private readonly dashboardReadCache = new Map<string, {
    expiresAt: number;
    value?: unknown;
    pending?: Promise<unknown>;
  }>();

  /**
   * Coalesce concurrent admin dashboard reads and briefly cache aggregate snapshots.
   * The dashboard issues several COUNT/SUM queries over large tables; navigating
   * back to it should not immediately repeat those scans.
   */
  private async cachedDashboardRead<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
  ): Promise<T> {
    const now = Date.now();
    const current = this.dashboardReadCache.get(key);
    if (current && (current.pending || current.expiresAt > now)) {
      if (current.pending) return current.pending as Promise<T>;
      return current.value as T;
    }

    const pending = load().then((value) => {
      this.dashboardReadCache.set(key, { value, expiresAt: Date.now() + ttlMs });
      if (this.dashboardReadCache.size > 64) {
        for (const [cacheKey, entry] of this.dashboardReadCache) {
          if (!entry.pending && entry.expiresAt <= Date.now()) this.dashboardReadCache.delete(cacheKey);
        }
      }
      return value;
    }).catch((error) => {
      this.dashboardReadCache.delete(key);
      throw error;
    });

    this.dashboardReadCache.set(key, { expiresAt: now + Math.max(ttlMs, 30_000), pending });
    return pending;
  }

  constructor(
    @InjectRepository(User) private readonly usersRepo: Repository<User>,
    @InjectRepository(UserProfile) private readonly profilesRepo: Repository<UserProfile>,
    @InjectRepository(Room) private readonly roomsRepo: Repository<Room>,
    @InjectRepository(Gift) private readonly giftsRepo: Repository<Gift>,
    @InjectRepository(Wallet) private readonly walletsRepo: Repository<Wallet>,
    @InjectRepository(RechargeOrder) private readonly rechargeRepo: Repository<RechargeOrder>,
    @InjectRepository(WithdrawRequest) private readonly withdrawRepo: Repository<WithdrawRequest>,
    @InjectRepository(Report) private readonly reportsRepo: Repository<Report>,
    @InjectRepository(AdminUser) private readonly adminUsersRepo: Repository<AdminUser>,
    @InjectRepository(AppSetting) private readonly settingsRepo: Repository<AppSetting>,
    @InjectRepository(AbuseLog) private readonly abuseRepo: Repository<AbuseLog>,
    @InjectRepository(WalletTransaction) private readonly txRepo: Repository<WalletTransaction>,
    @InjectRepository(VipPlan) private readonly vipRepo: Repository<VipPlan>,
    @InjectRepository(Agency) private readonly agencyRepo: Repository<Agency>,
    @InjectRepository(AgencyMember) private readonly agencyMembersRepo: Repository<AgencyMember>,
    @InjectRepository(AgencyApplication)
    private readonly agencyApplicationsRepo: Repository<AgencyApplication>,
    @InjectRepository(RoomSeat) private readonly roomSeatsRepo: Repository<RoomSeat>,
    @InjectRepository(Notification) private readonly notificationRepo: Repository<Notification>,
    @InjectRepository(UserVip) private readonly userVipRepo: Repository<UserVip>,
    @InjectRepository(UserCosmetic) private readonly userCosmeticRepo: Repository<UserCosmetic>,
    @InjectRepository(UserGameItem) private readonly userGameItemRepo: Repository<UserGameItem>,
    private readonly walletService: WalletService,
    private readonly jwtService: JwtService,
    private readonly realtimeGateway: RealtimeGateway,
    private readonly notificationsService: NotificationsService,
    private readonly usersService: UsersService,
    private readonly agenciesService: AgenciesService,
    private readonly cosmeticsService: CosmeticsService,
    private readonly giftsService: GiftsService,
    private readonly dataSource: DataSource,
    private readonly securityShield: SecurityShieldService,
  ) {}

  async getPublicAgencyRoleBadges() {
    const row = await this.settingsRepo.findOne({ where: { key: 'agency_role_badges' } });
    const fallback = { leaderBadgeUrl: '', hostBadgeUrl: '' };
    if (!row?.value) return fallback;
    try {
      const parsed = JSON.parse(row.value);
      const clean = (value: unknown) => {
        const url = typeof value === 'string' ? value.trim() : '';
        // Dashboard uploads may use nested upload folders or API asset routes.
        const absolute = /^https?:\/\/[^\s]+$/i.test(url);
        const relative = /^\/?(?:uploads|assets|api)\/[A-Za-z0-9._~!$&()*+,;=:@%/?-]+$/.test(url);
        return url.length <= 2048 && (absolute || relative) ? url : '';
      };
      return { leaderBadgeUrl: clean(parsed?.leaderBadgeUrl), hostBadgeUrl: clean(parsed?.hostBadgeUrl) };
    } catch {
      return fallback;
    }
  }

  private staffIdentityDefaults() {
    const role = (label: string, accentColor: string) => ({
      label, accentColor, badgeUrl: '', frameUrl: '', badgeId: '', nameplateUrl: '', messageCardUrl: '', entryEffectUrl: '',
    });
    return {
      super: role('Super Admin', '#D8B35B'),
      admin: role('Admin', '#9AA8C7'),
      manager: role('Manager', '#37A889'),
      rechargeAgent: role('وكيل شحن', '#D8B35B'),
      agencyLeader: role('قائد الوكالة', '#D8B35B'),
      host: role('مضيف', '#37A889'),
    };
  }

  async getStaffIdentityConfig() {
    const defaults = this.staffIdentityDefaults();
    const row = await this.settingsRepo.findOne({ where: { key: 'staff_identity_config' } });
    if (!row?.value) return defaults;
    try {
      const parsed = JSON.parse(row.value);
      const clean = (role: string) => {
        const source = parsed?.[role] && typeof parsed[role] === 'object' ? parsed[role] : {};
        const fallback = defaults[role as keyof typeof defaults];
        const url = (key: string) => typeof source[key] === 'string' && /^(https:\/\/[^\s]+|\/uploads\/[A-Za-z0-9._-]+)$/.test(source[key]) ? source[key].slice(0, 2048) : '';
        const color = typeof source.accentColor === 'string' && /^#[0-9a-f]{6}$/i.test(source.accentColor) ? source.accentColor : fallback.accentColor;
        const label = typeof source.label === 'string' && source.label.trim() ? source.label.trim().slice(0, 32) : fallback.label;
        const badgeId = typeof source.badgeId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source.badgeId) ? source.badgeId : '';
        return { label, accentColor: color, badgeUrl: url('badgeUrl'), frameUrl: url('frameUrl'), badgeId, nameplateUrl: url('nameplateUrl'), messageCardUrl: url('messageCardUrl'), entryEffectUrl: url('entryEffectUrl') };
      };
      return {
        super: clean('super'), admin: clean('admin'), manager: clean('manager'),
        rechargeAgent: clean('rechargeAgent'), agencyLeader: clean('agencyLeader'), host: clean('host'),
      };
    } catch {
      return defaults;
    }
  }

  async patchStaffIdentityConfig(input: Record<string, unknown>) {
    const current = await this.getStaffIdentityConfig();
    const allowed = ['badgeUrl', 'frameUrl', 'nameplateUrl', 'messageCardUrl', 'entryEffectUrl'];
    const url = (value: unknown, key: string) => {
      if (value === undefined) return undefined;
      const raw = String(value || '').trim();
      if (!raw) return '';
      if (raw.length > 2048 || !(/^(https:\/\/[^\s]+|\/uploads\/[A-Za-z0-9._-]+)$/.test(raw))) {
        throw new BadRequestException('Invalid staff identity asset URL: ' + key);
      }
      return raw;
    };
    const next: Record<string, any> = {};
    for (const role of ['super', 'admin', 'manager', 'rechargeAgent', 'agencyLeader', 'host'] as const) {
      const patch = input[role] && typeof input[role] === 'object' ? input[role] as Record<string, unknown> : {};
      const base = current[role];
      const label = patch.label === undefined ? base.label : String(patch.label || '').trim().slice(0, 32);
      if (!label) throw new BadRequestException('Role label cannot be empty');
      const accentColor = patch.accentColor === undefined ? base.accentColor : String(patch.accentColor || '');
      if (!/^#[0-9a-f]{6}$/i.test(accentColor)) throw new BadRequestException('Accent color must be a hex color');
      const assets: Record<string, string> = {};
      for (const key of allowed) assets[key] = url(patch[key], key) ?? base[key as keyof typeof base] as string;
      const badgeId = patch.badgeId === undefined
        ? base.badgeId
        : (typeof patch.badgeId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(patch.badgeId) ? patch.badgeId : '');
      next[role] = { label, accentColor, ...assets, badgeId };
    }
    const key = 'staff_identity_config';
    const existing = await this.settingsRepo.findOne({ where: { key } });
    if (existing) {
      existing.value = JSON.stringify(next);
      existing.description = 'Native admin role identity assets and labels';
      await this.settingsRepo.save(existing);
    } else {
      await this.settingsRepo.save(this.settingsRepo.create({
        key, value: JSON.stringify(next), description: 'Native admin role identity assets and labels',
      }));
    }
    return next;
  }

  async getToastManagerConfig() {
    const row = await this.settingsRepo.findOne({ where: { key: 'toast_manager_config' } });
    const defaults = {
      version: 1,
      giftSend: { backgroundUrl: '', shineEnabled: true, frameGlowEnabled: true, durationSeconds: 3, avatarX: 8, avatarY: 50, textX: 25, textY: 50, bodyX: 25, bodyY: 67, countX: 88, countY: 50, widthDp: 340, heightDp: 100, avatarSizeDp: 44, titleSizeSp: 13, bodySizeSp: 12, countSizeSp: 12 },
      luckyWinNormal: { backgroundUrl: '', shineEnabled: true, frameGlowEnabled: true, durationSeconds: 4, avatarX: 8, avatarY: 42, textX: 25, textY: 42, bodyX: 25, bodyY: 62, countX: 88, countY: 50, widthDp: 340, heightDp: 100, avatarSizeDp: 44, titleSizeSp: 13, bodySizeSp: 12, countSizeSp: 12 },
      luckyWinHigh: { backgroundUrl: '', shineEnabled: true, frameGlowEnabled: true, durationSeconds: 5, avatarX: 8, avatarY: 42, textX: 25, textY: 42, bodyX: 25, bodyY: 62, countX: 88, countY: 50, widthDp: 340, heightDp: 100, avatarSizeDp: 44, titleSizeSp: 13, bodySizeSp: 12, countSizeSp: 12 },
      luckyButton: { iconUrl: '', durationSeconds: 5, pulseEnabled: true },
    };
    if (!row?.value) return defaults;
    try {
      const parsed = JSON.parse(row.value);
      const cleanStyle = (key: string, duration: number) => {
        const raw = parsed?.[key] && typeof parsed[key] === 'object' ? parsed[key] : {};
        return {
          backgroundUrl: typeof raw.backgroundUrl === 'string' ? raw.backgroundUrl : '',
          shineEnabled: raw.shineEnabled !== false,
          frameGlowEnabled: raw.frameGlowEnabled !== false,
          durationSeconds: Math.max(1, Math.min(12, Math.floor(Number(raw.durationSeconds) || duration))),
          avatarX: Math.max(0, Math.min(100, Number(raw.avatarX ?? (key === 'giftSend' ? 8 : 8)) || 0)),
          avatarY: Math.max(0, Math.min(100, Number(raw.avatarY ?? (key === 'giftSend' ? 50 : 42)) || 0)),
          textX: Math.max(0, Math.min(100, Number(raw.textX ?? 25) || 0)),
          textY: Math.max(0, Math.min(100, Number(raw.textY ?? (key === 'giftSend' ? 50 : 42)) || 0)),
          bodyX: Math.max(0, Math.min(100, Number(raw.bodyX ?? (key === 'giftSend' ? 25 : 25)) || 0)),
          bodyY: Math.max(0, Math.min(100, Number(raw.bodyY ?? (key === 'giftSend' ? 67 : 62)) || 0)),
          countX: Math.max(0, Math.min(100, Number(raw.countX ?? 88) || 0)),
          countY: Math.max(0, Math.min(100, Number(raw.countY ?? 50) || 0)),
          widthDp: Math.max(220, Math.min(360, Math.round(Number(raw.widthDp) || 340))),
          heightDp: Math.max(60, Math.min(180, Math.round(Number(raw.heightDp) || 100))),
          avatarSizeDp: Math.max(20, Math.min(76, Math.round(Number(raw.avatarSizeDp) || 44))),
          titleSizeSp: Math.max(8, Math.min(30, Math.round(Number(raw.titleSizeSp) || 13))),
          bodySizeSp: Math.max(8, Math.min(30, Math.round(Number(raw.bodySizeSp) || 12))),
          countSizeSp: Math.max(8, Math.min(30, Math.round(Number(raw.countSizeSp) || 12))),
        };
      };
      const button = parsed?.luckyButton && typeof parsed.luckyButton === 'object' ? parsed.luckyButton : {};
      return {
        version: Math.max(1, Math.floor(Number(parsed.version) || 1)),
        giftSend: cleanStyle('giftSend', 3),
        luckyWinNormal: cleanStyle('luckyWinNormal', 4),
        luckyWinHigh: cleanStyle('luckyWinHigh', 5),
        luckyButton: {
          iconUrl: typeof button.iconUrl === 'string' ? button.iconUrl : '',
          durationSeconds: Math.max(1, Math.min(12, Math.floor(Number(button.durationSeconds) || 5))),
          pulseEnabled: button.pulseEnabled !== false,
        },
      };
    } catch {
      return defaults;
    }
  }

  async patchToastManagerConfig(input: Record<string, unknown>) {
    const previous = await this.getToastManagerConfig();
    const cleanUrl = (value: unknown, key: string) => {
      const raw = typeof value === 'string' ? value.trim() : '';
      if (!raw) return '';
      if (raw.length > 2048) throw new BadRequestException(`Invalid ${key} URL`);
      if (/^\/uploads\/[A-Za-z0-9._-]+$/i.test(raw)) return raw;
      try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
      } catch {}
      throw new BadRequestException(`Invalid ${key} URL`);
    };
    const cleanStyle = (key: string, duration: number) => {
      const raw = input[key] && typeof input[key] === 'object' ? input[key] as Record<string, unknown> : {};
      const old = previous[key as 'giftSend' | 'luckyWinNormal' | 'luckyWinHigh'];
      return {
        backgroundUrl: cleanUrl(raw.backgroundUrl, key),
        shineEnabled: raw.shineEnabled !== false,
        frameGlowEnabled: raw.frameGlowEnabled !== false,
        durationSeconds: Math.max(1, Math.min(12, Math.floor(Number(raw.durationSeconds) || duration))),
        avatarX: Math.max(0, Math.min(100, Number(raw.avatarX ?? old.avatarX) || 0)),
        avatarY: Math.max(0, Math.min(100, Number(raw.avatarY ?? old.avatarY) || 0)),
        textX: Math.max(0, Math.min(100, Number(raw.textX ?? old.textX) || 0)),
        textY: Math.max(0, Math.min(100, Number(raw.textY ?? old.textY) || 0)),
        bodyX: Math.max(0, Math.min(100, Number(raw.bodyX ?? old.bodyX) || 0)),
        bodyY: Math.max(0, Math.min(100, Number(raw.bodyY ?? old.bodyY) || 0)),
        countX: Math.max(0, Math.min(100, Number(raw.countX ?? old.countX) || 0)),
        countY: Math.max(0, Math.min(100, Number(raw.countY ?? old.countY) || 0)),
        widthDp: Math.max(220, Math.min(360, Math.round(Number(raw.widthDp ?? old.widthDp) || 340))),
        heightDp: Math.max(60, Math.min(180, Math.round(Number(raw.heightDp ?? old.heightDp) || 100))),
        avatarSizeDp: Math.max(20, Math.min(76, Math.round(Number(raw.avatarSizeDp ?? old.avatarSizeDp) || 44))),
        titleSizeSp: Math.max(8, Math.min(30, Math.round(Number(raw.titleSizeSp ?? old.titleSizeSp) || 13))),
        bodySizeSp: Math.max(8, Math.min(30, Math.round(Number(raw.bodySizeSp ?? old.bodySizeSp) || 12))),
        countSizeSp: Math.max(8, Math.min(30, Math.round(Number(raw.countSizeSp ?? old.countSizeSp) || 12))),
      };
    };
    const button = input.luckyButton && typeof input.luckyButton === 'object' ? input.luckyButton as Record<string, unknown> : {};
    const current = {
      version: previous.version + 1,
      giftSend: cleanStyle('giftSend', 3),
      luckyWinNormal: cleanStyle('luckyWinNormal', 4),
      luckyWinHigh: cleanStyle('luckyWinHigh', 5),
      luckyButton: {
        iconUrl: cleanUrl(button.iconUrl, 'lucky button icon'),
        durationSeconds: Math.max(1, Math.min(12, Math.floor(Number(button.durationSeconds) || 5))),
        pulseEnabled: button.pulseEnabled !== false,
      },
    };
    const existing = await this.settingsRepo.findOne({ where: { key: 'toast_manager_config' } });
    if (existing) {
      existing.value = JSON.stringify(current);
      existing.description = 'Dashboard-managed global toast styles and lucky button';
      await this.settingsRepo.save(existing);
    } else {
      await this.settingsRepo.save(this.settingsRepo.create({
        key: 'toast_manager_config',
        value: JSON.stringify(current),
        description: 'Dashboard-managed global toast styles and lucky button',
      }));
    }
    return current;
  }

  async getMysteriousManConfig() {
    const row = await this.settingsRepo.findOne({ where: { key: 'mysterious_man_config' } });
    const defaults = { enabled: false, eligibleVipLevels: [], avatarUrl: '', entryMode: 'video', entryText: 'دخل الرجل الغامض', entryEffectUrl: '', messageEffectUrl: '' };
    if (!row?.value) return defaults;
    try {
      const parsed = JSON.parse(row.value);
      return {
        enabled: parsed.enabled === true,
        eligibleVipLevels: Array.isArray(parsed.eligibleVipLevels) ? [...new Set(parsed.eligibleVipLevels.map(Number).filter((level: number) => Number.isInteger(level) && level >= 1 && level <= 7))].sort((a: number, b: number) => a - b) : [],
        avatarUrl: typeof parsed.avatarUrl === 'string' ? parsed.avatarUrl : '',
        entryMode: parsed.entryMode === 'text' ? 'text' : 'video',
        entryText: typeof parsed.entryText === 'string' ? parsed.entryText.slice(0, 160) : 'دخل الرجل الغامض',
        entryEffectUrl: typeof parsed.entryEffectUrl === 'string' ? parsed.entryEffectUrl : '',
        messageEffectUrl: typeof parsed.messageEffectUrl === 'string' ? parsed.messageEffectUrl : '',
      };
    } catch {
      return defaults;
    }
  }

  async patchMysteriousManConfig(input: Record<string, unknown>) {
    const cleanUrl = (value: unknown, key: string) => {
      const raw = typeof value === 'string' ? value.trim() : '';
      if (!raw) return '';
      if (raw.length > 2048) throw new BadRequestException(`Invalid ${key} URL`);
      // The upload endpoint intentionally returns same-origin paths such as
      // /uploads/<uuid>. Accept those paths as well as absolute public URLs.
      // Reject arbitrary relative paths and non-HTTP schemes.
      if (/^\/uploads\/[A-Za-z0-9._-]+$/i.test(raw)) return raw;
      try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
      } catch {}
      throw new BadRequestException(`Invalid ${key} URL`);
    };
    const eligibleVipLevels = Array.isArray(input.eligibleVipLevels)
      ? [...new Set(input.eligibleVipLevels.map(Number).filter((level: number) => Number.isInteger(level) && level >= 1 && level <= 7))].sort((a: number, b: number) => a - b)
      : [];
    const current = {
      enabled: input.enabled === true,
      eligibleVipLevels,
      avatarUrl: cleanUrl(input.avatarUrl, 'avatar'),
      entryMode: input.entryMode === 'text' ? 'text' : 'video',
      entryText: (typeof input.entryText === 'string' ? input.entryText.trim() : 'دخل الرجل الغامض').slice(0, 160) || 'دخل الرجل الغامض',
      entryEffectUrl: cleanUrl(input.entryEffectUrl, 'entry effect'),
      messageEffectUrl: cleanUrl(input.messageEffectUrl, 'message effect'),
    };
    const existing = await this.settingsRepo.findOne({ where: { key: 'mysterious_man_config' } });
    if (existing) {
      existing.value = JSON.stringify(current);
      existing.description = 'Dashboard-managed Mysterious Man shared media';
      await this.settingsRepo.save(existing);
    } else {
      await this.settingsRepo.save(this.settingsRepo.create({
        key: 'mysterious_man_config',
        value: JSON.stringify(current),
        description: 'Dashboard-managed Mysterious Man shared media',
      }));
    }

    // A global disable is a hard stop, not just a display policy: clear the
    // persisted opt-in so users stay in their natural identity if the feature
    // is enabled again later.
    if (!current.enabled) {
      await this.dataSource.query(
        'UPDATE users SET "mysteriousMode" = false WHERE "mysteriousMode" = true',
      );
    }
    return current;
  }

  async getLuckyCannonConfig() {
    const row = await this.settingsRepo.findOne({ where: { key: 'lucky_gift_cannon_config' } });
    const defaults = { enabled: true, durationSeconds: 2, soundEnabled: true };
    if (!row?.value) return defaults;
    try {
      const parsed = JSON.parse(row.value);
      return {
        enabled: parsed.enabled !== false,
        durationSeconds: Math.max(1, Math.min(10, Math.floor(Number(parsed.durationSeconds) || 2))),
        soundEnabled: parsed.soundEnabled !== false,
      };
    } catch {
      return defaults;
    }
  }

  async patchLuckyCannonConfig(input: Record<string, unknown>) {
    const current = {
      enabled: input.enabled === true,
      durationSeconds: Math.max(1, Math.min(10, Math.floor(Number(input.durationSeconds) || 2))),
      soundEnabled: input.soundEnabled !== false,
    };
    const existing = await this.settingsRepo.findOne({ where: { key: 'lucky_gift_cannon_config' } });
    if (existing) {
      existing.value = JSON.stringify(current);
      existing.description = 'Dashboard-managed Lucky Gift Cannon configuration';
      await this.settingsRepo.save(existing);
    } else {
      await this.settingsRepo.save(this.settingsRepo.create({
        key: 'lucky_gift_cannon_config',
        value: JSON.stringify(current),
        description: 'Dashboard-managed Lucky Gift Cannon configuration',
      }));
    }
    return current;
  }

  async getSupportChestConfig() {
    const row = await this.settingsRepo.findOne({ where: { key: 'support_chest_config' } });
    const defaults = {
      enabled: false, iconVisible: true, soundEnabled: true,
      explosionEffect: { enabled: true, mediaUrl: '', soundUrl: '', width: 100, height: 100, startX: 50, startY: 46, endX: 50, endY: 50, durationMs: 1800, opacity: 100 },
      toast: { enabled: true, backgroundUrl: '', height: 104, yOffset: 72, titleSizeSp: 17, bodySizeSp: 14, giftSizeDp: 58, showWinnerName: true },
      goalMode: 'coins',
      coinTarget: 100000, diamondTarget: 10000, giftIds: [], giftSelectionMode: 'all',
      giftCategories: ['normal', 'lucky', 'cp'],
      levels: [{
        level: 1, title: 'الصندوق الذهبي', goalMode: 'coins', rewardDays: 0,
        coinTarget: 100000, diamondTarget: 0, giftCount: 1,
        giftCategories: ['normal', 'lucky', 'cp'], giftSelectionMode: 'all', giftIds: [], imageUrl: '',
        rewards: [{ type: 'coins', amount: 5000, itemId: '' }],
      }],
      rewardType: 'none', rewardItemId: '', rewardAmount: 0,
      instructions: 'لكل روم تقدم مستقل لا يتأثر بمساهمات الرومات الأخرى. عند اكتمال هدف الروم ينفجر صندوقه وتُمنح جميع مكافآته لمفجّر الصندوق.',
    };
    if (!row) return defaults;
    try {
      const parsed = JSON.parse(row.value);
      return {
        ...defaults,
        ...parsed,
        giftSelectionMode: parsed.giftSelectionMode
          || (Array.isArray(parsed.giftIds) && parsed.giftIds.length ? 'selected' : 'all'),
      };
    } catch { return defaults; }
  }

  async patchSupportChestConfig(input: Record<string, unknown>) {
    const allowedModes = new Set(['coins', 'diamonds', 'both']);
    const allowedRewards = new Set(['none', 'coins', 'diamonds', 'frame', 'badge', 'vip', 'gift']);
    const allowedCategories = new Set(['normal', 'lucky', 'cp']);
    const goalMode = String(input.goalMode || 'coins');
    const rewardType = String(input.rewardType || 'none');
    if (!allowedModes.has(goalMode)) throw new BadRequestException('Invalid support chest goal mode');
    if (!allowedRewards.has(rewardType)) throw new BadRequestException('Invalid support chest reward type');
    const coinTarget = Math.max(0, Math.floor(Number(input.coinTarget) || 0));
    const diamondTarget = Math.max(0, Math.floor(Number(input.diamondTarget) || 0));
    if (goalMode === 'coins' && coinTarget < 1) throw new BadRequestException('Coin target must be positive');
    if (goalMode === 'diamonds' && diamondTarget < 1) throw new BadRequestException('Diamond target must be positive');
    if (goalMode === 'both' && (coinTarget < 1 || diamondTarget < 1)) throw new BadRequestException('Both targets must be positive');
    const giftCategories = Array.isArray(input.giftCategories)
      ? [...new Set(input.giftCategories.map(String).filter(x => allowedCategories.has(x)))]
      : ['normal', 'lucky', 'cp'];
    if (!giftCategories.length) throw new BadRequestException('اختر قسماً واحداً على الأقل من أقسام الهدايا');
    const giftIds = Array.isArray(input.giftIds) ? [...new Set(input.giftIds.map(String).map(x => x.trim()).filter(Boolean))] : [];
    const giftSelectionMode = String(input.giftSelectionMode || (giftIds.length ? 'selected' : 'all')) === 'selected' ? 'selected' : 'all';
    if (giftSelectionMode === 'selected' && !giftIds.length) throw new BadRequestException('اختر هدية واحدة على الأقل أو اختر جميع الهدايا');
    const rawLevels = Array.isArray(input.levels) ? input.levels as Record<string, any>[] : [];
    if (rawLevels.length !== 3) throw new BadRequestException('يجب إعداد المستويات الثلاثة لصندوق الدعم قبل الحفظ');
    const levels = rawLevels.map((level, index) => {
      const mode = String(level.goalMode || 'coins');
      if (!allowedModes.has(mode)) throw new BadRequestException('نوع هدف غير صالح في مستوى الصندوق');
      const levelCoins = Math.max(0, Math.floor(Number(level.coinTarget) || 0));
      const levelDiamonds = Math.max(0, Math.floor(Number(level.diamondTarget) || 0));
      if ((mode === 'coins' && levelCoins < 1) || (mode === 'diamonds' && levelDiamonds < 1)
          || (mode === 'both' && (levelCoins < 1 || levelDiamonds < 1))) {
        throw new BadRequestException('يجب تحديد هدف صحيح لكل مستوى');
      }
      const categories = Array.isArray(level.giftCategories)
        ? [...new Set(level.giftCategories.map(String).filter(x => allowedCategories.has(x) && giftCategories.includes(x)))]
        : giftCategories;
      if (!categories.length) throw new BadRequestException('اختر قسماً مشتركاً واحداً على الأقل للهدايا العامة ولهذا المستوى');
      const levelGiftIds = Array.isArray(level.giftIds) ? [...new Set(level.giftIds.map(String).map(x => x.trim()).filter(Boolean))] : [];
      const levelGiftSelectionMode = String(level.giftSelectionMode || (levelGiftIds.length ? 'selected' : 'all')) === 'selected' ? 'selected' : 'all';
      if (levelGiftSelectionMode === 'selected' && !levelGiftIds.length) throw new BadRequestException('اختر هدية واحدة على الأقل لهذا المستوى أو اختر جميع الهدايا');
      const features = Array.isArray(level.features)
        ? [...new Set(level.features.map((value: any) => String(value || '').trim()).filter(Boolean))].slice(0, 20)
        : String(level.featuresText || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean).slice(0, 20);
      const rewards = Array.isArray(level.rewards) ? level.rewards.map((reward: any) => {
        const type = String(reward?.type || '');
        if (!allowedRewards.has(type) || type === 'none') throw new BadRequestException('نوع مكافأة غير صالح في مستوى الصندوق');
        const amount = ['frame', 'badge'].includes(type) ? 1 : Math.max(1, Math.floor(Number(reward?.amount) || 1));
        const itemId = String(reward?.itemId || '').trim().slice(0, 160);
        if (['frame', 'badge', 'vip', 'gift'].includes(type) && !itemId) throw new BadRequestException('حدد العنصر المطلوب لكل مكافأة');
        const durationDays = Math.max(0, Math.min(3650, Math.floor(Number(reward?.durationDays ?? level.rewardDays) || 0)));
        return { type, amount, itemId, durationDays };
      }) : [];
      if (!rewards.length) throw new BadRequestException('أضف مكافأة واحدة على الأقل لكل مستوى');
      return {
        level: index + 1,
        title: String(level.title || ('المستوى ' + (index + 1))).slice(0, 80),
        goalMode: mode, coinTarget: levelCoins, diamondTarget: levelDiamonds,
        giftCount: Math.max(1, Math.min(100000, Math.floor(Number(level.giftCount) || 1))),
        giftCategories: categories,
        giftSelectionMode: levelGiftSelectionMode,
        giftIds: levelGiftIds,
        imageUrl: String(level.imageUrl || '').trim().slice(0, 2048),
        features,
        rewards,
        rewardDays: Math.max(0, Math.min(3650, Math.floor(Number(level.rewardDays) || 0))),
      };
    });
    if (!levels.length) throw new BadRequestException('أضف مستوى واحداً على الأقل للصندوق');
    const frameIds = [...new Set(levels.flatMap(x => x.rewards.filter(r => r.type === 'frame').map(r => r.itemId)))];
    const badgeIds = [...new Set(levels.flatMap(x => x.rewards.filter(r => r.type === 'badge').map(r => r.itemId)))];
    const vipIds = [...new Set(levels.flatMap(x => x.rewards.filter(r => r.type === 'vip').map(r => r.itemId)))];
    const rewardGiftIds = [...new Set(levels.flatMap(x => x.rewards.filter(r => r.type === 'gift').map(r => r.itemId)))];
    if (frameIds.length) {
      const active = await this.dataSource.getRepository(Cosmetic).find({ where: { id: In(frameIds), isActive: true } });
      if (active.length !== frameIds.length) throw new BadRequestException('تأكد أن كل الإطارات المختارة موجودة وفعالة');
    }
    if (badgeIds.length) {
      const active = await this.dataSource.getRepository(Badge).find({ where: { id: In(badgeIds), isActive: true } });
      if (active.length !== badgeIds.length) throw new BadRequestException('تأكد أن كل الشارات المختارة موجودة وفعالة');
    }
    if (vipIds.length) {
      const active = await this.vipRepo.find({ where: { id: In(vipIds), isActive: true } });
      if (active.length !== vipIds.length) throw new BadRequestException('تأكد أن كل خطط VIP المختارة موجودة وفعالة');
    }
    const allGiftIds = [...new Set([
      ...(giftSelectionMode === 'selected' ? giftIds : []),
      ...levels.flatMap(x => x.giftSelectionMode === 'selected' ? x.giftIds : []),
      ...rewardGiftIds,
    ])];
    if (allGiftIds.length) {
      // Validate only the gift IDs referenced by this configuration. Loading the
      // entire active gift catalogue on every save needlessly increases latency.
      const activeGifts = await this.giftsRepo.find({
        where: { id: In(allGiftIds), isActive: true },
        select: { id: true } as any,
      });
      if (activeGifts.length !== allGiftIds.length) {
        throw new BadRequestException('يوجد معرّف هدية غير صالح أو غير فعال في إعدادات الصندوق');
      }
    }
    const rawEffect = input.explosionEffect && typeof input.explosionEffect === 'object'
      ? input.explosionEffect as Record<string, unknown> : {};
    const mediaUrl = String(rawEffect.mediaUrl || '').trim().slice(0, 2048);
    const soundUrl = String(rawEffect.soundUrl || '').trim().slice(0, 2048);
    const validChestMediaUrl = (value: string) => !value || /^(https:\/\/[^\s]+|\/uploads\/[A-Za-z0-9._-]+)$/.test(value);
    if (!validChestMediaUrl(mediaUrl)) {
      throw new BadRequestException('رابط مؤثر الانفجار يجب أن يكون HTTPS أو ملفاً داخل /uploads');
    }
    if (!validChestMediaUrl(soundUrl)) {
      throw new BadRequestException('رابط صوت الانفجار يجب أن يكون HTTPS أو ملفاً داخل /uploads');
    }
    const rawToast = input.toast && typeof input.toast === 'object'
      ? input.toast as Record<string, unknown> : {};
    const toastBackgroundUrl = String(rawToast.backgroundUrl || '').trim().slice(0, 2048);
    if (!validChestMediaUrl(toastBackgroundUrl)) {
      throw new BadRequestException('رابط خلفية التوست يجب أن يكون HTTPS أو ملفاً داخل /uploads');
    }
    const bounded = (value: unknown, fallback: number, min: number, max: number) => {
      const n = Number(value);
      return Math.max(min, Math.min(max, Number.isFinite(n) ? n : fallback));
    };
    const explosionEffect = {
      enabled: rawEffect.enabled === true,
      mediaUrl,
      soundUrl,
      width: bounded(rawEffect.width, 100, 10, 180),
      height: bounded(rawEffect.height, 100, 10, 180),
      startX: bounded(rawEffect.startX, 50, 0, 100),
      startY: bounded(rawEffect.startY, 46, 0, 100),
      endX: bounded(rawEffect.endX, 50, 0, 100),
      endY: bounded(rawEffect.endY, 50, 0, 100),
      durationMs: Math.floor(bounded(rawEffect.durationMs, 1800, 400, 8000)),
      opacity: bounded(rawEffect.opacity, 100, 10, 100),
    };
    const toast = {
      enabled: rawToast.enabled !== false,
      backgroundUrl: toastBackgroundUrl,
      height: Math.floor(bounded(rawToast.height, 104, 60, 240)),
      yOffset: Math.floor(bounded(rawToast.yOffset, 72, 0, 300)),
      titleSizeSp: bounded(rawToast.titleSizeSp, 17, 10, 36),
      bodySizeSp: bounded(rawToast.bodySizeSp, 14, 8, 30),
      giftSizeDp: Math.floor(bounded(rawToast.giftSizeDp, 58, 24, 120)),
      showWinnerName: rawToast.showWinnerName !== false,
    };
    const current = {
      enabled: input.enabled === true,
      iconVisible: input.iconVisible !== false,
      goalMode, coinTarget, diamondTarget, giftIds, giftSelectionMode,
      giftCategories, levels,
      rewardType,
      rewardItemId: String(input.rewardItemId || '').trim(),
      rewardAmount: Math.max(0, Math.floor(Number(input.rewardAmount) || 0)),
      instructions: String(input.instructions || '').slice(0, 3000),
      soundEnabled: input.soundEnabled !== false,
      explosionEffect,
      toast,
    };
    // Serialize admin saves and verify the exact value read back from PostgreSQL
    // in the same transaction. This prevents concurrent saves from silently
    // overwriting one another and avoids reporting success for an unpersisted value.
    const persisted = await this.dataSource.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['support_chest_config']);
      const repo = manager.getRepository(AppSetting);
      let existing = await repo.findOne({
        where: { key: 'support_chest_config' },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        existing.value = JSON.stringify(current);
        existing.description = 'JEHO support chest multi-level configuration';
        await repo.save(existing);
      } else {
        existing = repo.create({
          key: 'support_chest_config',
          value: JSON.stringify(current),
          description: 'JEHO support chest multi-level configuration',
        });
        await repo.save(existing);
      }
      const verified = await repo.findOne({ where: { key: 'support_chest_config' } });
      if (!verified?.value) throw new InternalServerErrorException('تعذّر تأكيد حفظ إعدادات صندوق الدعم في قاعدة البيانات');
      let readBack: any;
      try { readBack = JSON.parse(verified.value); }
      catch { throw new InternalServerErrorException('تعذّرت قراءة إعدادات صندوق الدعم بعد الحفظ'); }
      if (JSON.stringify(readBack) !== JSON.stringify(current)) {
        throw new InternalServerErrorException('لم تتطابق إعدادات صندوق الدعم مع النسخة المحفوظة في قاعدة البيانات');
      }
      return readBack;
    });
    const liveRooms = await this.roomsRepo.find({ where: [{ status: RoomStatus.OPEN }, { status: RoomStatus.LOCKED }], select: { id: true } as any });
    const configAt = new Date().toISOString();
    for (const room of liveRooms) {
      this.realtimeGateway.emitToRoom(room.id, 'room:event', {
        roomId: room.id, event: 'support_chest:config_updated',
        payload: { config: persisted }, at: configAt,
      });
    }
    return persisted;
  }

  async dashboard(staffRole: string = 'super') {
    const role = String(staffRole || 'super').toLowerCase();
    return this.cachedDashboardRead(`dashboard:overview:${role}`, 15_000, () =>
      this.buildDashboardSnapshot(role),
    );
  }

  private async buildDashboardSnapshot(staffRole: string) {
    const [
      users,
      deletedUsers,
      rooms,
      liveRooms,
      gifts,
      pendingWithdraws,
      pendingReports,
      revenueTotals,
    ] = await Promise.all([
      this.usersRepo.count({ where: { status: Not(UserStatus.DELETED) } }),
      this.usersRepo.count({ where: { status: UserStatus.DELETED } }),
      this.roomsRepo.count({ where: { status: RoomStatus.OPEN } }),
      this.roomsRepo.count({
        where: { status: RoomStatus.OPEN, activeHostId: Not(IsNull()) },
      }),
      this.giftsRepo.count({ where: { isActive: true } }),
      this.withdrawRepo.count({ where: { status: WithdrawStatus.PENDING } }),
      this.reportsRepo.count({ where: { status: ReportStatus.PENDING } }),
      // One filtered aggregate replaces three full scans of recharge_orders
      // (lifetime total, provider grouping and today's total). Provider detail
      // is loaded lazily by the charts endpoint after the first dashboard paint.
      this.rechargeRepo
        .createQueryBuilder('r')
        .select('COALESCE(SUM(r.amountFiat),0)', 'total')
        .addSelect(
          'COALESCE(SUM(CASE WHEN r.completedAt >= :dayStart THEN r.amountFiat ELSE 0 END),0)',
          'today',
        )
        .where('r.status = :status', { status: RechargeStatus.COMPLETED })
        .setParameter('dayStart', (() => {
          const d = new Date();
          d.setHours(0, 0, 0, 0);
          return d;
        })())
        .getRawOne(),
    ]);

    const rawTotal = Number(revenueTotals?.total || 0);
    const baselineRow = await this.settingsRepo.findOne({
      where: { key: 'dashboard_revenue_baseline_fiat' },
    });
    const baseline = Math.max(0, Number(baselineRow?.value || 0) || 0);
    const totalRev = Math.max(0, rawTotal - baseline);
    const todayRaw = Number(revenueTotals?.today || 0);
    // After a revenue reset, hide legacy totals; keep today's new sales visible.
    const todayRevenue = baseline > 0 && totalRev <= 0 ? 0 : todayRaw;

    const snapshot = {
      brand: 'JEHO CHAT',
      users,
      totalUsers: users,
      deletedUsers,
      rooms,
      openRooms: rooms,
      liveStreams: liveRooms,
      streams: liveRooms,
      activeStreams: liveRooms,
      activeGifts: gifts,
      pendingWithdraws,
      pendingReports,
      totalRechargeFiat: totalRev,
      revenue: totalRev,
      totalRevenue: totalRev,
      todayRevenue,
      // Provider breakdown is supplied by the deferred charts request. Avoid a second full-table aggregate here.\n      revenueByProvider: [],
    };

    // The dashboard endpoint is shared by all three native staff ranks.
    // Return only metrics that each rank is permitted to administer.
    if (staffRole === 'super') return snapshot;
    if (staffRole === 'admin') {
      const adminSnapshot: Record<string, unknown> = { ...snapshot };
      for (const key of [
        'pendingWithdraws',
        'totalRechargeFiat',
        'revenue',
        'totalRevenue',
        'todayRevenue',
        'revenueByProvider',
      ]) {
        delete adminSnapshot[key];
      }
      return adminSnapshot;
    }
    return {
      brand: snapshot.brand,
      rooms: snapshot.rooms,
      openRooms: snapshot.openRooms,
      liveStreams: snapshot.liveStreams,
      streams: snapshot.streams,
      activeStreams: snapshot.activeStreams,
      pendingReports: snapshot.pendingReports,
    };
  }

  private providerRevenueLabel(provider: string): string {
    switch (String(provider || '').toLowerCase()) {
      case 'google_play':
        return 'جوجل بلاي';
      case 'fourthwall':
        return 'بطاقة';
      case 'binance_wallet':
      case 'binance_pay':
      case 'crypto':
        return 'USDT';
      case 'sham_cash':
        return 'شام كاش';
      case 'stripe':
        return 'Stripe';
      case 'paypal':
        return 'PayPal';
      case 'admin':
        return 'أدمن';
      case 'recharge_agent':
        return 'وكيل شحن';
      default:
        return provider || 'أخرى';
    }
  }

  /** Currently live voice rooms for the admin overview panel. */
  async dashboardLive() {
    return this.cachedDashboardRead('dashboard:live-rooms', 5_000, () =>
      this.buildDashboardLiveRooms(),
    );
  }

  private async buildDashboardLiveRooms() {
    const rooms = await this.roomsRepo
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.host', 'host')
      .where('r.status = :open', { open: RoomStatus.OPEN })
      .andWhere('r.activeHostId IS NOT NULL')
      .orderBy('r.viewerCount', 'DESC')
      .addOrderBy('r.updatedAt', 'DESC')
      .take(20)
      .getMany();

    const needFetch = [
      ...new Set(
        rooms
          .filter((r) => r.activeHostId && r.host?.id !== r.activeHostId)
          .map((r) => r.activeHostId as string),
      ),
    ];
    const extraHosts =
      needFetch.length > 0
        ? await this.usersRepo.find({
            where: { id: In(needFetch) },
            select: ['id', 'displayName', 'username', 'avatarUrl'],
          })
        : [];
    const hostById = new Map(extraHosts.map((u) => [u.id, u]));

    return rooms.map((r) => {
      const liveHost =
        (r.activeHostId && r.host?.id === r.activeHostId ? r.host : null) ||
        (r.activeHostId ? hostById.get(r.activeHostId) : null) ||
        r.host;
      return {
        id: r.id,
        title: r.title,
        roomName: r.title,
        hostName: liveHost?.displayName || liveHost?.username || '—',
        userName: liveHost?.displayName || liveHost?.username || '—',
        viewers: Number(r.viewerCount || 0),
        viewerCount: Number(r.viewerCount || 0),
        agencyId: r.agencyId,
        roomKind: r.roomKind,
        coverUrl: r.coverUrl,
        status: 'live',
      };
    });
  }

  async listUsers(query: PaginationDto) {
    await this.ensureStaffRoleColumn();
    const qb = this.usersRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.wallet', 'wallet')
      .leftJoinAndSelect('u.profile', 'profile')
      .orderBy('u.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);

    if (query.search?.trim()) {
      const raw = query.search.trim();
      const s = `%${raw}%`;
      // publicId is VARCHAR — never bind as Number (PG: varchar = int fails).
      qb.andWhere(
        '(u.displayName ILIKE :s OR u.username ILIKE :s OR u.email ILIKE :s OR CAST(u.id AS text) ILIKE :s OR u.publicId = :publicIdExact OR CAST(u.publicId AS text) ILIKE :s)',
        { s, publicIdExact: raw },
      );
    }
    const status = (query.status || '').toLowerCase();
    if (status === 'banned') {
      qb.andWhere('u.status = :st', { st: UserStatus.BANNED });
    } else if (status === 'active') {
      qb.andWhere('u.status = :st', { st: UserStatus.ACTIVE });
    } else if (status === 'deleted') {
      qb.andWhere('u.status = :st', { st: UserStatus.DELETED });
    } else {
      // Default list hides soft-deleted accounts.
      qb.andWhere('u.status != :deleted', { deleted: UserStatus.DELETED });
    }

    const [items, total] = await qb.getManyAndCount();
    const frameByUser = await this.equippedFramesByUserIds(
      items.map((u) => u.id),
    );
    const mapped = items.map((u) => {
      const base = this.mapAdminUser(u) as Record<string, unknown>;
      const equipped = frameByUser.get(u.id) || null;
      const profileFrame =
        (u.profile as any)?.vipBadgeUrl || (u.profile as any)?.hostBadgeUrl || null;
      const frameUrl = equipped || profileFrame || null;
      return {
        ...base,
        frameUrl,
        frameAnimUrl: equipped || frameUrl,
      };
    });
    return paginate(mapped, total, query.page || 1, query.limit || 20);
  }

  private async ensureStaffRoleColumn() {
    if (this.staffRoleColumnReady) return;
    try {
      await this.dataSource.query(`
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS "staffRole" varchar(16) DEFAULT NULL
      `);
    } catch {
      // column may already exist or DB user lacks ALTER
    }
    this.staffRoleColumnReady = true;
  }

  private async ensureDashboardPermissionsColumn() {
    if (this.dashboardPermissionsColumnReady) return;
    try {
      await this.dataSource.query(`
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS "dashboardPermissions" jsonb DEFAULT NULL
      `);
    } catch {
      // column may already exist
    }
    this.dashboardPermissionsColumnReady = true;
  }

  private publicAdminUser(user: User) {
    const staffRole = normalizeStaffRole(user);
    const superAdmin = staffRole === 'super';
    const permissions = superAdmin
      ? fullPermissions()
      : normalizePermissions(user.dashboardPermissions);
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      displayName: user.displayName,
      name: user.displayName,
      isAdmin: superAdmin || staffRole === 'operator',
      isSuperAdmin: superAdmin,
      staffRole,
      status: user.status,
      role: 'admin',
      permissions,
      modules: [...DASHBOARD_MODULES],
    };
  }

  /** Equipped headwear frames (vip_badge / host_badge) keyed by userId. */
  private async equippedFramesByUserIds(
    userIds: string[],
  ): Promise<Map<string, string>> {
    const frameByUser = new Map<string, string>();
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return frameByUser;
    const equipped = await this.userCosmeticRepo
      .createQueryBuilder('uc')
      .innerJoinAndSelect('uc.cosmetic', 'c')
      .where('uc.userId IN (:...ids)', { ids })
      .andWhere('uc.equipped = true')
      .andWhere('(uc.expiresAt IS NULL OR uc.expiresAt > NOW())')
      .andWhere('c.isActive = true')
      .andWhere('c.type IN (:...types)', {
        types: ['vip_badge', 'host_badge'],
      })
      .getMany();
    for (const row of equipped) {
      const c: any = row.cosmetic;
      const url = c?.animationUrl || c?.previewUrl;
      if (url && !frameByUser.has(row.userId)) {
        frameByUser.set(row.userId, String(url));
      }
    }
    return frameByUser;
  }

  private mapAdminUser(user: User & { wallet?: Wallet; profile?: { country?: string | null; totalSentCoins?: number; totalReceivedDiamonds?: number; vipBadgeUrl?: string | null; hostBadgeUrl?: string | null } }) {
    const wallet = user.wallet;
    const staffRole = normalizeStaffRole(user);
    return {
      ...user,
      name: user.displayName,
      country: user.profile?.country ?? null,
      coins: Number(wallet?.coins ?? 0),
      diamonds: Number(wallet?.diamonds ?? 0),
      silverCoins: 0,
      gamePoints: 0,
      level: Number(user.level ?? 1),
      experience: Number(user.experience ?? 0),
      totalSentCoins: Number(user.profile?.totalSentCoins ?? 0),
      totalReceivedDiamonds: Number(user.profile?.totalReceivedDiamonds ?? 0),
      genderVerified: !!user.genderVerified,
      isBanned: user.status === UserStatus.BANNED,
      isDeleted: user.status === UserStatus.DELETED,
      staffRole,
      isAdmin: !!user.isAdmin || staffRole === 'super',
      isManager: staffRole === 'manager',
      isSuperAdmin: staffRole === 'super',
    };
  }

  async updateUserStatus(userId: string, dto: UpdateUserStatusDto) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    user.status = dto.status;
    await this.usersRepo.save(user);
    this.securityShield.invalidateUserBanCache(userId);
    await this.abuseRepo.save(
      this.abuseRepo.create({
        userId,
        action: `status_${dto.status}`,
        severity: dto.status === UserStatus.BANNED ? ('high' as any) : ('medium' as any),
        details: `Admin set status to ${dto.status}`,
      }),
    );
    if (dto.status !== UserStatus.ACTIVE) {
      await this.realtimeGateway.ejectUserEverywhere(
        userId,
        `account_${dto.status}`,
      );
    }
    return user;
  }

  async deleteUser(userId: string, actorId?: string) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (actorId && actorId === userId) {
      throw new BadRequestException('Cannot delete your own account');
    }

    // Preserve agency history, but suspend owned agencies and eject room occupants.
    const ownedAgencies = await this.agencyRepo.find({ where: { ownerId: userId } });
    for (const agency of ownedAgencies) {
      await this.suspendAgency(agency.id, 'owner_deleted');
    }

    user.status = UserStatus.DELETED;
    user.isAdmin = false;
    user.staffRole = null;
    user.refreshTokenHash = null;
    await this.usersRepo.save(user);
    this.securityShield.invalidateUserBanCache(userId);
    await this.realtimeGateway.ejectUserEverywhere(userId, 'account_deleted');
    await this.abuseRepo.save(
      this.abuseRepo.create({
        userId,
        action: 'status_deleted',
        severity: 'high' as any,
        details: 'Admin soft-deleted user account',
      }),
    );
    return { deleted: true, id: userId, agenciesDeleted: ownedAgencies.length };
  }

  /**
   * Hard wipe to brand-new baseline: wallet, VIP, kenars/frames/entries, level.
   * Keeps identity (name/avatar/genderVerified). Uses SQL updates so bigint
   * wallet columns and stale ORM entities cannot leave residual balances.
   */
  async resetUserToBaseline(userId: string, actorId?: string) {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (user.isAdmin) {
      throw new BadRequestException('Cannot reset an admin account');
    }

    const result = await this.dataSource.transaction(async (manager) => {
      await manager.update(User, { id: userId }, { level: 1, experience: 0 });

      const wallet = await manager.findOne(Wallet, { where: { userId } });
      if (wallet) {
        await manager
          .createQueryBuilder()
          .update(Wallet)
          .set({
            coins: 0,
            diamonds: 0,
            traderDiamonds: 0,
            silverCoins: 0,
            gamePoints: 0,
            totalRecharged: 0,
            totalWithdrawn: 0,
          })
          .where('userId = :userId', { userId })
          .execute();
      } else {
        await manager.save(
          manager.create(Wallet, {
            userId,
            coins: 0,
            diamonds: 0,
            traderDiamonds: 0,
            silverCoins: 0,
            gamePoints: 0,
            totalRecharged: 0,
            totalWithdrawn: 0,
          }),
        );
      }

      // Wipe VIP rows completely (not only isActive=false).
      const vipDeleted = await manager.delete(UserVip, { userId });

      let profile = await manager.findOne(UserProfile, { where: { userId } });
      if (!profile) {
        profile = manager.create(UserProfile, { userId });
      }
      profile.entryEffectUrl = null;
      profile.entryAnimationUrl = null;
      profile.roomCardUrl = null;
      profile.profileCardUrl = null;
      profile.chatBubbleUrl = null;
      profile.nameplateUrl = null;
      profile.vipBadgeUrl = null;
      profile.levelBadgeUrl = null;
      profile.hostBadgeUrl = null;
      profile.nameColor = null;
      profile.totalSentCoins = 0;
      profile.totalReceivedDiamonds = 0;
      await manager.save(profile);

      // Release every vanity ID owned by this account and restore its previous
      // account/room/agency ID where it is still the currently applied value.
      const vanityRows: Array<Record<string, any>> = await manager.query(
        `SELECT "publicId", "previousPublicId", "targetType", "targetId", "previousTargetPublicId"
           FROM vanity_ids
          WHERE "ownerUserId" = $1
            AND status IN ('owned', 'reserved')`,
        [userId],
      );
      for (const vanity of vanityRows) {
        if (vanity.targetType === 'account' && vanity.targetId === userId && vanity.previousPublicId) {
          const conflict = await manager.query(
            `SELECT id FROM users WHERE "publicId" = $1 AND id <> $2 LIMIT 1`,
            [vanity.previousPublicId, userId],
          );
          if (!conflict.length) {
            await manager.update(User, { id: userId, publicId: vanity.publicId }, {
              publicId: vanity.previousPublicId,
            });
          }
        } else if (vanity.targetType === 'room' && vanity.targetId && vanity.previousTargetPublicId) {
          await manager.query(
            `UPDATE rooms SET "publicId" = $1 WHERE id = $2 AND "publicId" = $3`,
            [vanity.previousTargetPublicId, vanity.targetId, vanity.publicId],
          );
        } else if (vanity.targetType === 'agency' && vanity.targetId && vanity.previousTargetPublicId) {
          await manager.query(
            `UPDATE agencies SET "publicId" = $1 WHERE id = $2 AND "publicId" = $3`,
            [vanity.previousTargetPublicId, vanity.targetId, vanity.publicId],
          );
        }
      }
      await manager.query(
        `UPDATE vanity_ids
            SET status = 'available',
                "ownerUserId" = NULL,
                "targetType" = NULL,
                "targetId" = NULL,
                "reservedUntil" = NULL,
                "purchasedAt" = NULL,
                "expiresAt" = NULL,
                "previousPublicId" = NULL,
                "previousTargetPublicId" = NULL
          WHERE "ownerUserId" = $1
            AND status IN ('owned', 'reserved')`,
        [userId],
      );

      const cosmeticsDeleted = await manager.delete(UserCosmetic, { userId });
      const gameItemsDeleted = await manager.delete(UserGameItem, { userId });

      await manager.save(
        manager.create(AbuseLog, {
          userId,
          action: 'admin_reset_baseline',
          severity: 'high' as any,
          details: `Admin ${actorId || 'unknown'} hard-reset user to baseline`,
        }),
      );

      return {
        cosmeticsRemoved: cosmeticsDeleted?.affected ?? 0,
        gameItemsRemoved: gameItemsDeleted?.affected ?? 0,
        vipRemoved: vipDeleted?.affected ?? 0,
      };
    });

    try {
      this.realtimeGateway.emitToUser(userId, 'account:reset', {
        reason: 'admin_reset_baseline',
        at: new Date().toISOString(),
      });
      await this.realtimeGateway.refreshUserProfile(userId, 'admin_reset_baseline');
    } catch {
      // The database reset is authoritative even if a live socket is unavailable.
    }

    return {
      reset: true,
      id: userId,
      ...result,
      user: await this.getUser(userId),
    };
  }

  /**
   * QA helper: fan-out Mikoo-style global celebration toasts (lucky + game).
   * Looks up displayName/username (default علوش) for avatar when possible.
   */
  async emitTestCelebrations(opts?: { name?: string; kinds?: Array<'lucky' | 'game'> }) {
    const nameHint = (opts?.name || 'علوش').trim();
    const kinds = (opts?.kinds?.length ? opts.kinds : ['lucky', 'game']) as Array<'lucky' | 'game'>;
    const user = await this.usersRepo
      .createQueryBuilder('u')
      .where('u.displayName ILIKE :n OR u.username ILIKE :n', { n: `%${nameHint}%` })
      .andWhere('u.status != :deleted', { deleted: UserStatus.DELETED })
      .orderBy('u.updatedAt', 'DESC')
      .getOne();
    const displayName = user?.displayName || user?.username || nameHint || 'علوش';
    const avatarUrl = user?.avatarUrl || '';
    const userId = user?.id || 'test-user';
    const at = new Date().toISOString();
    const emitted: string[] = [];

    if (kinds.includes('lucky')) {
      this.realtimeGateway.emitToAll('celebration:toast', {
        kind: 'lucky_hit',
        id: `lucky:test:${userId}:${Date.now()}`,
        userId,
        displayName,
        avatarUrl,
        giftName: 'Lucky Box',
        giftIconUrl: '',
        multiplier: 10,
        coinsWon: 5000,
        stake: 500,
        roomId: null,
        title: 'حظ سعيد! 🎉',
        body: `مبروك ${displayName} · محظوظ ×10 · +5000`,
        at,
      });
      emitted.push('lucky');
    }

    if (kinds.includes('game')) {
      // slight delay so client shows both banners in sequence
      await new Promise((r) => setTimeout(r, 2500));
      this.realtimeGateway.emitToAll('celebration:toast', {
        kind: 'game_win',
        id: `game:test:${userId}:${Date.now()}`,
        userId,
        displayName,
        avatarUrl,
        gameId: 'solo',
        gameTitle: 'Solo 77',
        gameIconUrl: '',
        gameCoverUrl: '',
        coinsWon: 777,
        roomId: null,
        title: 'مبروك!',
        body: `${displayName} لعب Solo 77 وفاز بـ 777`,
        at: new Date().toISOString(),
      });
      emitted.push('game');
    }

    return {
      ok: true,
      displayName,
      userId: user?.id || null,
      found: !!user,
      emitted,
      socketClients: (this.realtimeGateway as any)?.server?.engine?.clientsCount ?? null,
    };
  }

  /** Reset every non-admin, non-deleted account to baseline (test wipe). */
  async resetAllUsersToBaseline(actorId?: string) {
    const users = await this.usersRepo.find({
      where: { isAdmin: false },
      select: ['id', 'status'],
    });
    let resetCount = 0;
    let skipped = 0;
    for (const row of users) {
      if (row.status === UserStatus.DELETED) {
        skipped += 1;
        continue;
      }
      await this.resetUserToBaseline(row.id, actorId);
      resetCount += 1;
    }
    return { reset: true, resetCount, skipped };
  }

  /** Create an official platform room from the dashboard. A real user account is
   * used as the room's technical host because rooms.hostId is a required FK;
   * roomKind=SUPPORT makes the room platform-managed and permanently pinned. */
  async createPlatformRoom(dto: { title?: string; description?: string; hostPublicId?: string; coverUrl?: string }) {
    const title = String(dto.title || '').trim();
    const hostPublicId = String(dto.hostPublicId || '').trim();
    if (!title) throw new BadRequestException('اسم الروم مطلوب');
    if (!hostPublicId) throw new BadRequestException('أدخل ID حساب مسؤول الروم');
    const host = await this.usersRepo.findOne({ where: { publicId: hostPublicId } });
    if (!host || host.status === UserStatus.DELETED) {
      throw new NotFoundException('لم يتم العثور على حساب بهذا الـ ID');
    }
    const room = this.roomsRepo.create({
      title: title.slice(0, 128),
      description: String(dto.description || '').trim() || null,
      coverUrl: String(dto.coverUrl || '').trim() || null,
      type: RoomType.VOICE,
      status: RoomStatus.OPEN,
      hostId: host.id,
      cohostId: null,
      activeHostId: null,
      roomKind: RoomKind.SUPPORT,
      isPersistent: true,
      agencyId: null,
      isPublic: true,
      accessMode: RoomAccessMode.FREE,
      entryFeeCoins: 0,
      hasPassword: false,
      passwordHash: null,
      seatCount: 11,
      zegoRoomId: `room_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      liveSessionStartedAt: null,
      emptySince: null,
    });
    const saved = await this.roomsRepo.save(room);
    const seats = Array.from({ length: 11 }, (_, seatIndex) =>
      this.roomSeatsRepo.create({
        roomId: saved.id,
        seatIndex,
        userId: null,
        status: SeatStatus.EMPTY,
        isMuted: false,
        isModeratorMuted: false,
        isHostSeat: seatIndex === 0,
      }),
    );
    await this.roomSeatsRepo.save(seats);
    return {
      ...saved,
      name: saved.title,
      ownerName: host.displayName || host.username,
      hostName: host.displayName || host.username,
      platformManaged: true,
    };
  }

  async listPlatformRoomStaff(roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    return this.dataSource.query(
      `SELECT u.id AS "userId", u."publicId" AS "publicId",
              COALESCE(u."displayName", u.username) AS "displayName",
              rm.role AS "role", rm."createdAt" AS "createdAt"
         FROM room_moderators rm
         JOIN users u ON u.id = rm."userId"
        WHERE rm."roomId" = $1
        ORDER BY rm."createdAt" ASC`,
      [roomId],
    );
  }

  async assignPlatformRoomStaff(roomId: string, publicIdInput: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.roomKind !== RoomKind.SUPPORT || !room.isPersistent) {
      throw new BadRequestException('يمكن تعيين إدارة المنصة للرومات الرسمية التابعة للمنصة فقط');
    }
    const publicId = String(publicIdInput || '').trim();
    if (!publicId) throw new BadRequestException('أدخل ID المستخدم');
    const user = await this.usersRepo.findOne({ where: { publicId } });
    if (!user || user.status === UserStatus.DELETED) {
      throw new NotFoundException('لم يتم العثور على مستخدم بهذا الـ ID');
    }
    if (user.id === room.hostId) {
      throw new ConflictException('هذا الحساب هو المسؤول الأساسي عن الروم بالفعل');
    }
    await this.dataSource.query(
      `INSERT INTO room_moderators
         ("roomId", "userId", role, "canManageMusic", "canChangeFrames",
          "canControlGames", "canMute", "canKick", "canBan", "canManageSeats",
          "canInvite", "canManageRoom", "appointedById")
       VALUES ($1, $2, 'admin', true, true, true, true, true, true, true, true, true, $3)
       ON CONFLICT ("roomId", "userId") DO UPDATE SET
         role = 'admin', "canManageMusic" = true, "canChangeFrames" = true,
         "canControlGames" = true, "canMute" = true, "canKick" = true,
         "canBan" = true, "canManageSeats" = true, "canInvite" = true,
         "canManageRoom" = true`,
      [roomId, user.id, room.hostId],
    );
    return { assigned: true, userId: user.id, publicId: user.publicId, displayName: user.displayName || user.username };
  }

  async removePlatformRoomStaff(roomId: string, publicIdInput: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const publicId = String(publicIdInput || '').trim();
    const user = await this.usersRepo.findOne({ where: { publicId } });
    if (!user) throw new NotFoundException('لم يتم العثور على مستخدم بهذا الـ ID');
    await this.dataSource.query(
      'DELETE FROM room_moderators WHERE "roomId" = $1 AND "userId" = $2',
      [roomId, user.id],
    );
    return { removed: true, publicId };
  }

  async listRooms(query: PaginationDto) {
    const qb = this.roomsRepo
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.host', 'host')
      .leftJoinAndSelect('host.profile', 'hostProfile')
      // CS rooms first — addSelect alias (TypeORM breaks on raw CASE in orderBy).
      .addSelect(
        `CASE WHEN r."roomKind" = :adminSupportPin THEN 1 ELSE 0 END`,
        'admin_support_pin',
      )
      .setParameter('adminSupportPin', RoomKind.SUPPORT)
      .orderBy('admin_support_pin', 'DESC')
      .addOrderBy('r.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);

    const status = (query.status || '').toLowerCase();
    if (status === 'active' || status === 'open') {
      qb.andWhere('r.status = :st', { st: RoomStatus.OPEN });
    } else if (status === 'locked') {
      qb.andWhere('r.status = :st', { st: RoomStatus.LOCKED });
    } else if (status === 'closed') {
      qb.andWhere('r.status = :st', { st: RoomStatus.CLOSED });
    } else if (status === 'all') {
      // no status filter
    } else if (status === 'live') {
      qb.andWhere('r.status = :open', { open: RoomStatus.OPEN });
      qb.andWhere('r.activeHostId IS NOT NULL');
    } else {
      // Default: hide closed rooms so dashboard stays clean
      qb.andWhere('r.status != :closed', { closed: RoomStatus.CLOSED });
    }

    if (query.search?.trim()) {
      const raw = query.search.trim();
      const s = `%${raw}%`;
      qb.andWhere(
        '(r.title ILIKE :s OR CAST(r.id AS text) ILIKE :s OR host.displayName ILIKE :s OR host.username ILIKE :s OR host.publicId = :publicIdExact OR CAST(host.publicId AS text) ILIKE :s)',
        { s, publicIdExact: raw },
      );
    }

    const [items, total] = await qb.getManyAndCount();
    const hostIds = [
      ...new Set(
        items
          .map((r) => r.hostId || r.host?.id)
          .filter((id): id is string => !!id),
      ),
    ];

    /** Equipped headwear (vip_badge frame) for each host */
    const frameByHost = new Map<string, string>();
    if (hostIds.length) {
      const equipped = await this.userCosmeticRepo
        .createQueryBuilder('uc')
        .innerJoinAndSelect('uc.cosmetic', 'c')
        .where('uc.userId IN (:...ids)', { ids: hostIds })
        .andWhere('uc.equipped = true')
        .andWhere('(uc.expiresAt IS NULL OR uc.expiresAt > NOW())')
        .andWhere('c.isActive = true')
        .andWhere('c.type IN (:...types)', {
          types: ['vip_badge', 'host_badge'],
        })
        .getMany();
      for (const row of equipped) {
        const c: any = row.cosmetic;
        const url = c?.animationUrl || c?.previewUrl;
        if (url && !frameByHost.has(row.userId)) {
          frameByHost.set(row.userId, String(url));
        }
      }
    }

    const mapped = items.map((r) => {
      const hostId = r.hostId || r.host?.id || '';
      const profile = (r.host as any)?.profile;
      const equippedFrame = hostId ? frameByHost.get(hostId) : null;
      const profileFrame =
        profile?.vipBadgeUrl || profile?.hostBadgeUrl || null;
      const hostFrameUrl = equippedFrame || profileFrame || null;
      const isLive = r.status === RoomStatus.OPEN && !!r.activeHostId;
      return {
        ...r,
        name: r.title,
        ownerName: r.roomKind === RoomKind.SUPPORT ? (r.title || 'روم رسمي تابع للمنصة') : (r.host?.displayName || r.host?.username || '—'),
        hostName: r.roomKind === RoomKind.SUPPORT ? (r.title || 'روم رسمي تابع للمنصة') : (r.host?.displayName || r.host?.username || '—'),
        hostAvatarUrl: r.roomKind === RoomKind.SUPPORT ? null : (r.host?.avatarUrl || null),
        hostFrameUrl: r.roomKind === RoomKind.SUPPORT ? null : hostFrameUrl,
        hostFrameAnimUrl: r.roomKind === RoomKind.SUPPORT ? null : (equippedFrame || hostFrameUrl),
        membersCount: r.viewerCount ?? 0,
        isSupport: r.roomKind === RoomKind.SUPPORT,
        isLive,
        status: isLive ? 'live' : r.status,
      };
    });
    return paginate(mapped, total, query.page || 1, query.limit || 20);
  }

  /** Live / ended voice rooms for the Streams dashboard page. */
  async listStreams(query: PaginationDto) {
    const qb = this.roomsRepo
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.host', 'host')
      .orderBy('r.viewerCount', 'DESC')
      .addOrderBy('r.updatedAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);

    const status = (query.status || '').toLowerCase();
    if (status === 'ended' || status === 'closed') {
      qb.andWhere('r.status = :st', { st: RoomStatus.CLOSED });
    } else if (status === 'all') {
      // no filter
    } else {
      // Default + "live": only rooms with an active host session
      qb.andWhere('r.status = :open', { open: RoomStatus.OPEN });
      qb.andWhere('r.activeHostId IS NOT NULL');
    }

    if (query.search?.trim()) {
      const s = `%${query.search.trim()}%`;
      qb.andWhere(
        '(r.title ILIKE :s OR CAST(r.id AS text) ILIKE :s OR host.displayName ILIKE :s OR host.username ILIKE :s)',
        { s },
      );
    }

    const [items, total] = await qb.getManyAndCount();
    const mapped = items.map((r) => this.mapStream(r));
    return paginate(mapped, total, query.page || 1, query.limit || 20);
  }

  async getStream(id: string) {
    const room = await this.roomsRepo.findOne({
      where: { id },
      relations: ['host'],
    });
    if (!room) throw new NotFoundException('Stream not found');
    return this.mapStream(room);
  }

  /** End a live session (works for personal + agency rooms). */
  async forceEndStream(roomId: string, reason = 'admin_force_end') {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Stream not found');

    await this.txRepo.manager.transaction(async (manager) => {
      await manager.update(
        RoomSeat,
        { roomId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      room.status = RoomStatus.CLOSED;
      room.activeHostId = null;
      room.viewerCount = 0;
      await manager.save(Room, room);
    });
    await this.realtimeGateway.ejectRoom(roomId, reason);
    return { ended: true, id: roomId, reason };
  }

  private mapStream(r: Room & { host?: User }) {
    const isLive = r.status === RoomStatus.OPEN && !!r.activeHostId;
    return {
      id: r.id,
      title: r.title,
      roomName: r.title,
      hostName: r.host?.displayName || r.host?.username || '—',
      hostAvatarUrl: r.host?.avatarUrl || null,
      host: r.host
        ? {
            id: r.host.id,
            displayName: r.host.displayName,
            username: r.host.username,
            avatarUrl: r.host.avatarUrl,
          }
        : null,
      viewers: Number(r.viewerCount || 0),
      viewerCount: Number(r.viewerCount || 0),
      status: isLive ? 'live' : 'ended',
      isLive,
      coverUrl: r.coverUrl,
      agencyId: r.agencyId,
      roomKind: r.roomKind,
      startedAt: r.updatedAt || r.createdAt,
      createdAt: r.createdAt,
    };
  }

  async closeRoom(roomId: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.agencyId || room.roomKind === RoomKind.AGENCY) {
      throw new ForbiddenException('Suspend the agency instead of closing its persistent room');
    }

    await this.txRepo.manager.transaction(async (manager) => {
      await manager.update(
        RoomSeat,
        { roomId },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      await manager.delete(RoomAccess, { roomId });
      room.status = RoomStatus.CLOSED;
      room.activeHostId = null;
      room.viewerCount = 0;
      await manager.save(Room, room);
    });
    await this.realtimeGateway.ejectRoom(roomId, 'admin_closed');
    return { closed: true, deleted: false, id: roomId };
  }

  /**
   * Fully remove room after close. Gift/wallet settlements remain in transactions;
   * gift_sends keep history but roomId is nulled.
   */
  async deleteRoom(roomId: string, opts: { allowAgency?: boolean } = {}) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    const isAgencyRoom = room.roomKind === RoomKind.AGENCY || !!room.agencyId;
    if (isAgencyRoom && !opts.allowAgency) {
      throw new ForbiddenException(
        'Persistent agency rooms cannot be deleted; suspend the agency instead.',
      );
    }

    // Always force-end live + eject before hard delete so clients leave now
    try {
      await this.forceEndStream(roomId, 'admin_deleted');
    } catch {
      /* already closed / missing */
    }

    this.realtimeGateway.emitToRoom(roomId, 'room:event', {
      roomId,
      event: 'room:closed',
      payload: { roomId, reason: 'admin_deleted' },
      at: new Date().toISOString(),
    });
    await this.realtimeGateway.ejectRoom(roomId, 'admin_deleted').catch(() => undefined);

    await this.dataSource.transaction(async (manager) => {
      await purgeRoomReferencesBeforeDelete(
        manager,
        roomId,
        String(room.title || roomId),
      );
      await manager.getRepository(Room).delete(roomId);
    });
    return { deleted: true, id: roomId };
  }

  async deleteAgency(id: string) {
    const agency = await this.agencyRepo.findOne({ where: { id } });
    if (!agency) throw new NotFoundException('الوكالة غير موجودة');
    const rooms = await this.roomsRepo.find({ where: { agencyId: id } });
    const roomIds = rooms.map((room) => room.id);

    // End live sessions first so seats/viewers are cleared before hard delete.
    for (const room of rooms) {
      try {
        await this.forceEndStream(room.id, 'agency_deleted');
      } catch {
        /* already closed */
      }
    }

    await this.txRepo.manager.transaction(async (manager) => {
      for (const roomId of roomIds) {
        const deletedRoom = rooms.find((room) => room.id === roomId);
        const roomTitle = String(deletedRoom?.title || roomId);
        await purgeRoomReferencesBeforeDelete(manager, roomId, roomTitle);
      }

      await manager.delete(AgencyApplication, { agencyId: id });
      await manager.query(`UPDATE contests SET "agencyId" = NULL WHERE "agencyId" = $1`, [id]);
      await manager.query(
        `UPDATE lucky_box_opens SET "agencyId" = NULL WHERE "agencyId" = $1`,
        [id],
      );
      if (roomIds.length) {
        await manager.delete(Room, roomIds);
      }
      await manager.delete(AgencyMember, { agencyId: id });
      await manager.delete(Agency, id);
    });

    for (const roomId of roomIds) {
      await this.realtimeGateway.ejectRoom(roomId, 'agency_deleted');
    }
    return { deleted: true, id, deletedRoomIds: roomIds };
  }

  async updateRoom(
    roomId: string,
    dto: {
      accessMode?: string;
      entryFeeCoins?: number;
      title?: string;
      roomKind?: string;
      isSupport?: boolean;
    },
  ) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (dto.title !== undefined) room.title = dto.title;

    const kindHint = String(dto.roomKind || '').toLowerCase();
    const enableSupport = dto.isSupport === true || kindHint === RoomKind.SUPPORT;
    const disableSupport =
      dto.isSupport === false ||
      (kindHint === RoomKind.STANDARD && room.roomKind === RoomKind.SUPPORT);

    if (enableSupport) {
      // Only real agency rooms are blocked — personal rooms of hosts in an
      // agency still may keep a null agencyId; rely on roomKind.
      if (room.roomKind === RoomKind.AGENCY || !!room.agencyId) {
        throw new BadRequestException(
          'لا يمكن ترقية روم وكالة إلى خدمة عملاء — اختر روماً شخصياً',
        );
      }
      room.roomKind = RoomKind.SUPPORT;
      room.isPersistent = true;
      room.status = RoomStatus.OPEN;
      room.isPublic = true;
      room.hasPassword = false;
      room.passwordHash = null;
      room.accessMode = RoomAccessMode.FREE;
      room.entryFeeCoins = 0;
      // Keep visible at top of home even if the host is briefly offline.
      room.emptySince = null;
    } else if (disableSupport) {
      room.roomKind = RoomKind.STANDARD;
      // Personal rooms remain persistent even when they are no longer support rooms.
      room.isPersistent = true;
    }

    // Only agency/support rooms are forced public and free. Persistence alone
    // must not disable the host's normal room lock/access settings.
    const lockedFree =
      !!room.agencyId ||
      room.roomKind === RoomKind.AGENCY ||
      room.roomKind === RoomKind.SUPPORT;

    if (lockedFree) {
      room.status = RoomStatus.OPEN;
      room.isPublic = true;
      room.hasPassword = false;
      room.passwordHash = null;
      room.accessMode = RoomAccessMode.FREE;
      room.entryFeeCoins = 0;
    } else {
      if (dto.accessMode !== undefined) room.accessMode = dto.accessMode as any;
      if (dto.entryFeeCoins !== undefined) {
        room.entryFeeCoins = Math.max(0, Number(dto.entryFeeCoins || 0));
      }
    }

    await this.roomsRepo.save(room);
    return room;
  }

  /**
   * Create a genuinely platform-owned persistent room: no host user and no
   * moderators unless dashboard staff explicitly supplies moderator IDs.
   */
  async createPlatformRoom(dto: {
    title?: string;
    description?: string;
    coverUrl?: string;
    category?: string;
    seatCount?: number;
    moderatorIds?: string[];
  }) {
    const title = String(dto.title || '').trim().slice(0, 128);
    if (!title) throw new BadRequestException('اسم الروم مطلوب');
    const requestedIds = [...new Set((dto.moderatorIds || [])
      .map((value) => String(value || '').trim())
      .filter(Boolean))];
    const moderatorUsers: User[] = [];
    for (const publicId of requestedIds) {
      const user = await this.usersRepo.findOne({ where: { publicId } });
      if (!user || user.status === UserStatus.DELETED) {
        throw new BadRequestException(`لم يتم العثور على مستخدم بالآيدي ${publicId}`);
      }
      moderatorUsers.push(user);
    }

    const seatCount = Math.max(2, Math.min(20, Math.floor(Number(dto.seatCount) || 11)));
    let publicId = '';
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const candidate = String(Math.floor(100000 + Math.random() * 900000));
      if (!(await this.roomsRepo.exist({ where: { publicId: candidate } }))) {
        publicId = candidate;
        break;
      }
    }
    if (!publicId) throw new ConflictException('تعذر إنشاء آيدي روم فريد');

    const result = await this.dataSource.transaction(async (manager) => {
      const room = manager.create(Room, {
        publicId,
        title,
        description: String(dto.description || '').trim().slice(0, 2000) || null,
        coverUrl: String(dto.coverUrl || '').trim().slice(0, 512) || null,
        topic: ['customer_service', 'management', 'official'].includes(String(dto.category || '').trim().toLowerCase())
          ? String(dto.category).trim().toLowerCase()
          : 'official',
        type: RoomType.VOICE,
        status: RoomStatus.OPEN,
        hostId: null as any,
        cohostId: null,
        seatCount,
        viewerCount: 0,
        zegoRoomId: `room_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
        hasPassword: false,
        passwordHash: null,
        isPublic: true,
        roomKind: RoomKind.SUPPORT,
        isPersistent: true,
        activeHostId: null,
        emptySince: null,
        accessMode: RoomAccessMode.FREE,
        entryFeeCoins: 0,
      });
      await manager.save(room);

      const seats: RoomSeat[] = [];
      for (let seatIndex = 0; seatIndex < seatCount; seatIndex += 1) {
        seats.push(manager.create(RoomSeat, {
          roomId: room.id,
          seatIndex,
          userId: null,
          status: SeatStatus.EMPTY,
          isHostSeat: seatIndex === 0,
          isMuted: false,
          isModeratorMuted: false,
        }));
      }
      await manager.save(seats);

      if (moderatorUsers.length) {
        const mods = moderatorUsers.map((user) => manager.create(RoomModerator, {
          roomId: room.id,
          userId: user.id,
          role: ModeratorRole.ADMIN,
          canManageMusic: true,
          canChangeFrames: true,
          canControlGames: true,
          canMute: true,
          canKick: true,
          canBan: true,
          canManageSeats: true,
          canInvite: true,
          canManageRoom: true,
          appointedById: null as any,
        }));
        await manager.save(mods);
      }
      return {
        room,
        moderators: moderatorUsers.map((user) => ({
          userId: user.id,
          publicId: user.publicId,
          displayName: user.displayName || user.username,
        })),
      };
    });
    return { ...result, isPlatformManaged: true, isPinned: true };
  }

  /** Add one moderator to an official platform room without replacing existing staff. */
  async addPlatformRoomModerator(roomId: string, publicIdRaw: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.roomKind !== RoomKind.SUPPORT || !room.isPersistent) {
      throw new BadRequestException('يمكن إضافة مشرفين لرومات المنصة الرسمية فقط');
    }
    const publicId = String(publicIdRaw || '').trim();
    if (!publicId) throw new BadRequestException('آيدي المستخدم مطلوب');
    const user = await this.usersRepo.findOne({ where: { publicId } });
    if (!user || user.status === UserStatus.DELETED) {
      throw new BadRequestException(`لم يتم العثور على مستخدم بالآيدي ${publicId}`);
    }
    const existing = await this.dataSource.getRepository(RoomModerator).findOne({
      where: { roomId, userId: user.id },
    });
    if (existing) {
      return {
        roomId,
        alreadyModerator: true,
        moderator: { userId: user.id, publicId: user.publicId, displayName: user.displayName || user.username },
      };
    }
    const moderator = this.dataSource.getRepository(RoomModerator).create({
      roomId,
      userId: user.id,
      role: ModeratorRole.ADMIN,
      canManageMusic: true,
      canChangeFrames: true,
      canControlGames: true,
      canMute: true,
      canKick: true,
      canBan: true,
      canManageSeats: true,
      canInvite: true,
      canManageRoom: true,
      appointedById: null as any,
    });
    await this.dataSource.getRepository(RoomModerator).save(moderator);
    return {
      roomId,
      added: true,
      moderator: { userId: user.id, publicId: user.publicId, displayName: user.displayName || user.username },
    };
  }

  /** Remove a moderator from an official platform room by public user ID. */
  async removePlatformRoomModerator(roomId: string, publicIdRaw: string) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.roomKind !== RoomKind.SUPPORT || !room.isPersistent) {
      throw new BadRequestException('يمكن رفع المشرفين من رومات المنصة الرسمية فقط');
    }
    const publicId = String(publicIdRaw || '').trim();
    if (!publicId) throw new BadRequestException('آيدي المستخدم مطلوب');
    const user = await this.usersRepo.findOne({ where: { publicId } });
    if (!user) throw new NotFoundException('لم يتم العثور على المستخدم');
    const result = await this.dataSource.getRepository(RoomModerator).delete({ roomId, userId: user.id });
    return { roomId, publicId, removed: Number(result.affected || 0) > 0 };
  }

  /** Replace the moderator list of an official platform room by public user IDs. */
  async setPlatformRoomModerators(roomId: string, publicIds: string[]) {
    const room = await this.roomsRepo.findOne({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.roomKind !== RoomKind.SUPPORT || !room.isPersistent) {
      throw new BadRequestException('يمكن إدارة مشرفي المنصة للرومات الرسمية فقط');
    }
    const requestedIds = [...new Set((publicIds || [])
      .map((value) => String(value || '').trim())
      .filter(Boolean))];
    const users: User[] = [];
    for (const publicId of requestedIds) {
      const user = await this.usersRepo.findOne({ where: { publicId } });
      if (!user || user.status === UserStatus.DELETED) {
        throw new BadRequestException(`لم يتم العثور على مستخدم بالآيدي ${publicId}`);
      }
      users.push(user);
    }
    const moderators = await this.dataSource.transaction(async (manager) => {
      await manager.delete(RoomModerator, { roomId });
      const rows = users.map((user) => manager.create(RoomModerator, {
        roomId,
        userId: user.id,
        role: ModeratorRole.ADMIN,
        canManageMusic: true,
        canChangeFrames: true,
        canControlGames: true,
        canMute: true,
        canKick: true,
        canBan: true,
        canManageSeats: true,
        canInvite: true,
        canManageRoom: true,
        appointedById: null as any,
      }));
      await manager.save(rows);
      return users.map((user) => ({
        userId: user.id,
        publicId: user.publicId,
        displayName: user.displayName || user.username,
      }));
    });
    return { roomId, moderators, isPlatformManaged: true, isPinned: true };
  }

  async setRoomCustomerService(roomId: string, enabled: boolean) {
    return this.updateRoom(roomId, { isSupport: enabled });
  }

  reconcileFriendsCounts() {
    return this.usersService.reconcileFriendsCounts();
  }

  async listGifts() {
    return this.giftsRepo.find({ order: { sortOrder: 'ASC' } });
  }

  listGiftCategories() {
    return this.giftsService.listCategoriesAdmin();
  }

  upsertGiftCategory(
    id: string | null,
    dto: {
      key?: string;
      labelAr?: string;
      labelEn?: string | null;
      sortOrder?: number;
      isActive?: boolean;
      iconUrl?: string | null;
    },
  ) {
    return this.giftsService.upsertCategory(id, dto);
  }

  deleteGiftCategory(id: string) {
    return this.giftsService.deleteCategory(id);
  }

  async activateAllGifts() {
    const result = await this.giftsRepo
      .createQueryBuilder()
      .update(Gift)
      .set({ isActive: true })
      .where('"isActive" = false')
      .execute();
    const total = await this.giftsRepo.count();
    const active = await this.giftsRepo.count({ where: { isActive: true } });
    return {
      ok: true,
      activated: result.affected || 0,
      total,
      active,
    };
  }

  /** Merge still-image gifts only — never wipes video gifts. */
  rebuildStillGiftCatalog() {
    return this.giftsService.rebuildStillImageCatalog();
  }

  /** Upsert flag + premium video gifts. */
  importJehoDesignedGifts() {
    return this.giftsService.importJehoDesignedGifts();
  }

  /** Clone cosmetics entry_effect → gifts catalog (video gifts). */
  importEntryEffectsAsGifts() {
    return this.giftsService.importEntryEffectsAsGifts();
  }

  async upsertGift(id: string | null, dto: UpsertGiftDto) {
    // Gift media is served from the app's CDN or existing upload paths. Reject
    // insecure schemes, embedded credentials and oversized values at the API too;
    // dashboard-side validation alone is not a security boundary.
    const validateGiftMediaUrl = (value: string | null | undefined, field: string) => {
      const raw = String(value || '').trim();
      if (!raw) return raw;
      if (raw.length > 512) throw new BadRequestException(`رابط ${field} أطول من المسموح`);
      const localMediaPath = /^(uploads|assets)\//i.test(raw)
        && !raw.includes('..')
        && !raw.includes('\\');
      if (localMediaPath) {
        return raw;
      }
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
          throw new Error('unsafe');
        }
        return raw;
      } catch {
        throw new BadRequestException(`رابط ${field} يجب أن يكون HTTPS صالحاً أو مسار وسائط محلياً`);
      }
    };
    dto.iconUrl = validateGiftMediaUrl(dto.iconUrl, 'أيقونة الهدية');
    dto.animationUrl = validateGiftMediaUrl(dto.animationUrl, 'حركة الهدية');
    const nextCategory = String(dto.category ?? '').trim().toLowerCase();
    const cpType = String(dto.cpRelationshipType ?? 'love').trim().toLowerCase();
    if (nextCategory === 'cp' && !['friendship', 'brotherhood', 'love', 'engagement', 'marriage'].includes(cpType)) {
      throw new BadRequestException('نوع علاقة CP للهدية غير صالح');
    }
    if (dto.cpPoints !== undefined && (!Number.isSafeInteger(Number(dto.cpPoints)) || Number(dto.cpPoints) < 0 || Number(dto.cpPoints) > 1000000000)) {
      throw new BadRequestException('نقاط هدية CP يجب أن تكون بين 0 و1,000,000,000');
    }
    let gift = id ? await this.giftsRepo.findOne({ where: { id } }) : null;
    if (id && !gift) throw new NotFoundException('Gift not found');
    if (!gift) {
      gift = this.giftsRepo.create({
        name: dto.name,
        iconUrl: dto.iconUrl,
        coinPrice: dto.coinPrice,
      });
    }
    const nextType = dto.type ?? gift.type;
    const isLucky = nextType === GiftType.LUCKY;
    const {
      mintDiamondsPerUnit,
      recommendedGiftDiamonds,
    } = require('../../common/pricing-catalog') as typeof import('../../common/pricing-catalog');
    const { ECONOMY } = require('../../common/economy-config') as typeof import('../../common/economy-config');
    const ratio = isLucky ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio;
    const price = Math.max(0, Math.floor(Number(dto.coinPrice) || 0));
    const diamondCatalog =
      dto.diamondValue != null && Number(dto.diamondValue) > 0
        ? Number(dto.diamondValue)
        : recommendedGiftDiamonds(price, isLucky);
    const diamondSafe = mintDiamondsPerUnit(price, diamondCatalog, ratio);
    // Category is chosen from the dashboard — never invented from price.
    const categoryDefault =
      dto.category ?? (gift as any).category ?? null;
    Object.assign(gift, {
      name: dto.name,
      description: dto.description ?? gift.description,
      iconUrl: dto.iconUrl,
      animationUrl: dto.animationUrl ?? gift.animationUrl,
      coinPrice: dto.coinPrice,
      diamondValue: diamondSafe,
      type: nextType,
      isActive: dto.isActive ?? gift.isActive ?? true,
      sortOrder: dto.sortOrder ?? gift.sortOrder ?? 0,
      category: categoryDefault,
      cpRelationshipType: dto.cpRelationshipType ?? (gift as any).cpRelationshipType ?? 'love',
      cpPoints: String(categoryDefault || '').toLowerCase() === 'cp'
        ? (dto.cpPoints !== undefined
            ? Math.max(0, Math.floor(Number(dto.cpPoints) || 0))
            : ((gift as any).cpPoints == null ? 0 : Number((gift as any).cpPoints)))
        : ((gift as any).cpPoints == null ? null : Number((gift as any).cpPoints)),
      brandAgencyId:
        dto.brandAgencyId === undefined
          ? (gift as any).brandAgencyId ?? null
          : dto.brandAgencyId
            ? String(dto.brandAgencyId)
            : null,
      luckyConfig:
        (dto.type ?? gift.type) === GiftType.LUCKY
          ? (dto.luckyConfig ??
            gift.luckyConfig ?? {
              minMultiplier: 1,
              maxMultiplier: 5,
              winChance: 0.1,
            })
          : null,
    });
    return this.giftsRepo.save(gift);
  }

  async adjustWallet(userId: string, dto: AdminAdjustWalletDto) {
    const coins =
      dto.coinsDelta != null
        ? Number(dto.coinsDelta)
        : dto.amount != null
          ? Number(dto.amount)
          : 0;
    const diamonds = dto.diamondsDelta != null ? Number(dto.diamondsDelta) : 0;
    const silverCoins = dto.silverCoinsDelta != null ? Number(dto.silverCoinsDelta) : 0;
    const gamePoints = dto.gamePointsDelta != null ? Number(dto.gamePointsDelta) : 0;
    return this.walletService.adminAdjust(
      userId,
      coins,
      diamonds,
      dto.note || dto.reason || 'Admin adjustment',
      silverCoins,
      gamePoints,
    );
  }

  async listWithdraws(query: PaginationDto) {
    const [items, total] = await this.withdrawRepo.findAndCount({
      relations: ['user'],
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    return paginate(
      items.map((w) => {
        const details = (w.payoutDetails || {}) as Record<string, unknown>;
        const src = String(details.source || details.channel || details.stream || '').toLowerCase();
        const isAgency =
          src.includes('agency') || src === 'agency_commission' || src === 'agency_host';
        const stream = isAgency ? 'agency' : 'personal';
        const agencyKind =
          src.includes('host') && src.includes('agency')
            ? 'host'
            : src === 'agency_host'
              ? 'host'
              : isAgency
                ? 'commission'
                : null;
        return {
          ...w,
          userName: w.user?.displayName || w.user?.username || '—',
          amount: w.diamonds,
          stream,
          agencyKind,
          isAgencyCommission: isAgency && agencyKind !== 'host',
          isAgencyHost: isAgency && agencyKind === 'host',
          isPersonalRoom: stream === 'personal',
        };
      }),
      total,
      query.page || 1,
      query.limit || 20,
    );
  }

  async reviewWithdraw(id: string, adminId: string, dto: ReviewWithdrawDto) {
    return this.dataSource.transaction(async (manager) => {
      const req = await manager.findOne(WithdrawRequest, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!req) throw new NotFoundException('Withdraw not found');
      if (req.method === 'agent') {
        throw new ForbiddenException('طلبات السحب عبر وكيل الشحن تُدار حصراً من الوكيل؛ رسائل الإدارة للمتابعة فقط');
      }
      if (
        req.status === WithdrawStatus.PAID ||
        req.status === WithdrawStatus.REJECTED
      ) {
        throw new BadRequestException('طلب السحب تمت معالجته مسبقاً');
      }

      const next =
        dto.status === WithdrawStatus.APPROVED ? WithdrawStatus.PAID : dto.status;
      if (next !== WithdrawStatus.PAID && next !== WithdrawStatus.REJECTED) {
        throw new BadRequestException('حالة السحب غير صالحة');
      }

      req.status = next;
      req.reviewedById = adminId;
      req.adminNote = dto.adminNote || null;
      const saved = await manager.save(req);

      if (next === WithdrawStatus.PAID) {
        await manager.increment(
          Wallet,
          { userId: req.userId },
          'totalWithdrawn',
          Number(req.diamonds),
        );
      }

      if (next === WithdrawStatus.REJECTED) {
        const refundRef = `withdraw_refund:${req.id}`;
        const alreadyRefunded = await manager.findOne(WalletTransaction, {
          where: {
            userId: req.userId,
            referenceType: 'withdraw_refund',
            referenceId: refundRef,
          },
          lock: { mode: 'pessimistic_write' },
        });
        if (!alreadyRefunded) {
          const wallet = await manager.findOne(Wallet, {
            where: { userId: req.userId },
            lock: { mode: 'pessimistic_write' },
          });
          if (wallet) {
            const amount = Number(req.diamonds);
            const details = (req.payoutDetails || {}) as Record<string, unknown>;
            const src = String(details.source || details.channel || '').toLowerCase();
            // CLEAN ECONOMY: withdrawals come from the single diamond pool, so
            // every rejected-withdraw refund goes straight back to wallet.diamonds.
            wallet.diamonds = Number(wallet.diamonds || 0) + amount;
            await manager.save(wallet);
            await manager.save(
              manager.create(WalletTransaction, {
                userId: req.userId,
                type: TransactionType.ADMIN_ADJUST,
                currency: CurrencyType.DIAMONDS,
                amount,
                balanceAfter: Number(wallet.diamonds),
                referenceType: 'withdraw_refund',
                referenceId: refundRef,
                description: `رفض سحب — إرجاع الألماس`,
                metadata: { stream: 'unified', source: src },
              }),
            );
          }
        }
      }

      return saved;
    });
  }

  async listReports(query: PaginationDto) {
    const qb = this.reportsRepo
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.reporter', 'reporter')
      .orderBy('r.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);

    let status = (query.status || '').toLowerCase();
    if (status === 'dismissed') status = ReportStatus.REJECTED;
    if (status && Object.values(ReportStatus).includes(status as ReportStatus)) {
      qb.andWhere('r.status = :status', { status });
    }

    const type = (query.type || '').toLowerCase();
    if (type) qb.andWhere('r.targetType = :type', { type });

    const [items, total] = await qb.getManyAndCount();
    const targetUserIds = items
      .filter((report) => report.targetType === 'user')
      .map((report) => report.targetId);
    const roomIds = items.map((report) => report.roomId).filter(Boolean) as string[];
    const [targetUsers, reportRooms] = await Promise.all([
      targetUserIds.length
        ? this.usersRepo.find({ where: { id: In(targetUserIds) } })
        : [],
      roomIds.length ? this.roomsRepo.find({ where: { id: In(roomIds) } }) : [],
    ]);
    const targetUsersById = new Map<string, User>(
      targetUsers.map((user): [string, User] => [user.id, user]),
    );
    const roomsById = new Map<string, Room>(
      reportRooms.map((room): [string, Room] => [room.id, room]),
    );
    return paginate(
      items.map((r) => {
        const targetUser = targetUsersById.get(r.targetId);
        const reportRoom = r.roomId ? roomsById.get(r.roomId) : null;
        return {
          ...r,
          type: r.targetType,
          reporterName: r.reporter?.displayName || r.reporter?.username || '—',
          targetName: targetUser?.displayName || targetUser?.username || r.targetId,
          targetAvatarUrl: targetUser?.avatarUrl || null,
          roomTitle: reportRoom?.title || null,
          status: r.status === ReportStatus.REJECTED ? 'dismissed' : r.status,
        };
      }),
      total,
      query.page || 1,
      query.limit || 20,
    );
  }

  async getReport(id: string) {
    const report = await this.reportsRepo.findOne({
      where: { id },
      relations: { reporter: true },
    });
    if (!report) throw new NotFoundException('Report not found');
    const [targetUser, room, handler] = await Promise.all([
      report.targetType === ReportTargetType.USER
        ? this.usersRepo.findOne({ where: { id: report.targetId } })
        : null,
      report.roomId ? this.roomsRepo.findOne({ where: { id: report.roomId } }) : null,
      report.handledById
        ? this.usersRepo.findOne({ where: { id: report.handledById } })
        : null,
    ]);
    return {
      ...report,
      type: report.targetType,
      reporterName:
        report.reporter?.displayName || report.reporter?.username || report.reporterId,
      targetName: targetUser?.displayName || targetUser?.username || report.targetId,
      targetAvatarUrl: targetUser?.avatarUrl || null,
      roomTitle: room?.title || null,
      handledByName: handler?.displayName || handler?.username || null,
      status: report.status === ReportStatus.REJECTED ? 'dismissed' : report.status,
    };
  }

  async resolveReport(
    id: string,
    status: ReportStatus,
    adminNote?: string,
    adminId?: string,
  ) {
    const report = await this.reportsRepo.findOne({ where: { id } });
    if (!report) throw new NotFoundException('Report not found');
    report.status = status;
    report.adminNote = adminNote || null;
    report.handledById = adminId || null;
    return this.reportsRepo.save(report);
  }

  async getPaidMessageSettings() {
    const defaults: Record<string, string> = {
      'paid_messages.enabled': 'false', 'paid_messages.free_count': '3',
      'paid_messages.price_coins': '10', 'paid_messages.one_way_discount_percent': '25',
      'paid_messages.price_step_coins': '0', 'paid_messages.price_step_every': '10',
      'paid_messages.price_max_coins': '10000000', 'paid_messages.refund_window_minutes': '30',
      'paid_messages.daily_limit': '0', 'paid_messages.app_percent': '20',
      'paid_messages.host_percent': '70', 'paid_messages.agent_percent': '10',
    };
    const rows = await this.settingsRepo.find({ where: Object.keys(defaults).map((key) => ({ key })) });
    const current = { ...defaults };
    for (const row of rows) current[row.key] = String(row.value ?? '');
    return { current, defaults };
  }

  async patchPaidMessageSettings(body: Record<string, unknown>) {
    const allowed = new Set([
      'paid_messages.enabled','paid_messages.free_count','paid_messages.price_coins',
      'paid_messages.one_way_discount_percent','paid_messages.price_step_coins',
      'paid_messages.price_step_every','paid_messages.price_max_coins',
      'paid_messages.refund_window_minutes','paid_messages.daily_limit',
      'paid_messages.app_percent','paid_messages.host_percent','paid_messages.agent_percent',
    ]);
    const values: Record<string, string> = {};
    for (const [key, raw] of Object.entries(body || {})) {
      if (!allowed.has(key)) continue;
      if (key === 'paid_messages.enabled') {
        values[key] = ['true','1','yes','on'].includes(String(raw).toLowerCase()) ? 'true' : 'false';
        continue;
      }
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new BadRequestException('قيمة غير صالحة: ' + key);
      const max = key.includes('percent') ? 100 : key.endsWith('refund_window_minutes') ? 10080 : 10000000;
      if (value > max) throw new BadRequestException('القيمة تتجاوز الحد المسموح: ' + key);
      values[key] = String(['paid_messages.free_count','paid_messages.price_coins','paid_messages.price_step_coins',
        'paid_messages.price_step_every','paid_messages.price_max_coins','paid_messages.daily_limit',
        'paid_messages.refund_window_minutes'].includes(key) ? Math.floor(value) : value);
    }
    const splitKeys = ['paid_messages.app_percent','paid_messages.host_percent','paid_messages.agent_percent'];
    if (splitKeys.some((key) => values[key] !== undefined)) {
      const loaded = await this.getPaidMessageSettings();
      const sum = splitKeys.reduce((total, key) => total + Number(values[key] ?? loaded.current[key]), 0);
      if (Math.abs(sum - 100) > 0.001) throw new BadRequestException('مجموع نسب التطبيق والمضيف والوكيل يجب أن يساوي 100%');
    }
    for (const [key, value] of Object.entries(values)) await this.setSetting(key, value, 'إعدادات الرسائل المدفوعة');
    return this.getPaidMessageSettings();
  }

  async paidMessageStats() {
    const messagesRepo = this.dataSource.getRepository(ChatMessage);
    const participantsRepo = this.dataSource.getRepository(ChatParticipant);
    const [totalMessages, paidRows, refunds, settings] = await Promise.all([
      messagesRepo.createQueryBuilder('m').where('m.type NOT IN (:...excludedTypes)', { excludedTypes: [MessageType.GIFT, MessageType.SYSTEM] }).getCount(),
      this.txRepo.find({ where: { referenceType: 'paid_message' }, order: { createdAt: 'DESC' } }),
      this.txRepo.find({ where: { referenceType: 'paid_message_refund' }, order: { createdAt: 'DESC' } }),
      this.getPaidMessageSettings(),
    ]);
    const debits = paidRows.filter((tx) => Number(tx.amount) < 0);
    const refundedIds = new Set(refunds.map((tx) => tx.referenceId).filter(Boolean));
    const ids = [...new Set(debits.map((tx) => tx.referenceId).filter((id): id is string => !!id))];
    const messages = ids.length ? await messagesRepo.createQueryBuilder('m').where('m.id IN (:...ids)', { ids }).getMany() : [];
    const byId = new Map(messages.map((m) => [m.id, m]));
    const convIds = [...new Set(messages.map((m) => m.conversationId))];
    const participants = convIds.length ? await participantsRepo.createQueryBuilder('p').where('p.conversationId IN (:...ids)', { ids: convIds }).getMany() : [];
    let replied = 0, pending = 0, expiredUnreplied = 0;
    const now = Date.now();
    for (const tx of debits) {
      const message = byId.get(tx.referenceId || '');
      if (!message) continue;
      const metadata = (tx.metadata || {}) as Record<string, unknown>;
      const rawWindow = metadata.refundWindowMinutes !== undefined ? Number(metadata.refundWindowMinutes) : metadata.refundWindowHours !== undefined ? Number(metadata.refundWindowHours) * 60 : 30;
      const minutes = Math.max(0, Number.isFinite(rawWindow) ? rawWindow : 30);
      const deadline = new Date(new Date(message.createdAt).getTime() + minutes * 60_000);
      const peer = participants.find((p) => p.conversationId === message.conversationId && p.userId !== message.senderId);
      const hasReply = peer ? await messagesRepo.createQueryBuilder('reply')
        .where('reply.conversationId = :conversationId', { conversationId: message.conversationId })
        .andWhere('reply.senderId = :peerId', { peerId: peer.userId })
        .andWhere('reply.createdAt > :createdAt', { createdAt: message.createdAt })
        .andWhere('reply.createdAt <= :deadline', { deadline })
        .andWhere('reply.type NOT IN (:...excludedTypes)', { excludedTypes: [MessageType.GIFT, MessageType.SYSTEM] })
        .getExists() : false;
      if (hasReply) replied++;
      else if (now < deadline.getTime()) pending++;
      else if (!refundedIds.has(message.id)) expiredUnreplied++;
    }
    const spent = debits.reduce((sum, tx) => sum + Math.abs(Number(tx.amount) || 0), 0);
    const refunded = refunds.reduce((sum, tx) => sum + Math.max(0, Number(tx.amount) || 0), 0);
    const share = (key: string) => Number(settings.current[key]) || 0;
    return {
      totalMessages, paidMessages: debits.length, freeMessages: Math.max(0, totalMessages - debits.length),
      coinsSpent: spent, coinsRefunded: refunded, replied, pending, expiredUnreplied,
      replyRatePercent: debits.length ? Math.round(replied / debits.length * 10000) / 100 : 0,
      earnings: {
        app: Math.round((spent - refunded) * share('paid_messages.app_percent') / 100),
        host: Math.round((spent - refunded) * share('paid_messages.host_percent') / 100),
        agent: Math.round((spent - refunded) * share('paid_messages.agent_percent') / 100),
        note: 'قيم تقديرية محسوبة من النسب وليست تحويلات أرصدة فعلية',
      },
      checkedAt: new Date().toISOString(),
    };
  }

  async getSettings() {
    const rows = await this.settingsRepo.find({ order: { key: 'ASC' } });
    // Never return Twilio Auth Token plaintext through the generic settings API.
    // The dashboard keeps the masked value when it has not been explicitly changed.
    return rows.map((row) => {
      if (row.key === 'twilio.auth_token' && String(row.value || '').trim()) {
        return { ...row, value: '••••••••••••' };
      }
      return row;
    });
  }

  /**
   * Public-facing policy brochure snapshot for hosts / agencies / supporters.
   * No secrets (payment keys, Zego, admin internals).
   */
  async policyBrochureSnapshot() {
    const settingsRows = await this.settingsRepo.find();
    const settings: Record<string, string> = {};
    for (const row of settingsRows) {
      if (row?.key != null) settings[row.key] = String(row.value ?? '');
    }

    const parseJson = <T>(key: string, fallback: T): T => {
      try {
        const raw = settings[key];
        if (!raw) return fallback;
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };

    const {
      AGENCY_CREATE,
      HOST_ROOM_INVITE_REWARD,
      STANDARD_RECHARGE_PACKAGES,
      MALL_COSMETIC_PRICES,
    } = await import('../../common/pricing-catalog');
    const { ECONOMY } = await import('../../common/economy-config');

    const gifts = await this.giftsRepo.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', coinPrice: 'ASC' },
      take: 120,
    });

    const packages = await this.walletService.listPackages().catch(() => ({
      items: [...STANDARD_RECHARGE_PACKAGES],
    }));

    const vipPlans = await this.vipRepo.find({
      where: { isActive: true },
      order: { level: 'ASC' },
      take: 40,
    });

    let vanityItems: Array<{ publicId: string; priceCoins: number; status?: string }> = [];
    try {
      const rows = await this.dataSource.query(
        `SELECT "publicId", "priceCoins", status FROM vanity_ids
         WHERE status = 'available'
         ORDER BY "priceCoins" ASC
         LIMIT 80`,
      );
      if (Array.isArray(rows)) {
        vanityItems = rows.map((r: any) => ({
          publicId: String(r.publicId ?? ''),
          priceCoins: Number(r.priceCoins ?? 0) || 0,
          status: String(r.status ?? ''),
        }));
      }
    } catch {
      vanityItems = [];
    }

    let cosmetics: Array<{ name: string; type: string; priceCoins: number }> = [];
    try {
      const rows = await this.dataSource.query(
        `SELECT name, type, "coinPrice" FROM cosmetics
         WHERE "isActive" = true
         ORDER BY type ASC, "coinPrice" ASC
         LIMIT 100`,
      );
      if (Array.isArray(rows)) {
        cosmetics = rows.map((r: any) => ({
          name: String(r.name ?? ''),
          type: String(r.type ?? ''),
          priceCoins: Number(r.coinPrice ?? 0) || 0,
        }));
      }
    } catch {
      cosmetics = [];
    }

    let luckyBoxes: Array<{ name: string; priceCoins: number; note?: string }> = [];
    try {
      const rows = await this.dataSource.query(
        `SELECT title, kind, "costCoins" FROM lucky_boxes
         WHERE "isActive" = true
         ORDER BY "costCoins" ASC
         LIMIT 40`,
      );
      if (Array.isArray(rows)) {
        luckyBoxes = rows.map((r: any) => ({
          name: String(r.title ?? 'صندوق حظ'),
          priceCoins: Number(r.costCoins ?? 0) || 0,
          note: String(r.kind || '') === 'free_daily' ? 'يومي مجاني' : undefined,
        }));
      }
    } catch {
      luckyBoxes = [];
    }

    const hostTargetRaw =
      parseJson<any>('host_monthly_target', null) ||
      parseJson<any>('hostMonthlyTarget', null);
    let hostTarget: any[] = [];
    if (Array.isArray(hostTargetRaw)) {
      hostTarget = hostTargetRaw;
    } else if (hostTargetRaw && Array.isArray(hostTargetRaw.stages)) {
      hostTarget = hostTargetRaw.stages;
    }
    // CLEAN ECONOMY: no forced salary ladder — show whatever the (optional,
    // off-by-default) simple target holds. Empty is fine.

    const agencyCreateCoins = Number(
      settings[AGENCY_CREATE.settingKey] || AGENCY_CREATE.defaultCoins,
    );

    const economy = {
      coinsPerUsd: ECONOMY.coinsPerUsd,
      diamondUsd: ECONOMY.diamondUsd,
      minWithdrawDiamonds: ECONOMY.minWithdrawDiamonds,
      giftDiamondRatio: ECONOMY.giftDiamondRatio,
      luckyGiftDiamondRatio: ECONOMY.luckyGiftDiamondRatio,
      maxDiamondsPerUnit: ECONOMY.maxDiamondsPerUnit,
      luckyGiftMaxMultiplier: ECONOMY.luckyGiftMaxMultiplier,
      defaultGiftSplit: { ...ECONOMY.defaultGiftSplit },
      diamondUsdRate: ECONOMY.diamondUsd,
      diamondCoinRate: Number(settings['economy.diamondCoinRate'] || 0.55),
      withdrawTargetDiamonds: Number(
        settings['economy.withdrawTargetDiamonds'] ||
          settings['withdraw_target_diamonds'] ||
          10000,
      ),
      agencyCreateCoins: Number.isFinite(agencyCreateCoins)
        ? agencyCreateCoins
        : AGENCY_CREATE.defaultCoins,
      hostInviteDiamonds: HOST_ROOM_INVITE_REWARD.diamonds,
      hostInviteDwellSeconds: HOST_ROOM_INVITE_REWARD.dwellSeconds,
      hostInviteMaxPerDay: HOST_ROOM_INVITE_REWARD.maxRewardsPerHostPerDay,
      // CLEAN ECONOMY: all split fractions derive from the single live ECONOMY
      // source (no stale app_settings). payout = receiver's share of gift value;
      // platform keeps the rest (margin taken at the coin→diamond mint).
      ...(() => {
        const payout = Math.min(
          1,
          Math.max(0, ECONOMY.giftDiamondRatio * ECONOMY.diamondUsd * ECONOMY.coinsPerUsd),
        );
        const ownerFrac = ECONOMY.defaultGiftSplit.agencyOwnerPercent / 100;
        const hostFrac = ECONOMY.defaultGiftSplit.hostPercent / 100;
        return {
          platformShare: Number((1 - payout).toFixed(4)),
          agencyShare: Number((payout * ownerFrac).toFixed(4)),
          hostShareWithAgency: Number((payout * hostFrac).toFixed(4)),
          hostShareSolo: Number(payout.toFixed(4)),
        };
      })(),
    };

    const paymentFlags = {
      shamCash: /true|1|yes/i.test(String(settings['payments.sham_cash.enabled'] || settings['sham_cash_enabled'] || '')),
      binancePay: /true|1|yes/i.test(String(settings['payments.binance_pay.enabled'] || settings['binance_pay_enabled'] || '')),
      fourthwall: /true|1|yes/i.test(String(settings['payments.fourthwall.enabled'] || settings['fourthwall_enabled'] || '')),
      googlePlay: true,
      rechargeAgents: true,
    };

    const storeOffers = (() => {
      const raw = parseJson<any>('store_offers', []);
      const list = Array.isArray(raw) ? raw : raw?.items || [];
      return (list as any[])
        .filter((o) => o && (o.active !== false))
        .slice(0, 40)
        .map((o) => ({
          title: String(o.title || o.name || o.sku || 'عرض'),
          subtitle: String(o.subtitle || o.description || ''),
          coins: Number(o.coins || 0) || 0,
          bonusCoins: Number(o.bonusCoins || o.bonus || 0) || 0,
          priceUsd: Number(o.priceUsd || o.price || 0) || 0,
        }));
    })();

    const homeBanners = (() => {
      const raw = parseJson<any>('home_banners', []);
      const list = Array.isArray(raw) ? raw : raw?.items || [];
      return (list as any[]).slice(0, 20).map((b) => ({
        title: String(b.title || b.name || 'بنر'),
        imageUrl: String(b.imageUrl || b.url || ''),
        link: String(b.link || b.href || ''),
      }));
    })();

    let promoCatalog: any = null;
    try {
      const {
        PROMO_CATALOG_VERSION,
        MONTHLY_RECHARGE_OFFERS,
        AGENT_FLOAT_BONUS_TIERS,
        SUPPORTER_PACKS,
        VIP_DURATION_PACKS,
      } = await import('../../common/promo-catalog');
      const override = parseJson<any>('promo_catalog', null);
      promoCatalog = override || {
        version: PROMO_CATALOG_VERSION,
        monthlyOffers: MONTHLY_RECHARGE_OFFERS,
        agentTiers: AGENT_FLOAT_BONUS_TIERS,
        supporterPacks: SUPPORTER_PACKS,
        vipDurationPacks: VIP_DURATION_PACKS,
      };
    } catch {
      promoCatalog = null;
    }

    let withdrawPackages: any[] = [];
    try {
      const wp = await this.walletService.listWithdrawPackages?.();
      const items = (wp as any)?.items || wp || [];
      withdrawPackages = Array.isArray(items)
        ? items.slice(0, 20).map((p: any) => ({
            usd: Number(p.usd || p.priceUsd || 0) || 0,
            diamonds: Number(p.diamonds || 0) || 0,
          }))
        : [];
    } catch {
      withdrawPackages = [];
    }

    const games = (() => {
      const raw = parseJson<any>('app_games', []);
      const list = Array.isArray(raw) ? raw : raw?.games || raw?.items || [];
      return (list as any[])
        .filter((g) => g && g.enabled !== false)
        .slice(0, 40)
        .map((g) => ({
          name: String(g.name || g.title || g.id || 'لعبة'),
          id: String(g.id || g.code || ''),
        }));
    })();

    let agentPricing: any = null;
    try {
      agentPricing = parseJson<any>('recharge_agent_pricing', null);
    } catch {
      agentPricing = null;
    }

    const mediaBase = 'https://api.adnova.bbs.tr';
    const absUrl = (u?: string | null) => {
      if (!u) return null;
      const s = String(u).trim();
      if (!s) return null;
      if (s.startsWith('http')) return s;
      return `${mediaBase}${s.startsWith('/') ? '' : '/'}${s}`;
    };

    return {
      brand: 'JEHO CHAT',
      logoUrl: `${mediaBase}/logo.png`,
      audience: 'hosts_agencies_supporters',
      generatedAt: new Date().toISOString(),
      economy,
      hostTarget: Array.isArray(hostTarget) ? hostTarget : [],
      gifts: gifts.map((g) => ({
        id: g.id,
        name: g.name,
        coinPrice: g.coinPrice,
        diamondValue: g.diamondValue,
        type: g.type,
        iconUrl: absUrl(g.iconUrl),
      })),
      packages: (packages as any)?.items || packages || [],
      storeOffers,
      promoCatalog,
      homeBanners,
      withdrawPackages,
      games,
      agentPricing,
      vipPlans: vipPlans.map((p) => ({
        id: p.id,
        name: p.name,
        level: p.level,
        priceCoins: p.coinPriceMonthly ?? vipPriceForLevel(p.level),
        durationDays: 30,
      })),
      vanityIds: vanityItems,
      cosmetics,
      mallPriceHints: MALL_COSMETIC_PRICES,
      luckyBoxes,
      paymentFlags,
      luckyGiftTiers: [
        { name: 'حظ برونزي', coinPrice: 100 },
        { name: 'حظ فضي', coinPrice: 500 },
        { name: 'حظ ذهبي', coinPrice: 1000 },
      ],
      notes: {
        intro:
          'دليل سياسة JEHO CHAT المحدّث: اقتصاد العملات والألماس، تقسيم الهدايا، برنامج الوكالات (تحقق، ID، عمولة، إطارات حصرية، دعوات)، تارجت ورواتب، مهام يومية وإعلانات AdMob، هدايا الدول والفيديو، الشحن والسحب — بلا أسرار إدارية.',
      },
    };
  }

  async setSetting(key: string, value: string, description?: string) {
    let nextValue = value;
    if (key === 'app_games') {
      try {
        const { sanitizeGamesCatalog } = await import('../games/mikoo-games.catalog');
        const parsed = JSON.parse(value);
        nextValue = JSON.stringify(sanitizeGamesCatalog(parsed));
      } catch {
        // keep original value if JSON is invalid
      }
    }
    if (key === 'app_theme') {
      try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        const previous = await this.settingsRepo.findOne({ where: { key } });
        let previousVersion = 0;
        try { previousVersion = Math.max(0, Number(JSON.parse(previous?.value || '{}')?.version) || 0); }
        catch { previousVersion = 0; }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsed.version = previousVersion + 1;
          parsed.updatedAt = new Date().toISOString();
          nextValue = JSON.stringify(parsed);
        }
      } catch {
        // Preserve the submitted value if a legacy theme row is not valid JSON.
      }
    }
    if (key === 'app_nav_icons') {
      try {
        const { sanitizeNavIconsConfig } = await import('../config/nav-icons.util');
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        const clean = sanitizeNavIconsConfig(parsed);
        const prev = await this.settingsRepo.findOne({ where: { key } });
        let prevVer = 0;
        if (prev?.value) {
          try {
            prevVer = Math.max(0, Number(JSON.parse(prev.value)?.version) || 0);
          } catch {
            prevVer = 0;
          }
        }
        // Version 4 is the first dashboard-managed catalog format.
        // Keep that schema version even when the setting row is new or legacy;
        // otherwise the dashboard mistakes a fresh save for retired bundled data
        // and clears every uploaded sticker on the next load.
        clean.version = Math.max(4, prevVer + 1);
        clean.updatedAt = new Date().toISOString();
        nextValue = JSON.stringify(clean);
      } catch {
        // keep original
      }
    }
    if (key === 'seat_stickers') {
      try {
        const {
          sanitizeSeatStickersConfig,
          rememberSeatStickersCache,
        } = await import('../config/seat-stickers.util');
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        const clean = sanitizeSeatStickersConfig(parsed);
        const prev = await this.settingsRepo.findOne({ where: { key } });
        let prevVer = 0;
        if (prev?.value) {
          try {
            prevVer = Math.max(0, Number(JSON.parse(prev.value)?.version) || 0);
          } catch {
            prevVer = 0;
          }
        }
        // v4 is the first dashboard-managed sticker catalog format. Never
        // downgrade a fresh save to v1 when the setting row is missing/legacy:
        // the next dashboard load treats versions below 4 as retired bundled data.
        clean.version = Math.max(4, prevVer + 1);
        clean.updatedAt = new Date().toISOString();
        rememberSeatStickersCache(clean);
        nextValue = JSON.stringify(clean);
      } catch {
        // keep original
      }
    }
    let setting = await this.settingsRepo.findOne({ where: { key } });
    if (!setting) {
      setting = this.settingsRepo.create({ key, value: nextValue, description: description || null });
    } else {
      setting.value = nextValue;
      if (description) setting.description = description;
    }
    const saved = await this.settingsRepo.save(setting);
    if (key === 'features.room_pk_enabled') {
      invalidateRoomPkEnabledCache();
      const raw = String(nextValue || '').trim().toLowerCase();
      this.realtimeGateway.emitToAll('contest:pk-status', {
        enabled: ['1', 'true', 'yes', 'on'].includes(raw),
        at: new Date().toISOString(),
      });
    }
    if (key === 'app_theme') {
      let version = 1;
      try { version = Math.max(1, Number(JSON.parse(nextValue)?.version) || 1); } catch { /* keep fallback */ }
      this.realtimeGateway.emitToAll('config:updated', {
        scope: 'app-theme',
        version,
        at: new Date().toISOString(),
      });
    }
    // New covers / catalog → force clients to drop Glide disk cache.
    if (key === 'app_games') {
      await this.bumpMediaAssetEpoch();
    }
    return saved;
  }

  /** Bumps app.media_asset_epoch so Android reloads static/custom images. */
  private async bumpMediaAssetEpoch() {
    try {
      const ep = `g${Date.now().toString(36)}`;
      let row = await this.settingsRepo.findOne({
        where: { key: 'app.media_asset_epoch' },
      });
      if (!row) {
        row = this.settingsRepo.create({
          key: 'app.media_asset_epoch',
          value: ep,
          description: 'Client media cache bust for covers / static art',
        });
      } else {
        row.value = ep;
      }
      await this.settingsRepo.save(row);
    } catch {
      // non-fatal
    }
  }

  private publicDashboardAdmin(admin: AdminUser) {
    const superAdmin = admin.staffRole === 'super' || admin.role === AdminRole.SUPER;
    const dashboardAdmin = !superAdmin && normalizeStaffRole({ staffRole: admin.staffRole }) === 'admin';
    const permissions = superAdmin || dashboardAdmin
      ? fullPermissions()
      : normalizePermissions(admin.dashboardPermissions);
    return {
      id: admin.id,
      email: admin.email,
      username: admin.username,
      displayName: admin.displayName,
      name: admin.displayName,
      isAdmin: true,
      isSuperAdmin: superAdmin,
      staffRole: superAdmin ? 'super' : dashboardAdmin ? 'admin' : 'operator',
      status: admin.isActive ? 'active' : 'disabled',
      role: 'admin',
      permissions,
      modules: [...DASHBOARD_MODULES],
    };
  }

  private async issueDashboardToken(admin: AdminUser) {
    const profile = this.publicDashboardAdmin(admin);
    const accessToken = await this.jwtService.signAsync({
      sub: admin.id,
      tokenType: 'dashboard',
      username: admin.username,
      email: admin.email,
      isAdmin: true,
      isSuperAdmin: profile.isSuperAdmin,
      staffRole: profile.staffRole,
      permissions: profile.permissions,
      role: 'admin',
    });
    admin.lastLoginAt = new Date();
    await this.adminUsersRepo.save(admin);
    return {
      accessToken,
      token: accessToken,
      tokenType: 'Bearer',
      user: profile,
    };
  }

  private dashboardAdminSchemaReady = false;

  private async ensureDashboardAdminSchema() {
    if (this.dashboardAdminSchemaReady) return;
    // Additive-only migration: preserve all existing admin records and user data.
    await this.dataSource.query(`
      ALTER TABLE admin_users
      ADD COLUMN IF NOT EXISTS "displayName" varchar(120) NOT NULL DEFAULT 'Dashboard Admin'
    `);
    await this.dataSource.query(`
      ALTER TABLE admin_users
      ADD COLUMN IF NOT EXISTS "staffRole" varchar(16) NOT NULL DEFAULT 'operator'
    `);
    await this.dataSource.query(`
      ALTER TABLE admin_users
      ADD COLUMN IF NOT EXISTS "dashboardPermissions" jsonb NULL
    `);
    this.dashboardAdminSchemaReady = true;
  }

  private async migrateLegacyDashboardAccounts() {
    const legacyAdmins = await this.usersRepo
      .createQueryBuilder('u')
      .addSelect('u.passwordHash')
      .where(
        "LOWER(COALESCE(u.staffRole, '')) IN (:...roles) OR u.isAdmin = true",
        { roles: ['super', 'admin', 'operator'] },
      )
      .getMany();

    for (const legacy of legacyAdmins) {
      const staffRole = normalizeStaffRole(legacy);
      if (!hasDashboardAccess(legacy) || !legacy.email || !legacy.passwordHash) continue;

      const alreadyLinked = await this.adminUsersRepo.findOne({
        where: { linkedUserId: legacy.id },
      });
      if (alreadyLinked) continue;

      const email = String(legacy.email).trim().toLowerCase();
      const emailTaken = await this.adminUsersRepo.findOne({ where: { email } });
      if (emailTaken) continue;

      const baseUsername = String(legacy.username || email.split('@')[0])
        .replace(/[^a-zA-Z0-9_]/g, '')
        .slice(0, 36) || 'admin';
      let username = baseUsername;
      if (await this.adminUsersRepo.findOne({ where: { username } })) {
        username = `${baseUsername.slice(0, 36)}_${legacy.id.replace(/-/g, '').slice(0, 8)}`.slice(0, 48);
      }

      const migrated = this.adminUsersRepo.create({
        email,
        username,
        displayName: String(legacy.displayName || legacy.username || 'Dashboard Admin').slice(0, 120),
        passwordHash: legacy.passwordHash,
        role: staffRole === 'super' ? AdminRole.SUPER : AdminRole.MODERATOR,
        staffRole: staffRole === 'super' ? 'super' : staffRole === 'admin' ? 'admin' : 'operator',
        dashboardPermissions: staffRole === 'super' || staffRole === 'admin'
          ? fullPermissions() as Record<string, string>
          : normalizePermissions(legacy.dashboardPermissions) as Record<string, string>,
        linkedUserId: legacy.id,
        isActive: legacy.status === UserStatus.ACTIVE,
      });
      await this.adminUsersRepo.save(migrated);
    }
  }

  async adminLogin(email: string, password: string) {
    await this.ensureDashboardAdminSchema();
    await this.ensureStaffRoleColumn();
    await this.ensureDashboardPermissionsColumn();
    // Do not scan and migrate every legacy user on every login. The targeted
    // legacy lookup below safely imports only the account attempting to sign in.
    const identifier = String(email || '').trim().toLowerCase();
    if (!identifier || !password) {
      throw new UnauthorizedException('Invalid admin credentials');
    }

    // Dashboard accounts are checked first and are fully independent of app users.
    const admin = await this.adminUsersRepo
      .createQueryBuilder('a')
      .addSelect('a.passwordHash')
      .where('(LOWER(a.email) = :identifier OR LOWER(a.username) = :identifier)', { identifier })
      .getOne();

    if (admin) {
      if (!admin.isActive || !(await bcrypt.compare(password, admin.passwordHash))) {
        throw new UnauthorizedException('Invalid admin credentials');
      }

      // Repair an older dashboard copy only when its linked legacy account
      // independently proves Super Admin status with the same password.
      // This is additive and does not alter any user, wallet, or room data.
      let isSuperAdmin =
        admin.role === AdminRole.SUPER ||
        normalizeStaffRole({ staffRole: admin.staffRole }) === 'super';
      let staffRole = normalizeStaffRole({ staffRole: admin.staffRole });
      let perms = staffRole === 'admin' || isSuperAdmin
        ? fullPermissions()
        : normalizePermissions(admin.dashboardPermissions);
      if (!isSuperAdmin && !hasAnyPermission(perms)) {
        const legacyQuery = this.usersRepo
          .createQueryBuilder('u')
          .addSelect('u.passwordHash');
        if (admin.linkedUserId) {
          legacyQuery.where('u.id = :linkedUserId', { linkedUserId: admin.linkedUserId });
        } else {
          legacyQuery.where(
            '(LOWER(u.email) = :identifier OR LOWER(u.username) = :identifier)',
            { identifier },
          );
        }
        const legacy = await legacyQuery.getOne();
        const legacyRole = normalizeStaffRole(legacy);
        if (
          legacy &&
          legacy.passwordHash &&
          (legacyRole === 'super' || legacyRole === 'admin') &&
          (await bcrypt.compare(password, legacy.passwordHash))
        ) {
          admin.role = legacyRole === 'super' ? AdminRole.SUPER : AdminRole.MODERATOR;
          admin.staffRole = legacyRole;
          admin.dashboardPermissions = fullPermissions() as Record<string, string>;
          await this.adminUsersRepo.save(admin);
          isSuperAdmin = legacyRole === 'super';
          staffRole = legacyRole;
          perms = normalizePermissions(admin.dashboardPermissions);
        }
      }

      if (!isSuperAdmin && !hasAnyPermission(perms)) {
        throw new UnauthorizedException('This admin has no modules enabled — contact Super admin');
      }
      return this.issueDashboardToken(admin);
    }

    // One-time, non-destructive bootstrap for existing dashboard admins.
    // After this copy is created, app status/role/password changes no longer affect dashboard access.
    await this.ensureStaffRoleColumn();
    await this.ensureDashboardPermissionsColumn();
    const legacy = await this.usersRepo
      .createQueryBuilder('u')
      .addSelect('u.passwordHash')
      .where('(LOWER(u.email) = :identifier OR LOWER(u.username) = :identifier)', { identifier })
      .getOne();

    if (!legacy || !legacy.passwordHash || !hasDashboardAccess(legacy)) {
      throw new UnauthorizedException('Invalid admin credentials');
    }
    if (!(await bcrypt.compare(password, legacy.passwordHash))) {
      throw new UnauthorizedException('Invalid admin credentials');
    }

    const staffRole = normalizeStaffRole(legacy);
    const adminEmail = String(legacy.email || identifier).trim().toLowerCase();
    const username = String(legacy.username || identifier.split('@')[0]).slice(0, 48);
    const duplicateUsername = await this.adminUsersRepo.findOne({ where: { username } });
    const safeUsername = duplicateUsername
      ? `${username.slice(0, 38)}_${legacy.id.replace(/-/g, '').slice(0, 8)}`
      : username;
    const migrated = this.adminUsersRepo.create({
      email: adminEmail,
      username: safeUsername,
      displayName: String(legacy.displayName || legacy.username || 'Dashboard Admin').slice(0, 120),
      passwordHash: legacy.passwordHash,
      role: staffRole === 'super' ? AdminRole.SUPER : AdminRole.MODERATOR,
      staffRole: staffRole === 'super' ? 'super' : staffRole === 'admin' ? 'admin' : 'operator',
      dashboardPermissions: staffRole === 'super' || staffRole === 'admin'
        ? fullPermissions() as Record<string, string>
        : normalizePermissions(legacy.dashboardPermissions) as Record<string, string>,
      linkedUserId: legacy.id,
      isActive: true,
    });
    const saved = await this.adminUsersRepo.save(migrated);
    if (staffRole !== 'super' && !hasAnyPermission(saved.dashboardPermissions)) {
      throw new UnauthorizedException('This admin has no modules enabled — contact Super admin');
    }
    return this.issueDashboardToken(saved);
  }

  async adminMe(adminId: string) {
    const admin = await this.adminUsersRepo.findOne({ where: { id: adminId } });
    if (!admin || !admin.isActive) {
      throw new UnauthorizedException('Dashboard access required');
    }
    return this.publicDashboardAdmin(admin);
  }

  /**
   * Update dashboard-only credentials. This never writes to the mobile users table.
   */
  async updateAdminCredentials(
    adminId: string,
    dto: { currentPassword: string; newEmail?: string; newPassword?: string },
  ) {
    const admin = await this.adminUsersRepo
      .createQueryBuilder('a')
      .addSelect('a.passwordHash')
      .where('a.id = :id', { id: adminId })
      .getOne();
    if (!admin || !admin.isActive) {
      throw new UnauthorizedException('Dashboard access required');
    }
    if (!(await bcrypt.compare(String(dto.currentPassword || ''), admin.passwordHash))) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const nextEmail = dto.newEmail != null ? String(dto.newEmail).trim().toLowerCase() : '';
    const nextPassword = dto.newPassword != null ? String(dto.newPassword) : '';
    if (!nextEmail && !nextPassword) {
      throw new BadRequestException('Provide a new email and/or a new password');
    }
    if (nextEmail) {
      if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(nextEmail)) {
        throw new BadRequestException('Invalid email address');
      }
      const taken = await this.adminUsersRepo
        .createQueryBuilder('a')
        .where('LOWER(a.email) = :email', { email: nextEmail })
        .andWhere('a.id != :id', { id: admin.id })
        .getOne();
      if (taken) throw new ConflictException('Email is already in use');
      admin.email = nextEmail;
    }
    if (nextPassword) {
      if (nextPassword.length < 8) {
        throw new BadRequestException('New password must be at least 8 characters');
      }
      admin.passwordHash = await bcrypt.hash(nextPassword, 12);
    }
    await this.adminUsersRepo.save(admin);
    return { ok: true, email: admin.email, username: admin.username, message: 'Admin credentials updated' };
  }

  // Dashboard operators live exclusively in admin_users; no app-user row is created or modified.
  async listDashboardOperators() {
    await this.ensureDashboardAdminSchema();
    const items = await this.adminUsersRepo.find({
      where: { staffRole: 'operator' },
      order: { createdAt: 'DESC' },
    });
    return {
      items: items.map((admin) => this.publicDashboardAdmin(admin)),
      modules: [...DASHBOARD_MODULES],
    };
  }

  async createDashboardOperator(dto: {
    email: string;
    password: string;
    displayName?: string;
    permissions?: Record<string, string>;
  }) {
    const email = String(dto.email || '').trim().toLowerCase();
    const password = String(dto.password || '');
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
      throw new BadRequestException('Invalid email address');
    }
    if (password.length < 8) {
      throw new BadRequestException('Password must be at least 8 characters');
    }
    const permissions = normalizePermissions(dto.permissions);
    if (!hasAnyPermission(permissions)) {
      throw new BadRequestException('Grant at least one module as read or write');
    }
    const existing = await this.adminUsersRepo.findOne({ where: { email } });
    if (existing) throw new ConflictException('Dashboard email is already in use');

    const base = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '').slice(0, 36) || 'admin';
    let username = base;
    let suffix = 0;
    while (await this.adminUsersRepo.findOne({ where: { username } })) {
      suffix += 1;
      username = `${base.slice(0, 40)}_${suffix}`.slice(0, 48);
    }
    const linked = await this.usersRepo.findOne({ where: { email } });
    const admin = this.adminUsersRepo.create({
      email,
      username,
      displayName: String(dto.displayName || base || 'Admin').trim().slice(0, 120),
      passwordHash: await bcrypt.hash(password, 12),
      role: AdminRole.MODERATOR,
      staffRole: 'operator',
      dashboardPermissions: permissions as Record<string, string>,
      linkedUserId: linked?.id || null,
      isActive: true,
    });
    return this.publicDashboardAdmin(await this.adminUsersRepo.save(admin));
  }

  async updateDashboardOperator(
    id: string,
    dto: { displayName?: string; password?: string; permissions?: Record<string, string>; active?: boolean },
  ) {
    const admin = await this.adminUsersRepo.findOne({ where: { id, staffRole: 'operator' } });
    if (!admin) throw new NotFoundException('Limited admin not found');
    if (dto.displayName != null) {
      admin.displayName = String(dto.displayName).trim().slice(0, 120) || admin.displayName;
    }
    if (dto.password) {
      if (String(dto.password).length < 8) throw new BadRequestException('Password must be at least 8 characters');
      admin.passwordHash = await bcrypt.hash(String(dto.password), 12);
    }
    if (dto.permissions != null) {
      const permissions = normalizePermissions(dto.permissions);
      if (!hasAnyPermission(permissions)) throw new BadRequestException('Grant at least one module as read or write');
      admin.dashboardPermissions = permissions as Record<string, string>;
    }
    if (typeof dto.active === 'boolean') admin.isActive = dto.active;
    return this.publicDashboardAdmin(await this.adminUsersRepo.save(admin));
  }

  async removeDashboardOperator(id: string) {
    const admin = await this.adminUsersRepo.findOne({ where: { id, staffRole: 'operator' } });
    if (!admin) throw new NotFoundException('Limited admin not found');
    admin.isActive = false;
    await this.adminUsersRepo.save(admin);
    return { ok: true };
  }

  async charts() {
    return this.cachedDashboardRead('dashboard:charts:7d', 30_000, () =>
      this.buildDashboardCharts(),
    );
  }

  private async buildDashboardCharts() {
    // Use one grouped query per series instead of 14 sequential COUNT queries.
    // The old loop waited for each day's users and rooms count before starting
    // the next day, making dashboard navigation increasingly slow on larger DBs.
    const now = new Date();
    const end = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
    ));
    const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
    const labels: string[] = [];
    const dayKeys: string[] = [];
    for (let i = 0; i < 7; i++) {
      const day = new Date(start.getTime() + i * 24 * 60 * 60 * 1000);
      dayKeys.push(day.toISOString().slice(0, 10));
      labels.push(day.toISOString().slice(5, 10));
    }

    const userDayExpr = `to_char(u."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
    const roomDayExpr = `to_char(r."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
    const [
      userRows,
      roomRows,
      coinTotals,
      providerRows,
      chartBaselineRow,
    ] = await Promise.all([
      this.usersRepo.createQueryBuilder('u')
        .select(userDayExpr, 'day')
        .addSelect('COUNT(*)', 'count')
        .where('u."createdAt" >= :start AND u."createdAt" < :end', { start, end })
        .groupBy(userDayExpr)
        .getRawMany(),
      this.roomsRepo.createQueryBuilder('r')
        .select(roomDayExpr, 'day')
        .addSelect('COUNT(*)', 'count')
        .where('r."createdAt" >= :start AND r."createdAt" < :end', { start, end })
        .groupBy(roomDayExpr)
        .getRawMany(),
      this.txRepo.createQueryBuilder('t')
        .select(
          'COALESCE(SUM(CASE WHEN t.type = :rechargeType AND t.currency = :coinCurrency THEN ABS(t.amount) ELSE 0 END), 0)',
          'recharge',
        )
        .addSelect(
          'COALESCE(SUM(CASE WHEN t.type = :giftType AND t.currency = :coinCurrency THEN ABS(t.amount) ELSE 0 END), 0)',
          'gifts',
        )
        .addSelect(
          "COALESCE(SUM(CASE WHEN t.\"referenceType\" = :vipReference THEN ABS(t.amount) ELSE 0 END), 0)",
          'vip',
        )
        .setParameters({
          rechargeType: TransactionType.RECHARGE,
          giftType: TransactionType.GIFT_SEND,
          coinCurrency: CurrencyType.COINS,
          vipReference: 'vip_purchase',
        })
        .getRawOne(),
      this.rechargeRepo.createQueryBuilder('r')
        .select('r.provider', 'provider')
        .addSelect('COALESCE(SUM(r.amountFiat),0)', 'total')
        .addSelect('COUNT(*)', 'count')
        .where('r.status = :status', { status: RechargeStatus.COMPLETED })
        .groupBy('r.provider')
        .getRawMany(),
      this.settingsRepo.findOne({ where: { key: 'dashboard_revenue_baseline_fiat' } }),
    ]);

    const countByDay = (rows: Array<{ day: string; count: string | number }>) =>
      new Map((rows || []).map((row) => [String(row.day), Number(row.count || 0)]));
    const usersByDay = countByDay(userRows);
    const roomsByDay = countByDay(roomRows);
    const usersSeries = dayKeys.map((day) => usersByDay.get(day) ?? 0);
    const roomsSeries = dayKeys.map((day) => roomsByDay.get(day) ?? 0);

    const rechargeVal = Math.max(0, Number(coinTotals?.recharge || 0));
    const giftsVal = Math.max(0, Number(coinTotals?.gifts || 0));
    const vipVal = Math.max(0, Number(coinTotals?.vip || 0));
    const byProviderRaw = (providerRows || [])
      .map((row: any) => ({
        provider: String(row.provider || 'other'),
        label: this.providerRevenueLabel(String(row.provider || 'other')),
        total: Number(row.total || 0),
        count: Number(row.count || 0),
      }))
      .filter((row) => row.total > 0 || row.count > 0)
      .sort((a, b) => b.total - a.total);
    const chartRawTotal = byProviderRaw.reduce((sum, row) => sum + Number(row.total || 0), 0);
    const chartBaseline = Math.max(0, Number(chartBaselineRow?.value || 0) || 0);
    const chartNet = Math.max(0, chartRawTotal - chartBaseline);
    const chartScale = chartRawTotal > 0 ? chartNet / chartRawTotal : 0;
    const byProvider = byProviderRaw.map((row) => ({
      ...row,
      total: Math.round(Number(row.total || 0) * chartScale * 100) / 100,
    })).filter((row) => row.total > 0 || (chartNet <= 0 && row.count > 0));
    const revLabels = chartNet > 0 ? byProvider.map((row) => row.label) : ['—'];
    const revValues = chartNet > 0 ? byProvider.map((row) => row.total) : [0];

    return {
      labels,
      users: { labels, users: usersSeries, data: usersSeries },
      revenue: {
        labels: revLabels,
        values: revValues,
        data: revValues,
        byProvider: chartNet <= 0 ? [] : byProvider,
        coinVolume: {
          labels: ['Recharge', 'Gifts', 'VIP'],
          values: [rechargeVal, giftsVal, vipVal],
        },
      },
      rooms: { labels, data: roomsSeries },
    };
  }

  async getUser(id: string) {
    await this.ensureStaffRoleColumn();
    const user = await this.usersRepo.findOne({
      where: { id },
      relations: ['wallet', 'profile'],
    });
    if (!user) throw new NotFoundException('User not found');
    const mapped = this.mapAdminUser(user) as Record<string, unknown>;
    const vip = await this.userVipRepo.findOne({
      where: { userId: id, isActive: true },
      order: { expiresAt: 'DESC' },
    });
    mapped.vipLevel =
      vip && vip.expiresAt && vip.expiresAt > new Date() ? Number(vip.level || 0) : 0;
    const frameByUser = await this.equippedFramesByUserIds([id]);
    const equipped = frameByUser.get(id) || null;
    const profileFrame =
      (user.profile as any)?.vipBadgeUrl ||
      (user.profile as any)?.hostBadgeUrl ||
      null;
    const frameUrl = equipped || profileFrame || null;
    mapped.frameUrl = frameUrl;
    mapped.frameAnimUrl = equipped || frameUrl;
    return mapped;
  }

  async patchUser(id: string, body: Record<string, unknown>) {
    await this.ensureStaffRoleColumn();
    const user = await this.usersRepo.findOne({
      where: { id },
      relations: ['profile', 'wallet'],
    });
    if (!user) throw new NotFoundException('User not found');
    const originalUserLevel = Number(user.level || 1);

    const displayName =
      typeof body.displayName === 'string'
        ? body.displayName
        : typeof body.name === 'string'
          ? body.name
          : null;
    if (displayName != null) user.displayName = displayName.trim();

    // Admin-managed public numeric ID. Keep the immutable UUID primary key intact
    // so every existing FK, message, gift, room membership and login token remains valid.
    if (body.publicId !== undefined) {
      const nextPublicId = String(body.publicId ?? '').trim();
      if (!/^\d{3,12}$/.test(nextPublicId)) {
        throw new BadRequestException('معرّف المستخدم يجب أن يتكون من 3 إلى 12 رقماً');
      }
      if (nextPublicId !== String(user.publicId || '')) {
        const collision = await this.usersRepo.findOne({ where: { publicId: nextPublicId } });
        if (collision && collision.id !== id) {
          throw new ConflictException('هذا الـ ID مستخدم بالفعل في حساب آخر');
        }
        const vanityRows = await this.dataSource.query(
          'SELECT "status", "ownerUserId", "targetType", "targetId" FROM vanity_ids WHERE "publicId" = $1 LIMIT 1',
          [nextPublicId],
        );
        const vanity = vanityRows?.[0];
        if (vanity && (vanity.status === 'disabled'
          || ((vanity.status === 'owned' || vanity.status === 'reserved') && vanity.ownerUserId !== id)
          || (vanity.targetType && vanity.targetType !== 'account')
          || (vanity.targetId && vanity.targetId !== id))) {
          throw new ConflictException('هذا الـ ID محجوز أو مرتبط بحساب/وكالة/غرفة أخرى');
        }
        // Detach the previous account vanity lease so expiry cannot restore a stale ID.
        if (user.publicId) {
          await this.dataSource.query(
            'UPDATE vanity_ids SET "targetType" = NULL, "targetId" = NULL, "previousPublicId" = NULL WHERE "publicId" = $1 AND "ownerUserId" = $2 AND "targetType" = \'account\' AND "targetId" = $2',
            [user.publicId, id],
          );
        }
        if (vanity) {
          await this.dataSource.query(
            'UPDATE vanity_ids SET status = \'owned\', "ownerUserId" = $2, "expiresAt" = NULL, "previousPublicId" = $3, "targetType" = \'account\', "targetId" = $2, "reservedUntil" = NULL, "purchasedAt" = NOW() WHERE "publicId" = $1',
            [nextPublicId, id, user.publicId || null],
          );
        }
        user.publicId = nextPublicId;
      }
    }

    if (typeof body.email === 'string') user.email = body.email.trim() || null;
    if (typeof body.phone === 'string') user.phone = body.phone.trim() || null;
    if (typeof body.username === 'string' && body.username.trim()) {
      user.username = body.username.trim();
    }
    if (typeof body.gender === 'string' && body.gender.trim()) {
      user.gender = body.gender.trim().toLowerCase() as any;
    }
    if (typeof body.status === 'string') user.status = body.status as UserStatus;
    if (typeof body.genderVerified === 'boolean') user.genderVerified = body.genderVerified;

    // Platform staff role (manager / super / none).
    if (body.staffRole !== undefined && body.staffRole !== null) {
      const role = normalizeStaffRole({
        staffRole: String(body.staffRole),
        isAdmin: false,
      });
      if (role === 'none') {
        user.staffRole = null;
        // Clearing role also clears isAdmin unless explicitly kept below.
        if (body.isAdmin === undefined) user.isAdmin = false;
      } else {
        user.staffRole = role;
        // Super can open dashboard (isAdmin). Manager is in-app staff only.
        if (body.isAdmin === undefined) {
          user.isAdmin = role === 'super';
        }
      }
    } else if (typeof body.isAdmin === 'boolean') {
      user.isAdmin = body.isAdmin;
      if (body.isAdmin && normalizeStaffRole(user) === 'none') {
        user.staffRole = 'super';
      }
      if (!body.isAdmin && normalizeStaffRole(user) === 'super') {
        // Only drop staffRole when it came from isAdmin/super path.
        if (String(user.staffRole || '').toLowerCase() === 'super' || !user.staffRole) {
          user.staffRole = null;
        }
      }
    }

    if (body.level != null && Number.isFinite(Number(body.level))) {
      user.level = Math.max(1, Math.min(9999, Math.floor(Number(body.level))));
    }
    if (body.experience != null && Number.isFinite(Number(body.experience))) {
      user.experience = Math.max(0, Math.floor(Number(body.experience)));
    }

    let profile = user.profile;
    if (!profile) {
      profile = this.profilesRepo.create({ userId: id });
    }
    const country = typeof body.country === 'string' ? body.country.trim() : null;
    if (country != null) profile.country = country || null;
    if (body.totalSentCoins != null && Number.isFinite(Number(body.totalSentCoins))) {
      profile.totalSentCoins = Math.max(0, Math.floor(Number(body.totalSentCoins)));
    }
    if (body.totalReceivedDiamonds != null && Number.isFinite(Number(body.totalReceivedDiamonds))) {
      profile.totalReceivedDiamonds = Math.max(0, Math.floor(Number(body.totalReceivedDiamonds)));
    }
    if (
      country != null ||
      body.totalSentCoins != null ||
      body.totalReceivedDiamonds != null
    ) {
      await this.profilesRepo.save(profile);
      user.profile = profile;
    }

    // Absolute wallet set (optional) — use deltas for adjustments; these overwrite balances.
    if (user.wallet) {
      let walletTouched = false;
      if (body.coins != null && Number.isFinite(Number(body.coins))) {
        user.wallet.coins = Math.max(0, Math.floor(Number(body.coins)));
        walletTouched = true;
      }
      if (body.diamonds != null && Number.isFinite(Number(body.diamonds))) {
        const requestedDiamonds = Math.max(0, Math.floor(Number(body.diamonds)));
        const heldDiamonds = Number(user.wallet.reservedDiamonds || 0);
        if (requestedDiamonds < heldDiamonds) {
          throw new BadRequestException('لا يمكن ضبط الرصيد إلى أقل من الألماس المحجوز لطلبات السحب');
        }
        user.wallet.diamonds = requestedDiamonds;
        walletTouched = true;
      }
      if (body.gamePoints != null && Number.isFinite(Number(body.gamePoints))) {
        const target = Math.max(0, Math.floor(Number(body.gamePoints)));
        if (target > 0) {
          user.wallet.coins = Number(user.wallet.coins || 0) + target;
        }
        user.wallet.gamePoints = 0;
        walletTouched = true;
      }
      if (walletTouched) await this.walletsRepo.save(user.wallet);
    }

    // VIP level shortcut: assign by numeric level if vipLevel provided.
    if (body.vipLevel != null && Number.isFinite(Number(body.vipLevel))) {
      const vipLevel = Math.max(0, Math.floor(Number(body.vipLevel)));
      const previousVip = await this.userVipRepo.findOne({
        where: { userId: id, isActive: true },
        order: { level: 'DESC' },
      });
      const previousVipLevel =
        previousVip && (!previousVip.expiresAt || previousVip.expiresAt > new Date())
          ? Number(previousVip.level || 0)
          : 0;
      if (vipLevel <= 0) {
        await this.revokeActiveVip(id);
      } else {
        await this.assignVipByLevel(id, vipLevel);
      }

      if (vipLevel < previousVipLevel) {
        // Lowering VIP must immediately remove wear that the new tier no longer
        // qualifies for, instead of leaving stale equipped frames/entry effects.
        await this.dataSource.query(
          `UPDATE user_cosmetics owned
              SET equipped = false
             FROM cosmetics cosmetic
            WHERE owned."cosmeticId" = cosmetic.id
              AND owned."userId" = $1
              AND owned.equipped = true
              AND COALESCE(cosmetic."minVipLevel", 0) > $2`,
          [id, vipLevel],
        );
        profile.vipBadgeUrl = null;
        profile.hostBadgeUrl = null;
        await this.profilesRepo.save(profile);
        user.profile = profile;
      }
    }

    if (body.level != null && Number.isFinite(Number(body.level))) {
      const newLevel = Math.max(1, Math.min(9999, Math.floor(Number(body.level))));
      await this.dataSource.query(
        `UPDATE user_cosmetics owned
            SET equipped = false
           FROM cosmetics cosmetic
          WHERE owned."cosmeticId" = cosmetic.id
            AND owned."userId" = $1
            AND owned.equipped = true
            AND COALESCE(cosmetic."minUserLevel", 0) > $2`,
        [id, newLevel],
      );
      if (newLevel < originalUserLevel) {
        profile.levelBadgeUrl = null;
        await this.profilesRepo.save(profile);
        user.profile = profile;
      }
    }

    await this.usersRepo.save(user);
    this.securityShield.invalidateUserBanCache(id);
    if (user.status !== UserStatus.ACTIVE) {
      await this.realtimeGateway.ejectUserEverywhere(
        id,
        `account_${user.status}`,
      );
    }
    const refreshed = await this.usersRepo.findOne({
      where: { id },
      relations: ['profile', 'wallet'],
    });
    await this.realtimeGateway.refreshUserProfile(id, 'admin_user_updated');
    return this.mapAdminUser(refreshed!);
  }

  async deleteGift(id: string) {
    const gift = await this.giftsRepo.findOne({ where: { id } });
    if (!gift) throw new NotFoundException('Gift not found');
    // CASCADE on gift_sends removes history rows; hard-delete so admin UI clears.
    await this.giftsRepo.delete(id);
    return { deleted: true, id };
  }

  async listTransactions(query: PaginationDto) {
    const [items, total] = await this.txRepo.findAndCount({
      relations: ['user'],
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    return paginate(
      items.map((t) => ({
        ...t,
        userName: t.user?.displayName || t.user?.username || '—',
        coins: Number(t.amount),
        status: 'completed',
      })),
      total,
      query.page || 1,
      query.limit || 20,
    );
  }

  async listRecharges(query: PaginationDto) {
    const [items, total] = await this.rechargeRepo.findAndCount({
      relations: ['user'],
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    return paginate(
      items.map((r: any) => ({
        ...r,
        userName: r.user?.displayName || r.user?.username || '—',
        userPublicId: r.user?.publicId || null,
        coins: r.coins ?? r.coinAmount ?? 0,
        shamCashReceipt: r.provider === 'sham_cash' ? (r.providerPayload || null) : null,
        providerLabel:
          r.provider === 'sham_cash'
            ? 'شام كاش'
            : r.provider === 'fourthwall'
              ? 'بطاقة'
              : r.provider === 'google_play'
                ? 'جوجل بلاي'
                : r.provider === 'binance_wallet' || r.provider === 'binance_pay'
                  ? 'USDT'
                  : r.provider === 'recharge_agent'
                    ? 'وكيل شحن'
                    : r.provider === 'crypto'
                      ? 'USDT'
                      : r.provider === 'admin'
                        ? 'أدمن'
                        : r.provider === 'stripe'
                          ? 'Stripe'
                          : r.provider === 'paypal'
                            ? 'PayPal'
                            : r.provider,
      })),
      total,
      query.page || 1,
      query.limit || 20,
    );
  }

  async completeRechargeOrder(orderId: string, providerPaymentId?: string, note?: string, adminId?: string) {
    const existing = await this.rechargeRepo.findOne({ where: { id: orderId } });
    if (!existing) throw new NotFoundException('طلب الشحن غير موجود');
    let completed: RechargeOrder;
    if (existing.provider === 'sham_cash') {
      completed = await this.walletService.completeShamCashRecharge(
        orderId,
        providerPaymentId || `sham_cash_admin_${orderId}`,
        note,
        adminId,
      );
    } else {
      if (existing.status !== RechargeStatus.PENDING) {
        throw new BadRequestException('الطلب ليس معلّقاً');
      }
      completed = await this.walletService.completeRecharge(
        orderId,
        providerPaymentId || `admin_confirm_${Date.now()}`,
      );
      completed.providerPayload = {
        ...((completed.providerPayload || {}) as Record<string, any>),
        ...(note ? { adminNote: note } : {}),
        confirmedAt: new Date().toISOString(),
        ...(adminId ? { confirmedBy: adminId } : {}),
      };
      await this.rechargeRepo.save(completed);
    }
    if (completed.provider === 'sham_cash') {
      await this.notificationsService.notifyUser(
        completed.userId,
        NotificationType.WALLET,
        'تم تأكيد الدفع بنجاح',
        `تمت مراجعة إيصال شام كاش وتفعيل باقتك بنجاح. تمت إضافة ${Number(completed.coins || 0) + Number(completed.bonusCoins || 0)} كوينز إلى حسابك.`,
        {
          kind: 'sham_cash_payment_approved',
          orderId: completed.id,
          targetUserId: completed.userId,
          userId: completed.userId,
          publicUserId: (await this.usersRepo.findOne({ where: { id: completed.userId }, select: ['publicId'] }))?.publicId || null,
          coins: Number(completed.coins || 0) + Number(completed.bonusCoins || 0),
          sku: completed.sku,
        },
      );
    }
    return completed;
  }

  async cancelRechargeOrder(orderId: string, note?: string, adminId?: string) {
    const initial = await this.rechargeRepo.findOne({ where: { id: orderId } });
    if (!initial) throw new NotFoundException('طلب الشحن غير موجود');
    let saved: RechargeOrder;
    let hadReceipt = false;
    if (initial.provider === 'sham_cash') {
      saved = await this.dataSource.transaction(async (manager) => {
        const order = await manager.findOne(RechargeOrder, {
          where: { id: orderId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!order || order.provider !== 'sham_cash') throw new NotFoundException('طلب شام كاش غير موجود');
        if (order.status !== RechargeStatus.PENDING) {
          throw new BadRequestException('تمت معالجة طلب الشحن مسبقاً');
        }
        const payload = (order.providerPayload || {}) as Record<string, any>;
        hadReceipt = !!payload.receiptSubmittedAt;
        order.status = RechargeStatus.CANCELLED;
        order.providerPayload = {
          ...payload,
          receiptStatus: 'rejected',
          rejectionReason: String(note || 'تعذر التحقق من التحويل').trim().slice(0, 300),
          rejectedAt: new Date().toISOString(),
          ...(adminId ? { rejectedBy: adminId } : {}),
        };
        return manager.save(order);
      });
    } else {
      if (initial.status !== RechargeStatus.PENDING) throw new BadRequestException('الطلب ليس معلّقاً');
      initial.status = RechargeStatus.CANCELLED;
      saved = await this.rechargeRepo.save(initial);
    }
    if (saved.provider === 'sham_cash' && hadReceipt) {
      await this.notificationsService.notifyUser(
        saved.userId,
        NotificationType.WALLET,
        'تعذر قبول إيصال التحويل',
        String(note || 'تعذر التحقق من إيصال شام كاش. يرجى مراجعة الإدارة وإعادة إرسال طلب جديد.').trim().slice(0, 300),
        { kind: 'sham_cash_payment_rejected', orderId: saved.id, targetUserId: saved.userId, userId: saved.userId },
      );
    }
    return saved;
  }

  listRechargePackages() {
    return this.walletService.listPackages();
  }

  saveRechargePackages(items: Array<Record<string, unknown>>) {
    return this.walletService.savePackages(items);
  }

  listWithdrawPackages() {
    return this.walletService.listWithdrawPackages();
  }

  saveWithdrawPackages(items: Array<Record<string, unknown>>) {
    return this.walletService.saveWithdrawPackages(items);
  }

  async listVipPlans() {
    const plans = await this.vipRepo.find({
      where: { isActive: true },
      order: { level: 'ASC' },
    });
    return plans.map((p) => ({
      // Catalog currently has 10 medal arts; map VIP 1..100 into 10 visual tiers.
      badgeTier: Math.min(10, Math.max(1, Math.ceil((p.level || 1) / 10))),
      ...p,
      price: p.coinPriceMonthly,
      coinPrice: p.coinPriceMonthly,
      durationDays: 30,
      status: p.isActive ? 'active' : 'inactive',
      badgeUrl:
        p.badgeUrl ||
        `/assets/cosmetics/vip/vip_medal_mikoo_${Math.min(7, Math.max(1, p.level || 1))}.png?v=20260801vip7`,
      visuals: (p.benefits as any)?.visuals || {},
      vipMainIconUrl: ((p.benefits as any)?.visuals || {}).vipMainIconUrl || null,
      vipHorizontalBadgeUrl: ((p.benefits as any)?.visuals || {}).vipHorizontalBadgeUrl || null,
      benefits: p.benefits?.extra?.length
        ? p.benefits.extra
        : [
            p.benefits?.entryEffect ? 'تأثير دخول' : null,
            p.benefits?.hostBadge ? 'إشارة مضيف متحركة' : null,
            p.benefits?.antiKick ? 'حماية من الطرد' : null,
            p.benefits?.exclusiveGifts ? 'هدايا حصرية' : null,
            `أولوية غرف ${p.benefits?.roomPriority ?? p.level}`,
          ].filter(Boolean),
    }));
  }

  async listVipMembers(query: PaginationDto) {
    const [items, total] = await this.userVipRepo.findAndCount({
      relations: ['user', 'vipPlan'],
      skip: query.skip,
      take: query.limit || 50,
      order: { createdAt: 'DESC' },
    });
    return paginate(
      items.map((m) => ({
        id: m.id,
        userId: m.userId,
        userName: m.user?.displayName || m.user?.username,
        planId: m.vipPlanId,
        planName: m.vipPlan?.name || `VIP${m.level}`,
        level: m.level,
        expiresAt: m.expiresAt,
        status: m.isActive && m.expiresAt > new Date() ? 'active' : 'expired',
      })),
      total,
      query.page || 1,
      query.limit || 50,
    );
  }

  async upsertVipPlan(id: string | null, body: Record<string, any>) {
    let plan = id ? await this.vipRepo.findOne({ where: { id } }) : null;
    const level = Number(body.level || plan?.level || 1);
    const benefits = plan?.benefits || {
      entryEffect: level >= 1,
      antiKick: level >= 3,
      antiMute: level >= 4,
      hostBadge: level >= 2,
      exclusiveGifts: level >= 5,
      flyingComment: level >= 6,
      roomPriority: level,
      dmLimit: 50 + level * 20,
      extra: Array.isArray(body.benefits) ? body.benefits : [],
    };
    if (Array.isArray(body.benefits)) benefits.extra = body.benefits;
    // Keep tier-specific visual assets in the existing JSON column: additive,
    // backward-compatible, and no table reset or destructive migration required.
    const incomingVisuals = body.visuals && typeof body.visuals === 'object' && !Array.isArray(body.visuals)
      ? body.visuals as Record<string, unknown>
      : null;
    const currentVisuals = (benefits as any).visuals && typeof (benefits as any).visuals === 'object'
      ? (benefits as any).visuals
      : {};
    if (incomingVisuals) {
      (benefits as any).visuals = { ...currentVisuals, ...incomingVisuals };
    }
    if (!plan) {
      plan = this.vipRepo.create({
        level,
        name: body.name || `VIP${level}`,
        coinPriceMonthly: Number(body.price ?? body.coinPriceMonthly ?? vipPriceForLevel(level)),
        badgeUrl: body.badgeUrl || `/assets/cosmetics/vip/vip_medal_mikoo_${Math.min(7, Math.max(1, level))}.png?v=20260801vip7`,
        benefits,
        isActive: body.isActive !== false,
      });
    } else {
      if (body.name) plan.name = body.name;
      if (body.price != null || body.coinPriceMonthly != null) {
        plan.coinPriceMonthly = Number(body.price ?? body.coinPriceMonthly);
      }
      if (body.level != null) plan.level = level;
      plan.benefits = benefits;
      if (body.badgeUrl !== undefined) plan.badgeUrl = String(body.badgeUrl || '').trim() || null;
      if (typeof body.isActive === 'boolean') plan.isActive = body.isActive;
    }
    return this.vipRepo.save(plan);
  }

  async deleteVipPlan(id: string) {
    const plan = await this.vipRepo.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('VIP plan not found');
    await this.userVipRepo.update({ vipPlanId: id }, { isActive: false });
    await this.vipRepo.delete(id);
    return { deleted: true, id };
  }

  async assignVip(body: { userId: string; planId: string; days?: number; permanent?: boolean }) {
    const plan = await this.vipRepo.findOne({ where: { id: body.planId } });
    if (!plan) throw new NotFoundException('VIP plan not found');
    // Native admin accepts the public User ID shown in the app as well as the internal UUID.
    const lookup = String(body.userId || '').trim();
    if (!lookup) throw new BadRequestException('User ID is required');
    const user = await this.usersRepo.findOne({
      where: [{ id: lookup }, { publicId: lookup }],
    });
    if (!user) throw new NotFoundException('User not found');
    const permanent = body.permanent === true;
    const days = Number(body.days ?? 30);
    // The controller applies rank-specific limits (Admin: 1/3/7/15; Super Admin: 7/15/30 or permanent).
    if (!permanent && ![1, 3, 7, 15, 30].includes(days)) {
      throw new BadRequestException('VIP duration must be 1, 3, 7, 15 or 30 days, or permanent=true');
    }
    await this.userVipRepo.update({ userId: user.id, isActive: true }, { isActive: false });
    const startsAt = new Date();
    // UserVip.expiresAt is non-null in the existing schema; year 9999 represents permanent VIP without a migration.
    const expiresAt = permanent
      ? new Date('9999-12-31T23:59:59.999Z')
      : new Date(startsAt.getTime() + days * 24 * 60 * 60 * 1000);
    const grant = await this.userVipRepo.save(
      this.userVipRepo.create({
        userId: user.id,
        vipPlanId: plan.id,
        level: plan.level,
        startsAt,
        expiresAt,
        isActive: true,
      }),
    );
    try {
      const durationText = permanent ? 'دائمة – بدون تاريخ انتهاء' : days + ' يوم';
      await this.notificationsService.create({
        userId: user.id,
        type: NotificationType.SYSTEM,
        title: 'تم إرسال VIP لك من الإدارة',
        body: 'تم إرسال VIP مستوى ' + plan.level + ' لك من الإدارة. مدة الصلاحية: ' + durationText + '.',
        data: {
          officialNews: true,
          adminVipGrant: true,
          vipId: grant.id,
          vipPlanId: plan.id,
          vipLevel: plan.level,
          expiresAt: grant.expiresAt,
          durationDays: permanent ? null : days,
        },
        sendPush: true,
      });
    } catch {
      // Notification failure must not roll back the already committed VIP grant.
    }
    return grant;
  }

  async revokeVip(id: string) {
    const row = await this.userVipRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException('VIP membership not found');
    row.isActive = false;
    return this.userVipRepo.save(row);
  }

  private async revokeActiveVip(userId: string) {
    await this.userVipRepo.update({ userId, isActive: true }, { isActive: false });
  }

  private async assignVipByLevel(userId: string, level: number) {
    const plan = await this.vipRepo.findOne({
      where: { level, isActive: true },
    });
    if (!plan) {
      throw new BadRequestException(`لا توجد خطة VIP بالمستوى ${level}`);
    }
    return this.assignVip({ userId, planId: plan.id });
  }

  async listAgencyApplications(query: PaginationDto) {
    const qb = this.agencyApplicationsRepo
      .createQueryBuilder('application')
      .leftJoinAndSelect('application.applicant', 'applicant')
      .leftJoinAndSelect('application.reviewedBy', 'reviewedBy')
      .orderBy('application.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);
    const status = String(query.status || '').trim().toLowerCase();
    if (status && Object.values(AgencyApplicationStatus).includes(status as AgencyApplicationStatus)) {
      qb.andWhere('application.status = :status', { status });
    }
    if (query.search?.trim()) {
      const search = `%${query.search.trim()}%`;
      qb.andWhere(
        '(application.proposedName ILIKE :search OR application.contactEmail ILIKE :search OR applicant.displayName ILIKE :search OR applicant.username ILIKE :search)',
        { search },
      );
    }
    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query.page || 1, query.limit || 20);
  }

  async getAgencyApplication(id: string) {
    const application = await this.agencyApplicationsRepo.findOne({
      where: { id },
      relations: ['applicant', 'reviewedBy'],
    });
    if (!application) throw new NotFoundException('Agency application not found');
    return application;
  }

  async reviewAgencyApplication(
    id: string,
    adminId: string,
    action: 'approve' | 'reject' | 'request_changes',
    reviewNote?: string,
  ) {
    const note = String(reviewNote || '').trim();
    if (action !== 'approve' && !note) {
      throw new BadRequestException('A review note is required');
    }
    const result = await this.dataSource.transaction(async (manager) => {
      const application = await manager.findOne(AgencyApplication, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!application) throw new NotFoundException('Agency application not found');
      if (application.status === AgencyApplicationStatus.APPROVED) {
        if (action !== 'approve') {
          throw new ConflictException('Approved applications cannot be changed');
        }
        const agency = application.agencyId
          ? await manager.findOne(Agency, { where: { id: application.agencyId } })
          : null;
        return { application, agency, room: agency ? await manager.findOne(Room, {
          where: { agencyId: agency.id, hostId: application.applicantId },
        }) : null, shouldRefund: false };
      }
      if (application.status !== AgencyApplicationStatus.PENDING) {
        throw new ConflictException('Only pending applications can be reviewed');
      }

      application.reviewNote = note || null;
      // Dashboard staff IDs belong to admin_users, while agency_applications.reviewedById
      // references users(id). Only persist the reviewer when that ID exists in users;
      // otherwise PostgreSQL rejects the approval with an agency_applications FK error.
      const reviewerUser = await manager.findOne(User, {
        where: { id: adminId },
        select: ['id'],
      });
      application.reviewedById = reviewerUser?.id ?? null;
      application.reviewedAt = new Date();
      if (action === 'reject' || action === 'request_changes') {
        application.status =
          action === 'reject'
            ? AgencyApplicationStatus.REJECTED
            : AgencyApplicationStatus.CHANGES_REQUESTED;
        return {
          application: await manager.save(application),
          agency: null,
          room: null,
          shouldRefund: action === 'reject',
        };
      }

      const existingAgency = await manager
        .createQueryBuilder(Agency, 'agency')
        .where(
          'agency."ownerId" = :applicantId OR LOWER(agency.name) = LOWER(:name)',
          {
            applicantId: application.applicantId,
            name: application.proposedName,
          },
        )
        .getOne();
      const existingMembership = await manager.findOne(AgencyMember, {
        where: {
          userId: application.applicantId,
          isActive: true,
          status: AgencyMemberStatus.ACTIVE,
        },
      });
      if (existingAgency || existingMembership) {
        throw new ConflictException('Applicant already owns or belongs to an agency, or name is taken');
      }

      let activationCode = generateActivationCode();
      for (let attempt = 0; attempt < 12; attempt++) {
        const clash = await manager.findOne(Agency, {
          where: { activationCode },
          select: ['id'],
        });
        if (!clash) break;
        activationCode = generateActivationCode();
      }
      const { ECONOMY } = require('../../common/economy-config') as typeof import('../../common/economy-config');
      const agency = await manager.save(
        manager.create(Agency, {
          name: application.proposedName,
          description: application.description,
          ownerId: application.applicantId,
          status: AgencyStatus.ACTIVE,
          memberCount: 1,
          totalDiamonds: 0,
          commissionPercent: ECONOMY.defaultGiftSplit.agencyOwnerPercent,
          activationCode,
          notificationStyle: 'welcome',
        }),
      );
      await manager.save(
        manager.create(AgencyMember, {
          agencyId: agency.id,
          userId: application.applicantId,
          role: AgencyRole.OWNER,
          status: AgencyMemberStatus.ACTIVE,
          isActive: true,
        }),
      );
      const room = await manager.save(
        manager.create(Room, {
          title: agency.name,
          description: `${agency.name} — persistent agency voice room`,
          type: RoomType.VOICE,
          status: RoomStatus.CLOSED,
          hostId: agency.ownerId,
          activeHostId: null,
          seatCount: 11,
          viewerCount: 0,
          isPublic: true,
          roomKind: RoomKind.AGENCY,
          isPersistent: true,
          agencyId: agency.id,
          accessMode: RoomAccessMode.FREE,
          entryFeeCoins: 0,
          hasPassword: false,
          passwordHash: null,
          zegoRoomId: `agency_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
        }),
      );
      const seats: RoomSeat[] = [];
      for (let index = 0; index < 11; index++) {
        seats.push(
          manager.create(RoomSeat, {
            roomId: room.id,
            seatIndex: index,
            isHostSeat: index === 0,
            status: SeatStatus.EMPTY,
            userId: null,
          }),
        );
      }
      await manager.save(seats);
      application.status = AgencyApplicationStatus.APPROVED;
      application.agencyId = agency.id;
      await manager.save(application);
      return { application, agency, room, shouldRefund: false };
    });

    if ((result as { shouldRefund?: boolean }).shouldRefund) {
      await this.agenciesService.refundApplicationFee(id).catch(() => undefined);
    }

    if (action === 'approve' && result.agency?.activationCode) {
      try {
        await this.notificationsService.create({
          userId: result.agency.ownerId,
          type: NotificationType.AGENCY,
          title: 'تم تفعيل وكالتك',
          body: `وكالتك «${result.agency.name}» نشطة. كود التفعيل: ${result.agency.activationCode} — شاركه مع مضيفاتك فقط.`,
          data: {
            agencyId: result.agency.id,
            activationCode: result.agency.activationCode,
            officialNews: true,
          },
          sendPush: true,
        });
      } catch {
        // ignore
      }
    } else if (action === 'reject') {
      try {
        const app = result.application;
        await this.notificationsService.create({
          userId: app.applicantId,
          type: NotificationType.AGENCY,
          title: 'تم رفض طلب الوكالة',
          body: app.reviewNote
            ? `لم تتم الموافقة على طلب وكالتك. السبب: ${app.reviewNote}`
            : 'لم تتم الموافقة على طلب وكالتك.',
          data: { applicationId: app.id, officialNews: true, action: 'reject' },
          sendPush: true,
        });
      } catch {
        // ignore
      }
    } else if (action === 'request_changes') {
      try {
        const app = result.application;
        await this.notificationsService.create({
          userId: app.applicantId,
          type: NotificationType.AGENCY,
          title: 'مطلوب تعديلات على طلب الوكالة',
          body: app.reviewNote
            ? `يرجى تعديل طلب الوكالة: ${app.reviewNote}`
            : 'يرجى تعديل طلب الوكالة وإعادة الإرسال.',
          data: {
            applicationId: app.id,
            officialNews: true,
            action: 'request_changes',
          },
          sendPush: true,
        });
      } catch {
        // ignore
      }
    }
    return result;
  }

  /** Issue or rotate the private activation code for an agency. */
  async regenerateAgencyActivationCode(id: string) {
    const agency = await this.agencyRepo.findOne({ where: { id } });
    if (!agency) throw new NotFoundException('الوكالة غير موجودة');
    let activationCode = generateActivationCode();
    for (let attempt = 0; attempt < 12; attempt++) {
      const clash = await this.agencyRepo.findOne({
        where: { activationCode },
        select: ['id'],
      });
      if (!clash || clash.id === id) break;
      activationCode = generateActivationCode();
    }
    agency.activationCode = activationCode;
    await this.agencyRepo.save(agency);
    try {
      await this.notificationsService.create({
        userId: agency.ownerId,
        type: NotificationType.AGENCY,
        title: 'كود تفعيل الوكالة',
        body: `كود تفعيل وكالتك «${agency.name}»: ${activationCode} — شاركه مع مضيفاتك فقط.`,
        data: { agencyId: agency.id, activationCode },
        sendPush: true,
      });
    } catch {
      // ignore push failures
    }
    return {
      id: agency.id,
      name: agency.name,
      activationCode: agency.activationCode,
      notificationStyle: agency.notificationStyle,
    };
  }

  async listAgencies(query: PaginationDto) {
    const qb = this.agencyRepo
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.owner', 'owner')
      .orderBy('a.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit || 20);

    if (query.search?.trim()) {
      const raw = query.search.trim();
      const s = `%${raw}%`;
      // Explicit text casts avoid Postgres "could not determine data type of parameter".
      qb.andWhere(
        '(a.name ILIKE :s OR CAST(a.id AS text) ILIKE :s OR owner.displayName ILIKE :s OR owner.username ILIKE :s OR CAST(owner.publicId AS text) ILIKE :s)',
        { s },
      );
    }
    const status = (query.status || '').toLowerCase();
    if (status === 'pending') {
      qb.andWhere('a.status = :st', { st: AgencyStatus.PENDING });
    } else if (status === 'active') {
      qb.andWhere('a.status = :st', { st: AgencyStatus.ACTIVE });
    } else if (status === 'suspended') {
      qb.andWhere('a.status = :st', { st: AgencyStatus.SUSPENDED });
    }

    const [items, total] = await qb.getManyAndCount();
    const mapped = items.map((a) => ({
      ...a,
      ownerName: a.owner?.displayName || a.owner?.username || a.ownerId,
      hostsCount: Number(a.memberCount || 0),
      membersCount: Number(a.memberCount || 0),
      commission: Number(a.commissionPercent || 0),
      commissionRate: Number(a.commissionPercent || 0),
      activationCode: a.activationCode || null,
      notificationStyle: a.notificationStyle || 'welcome',
    }));
    return paginate(mapped, total, query.page || 1, query.limit || 20);
  }

  async createAgency(dto: {
    name: string;
    description?: string;
    ownerId: string;
    commissionPercent?: number;
    logoUrl?: string;
    status?: AgencyStatus;
  }) {
    throw new BadRequestException(
      'Direct agency creation is disabled; approve a professional application',
    );
  }

  async updateAgency(
    id: string,
    dto: Partial<{
      name: string;
      description: string;
      commissionPercent: number;
      commission: number;
      logoUrl: string;
      ownerId: string;
      status: AgencyStatus;
      publicId: string | null;
      isVerified: boolean;
      exclusiveFrameCode: string | null;
      exclusiveRoomCardCode: string | null;
      exclusiveFrameUrl: string | null;
    }>,
  ) {
    const agency = await this.agencyRepo.findOne({ where: { id } });
    if (!agency) throw new NotFoundException('الوكالة غير موجودة');
    if (dto.name != null) agency.name = String(dto.name).trim();
    if (dto.description !== undefined) agency.description = dto.description || null;
    if (dto.logoUrl !== undefined) agency.logoUrl = dto.logoUrl || null;
    if (dto.ownerId && dto.ownerId !== agency.ownerId) {
      throw new BadRequestException(
        'Direct owner transfer is disabled because memberships and permanent rooms must be migrated transactionally',
      );
    }
    const commission = dto.commissionPercent ?? dto.commission;
    if (commission != null) agency.commissionPercent = Number(commission);
    if (dto.status) agency.status = dto.status;

    // Admin-only short public ID.
    if (dto.publicId !== undefined) {
      if (dto.publicId === null || String(dto.publicId).trim() === '') {
        agency.publicId = null;
      } else {
        if (!isValidAgencyPublicId(String(dto.publicId))) {
          throw new BadRequestException(
            'معرف الوكالة: حروف وأرقام إنجليزية فقط، 3–12 خانة',
          );
        }
        const next = normalizeAgencyPublicId(String(dto.publicId));
        if (next !== agency.publicId) {
          const clash = await this.agencyRepo.findOne({
            where: { publicId: next },
            select: ['id'],
          });
          if (clash && clash.id !== agency.id) {
            throw new ConflictException(`معرف الوكالة ${next} مستخدم مسبقاً`);
          }
          agency.publicId = next;
        }
      }
    }

    // Verification badge — admin only.
    if (dto.isVerified !== undefined) {
      const next = !!dto.isVerified;
      agency.isVerified = next;
      agency.verifiedAt = next ? agency.verifiedAt || new Date() : null;
      if (next && !agency.publicId) {
        agency.publicId = await this.agenciesService.allocateAgencyPublicId();
      }
    }

    if (dto.exclusiveFrameCode !== undefined) {
      agency.exclusiveFrameCode = dto.exclusiveFrameCode
        ? String(dto.exclusiveFrameCode).trim()
        : null;
    }
    if (dto.exclusiveRoomCardCode !== undefined) {
      agency.exclusiveRoomCardCode = dto.exclusiveRoomCardCode
        ? String(dto.exclusiveRoomCardCode).trim()
        : null;
    }
    if (dto.exclusiveFrameUrl !== undefined) {
      agency.exclusiveFrameUrl = dto.exclusiveFrameUrl
        ? String(dto.exclusiveFrameUrl).trim()
        : null;
    }
    if (dto.exclusiveFrameCode !== undefined && agency.exclusiveFrameCode) {
      const preview = await this.cosmeticsService.resolvePreviewUrl(
        agency.exclusiveFrameCode,
      );
      if (preview) agency.exclusiveFrameUrl = preview;
    }

    return this.agencyRepo.save(agency);
  }

  /**
   * Grant agency-exclusive cosmetics to owner (+ managers/hosts optionally).
   * Mall purchase is blocked for these items.
   */
  async grantAgencyExclusives(
    id: string,
    body?: {
      frameCode?: string;
      roomCardCode?: string;
      days?: number;
      includeManagers?: boolean;
      includeHosts?: boolean;
      equip?: boolean;
    },
  ) {
    const agency = await this.agencyRepo.findOne({ where: { id } });
    if (!agency) throw new NotFoundException('الوكالة غير موجودة');
    if (agency.status !== AgencyStatus.ACTIVE) {
      throw new BadRequestException('الوكالة يجب أن تكون نشطة لمنح الحوافز الحصرية');
    }

    const frameCode =
      (body?.frameCode && String(body.frameCode).trim()) ||
      agency.exclusiveFrameCode ||
      '';
    const roomCardCode =
      (body?.roomCardCode && String(body.roomCardCode).trim()) ||
      agency.exclusiveRoomCardCode ||
      '';
    if (!frameCode && !roomCardCode) {
      throw new BadRequestException(
        'حدّدي رمز إطار حصري (frame) و/أو بطاقة روم (room card)',
      );
    }

    if (frameCode) agency.exclusiveFrameCode = frameCode;
    if (roomCardCode) agency.exclusiveRoomCardCode = roomCardCode;
    if (frameCode) {
      const preview = await this.cosmeticsService.resolvePreviewUrl(frameCode);
      if (preview) agency.exclusiveFrameUrl = preview;
    }
    await this.agencyRepo.save(agency);

    const roles: AgencyRole[] = [AgencyRole.OWNER];
    if (body?.includeManagers !== false) roles.push(AgencyRole.MANAGER);
    if (body?.includeHosts) roles.push(AgencyRole.HOST);

    const members = await this.agencyMembersRepo.find({
      where: {
        agencyId: id,
        isActive: true,
        status: AgencyMemberStatus.ACTIVE,
        role: In(roles),
      },
    });
    // Always include owner even if membership row is odd.
    const userIds = new Set<string>([agency.ownerId, ...members.map((m) => m.userId)]);
    const days = Math.max(7, Math.min(365, Math.floor(Number(body?.days) || 90)));
    const granted: Array<{ userId: string; code: string; ok: boolean; error?: string }> = [];

    for (const userId of userIds) {
      for (const code of [frameCode, roomCardCode].filter(Boolean)) {
        try {
          await this.cosmeticsService.grantTemporary(userId, code, days);
          if (body?.equip !== false) {
            // grantTemporary already tries equip — best effort
          }
          granted.push({ userId, code, ok: true });
        } catch (e) {
          granted.push({
            userId,
            code,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }

    try {
      await this.notificationsService.create({
        userId: agency.ownerId,
        type: NotificationType.AGENCY,
        title: 'حوافز حصرية للوكالة',
        body: `تم منح وكالتك «${agency.name}» إطارات/بطاقات حصرية من إدارة التطبيق.`,
        data: {
          agencyId: agency.id,
          publicId: agency.publicId,
          exclusiveFrameCode: agency.exclusiveFrameCode,
          exclusiveRoomCardCode: agency.exclusiveRoomCardCode,
        },
        sendPush: true,
      });
    } catch {
      /* ignore */
    }

    return {
      agencyId: agency.id,
      publicId: agency.publicId,
      exclusiveFrameCode: agency.exclusiveFrameCode,
      exclusiveRoomCardCode: agency.exclusiveRoomCardCode,
      days,
      granted,
      okCount: granted.filter((g) => g.ok).length,
    };
  }

  async approveAgency(id: string) {
    const current = await this.agencyRepo.findOne({ where: { id } });
    if (!current) throw new NotFoundException('الوكالة غير موجودة');
    // Auto-assign shareable publicId if missing when activating.
    if (!current.publicId) {
      current.publicId = await this.agenciesService.allocateAgencyPublicId();
      await this.agencyRepo.save(current);
    }
    const agency = await this.updateAgency(id, { status: AgencyStatus.ACTIVE });
    const rooms = await this.roomsRepo.find({ where: { agencyId: id } });
    for (const room of rooms) {
      room.status = RoomStatus.OPEN;
      room.activeHostId = null;
      room.viewerCount = 0;
      room.isPublic = true;
      await this.roomsRepo.save(room);
      await this.roomSeatsRepo.update(
        { roomId: room.id },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      this.realtimeGateway.emitToRoom(room.id, 'room:event', {
        roomId: room.id,
        event: 'room:reactivated',
        payload: { roomId: room.id, agencyId: id },
        at: new Date().toISOString(),
      });
    }
    try {
      await this.notificationsService.create({
        userId: agency.ownerId,
        type: NotificationType.AGENCY,
        title: 'تم إعادة تفعيل الوكالة',
        body: `وكالتك «${agency.name}» أصبحت نشطة مجدداً.`,
        data: { agencyId: agency.id, officialNews: true, action: 'approve' },
        sendPush: true,
      });
    } catch {
      // ignore
    }
    return agency;
  }

  async suspendAgency(id: string, _reason?: string) {
    // Suspend + revoke verified badge until policy check again.
    const agency = await this.updateAgency(id, {
      status: AgencyStatus.SUSPENDED,
      isVerified: false,
    });
    const rooms = await this.roomsRepo.find({ where: { agencyId: id } });
    for (const room of rooms) {
      await this.roomSeatsRepo.update(
        { roomId: room.id },
        {
          userId: null,
          status: SeatStatus.EMPTY,
          isMuted: false,
          isModeratorMuted: false,
        },
      );
      await this.txRepo.manager.delete(RoomAccess, { roomId: room.id });
      room.status = RoomStatus.CLOSED;
      room.activeHostId = null;
      room.viewerCount = 0;
      await this.roomsRepo.save(room);
      await this.realtimeGateway.ejectRoom(room.id, _reason || 'agency_suspended');
    }
    try {
      const reason = String(_reason || '').trim();
      await this.notificationsService.create({
        userId: agency.ownerId,
        type: NotificationType.AGENCY,
        title: 'تم تعليق الوكالة',
        body: reason
          ? `تم تعليق وكالتك «${agency.name}». السبب: ${reason}`
          : `تم تعليق وكالتك «${agency.name}». تواصل مع الدعم للمزيد.`,
        data: {
          agencyId: agency.id,
          officialNews: true,
          action: 'suspend',
          reason: reason || null,
        },
        sendPush: true,
      });
    } catch {
      // ignore
    }
    return agency;
  }

  async getAgency(id: string) {
    const agency = await this.agencyRepo.findOne({
      where: { id },
      relations: ['owner'],
    });
    if (!agency) throw new NotFoundException('الوكالة غير موجودة');
    const members = await this.agencyMembersRepo.find({
      where: { agencyId: id },
      relations: ['user'],
      order: { joinedAt: 'ASC' },
    });
    return {
      ...agency,
      ownerName: agency.owner?.displayName || agency.owner?.username || agency.ownerId,
      hostsCount: Number(agency.memberCount || 0),
      membersCount: Number(agency.memberCount || 0),
      commission: Number(agency.commissionPercent || 0),
      members: members.map((m) => ({
        id: m.id,
        userId: m.userId,
        role: m.role,
        status: m.status,
        isActive: m.isActive,
        publicId: m.user?.publicId || null,
        displayName: m.user?.displayName || m.user?.username || m.userId,
        username: m.user?.username || null,
        avatarUrl: m.user?.avatarUrl || null,
      })),
    };
  }

  async removeAgencyMember(agencyId: string, userId: string) {
    const agency = await this.agencyRepo.findOne({ where: { id: agencyId } });
    if (!agency) throw new NotFoundException('الوكالة غير موجودة');
    if (agency.ownerId === userId) {
      throw new BadRequestException('لا يمكن طرد مالك الوكالة');
    }
    const member = await this.agencyMembersRepo.findOne({
      where: { agencyId, userId },
    });
    if (!member) throw new NotFoundException('العضو غير موجود');
    if (member.role === AgencyRole.OWNER) {
      throw new BadRequestException('لا يمكن طرد المالك');
    }
    const wasActive =
      member.status === AgencyMemberStatus.ACTIVE && member.isActive;
    await this.agencyMembersRepo.delete(member.id);
    if (wasActive && Number(agency.memberCount || 0) > 0) {
      await this.agencyRepo.decrement({ id: agencyId }, 'memberCount', 1);
    }
    return { ok: true, agencyId, userId };
  }

  async listNotifications(query: PaginationDto) {
    const [items, total] = await this.notificationRepo.findAndCount({
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    return paginate(items, total, query.page || 1, query.limit || 20);
  }

  async notificationsFcmStatus() {
    return this.notificationsService.fcmDeliveryStatus();
  }

  async sendNotificationsFcmTest(adminUserId: string) {
    return this.notificationsService.sendFcmTest(adminUserId);
  }

  async sendNotification(body: {
    title: string;
    body: string;
    userId?: string;
    audience?: 'all' | 'hosts' | 'vip' | 'user';
    channel?: 'push' | 'in_app' | 'both';
    type?: NotificationType;
    message?: string;
    html?: string;
    bodyHtml?: string;
    imageUrl?: string;
    link?: string;
    url?: string;
  }) {
    return this.notificationsService.adminSend({
      title: body.title,
      body: body.body || body.message || '',
      userId: body.userId,
      audience: body.audience || (body.userId ? 'user' : 'all'),
      channel: body.channel || 'both',
      type: body.type || NotificationType.SYSTEM,
      html: body.html || body.bodyHtml,
      bodyHtml: body.bodyHtml || body.html,
      imageUrl: body.imageUrl,
      link: body.link || body.url,
      url: body.url || body.link,
    });
  }

  async patchSettings(body: Record<string, string>) {
    const results: AppSetting[] = [];
    for (const [key, value] of Object.entries(body || {})) {
      results.push(await this.setSetting(key, String(value)));
    }
    return results;
  }

  async listLogs(query: PaginationDto) {
    const [items, total] = await this.abuseRepo.findAndCount({
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    return paginate(items, total, query.page || 1, query.limit || 20);
  }

  /** Live host / process metrics for admin dashboard cards. */
  async systemHealth() {
    const os = await import('os');
    const fs = await import('fs/promises');
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const memPct = totalMem > 0 ? (usedMem / totalMem) * 100 : 0;

    const cpus = os.cpus() || [];
    const cores = cpus.length || 1;
    let cpuPct = 0;
    try {
      const start = process.cpuUsage();
      const t0 = process.hrtime.bigint();
      await new Promise((r) => setTimeout(r, 140));
      const diff = process.cpuUsage(start);
      const elapsedUs = Number(process.hrtime.bigint() - t0) / 1000;
      if (elapsedUs > 0) {
        const usedUs = diff.user + diff.system;
        // process share of one core → normalize by cores for “machine feel”
        cpuPct = Math.min(100, (usedUs / elapsedUs) * 100);
        // scale: process-only can look tiny — blend with 1-min load when available
        const load1 = os.loadavg()?.[0];
        if (Number.isFinite(load1) && load1 > 0) {
          const loadPct = Math.min(100, (load1 / cores) * 100);
          cpuPct = Math.max(cpuPct, loadPct * 0.85);
        }
      }
    } catch {
      const load1 = os.loadavg()?.[0] ?? 0;
      cpuPct = Math.min(100, (load1 / cores) * 100);
    }

    let disk: {
      totalBytes: number;
      freeBytes: number;
      usedBytes: number;
      usedPercent: number;
      path: string;
    } | null = null;
    const diskPath = process.cwd();
    try {
      const statfs = (fs as any).statfs;
      if (typeof statfs === 'function') {
        const s = await statfs(diskPath);
        const bsize = Number(s.bsize || s.blocksize || 4096);
        const totalBytes = bsize * Number(s.blocks || 0);
        const freeBytes = bsize * Number(s.bavail ?? s.bfree ?? 0);
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        if (totalBytes > 0) {
          disk = {
            totalBytes,
            freeBytes,
            usedBytes,
            usedPercent: (usedBytes / totalBytes) * 100,
            path: diskPath,
          };
        }
      }
    } catch {
      disk = null;
    }

    const heap = process.memoryUsage();
    const [logsTotal, logsCritical, logsUnresolved] = await Promise.all([
      this.abuseRepo.count(),
      this.abuseRepo.count({ where: { severity: AbuseSeverity.CRITICAL } }),
      this.abuseRepo.count({ where: { resolved: false } }),
    ]);

    const host = os.hostname();
    const platform = `${os.type()} ${os.release()}`;
    const uptimeSec = Math.floor(os.uptime());
    const processUptimeSec = Math.floor(process.uptime());

    return {
      status: memPct >= 92 || cpuPct >= 95 ? 'critical' : memPct >= 80 || cpuPct >= 85 ? 'warn' : 'ok',
      host,
      platform,
      node: process.version,
      arch: os.arch(),
      cores,
      uptimeSec,
      processUptimeSec,
      cpu: {
        percent: Math.round(cpuPct * 10) / 10,
        model: cpus[0]?.model?.trim() || 'CPU',
        cores,
        loadAvg: os.loadavg(),
      },
      memory: {
        totalBytes: totalMem,
        freeBytes: freeMem,
        usedBytes: usedMem,
        usedPercent: Math.round(memPct * 10) / 10,
      },
      process: {
        rssBytes: heap.rss,
        heapUsedBytes: heap.heapUsed,
        heapTotalBytes: heap.heapTotal,
        externalBytes: heap.external,
      },
      disk,
      logs: {
        total: logsTotal,
        critical: logsCritical,
        unresolved: logsUnresolved,
      },
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Purge abuse/system log rows.
   * - olderThanDays > 0 → delete older than N days
   * - olderThanDays omitted/0 → delete matching set (or all when no other filters)
   */
  async cleanupLogs(opts: {
    olderThanDays?: number;
    unresolvedOnly?: boolean;
    resolvedOnly?: boolean;
    serverJunk?: boolean;
  } = {}) {
    const days = Math.max(0, Math.floor(Number(opts.olderThanDays ?? 0)));
    const where: Record<string, unknown> = {};

    if (days > 0) {
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      where.createdAt = LessThan(cutoff);
    }
    if (opts.resolvedOnly) {
      where.resolved = true;
    } else if (opts.unresolvedOnly) {
      where.resolved = false;
    }

    // Guard: wiping everything requires explicit empty filter + olderThanDays 0
    // (allowed — admin confirmed from UI)
    let deleted = 0;
    if (Object.keys(where).length === 0) {
      const result = await this.abuseRepo
        .createQueryBuilder()
        .delete()
        .from(AbuseLog)
        .execute();
      deleted = Number(result.affected || 0);
    } else {
      const result = await this.abuseRepo.delete(where as any);
      deleted = Number(result.affected || 0);
    }
    const remaining = await this.abuseRepo.count();

    let server: { actions: string[]; freedBytes: number; stoppedPm2: string[] } | null = null;
    if (opts.serverJunk) {
      const { cleanupServerJunk } = await import('./server-junk-cleanup');
      server = await cleanupServerJunk();
    }

    return {
      deleted,
      remaining,
      olderThanDays: days || null,
      server,
    };
  }
}
