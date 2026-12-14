import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  Notification,
  NotificationType,
} from '../../database/entities/notification.entity';

/** Types that appear in the pinned «أخبار رسمية» chat (read-only). */
export const OFFICIAL_NEWS_TYPES: NotificationType[] = [
  NotificationType.SYSTEM,
  NotificationType.AGENCY,
  NotificationType.WALLET,
  NotificationType.VIP,
];
import { Device } from '../../database/entities/device.entity';
import { User } from '../../database/entities/user.entity';
import { UserVip } from '../../database/entities/user-vip.entity';
import { Room } from '../../database/entities/room.entity';
import { AgencyMember } from '../../database/entities/agency-member.entity';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import { IsString, IsOptional, IsEnum, IsObject, IsUUID, IsBoolean } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FirebaseAdminService } from './firebase-admin.service';
import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { RealtimeGateway } from '../realtime/realtime.gateway';


/** Direct-message alerts belong to the conversation unread badge, never notification inboxes. */
function isDirectMessageNotification(notification: Notification): boolean {
  const data = (notification.data || {}) as Record<string, unknown>;
  return notification.type === NotificationType.CHAT && data.type === 'chat' && typeof data.conversationId === 'string';
}

/** Room/game/gift win celebrations are room/app-only, never external FCM alerts. */
function isRoomRewardWinPayload(data?: Record<string, unknown>, title?: string, body?: string): boolean {
  // Cash-out notifications contain amountFiat/netPayoutFiat metadata. The
  // broad legacy "payout" matcher below is intended for game wins only; never
  // suppress an explicitly tagged agent-withdrawal lifecycle event.
  const eventMarkers = [data?.action, data?.notificationKind, data?.eventType, data?.deepLink]
    .map((value) => String(value || '').toLowerCase());
  if (eventMarkers.some((value) => value.includes('agent_withdraw'))) return false;

  const values: string[] = [];
  const keys: string[] = [];
  let hasLuckyPayout = false;
  const collect = (value: unknown, depth = 0) => {
    if (depth > 6 || value == null) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      values.push(String(value).toLowerCase());
      // Some legacy producers serialize nested event data as JSON strings.
      if (typeof value === 'string' && depth < 6) {
        const raw = value.trim();
        if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
          try { collect(JSON.parse(raw), depth + 1); } catch { /* keep the original string only */ }
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(item => collect(item, depth + 1));
      return;
    }
    if (typeof value === 'object') {
      Object.entries(value as Record<string, unknown>).forEach(([key, item]) => {
        const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
        keys.push(key.toLowerCase());
        // A positive multiplier/return is authoritative evidence of a lucky-gift win.
        // Non-winning sends carry null/zero values, so ordinary lucky gifts stay unaffected.
        if ((normalizedKey === 'luckymultiplier' || normalizedKey === 'luckycoinswon' ||
             normalizedKey === 'luckyreturn' || normalizedKey === 'luckypayout') &&
            Number(item) > 0) {
          hasLuckyPayout = true;
        }
        if ((normalizedKey === 'luckywin' || normalizedKey === 'isluckywin') && item === true) {
          hasLuckyPayout = true;
        }
        collect(item, depth + 1);
      });
    }
  };
  collect(data);
  const markers = [...keys, ...values].join(' ');
  const copy = `${String(title || '')} ${String(body || '')}`.toLowerCase();
  const winPattern = /(win|won|winner|winning|game_win|slot_win|lucky_win|reward|payout|coinswon|wincoins|profit|hit|فوز|فاز|فازت|فازوا|ربح|ربحت|ربحوا|مردود|مكسب)/i;
  const winSignal = winPattern.test(markers) || winPattern.test(copy);
  const gameKeys = /(gameid|game_id|game|slot|lucky|wheel|wincoins|win_coins|payout|profit|rewardamount|reward_amount|winner|roomid|room_id)/i;
  const roomGameGiftContext = /(room|roomid|game|gameid|slot|gift|giftid|gifttype|lucky|luckygift|wheel|room:|غرفة|روم|هدية|محظوظ|الحظ|لعبة|كوين|عملة)/i.test(markers + ' ' + copy);
  const explicitGameEvent = gameKeys.test(keys.join(' ')) ||
    /(game_win|slot_win|lucky_win|game_result|slot_result|winner|payout|wincoins)/i.test(markers);
  // A short "فلان ربح" / "X won" alert is itself a win announcement even
  // when an older producer omitted room/game metadata. Keep it in-app only.
  const explicitWinAnnouncement =
    /(ربح|ربحت|ربحوا|فاز|فازت|فازوا|مردود|مكسب)/i.test(copy) ||
    /\b(won|winner|winning|payout|profit)\b/i.test(copy);
  const luckyWinWords = /(حظ\s*سعيد|صندوق\s*الحظ|هدية\s*المحظوظ|lucky[_\s-]*(gift|win|box)|luckygift)/i.test(markers + ' ' + copy);
  const rewardWords = /(مبروك|حصل\s+على|ربح|ربحت|فاز|فازت|فوز|مردود|مكسب|won|winner|reward|payout|profit)/i.test(copy + ' ' + markers);
  const multiplierText = /[×x]\s*[1-9]\d*(?:\.\d+)?/i.test(copy + ' ' + markers);
  return hasLuckyPayout ||
    (luckyWinWords && (rewardWords || multiplierText || explicitGameEvent)) ||
    (winSignal && (roomGameGiftContext || explicitGameEvent || explicitWinAnnouncement));
}

/** Lucky-win notifications are room-only and must never be persisted or pushed. */
function isLuckyWinNotification(data?: Record<string, unknown>, title?: string, body?: string): boolean {
  const serialized = JSON.stringify(data || {}).toLowerCase();
  const copy = `${String(title || '')} ${String(body || '')}`.toLowerCase();
  const luckyPayout = /["']?(luckyMultiplier|luckyCoinsWon|luckyReturn|luckyPayout)["']?\s*:\s*["']?(?:[1-9]\d*(?:\.\d+)?|true)/i.test(serialized);
  // Suppress every lucky-game / "حظ سعيد" alert even when legacy producers omit
  // payout, multiplier, winner, friend or follower metadata. This runs before
  // persistence, realtime inbox emission and external FCM fan-out.
  const luckyEvent = /(lucky[_\s-]*(gift|win|box)|lucky_hit_(normal|high|return|high_room)|luckygift|luckyMultiplier|luckyCoinsWon|is[_-]?lucky[_-]?win|حظ\s*سعيد|صندوق\s*الحظ|هدية\s*المحظوظ)/i.test(serialized + ' ' + copy);
  return luckyPayout || luckyEvent;
}

export class CreateNotificationDto {
  @ApiProperty()
  @IsUUID()
  userId: string;

  @ApiProperty({ enum: NotificationType })
  @IsEnum(NotificationType)
  type: NotificationType;

  @ApiProperty()
  @IsString()
  title: string;

  @ApiProperty()
  @IsString()
  body: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  sendPush?: boolean;
}

export class AdminPushDto {
  @ApiProperty()
  @IsString()
  title: string;

  @ApiProperty({ description: 'Plain text for preview / FCM (HTML is stripped if only rich content)' })
  @IsString()
  body: string;

  @ApiPropertyOptional({ description: 'Rich HTML for Official News bubble (optional)' })
  @IsOptional()
  @IsString()
  html?: string;

  @ApiPropertyOptional({ description: 'Alias of html' })
  @IsOptional()
  @IsString()
  bodyHtml?: string;

  @ApiPropertyOptional({ description: 'Promo / banner image URL' })
  @IsOptional()
  @IsString()
  imageUrl?: string;

  @ApiPropertyOptional({ description: 'CTA deep-link or https URL' })
  @IsOptional()
  @IsString()
  link?: string;

  @ApiPropertyOptional({ description: 'Alias of link' })
  @IsOptional()
  @IsString()
  url?: string;

  @ApiPropertyOptional({ enum: ['all', 'hosts', 'agency_leaders', 'staff', 'vip', 'user'] })
  @IsOptional()
  @IsString()
  audience?: 'all' | 'hosts' | 'agency_leaders' | 'staff' | 'vip' | 'user';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  userId?: string;

  @ApiPropertyOptional({ enum: ['push', 'in_app', 'both'] })
  @IsOptional()
  @IsString()
  channel?: 'push' | 'in_app' | 'both';

  @ApiPropertyOptional({ enum: NotificationType })
  @IsOptional()
  @IsEnum(NotificationType)
  type?: NotificationType;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notifRepo: Repository<Notification>,
    @InjectRepository(Device)
    private readonly devicesRepo: Repository<Device>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(UserVip)
    private readonly vipRepo: Repository<UserVip>,
    @InjectRepository(Room)
    private readonly roomsRepo: Repository<Room>,
    @InjectRepository(AgencyMember)
    private readonly agencyMembersRepo: Repository<AgencyMember>,
    private readonly firebase: FirebaseAdminService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async create(dto: CreateNotificationDto) {
    // Lucky/game win results are delivered only through the in-room celebration UI.
    // Do not create inbox rows, realtime notification events, or external FCM alerts
    // for the winner, friends, followers, or any other account.
    if (isLuckyWinNotification(dto.data, dto.title, dto.body)) return null;

    const notif = await this.notifRepo.save(
      this.notifRepo.create({
        userId: dto.userId,
        type: dto.type,
        title: dto.title,
        body: dto.body,
        data: dto.data || null,
      }),
    );
    // Persist first. Realtime and push delivery are best-effort and must never
    // turn a successfully stored in-app notification into a reported failure.
    try {
      this.realtime.emitToUser(dto.userId, 'notification:new', notif);
    } catch (err) {
      this.logger.warn(`Realtime notification emit failed: ${(err as Error).message}`);
    }
    if (dto.sendPush !== false && dto.type !== NotificationType.GIFT && dto.type !== NotificationType.ROOM && !isRoomRewardWinPayload(dto.data, dto.title, dto.body)) {
      try {
        const sent = await this.sendFcm(dto.userId, dto.title, dto.body, {
          ...(dto.data || {}),
          type: dto.type,
          notificationId: notif.id,
          title: dto.title,
          body: dto.body,
        });
        if (sent) {
          notif.fcmSent = true;
          await this.notifRepo.save(notif);
        } else {
          // Keep the inbox record, but make an unconfirmed external delivery
          // explicit in server logs instead of silently treating persistence
          // as proof that the agent's device received a push.
          this.logger.error(
            `FCM delivery not confirmed user=${dto.userId} notification=${notif.id} type=${dto.type}`,
          );
        }
      } catch (err) {
        this.logger.warn(`Push notification delivery failed: ${(err as Error).message}`);
      }
    }
    return notif;
  }

  async notifyUser(
    userId: string,
    type: NotificationType,
    title: string,
    body: string,
    data?: Record<string, unknown>,
  ) {
    try {
      return await this.create({
        userId,
        type,
        title,
        body,
        data,
        sendPush: true,
      });
    } catch (err) {
      this.logger.warn(`notifyUser failed: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Keep notification inbox reads bounded at PostgreSQL. The data column is
   * TypeORM simple-json (serialized JSON text); these predicates mirror the
   * legacy direct-message and lucky-win inbox exclusions without loading every
   * historical row into the Node process.
   */
  private applyInboxVisibilityFilters(query: any, includeDirectMessages: boolean) {
    if (includeDirectMessages) {
      query.andWhere(`NOT (
        notification.type = :directMessageType
        AND COALESCE(notification.data, '') ~ '"type"[[:space:]]*:[[:space:]]*"chat"'
        AND COALESCE(notification.data, '') ~ '"conversationId"[[:space:]]*:[[:space:]]*"'
      )`, { directMessageType: NotificationType.CHAT });
    }
    query.andWhere(`NOT (
      (COALESCE(notification.data, '') || ' ' || COALESCE(notification.title, '') || ' ' || COALESCE(notification.body, ''))
        ~* :luckyEventPattern
      OR COALESCE(notification.data, '') ~* :luckyPayoutPattern
    )`, {
      luckyEventPattern: '(lucky[_[:space:]-]*(gift|win|box)|lucky_hit_(normal|high|return|high_room)|luckygift|luckyMultiplier|luckyCoinsWon|is[_-]?lucky[_-]?win|حظ[[:space:]]*سعيد|صندوق[[:space:]]*الحظ|هدية[[:space:]]*المحظوظ)',
      luckyPayoutPattern: '"(luckyMultiplier|luckyCoinsWon|luckyReturn|luckyPayout)"[[:space:]]*:[[:space:]]*"?([1-9][0-9]*([.][0-9]+)?|true)',
    });
    return query;
  }

  async list(userId: string, query: PaginationDto) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(200, Math.max(1, query.limit || 20));
    const builder = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification').where('notification.userId = :userId', { userId }),
      true,
    );
    const [items, total] = await builder
      .orderBy('notification.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return paginate(items, total, page, limit);
  }

  /** Super-admin messages are stored separately from dashboard Official News. */
  async listAdminMessages(userId: string, query: PaginationDto) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(200, Math.max(1, query.limit || 80));
    const builder = this.notifRepo.createQueryBuilder('notification')
      .where('notification.userId = :userId', { userId })
      .andWhere('notification.type = :chatType', { chatType: NotificationType.CHAT })
      .andWhere(`(
        COALESCE(notification.data, '') ~ '"adminMessage"[[:space:]]*:[[:space:]]*true'
        OR COALESCE(notification.data, '') ~ '"source"[[:space:]]*:[[:space:]]*"admin"'
      )`);
    const [messages, total] = await builder
      .orderBy('notification.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return paginate(messages.reverse(), total, page, limit);
  }

  async adminMessagesPreview(userId: string) {
    const base = this.notifRepo.createQueryBuilder('notification')
      .where('notification.userId = :userId', { userId })
      .andWhere('notification.type = :chatType', { chatType: NotificationType.CHAT })
      .andWhere(`(
        COALESCE(notification.data, '') ~ '"adminMessage"[[:space:]]*:[[:space:]]*true'
        OR COALESCE(notification.data, '') ~ '"source"[[:space:]]*:[[:space:]]*"admin"'
      )`);
    const [unread, latest] = await Promise.all([
      base.clone().andWhere('notification.isRead = false').getCount(),
      base.clone().orderBy('notification.createdAt', 'DESC').getOne(),
    ]);
    return {
      unread,
      lastTitle: latest?.title || null,
      lastBody: latest?.body || null,
      lastAt: latest?.createdAt || null,
    };
  }

  async markAllAdminMessagesRead(userId: string) {
    const result = await this.notifRepo.createQueryBuilder()
      .update(Notification)
      .set({ isRead: true })
      .where('"userId" = :userId', { userId })
      .andWhere('"type" = :chatType', { chatType: NotificationType.CHAT })
      .andWhere('"isRead" = false')
      .andWhere(`(
        COALESCE("data", '') ~ '"adminMessage"[[:space:]]*:[[:space:]]*true'
        OR COALESCE("data", '') ~ '"source"[[:space:]]*:[[:space:]]*"admin"'
      )`)
      .execute();
    return { success: true, updated: result.affected || 0 };
  }

  /** Official News feed (system / agency / wallet / vip) — chat-style inbox. */
  async listOfficial(userId: string, query: PaginationDto) {
    const take = Math.min(200, Math.max(1, query.limit || 80));
    const skip = Math.max(0, query.skip || 0);
    const builder = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification')
        .where('notification.userId = :userId', { userId })
        .andWhere('notification.type IN (:...types)', { types: OFFICIAL_NEWS_TYPES }),
      false,
    );
    const [items, total] = await builder
      .orderBy('notification.createdAt', 'DESC')
      .skip(skip)
      .take(take)
      .getManyAndCount();
    // Chronological for chat bubbles (oldest → newest).
    return paginate(items.reverse(), total, query.page || 1, take);
  }

  async officialPreview(userId: string) {
    const base = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification')
        .where('notification.userId = :userId', { userId })
        .andWhere('notification.type IN (:...types)', { types: OFFICIAL_NEWS_TYPES }),
      false,
    );
    const [unread, latest] = await Promise.all([
      base.clone().andWhere('notification.isRead = false').getCount(),
      base.clone().orderBy('notification.createdAt', 'DESC').getOne(),
    ]);
    return {
      unread,
      lastTitle: latest?.title || null,
      lastBody: latest
        ? plainTextPreview(latest.body, (latest.data as any)?.html || (latest.data as any)?.bodyHtml)
        : null,
      lastAt: latest?.createdAt || null,
      lastImageUrl:
        latest && latest.data && typeof (latest.data as any).imageUrl === 'string'
          ? (latest.data as any).imageUrl
          : null,
    };
  }

  async markRead(userId: string, id: string) {
    const notif = await this.notifRepo.findOne({ where: { id, userId } });
    if (!notif) throw new NotFoundException('Notification not found');
    notif.isRead = true;
    return this.notifRepo.save(notif);
  }

  async markAllRead(userId: string) {
    const visible = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification')
        .select('notification.id')
        .where('notification.userId = :userId', { userId })
        .andWhere('notification.isRead = false'),
      true,
    );
    const result = await this.notifRepo.createQueryBuilder()
      .update(Notification)
      .set({ isRead: true })
      .where(`"id" IN (${visible.getQuery()})`)
      .setParameters(visible.getParameters())
      .execute();
    return { success: true, updated: result.affected || 0 };
  }

  async markAllOfficialRead(userId: string) {
    const visible = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification')
        .select('notification.id')
        .where('notification.userId = :userId', { userId })
        .andWhere('notification.isRead = false')
        .andWhere('notification.type IN (:...types)', { types: OFFICIAL_NEWS_TYPES }),
      false,
    );
    const result = await this.notifRepo.createQueryBuilder()
      .update(Notification)
      .set({ isRead: true })
      .where(`"id" IN (${visible.getQuery()})`)
      .setParameters(visible.getParameters())
      .execute();
    return { success: true, updated: result.affected || 0 };
  }

  async unreadCount(userId: string) {
    const builder = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification')
        .where('notification.userId = :userId', { userId })
        .andWhere('notification.isRead = false'),
      true,
    );
    return { count: await builder.getCount() };
  }

  async officialUnreadCount(userId: string) {
    const builder = this.applyInboxVisibilityFilters(
      this.notifRepo.createQueryBuilder('notification')
        .where('notification.userId = :userId', { userId })
        .andWhere('notification.isRead = false')
        .andWhere('notification.type IN (:...types)', { types: OFFICIAL_NEWS_TYPES }),
      false,
    );
    return { count: await builder.getCount() };
  }

  /** Send a data-only direct-message push without adding it to Official News. */
  async sendDirectMessagePush(
    recipientUserId: string,
    payload: {
      conversationId: string;
      messageId: string;
      senderId: string;
      senderName: string;
      avatarUrl?: string | null;
      body: string;
    },
  ): Promise<boolean> {
    if (!recipientUserId || !payload.conversationId || !payload.messageId) return false;
    try {
      return await this.sendFcm(
        recipientUserId,
        payload.senderName || 'JEHO CHAT',
        String(payload.body || 'لديك رسالة جديدة').slice(0, 180),
        {
          type: 'chat',
          notificationKind: 'direct_message',
          conversationId: payload.conversationId,
          messageId: payload.messageId,
          senderId: payload.senderId,
          peer_id: payload.senderId,
          senderName: payload.senderName || 'JEHO CHAT',
          avatarUrl: payload.avatarUrl || '',
        },
      );
    } catch (err) {
      this.logger.warn(`Direct-message push failed: ${(err as Error).message}`);
      return false;
    }
  }

  /** Admin-only diagnostics: counts only, never returns device tokens or credentials. */
  async fcmDeliveryStatus() {
    const activeDevices = await this.devicesRepo.count({ where: { isActive: true } });
    const tokenDevices = await this.devicesRepo.createQueryBuilder('device')
      .where('device.isActive = :active', { active: true })
      .andWhere('device.fcmToken IS NOT NULL')
      .andWhere("device.fcmToken <> ''")
      .getCount();
    return {
      ...this.firebase.diagnostics(),
      firebaseReady: this.firebase.isReady(),
      activeDevices,
      tokenDevices,
      activeDevicesMissingToken: Math.max(0, activeDevices - tokenDevices),
      checkedAt: new Date().toISOString(),
    };
  }

  /** Send a real push to the authenticated admin device for end-to-end FCM verification. */
  async sendFcmTest(userId: string) {
    const devices = await this.devicesRepo.find({ where: { userId, isActive: true } });
    const tokenDevices = devices.filter((device) => !!device.fcmToken && !!device.fcmToken.trim()).length;
    const firebaseDiagnostics = this.firebase.diagnostics();
    const firebaseReady = firebaseDiagnostics.ready;
    if (!firebaseReady || tokenDevices === 0) {
      return {
        sent: false,
        ...firebaseDiagnostics,
        firebaseReady,
        activeDevices: devices.length,
        tokenDevices,
        reason: !firebaseReady
          ? (firebaseDiagnostics.failureReason || 'firebase_not_ready')
          : 'no_registered_device_token',
      };
    }
    const title = 'JEHO CHAT';
    const body = 'هذا إشعار اختبار للتأكد من عمل إشعارات الرسائل';
    const tokens = Array.from(new Set(
      devices.map((device) => device.fcmToken)
        .filter((token): token is string => !!token && !!token.trim()),
    ));
    const delivery = await this.firebase.sendToTokens(tokens, title, body, {
      type: 'system',
      notificationKind: 'fcm_test',
      title,
      body,
      test: 'true',
    });
    if (delivery.invalidTokens.length) {
      await this.devicesRepo.update(
        { fcmToken: In(delivery.invalidTokens) },
        { isActive: false, fcmToken: null },
      );
    }
    const sent = delivery.success > 0;
    return {
      sent,
      ...firebaseDiagnostics,
      firebaseReady,
      activeDevices: devices.length,
      tokenDevices,
      successCount: delivery.success,
      failureCount: delivery.failure,
      errorCodes: delivery.errorCodes,
      invalidTokenCount: delivery.invalidTokens.length,
      reason: sent ? null : (delivery.errorCodes[0] || 'fcm_rejected_or_delivery_failed'),
    };
  }

  async sendFcm(
    userId: string,
    title: string,
    body: string,
    data?: Record<string, unknown>,
  ): Promise<boolean> {
    // Central fail-safe: every push path (including dashboard push-only sends)
    // passes here. Game/lucky/win announcements are delivered only over the
    // in-app realtime channel and must never reach Android/iOS notification trays.
    if (isRoomRewardWinPayload(data, title, body)) {
      this.logger.log(`External FCM suppressed for in-app game win user=${userId}`);
      return false;
    }
    const devices = await this.devicesRepo.find({
      where: { userId, isActive: true },
    });
    const tokens = Array.from(new Set(
      devices.map((d) => d.fcmToken).filter((token): token is string => !!token && !!token.trim()),
    ));
    if (!tokens.length) {
      this.logger.warn(`FCM not sent: no active device token for user=${userId}`);
      return false;
    }
    if (!this.firebase.isReady()) {
      this.logger.error(`FCM not sent: Firebase Admin unavailable user=${userId} devices=${devices.length}`);
      return false;
    }
    const result = await this.firebase.sendToTokens(tokens, title, body, data);
    if (result.invalidTokens?.length) {
      await this.devicesRepo.update(
        { fcmToken: In(result.invalidTokens) },
        { isActive: false, fcmToken: null },
      );
      this.logger.warn(`Deactivated ${result.invalidTokens.length} expired FCM token(s)`);
    }
    this.logger.log(`FCM delivery user=${userId} devices=${devices.length} tokens=${tokens.length} success=${result.success} failure=${result.failure}`);
    return result.success > 0;
  }

  async adminSend(dto: AdminPushDto) {
    const type = dto.type || NotificationType.SYSTEM;
    const channel = dto.channel || 'both';
    const audience = dto.audience || (dto.userId ? 'user' : 'all');
    const userIds = await this.resolveAudience(audience, dto.userId);
    if (audience === 'user' && userIds.length === 0) {
      throw new BadRequestException(
        'لم يتم العثور على المستخدم — أدخل رقم المعرّف الظاهر (publicId) أو UUID',
      );
    }

    const richHtml = sanitizeOfficialHtml(dto.html || dto.bodyHtml || '');
    const imageUrl = sanitizeHttpUrl(dto.imageUrl || '');
    const link = sanitizeHttpUrl(dto.link || dto.url || '');
    // FCM + preview must stay plain text.
    const plainBody =
      String(dto.body || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || stripTags(richHtml) || dto.title;

    let saved = 0;
    let pushed = 0;

    const isOfficial = OFFICIAL_NEWS_TYPES.includes(type);
    for (const userId of userIds) {
      let notif: Notification | null = null;
      // Official news must always land in the in-app inbox (أخبار رسمية),
      // even when the dashboard channel is set to "push" only.
      const persistInbox =
        channel === 'in_app' || channel === 'both' || (channel === 'push' && isOfficial);
      const pushNow = channel === 'both' || channel === 'push';

      if (persistInbox) {
        notif = await this.create({
          userId,
          type,
          title: dto.title,
          body: plainBody,
          data: {
            audience,
            channel,
            officialNews: isOfficial,
            // Mark admin-originated sends so tapping their push opens Admin Messages.
            adminMessage: true,
            source: 'admin',
            originalType: type,
            targetUserId: userId,
            ...(richHtml ? { html: richHtml, bodyHtml: richHtml } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(link ? { url: link, link } : {}),
          },
          // create() already pushes when sendPush is true — avoid double FCM.
          sendPush: pushNow,
        });
        saved += 1;
        if (notif?.fcmSent) pushed += 1;

        // Keep the normal notification/official-news entry and also place the same
        // admin broadcast in the dedicated Admin Messages inbox. Do not send a
        // second push: this mirror exists only for the in-app conversation list.
        if (type !== NotificationType.CHAT) {
          await this.create({
            userId,
            type: NotificationType.CHAT,
            title: dto.title,
            body: plainBody,
            data: {
              audience,
              channel,
              adminMessage: true,
              source: 'admin',
              originalType: type,
              mirroredAdminMessage: true,
              targetUserId: userId,
              ...(richHtml ? { html: richHtml, bodyHtml: richHtml } : {}),
              ...(imageUrl ? { imageUrl } : {}),
              ...(link ? { url: link, link } : {}),
            },
            sendPush: false,
          });
        }
      } else if (pushNow) {
        const ok = await this.sendFcm(userId, dto.title, plainBody, {
          type,
          audience,
          title: dto.title,
          body: plainBody,
          targetUserId: userId,
          // Route taps to Admin Messages even when the dashboard uses push-only delivery.
          adminMessage: true,
          source: 'admin',
          originalType: type,
          ...(imageUrl ? { imageUrl } : {}),
          ...(link ? { url: link } : {}),
        });
        if (ok) pushed += 1;

        // Push-only must still leave an in-app copy in the Admin Messages inbox.
        // No second push is sent by this mirror.
        await this.create({
          userId,
          type: NotificationType.CHAT,
          title: dto.title,
          body: plainBody,
          data: {
            audience,
            channel,
            adminMessage: true,
            source: 'admin',
            originalType: type,
            mirroredAdminMessage: true,
            targetUserId: userId,
            ...(richHtml ? { html: richHtml, bodyHtml: richHtml } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(link ? { url: link, link } : {}),
          },
          sendPush: false,
        });
        saved += 1;
      }
    }

    return {
      queued: true,
      audience,
      channel,
      targets: userIds.length,
      saved,
      pushed,
      title: dto.title,
      body: plainBody,
      hasHtml: !!richHtml,
      hasImage: !!imageUrl,
    };
  }

  /** Resolve dashboard target: UUID, numeric publicId, or username. */
  async resolveUserIdToken(raw?: string | null): Promise<string | null> {
    const token = String(raw || '').trim();
    if (!token) return null;
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        token,
      );
    if (isUuid) {
      const byId = await this.usersRepo.findOne({ where: { id: token } });
      return byId?.id || null;
    }
    if (/^\d+$/.test(token)) {
      const byPublic = await this.usersRepo.findOne({
        where: { publicId: token },
      });
      if (byPublic) return byPublic.id;
    }
    const byUsername = await this.usersRepo.findOne({
      where: { username: token.toLowerCase() },
    });
    return byUsername?.id || null;
  }

  private async resolveAudience(
    audience: string,
    userId?: string,
  ): Promise<string[]> {
    if (audience === 'user') {
      const resolved = await this.resolveUserIdToken(userId);
      return resolved ? [resolved] : [];
    }
    if (audience === 'hosts') {
      const rows = await this.roomsRepo
        .createQueryBuilder('r')
        .select('DISTINCT r.hostId', 'hostId')
        .where('r.hostId IS NOT NULL')
        .getRawMany<{ hostId: string }>();
      return rows.map((r) => r.hostId).filter(Boolean);
    }
    if (audience === 'agency_leaders') {
      const rows = await this.agencyMembersRepo
        .createQueryBuilder('m')
        .select('DISTINCT m.userId', 'userId')
        .where('m.role = :role', { role: 'owner' })
        .andWhere('m.status = :status', { status: 'active' })
        .andWhere('m.isActive = true')
        .getRawMany<{ userId: string }>();
      return rows.map((r) => r.userId).filter(Boolean);
    }
    if (audience === 'staff') {
      const rows = await this.usersRepo
        .createQueryBuilder('u')
        .select('u.id', 'id')
        .where('u.staffRole IN (:...roles)', { roles: ['super', 'manager'] })
        .orWhere('u.isAdmin = true')
        .getRawMany<{ id: string }>();
      return rows.map((r) => r.id).filter(Boolean);
    }
    if (audience === 'vip') {
      const now = new Date();
      const rows = await this.vipRepo
        .createQueryBuilder('v')
        .select('DISTINCT v.userId', 'userId')
        .where('v.expiresAt > :now', { now })
        .getRawMany<{ userId: string }>();
      return rows.map((r) => r.userId).filter(Boolean);
    }
    // Full audience (no hard 5000 cap) — admin broadcast must reach everyone.
    const rows = await this.usersRepo
      .createQueryBuilder('u')
      .select('u.id', 'id')
      .getRawMany<{ id: string }>();
    return rows.map((r) => r.id).filter(Boolean);
  }

  async registerDevice(
    userId: string,
    payload: {
      deviceId: string;
      platform: string;
      fcmToken?: string;
      token?: string;
      model?: string;
      appVersion?: string;
    },
  ) {
    const fcmToken = payload.fcmToken || payload.token;
    let device = await this.devicesRepo.findOne({
      where: { userId, deviceId: payload.deviceId },
    });
    if (!device && fcmToken) {
      device = await this.devicesRepo.findOne({ where: { fcmToken } });
    }
    if (!device) {
      device = this.devicesRepo.create({
        userId,
        deviceId: payload.deviceId,
        platform: payload.platform,
      });
    }
    device.userId = userId;
    device.deviceId = payload.deviceId || device.deviceId;
    device.platform = payload.platform;
    device.fcmToken = fcmToken || device.fcmToken;
    device.model = payload.model || device.model;
    device.appVersion = payload.appVersion || device.appVersion;
    device.isActive = true;
    device.lastSeenAt = new Date();
    return this.devicesRepo.save(device);
  }

  async unregisterDevice(userId: string, deviceId: string) {
    await this.devicesRepo.update(
      { userId, deviceId },
      { isActive: false, fcmToken: null },
    );
    return { unregistered: true };
  }
}

/** Strip tags for inbox previews / FCM. */
function stripTags(value: string): string {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function plainTextPreview(body?: string | null, html?: string | null): string | null {
  const fromBody = stripTags(body || '');
  if (fromBody) return fromBody.slice(0, 240);
  const fromHtml = stripTags(html || '');
  return fromHtml ? fromHtml.slice(0, 240) : null;
}

/**
 * Sanitizer for admin Official News HTML (rendered in app WebView).
 * Keeps full layout + CSS (<style>, classes, divs) so branded offer cards match dashboard preview.
 * Blocks scripts / remote forms / inline handlers / javascript: URLs.
 */
function sanitizeOfficialHtml(raw: string): string {
  let html = String(raw || '').trim();
  if (!html) return '';
  // Full offer pages (~5–15kb) need headroom; hard-capped for abuse.
  if (html.length > 120_000) html = html.slice(0, 120_000);
  html = html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?(iframe|object|embed|form|input|meta|link|base)[^>]*>/gi, '')
    // Drop event handlers but keep <button> / layout structure for CTAs.
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/data:text\/html/gi, '')
    .replace(/expression\s*\(/gi, '');
  return html.trim();
}

function sanitizeHttpUrl(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > 2_000) return '';
  const lower = s.toLowerCase();
  if (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('/') ||
    lower.startsWith('jeho://') ||
    lower.startsWith('auralive://')
  ) {
    return s;
  }
  // relative path without scheme — treat as app/CDN path
  if (s.startsWith('uploads/') || s.startsWith('assets/')) return '/' + s;
  return '';
}
