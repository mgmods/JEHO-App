import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
  Inject,
  forwardRef,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, MoreThan, QueryRunner, Repository, Or, IsNull } from 'typeorm';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { randomInt } from 'crypto';
import { Gift, GiftType } from '../../database/entities/gift.entity';
import { tryAcquireJehoSchemaLock, releaseJehoSchemaLock } from '../../database/schema-migration-lock';
import { GiftCategory } from '../../database/entities/gift-category.entity';
import { GiftSend } from '../../database/entities/gift-send.entity';
import { Cosmetic, CosmeticType } from '../../database/entities/cosmetic.entity';
import { UserCosmetic } from '../../database/entities/user-cosmetic.entity';
import { Badge } from '../../database/entities/badge.entity';
import { UserBadge } from '../../database/entities/user-badge.entity';
import { Wallet } from '../../database/entities/wallet.entity';
import {
  WalletTransaction,
  TransactionType,
  CurrencyType,
} from '../../database/entities/wallet-transaction.entity';
import { UserProfile } from '../../database/entities/user-profile.entity';
import { Agency, AgencyStatus } from '../../database/entities/agency.entity';
import {
  AgencyMember,
  AgencyMemberStatus,
} from '../../database/entities/agency-member.entity';
import { AppSetting } from '../../database/entities/app-setting.entity';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import { SendGiftDto, SendAllMicGiftDto } from './dto/gifts.dto';
import { TasksService } from '../tasks/tasks.service';
import { ContestsService } from '../contests/contests.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { HostTargetService } from '../host-target/host-target.service';
import { User } from '../../database/entities/user.entity';
import { UserVip } from '../../database/entities/user-vip.entity';
import { Room, RoomStatus, RoomKind } from '../../database/entities/room.entity';
import { RoomSeat } from '../../database/entities/room-seat.entity';
import { bootCatalogSeedEnabled } from '../../common/db-authoritative';
import { resolvePlayableGiftAnimation } from './gift-media.resolve';
import { effectiveVipLevel } from '../../common/vip-progress';
import {
  mintDiamondsPerUnit,
  recommendedGiftDiamonds,
} from '../../common/pricing-catalog';
import { ECONOMY } from '../../common/economy-config';
import { CpService } from '../cp/cp.service';
import { VipPlan } from '../../database/entities/vip-plan.entity';
import { NotificationType } from '../../database/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BadgesService } from '../badges/badges.service';

type LuckyRoll = {
  luckyMultiplier: number | null;
  luckyCoinsWon: number;
};

type LuckyOddsBand = { minMultiplier: number; maxMultiplier: number; probability: number };
type LuckyGiftOverride = { enabled: boolean; bands: LuckyOddsBand[] };
type LuckyOddsConfig = {
  enabled: boolean;
  maxMultiplier: number;
  bands: LuckyOddsBand[];
  giftOverrides: Record<string, LuckyGiftOverride>;
};

const DEFAULT_LUCKY_ODDS_CONFIG: LuckyOddsConfig = {
  enabled: true,
  maxMultiplier: 100,
  bands: [
    { minMultiplier: 1, maxMultiplier: 5, probability: 5 },
    { minMultiplier: 6, maxMultiplier: 14, probability: 10 },
    { minMultiplier: 15, maxMultiplier: 25, probability: 15 },
    { minMultiplier: 26, maxMultiplier: 100, probability: 10 },
  ],
  giftOverrides: {},
};

@Injectable()
export class GiftsService implements OnModuleInit, OnModuleDestroy {
  private giftSchemaBootstrapTimer: ReturnType<typeof setInterval> | null = null;
  private giftSchemaBootstrapRunning = false;
  private giftSchemaBootstrapReady = false;
  private giftSchemaBootstrapFailed = false;
  private giftInitializationRunning = false;
  private giftInitializationComplete = false;

  private readonly log = new Logger(GiftsService.name);
  private mysteriousPolicyCache: { row: AppSetting | null; failed: boolean; expiresAt: number } | null = null;
  private mysteriousPolicyLookup?: Promise<{ row: AppSetting | null; failed: boolean; expiresAt: number }>;
  private roomTopCardsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTopCardsRoomId: string | null = null;

  constructor(
    @InjectRepository(Gift) private readonly giftsRepo: Repository<Gift>,
    @InjectRepository(GiftCategory)
    private readonly categoriesRepo: Repository<GiftCategory>,
    @InjectRepository(GiftSend) private readonly sendsRepo: Repository<GiftSend>,
    @InjectRepository(Cosmetic)
    private readonly cosmeticsRepo: Repository<Cosmetic>,
    @InjectRepository(Wallet) private readonly walletsRepo: Repository<Wallet>,
    @InjectRepository(WalletTransaction)
    private readonly txRepo: Repository<WalletTransaction>,
    @InjectRepository(UserProfile) private readonly profilesRepo: Repository<UserProfile>,
    @InjectRepository(Agency) private readonly agenciesRepo: Repository<Agency>,
    @InjectRepository(AgencyMember) private readonly membersRepo: Repository<AgencyMember>,
    @InjectRepository(AppSetting) private readonly settingsRepo: Repository<AppSetting>,
    @InjectRepository(Room) private readonly roomsRepo: Repository<Room>,
    @InjectRepository(RoomSeat) private readonly seatsRepo: Repository<RoomSeat>,
    @InjectRepository(User) private readonly usersRepo: Repository<User>,
    @InjectRepository(UserVip) private readonly userVipRepo: Repository<UserVip>,
    private readonly dataSource: DataSource,
    private readonly cpService: CpService,
    private readonly tasksService: TasksService,
    private readonly badgesService: BadgesService,
    @Optional() private readonly realtime?: RealtimeGateway,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional()
    @Inject(forwardRef(() => ContestsService))
    private readonly contestsService?: ContestsService,
    @Optional() private readonly hostTarget?: HostTargetService,
  ) {}

  /** Coalesce gift bursts and push a home-feed refresh so TOP cards re-rank immediately. */
  private scheduleRoomTopCardsRefresh(roomId: string) {
    if (!this.realtime || !roomId) return;
    this.pendingTopCardsRoomId = roomId;
    if (this.roomTopCardsRefreshTimer) clearTimeout(this.roomTopCardsRefreshTimer);
    this.roomTopCardsRefreshTimer = setTimeout(() => {
      const sourceRoomId = this.pendingTopCardsRoomId;
      this.roomTopCardsRefreshTimer = null;
      this.pendingTopCardsRoomId = null;
      this.realtime?.emitToAll('room:event', {
        roomId: 'home',
        event: 'room:top_cards_changed',
        payload: { sourceRoomId, updatedAt: new Date().toISOString() },
        at: new Date().toISOString(),
      });
    }, 250);
  }

  onModuleInit(): void {
    void this.initializeGifts();
  }

  private async initializeGifts(): Promise<void> {
    if (this.giftInitializationRunning || this.giftInitializationComplete) return;
    this.giftInitializationRunning = true;
    try {
      // Do not run catalog repair against a partially upgraded schema.
      await this.runGiftSchemaBootstrap();
      if (!this.giftSchemaBootstrapReady) {
        this.scheduleGiftInitializationRetry();
        return;
      }

      // Serialize shared gift data repairs with every other JEHO schema/data
      // maintenance operation so no ALTER TABLE can overlap a catalog update.
      await this.withJehoSchemaLock(async () => {
        await this.ensureDefaultGiftCategories();
        await this.healZeroDiamondCatalog();
        await this.normalizeGiftEconomyCatalog();
        await this.ensureJehoPublicBranding();
        if (bootCatalogSeedEnabled()) {
          await this.ensureDefaultLuckyGift();
          await this.ensureMikooGiftTabs();
        } else {
          this.log.log('Gifts catalog: DB authoritative (economy normalize always runs)');
        }
      });

      this.giftInitializationComplete = true;
      if (this.giftSchemaBootstrapTimer) clearInterval(this.giftSchemaBootstrapTimer);
      this.giftSchemaBootstrapTimer = null;
    } catch (error) {
      this.log.warn(`Gift startup maintenance deferred: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleGiftInitializationRetry();
    } finally {
      this.giftInitializationRunning = false;
    }
  }

  private scheduleGiftInitializationRetry(): void {
    if (this.giftSchemaBootstrapTimer) return;
    this.giftSchemaBootstrapTimer = setInterval(() => void this.initializeGifts(), 30_000);
    this.giftSchemaBootstrapTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.giftSchemaBootstrapTimer) clearInterval(this.giftSchemaBootstrapTimer);
    if (this.roomTopCardsRefreshTimer) clearTimeout(this.roomTopCardsRefreshTimer);
    this.giftSchemaBootstrapTimer = null;
    this.roomTopCardsRefreshTimer = null;
  }
  private async runGiftSchemaBootstrap(): Promise<void> {
    if (this.giftSchemaBootstrapRunning || this.giftSchemaBootstrapReady) return;
    this.giftSchemaBootstrapRunning = true;
    this.giftSchemaBootstrapFailed = false;
    try {
      await this.ensureGiftCategoryColumn();
      await this.ensureGiftBrandAgencyColumn();
      await this.ensureCpGiftColumns();
      await this.ensureGiftCategoriesTable();
      await this.ensureGiftSendIdempotencySchema();
      if (!this.giftSchemaBootstrapFailed) {
        this.giftSchemaBootstrapReady = true;
        if (this.giftSchemaBootstrapTimer) clearInterval(this.giftSchemaBootstrapTimer);
        this.giftSchemaBootstrapTimer = null;
        this.log.log('Gift schema bootstrap completed under the shared JEHO migration lock.');
      }
    } finally {
      this.giftSchemaBootstrapRunning = false;
    }
  }

  private async withJehoSchemaLock<T>(work: (runner: QueryRunner) => Promise<T>): Promise<T> {
    // Use a pinned session lock and autocommit each DDL statement. This prevents
    // an ALTER TABLE lock from being retained while later data backfills or index
    // builds run in the same long transaction.
    const runner = this.dataSource.createQueryRunner();
    let lockAcquired = false;
    try {
      await runner.connect();
      await runner.query("SET lock_timeout = '250ms'");
      await runner.query("SET statement_timeout = '120s'");
      lockAcquired = await tryAcquireJehoSchemaLock(runner);
      if (!lockAcquired) {
        throw new Error('JEHO schema migration lock is busy; retrying without waiting on PostgreSQL.');
      }
      return await work(runner);
    } finally {
      if (lockAcquired) {
        await releaseJehoSchemaLock(runner).catch((error) =>
          this.log.error(`Gift schema lock release failed; connection discarded: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
      await runner.query('RESET lock_timeout').catch(() => undefined);
      await runner.query('RESET statement_timeout').catch(() => undefined);
      await runner.release().catch(() => undefined);
    }
  }

  private async ensureConcurrentGiftIndex(
    runner: QueryRunner,
    indexName: string,
    createSql: string,
  ): Promise<void> {
    const existing = await runner.query(
      `SELECT i.indisvalid
       FROM pg_index i
       JOIN pg_class idx ON idx.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = idx.relnamespace
       WHERE n.nspname = current_schema() AND idx.relname = $1
       LIMIT 1`,
      [indexName],
    );
    if (existing.length && existing[0].indisvalid !== true) {
      await runner.query(`DROP INDEX CONCURRENTLY IF EXISTS "jeho_own"."${indexName}"`);
    }
    await runner.query(createSql);
  }

  /** Replace Mikoo/Mego branding in gift names (and descriptions) visible in the app. */
  private stripCompetitorBrand(text: string | null | undefined): string {
    return String(text || '')
      .replace(/(ال)?(ميكو|ميجو)/g, 'JEHO')
      .replace(/mikoo/gi, 'JEHO')
      .replace(/mego/gi, 'JEHO')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s*·\s*·\s*/g, ' · ')
      .replace(/^\s*·\s*|\s*·\s*$/g, '')
      .trim();
  }

  private async ensureJehoPublicBranding() {
    const verKey = 'gifts.public_branding_version';
    // Bump when rewrite rules change so production re-applies.
    const ver = '20260806-jeho-v2';
    try {
      const row = await this.settingsRepo.findOne({ where: { key: verKey } });
      if (row?.value === ver) return;
      const all = await this.giftsRepo.find();
      let updated = 0;
      for (const g of all) {
        const nextName = this.stripCompetitorBrand(g.name);
        const nextDesc = this.stripCompetitorBrand(g.description);
        if (nextName !== (g.name || '') || nextDesc !== (g.description || '')) {
          g.name = nextName || g.name;
          g.description = nextDesc || g.description;
          await this.giftsRepo.save(g);
          updated += 1;
        }
      }
      if (row) {
        row.value = ver;
        await this.settingsRepo.save(row);
      } else {
        await this.settingsRepo.save(this.settingsRepo.create({ key: verKey, value: ver }));
      }
      if (updated > 0) this.log.log(`Gifts public branding rewritten (${updated} rows)`);
    } catch (err) {
      this.log.warn(
        `ensureJehoPublicBranding skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Repair paid gifts that have catalog diamondValue=0 (legacy default).
   * Does not change free bag gifts (coinPrice=0) or admin-set positive ceilings.
   */
  private async healZeroDiamondCatalog() {
    try {
      const rows: Array<{ id: string; coinPrice: number; type: string }> =
        await this.dataSource.query(
          `SELECT id, "coinPrice", type FROM gifts
           WHERE COALESCE("diamondValue", 0) = 0
             AND COALESCE("coinPrice", 0) > 0
             AND "isActive" = true`,
        );
      if (!rows?.length) return;
      let fixed = 0;
      for (const row of rows) {
        const isLucky = String(row.type || '') === GiftType.LUCKY;
        const next = mintDiamondsPerUnit(
          Number(row.coinPrice) || 0,
          0,
          isLucky ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio,
        );
        if (next <= 0) continue;
        await this.giftsRepo.update({ id: row.id }, { diamondValue: next });
        fixed += 1;
      }
      if (fixed > 0) {
        this.log.warn(
          `Healed ${fixed} gift(s) with diamondValue=0 → minted from coin × ratio`,
        );
      }
    } catch (err) {
      this.log.warn(
        `healZeroDiamondCatalog: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Additive schema-only protection for retry-safe cannon sends. Existing gift history is untouched.
   * One request key may cover many recipients, but the same key/recipient pair cannot be charged twice.
   */
  private async ensureGiftSendIdempotencySchema() {
    try {
      await this.withJehoSchemaLock(async (manager) => {
        await manager.query('ALTER TABLE gift_sends ADD COLUMN IF NOT EXISTS "requestId" uuid');
        await this.ensureConcurrentGiftIndex(
          manager,
          'uq_gift_sends_request_receiver',
          'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_gift_sends_request_receiver ON gift_sends ("requestId", "receiverId") WHERE "requestId" IS NOT NULL',
        );
      });
    } catch (err) {
      this.giftSchemaBootstrapFailed = true;
      this.log.warn('Gift-send idempotency schema setup deferred: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  private async ensureGiftCategoryColumn() {
    try {
      await this.withJehoSchemaLock(async (manager) => {
        await manager.query(`ALTER TABLE gifts ADD COLUMN IF NOT EXISTS category varchar(32) DEFAULT 'normal'`);
      });
    } catch (err) {
      this.giftSchemaBootstrapFailed = true;
      this.log.warn(`ensureGiftCategoryColumn deferred: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async ensureGiftBrandAgencyColumn() {
    try {
      await this.withJehoSchemaLock(async (manager) => {
        await manager.query('ALTER TABLE gifts ADD COLUMN IF NOT EXISTS "brandAgencyId" uuid NULL');
        await this.ensureConcurrentGiftIndex(
          manager,
          'idx_gifts_brand_agency_id',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gifts_brand_agency_id ON gifts ("brandAgencyId")',
        );
      });
    } catch (err) {
      this.giftSchemaBootstrapFailed = true;
      this.log.warn('ensureGiftBrandAgencyColumn deferred: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  private async ensureCpGiftColumns() {
    try {
      await this.withJehoSchemaLock(async (manager) => {
        await manager.query(`ALTER TABLE gifts ADD COLUMN IF NOT EXISTS "cpRelationshipType" varchar(24) NOT NULL DEFAULT 'love'`);
        await manager.query(`ALTER TABLE gifts ADD COLUMN IF NOT EXISTS "cpPoints" integer NULL`);
        await manager.query(`UPDATE gifts SET "cpRelationshipType"='love' WHERE category='cp' AND COALESCE("cpRelationshipType",'')=''`);
        const migrationKey = 'cp.gift_relationship_type_migration_v1';
        const migrated = await manager.query('SELECT 1 FROM app_settings WHERE key = $1 LIMIT 1', [migrationKey]);
        if (!migrated.length) {
          await manager.query(`UPDATE gifts g SET "cpRelationshipType" = regexp_replace(s.key, '^cp\\.gift\\.', '')
            FROM app_settings s WHERE s.key LIKE 'cp.gift.%' AND s.value = g.id::text`);
          await manager.query(`INSERT INTO app_settings (id,key,value,description,"createdAt","updatedAt")
            VALUES (gen_random_uuid(),$1,'1','One-time migration of legacy CP gift relationship types',now(),now())
            ON CONFLICT (key) DO NOTHING`, [migrationKey]);
        }
      });
    } catch (err) {
      this.giftSchemaBootstrapFailed = true;
      this.log.warn(`ensureCpGiftColumns deferred: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async ensureGiftCategoriesTable() {
    try {
      await this.withJehoSchemaLock(async (manager) => {
        await manager.query(`
          CREATE TABLE IF NOT EXISTS gift_categories (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            key varchar(32) NOT NULL UNIQUE,
            "labelAr" varchar(64) NOT NULL,
            "labelEn" varchar(64) NULL,
            "sortOrder" int NOT NULL DEFAULT 0,
            "isActive" boolean NOT NULL DEFAULT true,
            "iconUrl" varchar(512) NULL,
            "createdAt" timestamptz NOT NULL DEFAULT now(),
            "updatedAt" timestamptz NOT NULL DEFAULT now()
          )
        `);
      });
    } catch (err) {
      this.giftSchemaBootstrapFailed = true;
      this.log.warn(`ensureGiftCategoriesTable deferred: ${err instanceof Error ? err.message : String(err)}`);
    }
  }


  /**
   * Categories are 100% owned by the dashboard. Nothing is auto-seeded here.
   * Kept as a no-op so existing call sites don’t break.
   */
  private async ensureDefaultGiftCategories() {
    // CP is a reserved system tab. Create it once; all other categories remain dashboard-owned.
    try {
      let existing = await this.categoriesRepo.findOne({ where: { key: 'cp' } });
      if (!existing) {
        existing = this.categoriesRepo.create({
          key: 'cp',
          labelAr: 'هدايا CP',
          labelEn: 'CP Gifts',
          sortOrder: 5,
          isActive: true,
          iconUrl: null,
        });
      } else {
        // CP is a reserved system tab: normalize old CB labels and recover it
        // if an earlier dashboard edit accidentally hid the category.
        existing.labelAr = 'هدايا CP';
        existing.labelEn = 'CP Gifts';
        existing.isActive = true;
        existing.sortOrder = 5;
      }
      await this.categoriesRepo.save(existing);
      // One-time migration only: legacy CP starter gifts become CP-category gifts.
      // After migration the dashboard category is authoritative and must never be
      // overwritten on later application starts.
      const migrationKey = 'cp.gift_category_migration_v1';
      const migrated = await this.settingsRepo.findOne({ where: { key: migrationKey } });
      if (!migrated) {
        const configured = await this.dataSource.query(
          "SELECT value FROM app_settings WHERE key LIKE 'cp.gift.%' AND COALESCE(value, '') <> ''",
        );
        const giftIds = Array.from(new Set(configured.map((row: any) => String(row.value || '').trim()).filter(Boolean)));
        if (giftIds.length) {
          await this.giftsRepo.createQueryBuilder()
            .update(Gift)
            .set({ category: 'cp' })
            .where('id::text IN (:...giftIds)', { giftIds })
            .execute();
        }
        await this.settingsRepo.save(this.settingsRepo.create({
          key: migrationKey,
          value: '1',
          description: 'One-time migration of legacy CP starter gifts into CP category',
        }));
      }
    } catch (err) {
      this.log.warn(`ensure CP gift category: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Gift-first economy pass (safe on every boot, no product wipe):
   * 1) diamondValue mint + live absolute cap from ECONOMY.maxDiamondsPerUnit
   * 2) NEVER reassign gift.category — that column is dashboard-owned
   * 3) hard-deactivate duplicates (same art / same name)
   *
   * The stored per-gift diamondValue is ignored: every paid gift is re-minted
   * from coinPrice × live dashboard ratio (still subject to the absolute safety cap).
   * This keeps catalog values from silently reducing a host's configured payout.
   */
  async normalizeGiftEconomyCatalog(opts: { forceFromRatio?: boolean } = {}) {
    try {
      const gifts = await this.giftsRepo.find();
      if (!gifts.length) return { diamondFixed: 0, deactivated: 0 };

      let diamondFixed = 0;
      let deactivated = 0;

      for (const g of gifts) {
        if (!g.isActive) continue;
        if (String(g.category || '').toLowerCase() === 'custom') continue;
        const price = Math.max(0, Math.floor(Number(g.coinPrice) || 0));
        if (price <= 0) {
          g.isActive = false;
          await this.giftsRepo.save(g);
          deactivated++;
          continue;
        }
        const isLucky = g.type === GiftType.LUCKY;
        const ratio = isLucky ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio;
        // The gift's coin price and live dashboard ratio are authoritative.
        // Do not let stale catalog diamondValue reduce the host's configured payout.
        const nextDiamonds = mintDiamondsPerUnit(price, 0, ratio);
        if (Math.max(0, Math.floor(Number(g.diamondValue) || 0)) !== nextDiamonds) {
          g.diamondValue = nextDiamonds;
          diamondFixed++;
          await this.giftsRepo.save(g);
        }
      }

      // --- deactivate lucky-box catalog junk ---
      for (const g of gifts) {
        if (!g.isActive || String(g.category || '').toLowerCase() === 'custom') continue;
        if (this.isLuckyBoxCatalogGift(g) || /عملة الحظ|صندوق حظ/i.test(String(g.name || ''))) {
          if (!/^حظ\s/.test(String(g.name || '').trim())) {
            g.isActive = false;
            await this.giftsRepo.save(g);
            deactivated++;
          }
        }
      }

      deactivated += await this.deactivateDuplicateGiftsHard();

      this.log.log(
        `Gift economy normalize: diamondValue~${diamondFixed}, deactivated~${deactivated}, max♦=${ECONOMY.maxDiamondsPerUnit}, ratio=${ECONOMY.giftDiamondRatio}, force=${!!opts.forceFromRatio}`,
      );
      return { diamondFixed, deactivated };
    } catch (err) {
      this.log.warn(
        `normalizeGiftEconomyCatalog: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return { diamondFixed: 0, deactivated: 0 };
    }
  }

  /** Strip query/hash; keep last path segment (file name) lowercased. */
  private giftMediaFileKey(url: string | null | undefined): string {
    const raw = String(url || '')
      .trim()
      .toLowerCase()
      .split('#')[0]
      .split('?')[0]
      .replace(/\\/g, '/');
    if (!raw) return '';
    const base = raw.split('/').filter(Boolean).pop() || raw;
    // Placeholder shared by almost every visual-system gift — never a dedupe key.
    if (
      !base ||
      base === 'runtime.html' ||
      base === 'placeholder.png' ||
      base === 'placeholder.webp' ||
      base === 'default.png' ||
      base === 'default.webp' ||
      base.endsWith('.html')
    ) {
      return '';
    }
    // Normalize common size suffixes: gift_heart_2.png ≈ gift_heart.png for clutter
    return base.replace(/(@2x|@3x|_\d{2,4}x\d{2,4}|-copy|_copy|\s+)/g, '');
  }

  private giftNameKey(name: string | null | undefined): string {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[‏‎\u200f\u200e]/g, '');
  }

  /**
   * Keep one gift per group; deactivate the rest.
   * Winner: real video > real anim > icon > diamondValue > sortOrder.
   * Shared runtime.html does NOT count as animation.
   */
  private pickGiftWinner<
    T extends {
      id: string;
      coinPrice?: number;
      diamondValue?: number;
      sortOrder?: number;
      animationUrl?: string | null;
      iconUrl?: string | null;
      type?: GiftType;
    },
  >(arr: T[]): T {
    const score = (g: T) => {
      const anim = String(g.animationUrl || '').toLowerCase();
      const isHtmlPlaceholder =
        !anim || anim.includes('runtime.html') || anim.endsWith('.html');
      const isVideo =
        !isHtmlPlaceholder &&
        (/\.(mp4|webm|mov)(\?|$)/.test(anim) ||
          anim.includes('.mp4?') ||
          anim.includes('.webm?'));
      const hasRealAnim = !isHtmlPlaceholder && anim.length > 0 ? 1 : 0;
      const hasIcon = String(g.iconUrl || '').trim() ? 1 : 0;
      const diamonds = Math.max(0, Math.floor(Number(g.diamondValue) || 0));
      const sort = Math.max(0, Math.floor(Number(g.sortOrder) || 0));
      const price = Math.max(0, Math.floor(Number(g.coinPrice) || 0));
      return (
        (isVideo ? 1_000_000_000 : 0) +
        hasRealAnim * 100_000_000 +
        hasIcon * 10_000_000 +
        diamonds * 1_000 +
        sort * 10 +
        (price > 0 ? 5 : 0)
      );
    };
    return [...arr].sort((a, b) => {
      const d = score(b) - score(a);
      if (d !== 0) return d;
      return String(a.id).localeCompare(String(b.id));
    })[0];
  }

  /**
   * Hard panel cleanup: NO repeated gifts on the board.
   * Groups (all active paid gifts):
   *  A) same name + price
   *  B) same display name
   *  C) same icon file / same art stem (gift-rose.png ≈ rose.webp)
   *  D) same real animation asset
   * Never re-activate the whole dead table (that reintroduced dual catalogs).
   */
  private async deactivateDuplicateGiftsHard(): Promise<number> {
    let deactivated = 0;

    const deactivateRest = async (
      arr: Array<{ id: string; isActive?: boolean; type?: GiftType; name?: string | null }>,
      winnerId: string,
    ) => {
      for (const g of arr) {
        if (String(g.id) === String(winnerId)) continue;
        if (g.isActive === false) continue;
        g.isActive = false;
        await this.giftsRepo.save(g as any);
        deactivated++;
      }
    };

    const runPass = async (keyFn: (g: any) => string) => {
      const active = await this.giftsRepo.find({ where: { isActive: true } });
      const groups = new Map<string, typeof active>();
      for (const g of active) {
        // CP gifts are individually configured rewards; never hide one because
        // another CP gift happens to share its name or artwork.
        if (['cp', 'custom'].includes(String(g.category || '').toLowerCase())) continue;
        const key = keyFn(g);
        if (!key) continue;
        const arr = groups.get(key) || [];
        arr.push(g);
        groups.set(key, arr);
      }
      for (const [, arr] of groups) {
        if (arr.length < 2) continue;
        const winner = this.pickGiftWinner(arr);
        await deactivateRest(arr, winner.id);
      }
    };

    // 1) same name+price
    await runPass(
      (g) =>
        `${String(g.category || 'normal').toLowerCase()}:${this.giftNameKey(g.name)}|${Math.floor(Number(g.coinPrice) || 0)}`,
    );

    // 2) same display name (any price) — one “وردة” only
    await runPass((g) => {
      const nk = this.giftNameKey(g.name);
      return nk ? `name:${String(g.category || 'normal').toLowerCase()}:${nk}` : '';
    });

    // 3) same icon file basename
    await runPass((g) => {
      const icon = this.giftMediaFileKey(g.iconUrl);
      return icon ? `icon:${String(g.category || 'normal').toLowerCase()}:${icon}` : '';
    });

    // 4) same art stem (gift-rose / rose / gift_rose)
    await runPass((g) => {
      const stem = this.giftArtStem(g.iconUrl);
      return stem ? `stem:${String(g.category || 'normal').toLowerCase()}:${stem}` : '';
    });

    // 5) same real motion asset
    await runPass((g) => {
      const anim = this.giftMediaFileKey(g.animationUrl);
      if (!anim || !/\.(mp4|webm|mov|gif|webp)$/i.test(anim)) return '';
      return `anim:${String(g.category || 'normal').toLowerCase()}:${anim}`;
    });

    return deactivated;
  }

  /** gift-rose.png / gift_rose.webp / rose.png → rose */
  private giftArtStem(url: string | null | undefined): string {
    const file = this.giftMediaFileKey(url);
    if (!file) return '';
    return file
      .replace(/\.(png|webp|jpe?g|gif|svg|mp4|webm)$/i, '')
      .replace(/^bg_/i, '')
      .replace(/^gift[-_]?/i, '')
      .replace(/[-_\s]+/g, '')
      .toLowerCase();
  }

  /** صندوق الحظ العائم في الغرفة — ليس هدية محظوظ. */
  private isLuckyBoxCatalogGift(g: { name?: string | null; iconUrl?: string | null }) {
    const icon = String(g.iconUrl || '').toLowerCase();
    const name = String(g.name || '').toLowerCase();
    return icon.includes('lucky-box') || name.includes('صندوق');
  }

  /** House-positive lucky defaults (soft + medium + rare big). */
  private async ensureDefaultLuckyGift() {
    try {
      const luckyConfig = {
        winChance: 0.405,
        minMultiplier: 0.3,
        maxMultiplier: 8,
      };

      const luckySeeds = [
        {
          name: 'حظ برونزي',
          description: 'هدية محظوظة — 100 عملة',
          iconUrl: '/assets/gifts/mikoo/bg_lucky_gift_low_100.webp',
          coinPrice: 100,
          sortOrder: 1,
          category: 'basic',
        },
        {
          name: 'حظ فضي',
          description: 'هدية محظوظة — 500 عملة',
          iconUrl: '/assets/gifts/mikoo/bg_lucky_gift_low_500.webp',
          coinPrice: 500,
          sortOrder: 2,
          category: 'fancy',
        },
        {
          name: 'حظ ذهبي',
          description: 'هدية محظوظة — 1000 عملة',
          iconUrl: '/assets/gifts/mikoo/bg_lucky_gift_low_1000.webp',
          coinPrice: 1000,
          sortOrder: 3,
          category: 'luxury',
        },
      ];

      // Hide lucky-box from the gifts catalog (room float stays separate).
      const allActive = await this.giftsRepo.find({ where: { isActive: true } });
      for (const g of allActive) {
        if (String(g.category || '').toLowerCase() === 'custom' || !this.isLuckyBoxCatalogGift(g)) continue;
        g.isActive = false;
        await this.giftsRepo.save(g);
        this.log.log(`Deactivated lucky-box gift from catalog: ${g.name}`);
      }

      // Sync live lucky configs to house-safe table (soft returns allowed).
      const bareLucky = await this.giftsRepo.find({
        where: { type: GiftType.LUCKY, isActive: true },
      });
      for (const g of bareLucky) {
        const win = Number(g.luckyConfig?.winChance) || 0;
        const maxMul = Number(g.luckyConfig?.maxMultiplier) || 0;
        const minMul = Number(g.luckyConfig?.minMultiplier) || 0;
        const needsSync =
          !g.luckyConfig ||
          maxMul > ECONOMY.luckyGiftMaxMultiplier ||
          maxMul < 3 ||
          minMul > 1 ||
          win < 0.3 ||
          win > 0.5;
        if (needsSync) {
          g.luckyConfig = { ...luckyConfig };
          await this.giftsRepo.save(g);
        }
      }

      for (const seed of luckySeeds) {
        let existing = await this.giftsRepo.findOne({ where: { name: seed.name } });
        if (!existing) {
          await this.giftsRepo.save(
            this.giftsRepo.create({
              ...seed,
              animationUrl: null,
              diamondValue: Math.floor(seed.coinPrice * ECONOMY.luckyGiftDiamondRatio),
              type: GiftType.LUCKY,
              isActive: true,
              luckyConfig,
            }),
          );
          this.log.log(`Seeded lucky gift: ${seed.name}`);
          continue;
        }
        let dirty = false;
        if (existing.type !== GiftType.LUCKY) {
          existing.type = GiftType.LUCKY;
          dirty = true;
        }
        if (!existing.luckyConfig
            || Number(existing.luckyConfig.winChance) < 0.3
            || Number(existing.luckyConfig.maxMultiplier) < 3) {
          existing.luckyConfig = luckyConfig;
          dirty = true;
        }
        if (existing.iconUrl !== seed.iconUrl) {
          existing.iconUrl = seed.iconUrl;
          dirty = true;
        }
        if ((existing as any).category !== seed.category) {
          (existing as any).category = seed.category;
          dirty = true;
        }
        // No looping JSON pulse — lucky FX is native (center → scatter).
        if (existing.animationUrl) {
          existing.animationUrl = null as any;
          dirty = true;
        }
        // Price/sort stay from DB (dashboard edits). Seeds only create missing rows.
        if (existing.sortOrder == null) {
          existing.sortOrder = seed.sortOrder;
          dirty = true;
        }
        if (!existing.isActive) {
          existing.isActive = true;
          dirty = true;
        }
        if (dirty) await this.giftsRepo.save(existing);
      }

      // Keep only the 3 official lucky tiers — hide legacy duplicates (الإعجاب / هدية الحظ…).
      const keep = new Set(luckySeeds.map((s) => s.name));
      const extras = await this.giftsRepo.find({
        where: { type: GiftType.LUCKY, isActive: true },
      });
      for (const g of extras) {
        if (keep.has(g.name)) continue;
        g.isActive = false;
        await this.giftsRepo.save(g);
        this.log.log(`Deactivated legacy lucky gift: ${g.name}`);
      }
    } catch (err) {
      this.log.warn(
        `ensureDefaultLuckyGift skipped: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Mikoo gift panel tabs: bag / CP / friendships / country / debris / agency / celebrity.
   * Seeds chrome icons extracted from Mikoo APK until full listV3 dump is imported.
   */
  private async ensureMikooGiftTabs() {
    try {
      // Backfill empty categories only — bands forced later by normalizeGiftEconomyCatalog.
      await this.dataSource.query(
        `UPDATE gifts SET category = 'basic'
         WHERE category IS NULL OR category = '' OR category = 'normal'`,
      );

      const tabSeeds: Array<{
        name: string;
        category: string;
        type: GiftType;
        iconUrl: string;
        coinPrice: number;
        sortOrder: number;
        description: string;
      }> = [
        {
          name: 'حقيبة ترحيب',
          category: 'bag',
          type: GiftType.NORMAL,
          iconUrl: '/assets/gifts/mikoo/gift_back_lv1.webp',
          coinPrice: 0,
          sortOrder: 10,
          description: 'هدية حقيبة — تظهر في تبويب الحقيبة',
        },
        {
          name: 'حقيبة فضية',
          category: 'bag',
          type: GiftType.NORMAL,
          iconUrl: '/assets/gifts/mikoo/gift_back_lv2.webp',
          coinPrice: 0,
          sortOrder: 11,
          description: 'هدية حقيبة',
        },
        {
          name: 'قلب CP',
          // CP initiation is a normal dashboard-managed gift item, not a separate gift tab.
          category: 'cp',
          type: GiftType.PREMIUM,
          iconUrl: '/assets/gifts/mikoo/bg_cp_card.webp',
          coinPrice: 299,
          sortOrder: 20,
          description: 'هدية علاقة CP',
        },
        {
          name: 'صداقة مقربة',
          category: 'friend',
          type: GiftType.PREMIUM,
          iconUrl: '/assets/gifts/mikoo/bg_friendship.webp',
          coinPrice: 199,
          sortOrder: 30,
          description: 'هدية صداقات / best friend',
        },
        {
          name: 'هدية دولة',
          category: 'country',
          type: GiftType.NORMAL,
          iconUrl: '/assets/gifts/mikoo/ic_weekly_celebrity_gift.webp',
          coinPrice: 99,
          sortOrder: 40,
          description: 'هدية تبويب الدولة',
        },
        {
          name: 'فتات VIP',
          category: 'debris',
          type: GiftType.NORMAL,
          iconUrl: '/assets/gifts/mikoo/egg_gift_d.webp',
          coinPrice: 50,
          sortOrder: 50,
          description: 'هدية فتات (debris) — عملة خاصة',
        },
        {
          name: 'هدية وكالة',
          category: 'agency',
          type: GiftType.PREMIUM,
          iconUrl: '/assets/gifts/mikoo/gift_back_lv3.webp',
          coinPrice: 499,
          sortOrder: 60,
          description: 'هدية تبويب الوكالة',
        },
        {
          name: 'مشاهير',
          category: 'celebrity',
          type: GiftType.PREMIUM,
          iconUrl: '/assets/gifts/mikoo/bg_celebrity_gift.webp',
          coinPrice: 799,
          sortOrder: 70,
          description: 'هدية مشاهير / celebrity',
        },
        {
          name: 'حظ بلس',
          category: 'lucky',
          type: GiftType.LUCKY,
          iconUrl: '/assets/gifts/mikoo/bg_lucky_gift_low_plus.webp',
          coinPrice: 2000,
          sortOrder: 4,
          description: 'طبقة حظ إضافية',
        },
      ];

      const luckyConfig = {
        winChance: 0.1,
        minMultiplier: 1,
        maxMultiplier: 5,
      };

      for (const seed of tabSeeds) {
        let existing = await this.giftsRepo.findOne({ where: { name: seed.name } });
        const diamondValue = Math.floor(
          seed.coinPrice *
            (seed.type === GiftType.LUCKY ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio),
        );
        if (!existing) {
          await this.giftsRepo.save(
            this.giftsRepo.create({
              name: seed.name,
              description: seed.description,
              iconUrl: seed.iconUrl,
              animationUrl:
                seed.type === GiftType.LUCKY
                  ? null
                  : '/visual-system/runtime.html',
              coinPrice: seed.coinPrice,
              diamondValue,
              type: seed.type,
              category: seed.category,
              isActive: true,
              sortOrder: seed.sortOrder,
              luckyConfig: seed.type === GiftType.LUCKY ? luckyConfig : null,
            } as any),
          );
          continue;
        }
        let dirty = false;
        const isCpInitiationGift = seed.name === 'قلب CP';
        // The dashboard owns CP gift artwork and category after creation.
        // Keep the dedicated CP category intact; never silently move relationship gifts to Premium.
        if (!isCpInitiationGift && existing.iconUrl !== seed.iconUrl) {
          existing.iconUrl = seed.iconUrl;
          dirty = true;
        }
        if (isCpInitiationGift && (existing as any).category !== 'cp') {
          (existing as any).category = 'cp';
          dirty = true;
        } else if (!isCpInitiationGift && (existing as any).category !== seed.category) {
          (existing as any).category = seed.category;
          dirty = true;
        }
        if (existing.type !== seed.type) {
          existing.type = seed.type;
          dirty = true;
        }
        if (!existing.isActive) {
          existing.isActive = true;
          dirty = true;
        }
        if (dirty) await this.giftsRepo.save(existing);
      }

      // Country-flag gifts + any Mikoo catalog.json rows (partial until listV3 ticket).
      await this.importMikooCountryGiftsFile();
      await this.importMikooGiftCatalogFile();
      // JEHO designed flag frames + entry-style video gifts (self-hosted assets).
      await this.importJehoDesignedGifts();
    } catch (err) {
      this.log.warn(
        `ensureMikooGiftTabs skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Self-hosted flag-frame gifts + premium entry-style video gifts
   * (backend/public/assets/gifts/jeho/catalog.json).
   * Safe to call from admin even when DB is authoritative (inserts missing only;
   * updates icon/animation for matching names without touching coinPrice).
   */
  /**
   * Upsert professional still-image gifts. Never deletes video/flag/existing gifts.
   * Media type stays as uploaded: PNG/JPEG=image, GIF/WebP=anim, MP4=video on play.
   */
  async rebuildStillImageCatalog(): Promise<{
    deleted: number;
    created: number;
    updated: number;
    categories: number;
  }> {
    const catalogPath = join(
      process.cwd(),
      'public',
      'assets',
      'gifts',
      'jeho',
      'still-catalog.json',
    );
    if (!existsSync(catalogPath)) {
      throw new BadRequestException(
        'still-catalog.json missing under public/assets/gifts/jeho/',
      );
    }
    let raw: any;
    try {
      raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
    } catch {
      throw new BadRequestException('still-catalog.json invalid JSON');
    }
    const gifts = Array.isArray(raw?.gifts) ? raw.gifts : [];
    if (!gifts.length) {
      throw new BadRequestException('still-catalog has no gifts');
    }

    // Ensure core category tabs exist (do NOT deactivate country / custom tabs).
    const coreCats: Array<{
      key: string;
      labelAr: string;
      labelEn: string;
      sortOrder: number;
    }> = Array.isArray(raw?.categories)
      ? raw.categories
      : [
          { key: 'normal', labelAr: 'عادي', labelEn: 'Normal', sortOrder: 0 },
          { key: 'lucky', labelAr: 'حظ', labelEn: 'Lucky', sortOrder: 1 },
          { key: 'combo', labelAr: 'كومبو', labelEn: 'Combo', sortOrder: 2 },
          { key: 'premium', labelAr: 'مميز', labelEn: 'Premium', sortOrder: 3 },
        ];
    let catN = 0;
    for (const d of coreCats) {
      let row = await this.categoriesRepo.findOne({ where: { key: d.key } });
      if (!row) {
        row = this.categoriesRepo.create({
          key: d.key,
          labelAr: d.labelAr,
          labelEn: d.labelEn,
          sortOrder: d.sortOrder,
          isActive: true,
        });
      } else {
        row.labelAr = d.labelAr;
        row.labelEn = d.labelEn;
        row.sortOrder = d.sortOrder;
        row.isActive = true;
      }
      await this.categoriesRepo.save(row);
      catN += 1;
    }

    const stillBase = '/assets/gifts/jeho/still';
    const versionTag = 'v=still2';
    let created = 0;
    let updated = 0;
    for (const g of gifts) {
      const code = String(g?.code || '').trim();
      const name = String(g?.nameAr || g?.name || '').trim().slice(0, 64);
      const file = String(g?.file || '').trim();
      if (!name || !file) continue;
      const iconUrl = `${stillBase}/${file}?${versionTag}`;
      // Image gift: icon + anim both still → app plays as IMAGE (can change anim to mp4 later).
      const animationUrl = iconUrl;
      const coinPrice = Math.max(1, Number(g?.coinPrice) || 10);
      const typeRaw = String(g?.type || 'normal').toLowerCase();
      const type =
        typeRaw === 'lucky'
          ? GiftType.LUCKY
          : typeRaw === 'combo'
            ? GiftType.COMBO
            : typeRaw === 'premium'
              ? GiftType.PREMIUM
              : GiftType.NORMAL;
      const category = String(g?.category || type || 'normal')
        .trim()
        .toLowerCase()
        .slice(0, 32);
      const lucky =
        type === GiftType.LUCKY || g?.lucky === true
          ? {
              mode: 'multiplier' as const,
              minMultiplier: 0.2,
              maxMultiplier: 20,
              winChance: 0.35,
            }
          : null;

      // Match by name — never overwrite gifts that already have real video animation.
      let existing = await this.giftsRepo.findOne({ where: { name } });
      if (existing) {
        const existingAnim = String(existing.animationUrl || '').toLowerCase();
        const isVideoGift =
          existingAnim.endsWith('.mp4') ||
          existingAnim.endsWith('.webm') ||
          existingAnim.endsWith('.mov') ||
          existingAnim.includes('.mp4?') ||
          existingAnim.includes('.webm?');
        if (isVideoGift) {
          // Keep video gifts untouched.
          continue;
        }
        let dirty = false;
        if (existing.iconUrl !== iconUrl) {
          existing.iconUrl = iconUrl;
          dirty = true;
        }
        if (!existing.animationUrl || !String(existing.animationUrl).includes('/still/')) {
          // Only set anim to still if empty / html placeholder — never clobber custom media.
          const a = String(existing.animationUrl || '').toLowerCase();
          if (!a || a.includes('runtime.html') || a.endsWith('.html')) {
            existing.animationUrl = animationUrl;
            dirty = true;
          }
        }
        if (!existing.isActive) {
          existing.isActive = true;
          dirty = true;
        }
        // Paid gifts with catalog diamondValue=0 awarded 0 diamonds (Math.min bug).
        if (
          Number(existing.diamondValue || 0) <= 0 &&
          Number(existing.coinPrice || coinPrice || 0) > 0
        ) {
          const price = Math.max(1, Number(existing.coinPrice) || coinPrice);
          existing.diamondValue = mintDiamondsPerUnit(
            price,
            0,
            type === GiftType.LUCKY ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio,
          );
          dirty = true;
        }
        if (dirty) {
          await this.giftsRepo.save(existing);
          updated += 1;
        }
        continue;
      }

      await this.giftsRepo.save(
        this.giftsRepo.create({
          name,
          description: `هدية صورة · ${code || name}`.slice(0, 255),
          iconUrl,
          animationUrl,
          coinPrice,
          diamondValue: Math.floor(
            coinPrice * (type === GiftType.LUCKY ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio),
          ),
          type,
          category,
          isActive: true,
          sortOrder: Number(g?.sortOrder) || created,
          luckyConfig: lucky,
        } as any),
      );
      created += 1;
    }

    this.log.log(
      `Still gifts merged (no wipe): created=${created}, updated=${updated}, cats=${catN}`,
    );
    return { deleted: 0, created, updated, categories: catN };
  }

  /**
   * JEHO designed packs: flag frames + premium video gifts (upsert only, no full wipe).
   * App plays media by file type: mp4 → video, gif/webp → anim, png → image.
   */
  async importJehoDesignedGifts(): Promise<{ flags: number; premium: number }> {
    const catalogPath = join(
      process.cwd(),
      'public',
      'assets',
      'gifts',
      'jeho',
      'catalog.json',
    );
    if (!existsSync(catalogPath)) {
      this.log.warn('JEHO gift catalog missing — run tools/generate_jeho_gift_assets.py');
      return { flags: 0, premium: 0 };
    }
    let raw: any;
    try {
      raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
    } catch (err) {
      this.log.warn(
        `importJehoDesignedGifts parse: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { flags: 0, premium: 0 };
    }
    const flags = Array.isArray(raw?.flags) ? raw.flags : [];
    const premium = Array.isArray(raw?.premium) ? raw.premium : [];
    let flagsN = 0;
    let premiumN = 0;

    for (const [i, c] of flags.entries()) {
      const name = String(c?.nameAr || c?.nameEn || '').trim().slice(0, 64);
      const iconUrl = String(c?.iconUrl || '').trim();
      const animationUrl = String(c?.animationUrl || '').trim();
      if (!name || !iconUrl) continue;
      const coinPrice = Math.max(1, Number(c?.coinPrice) || 99);
      let existing = await this.giftsRepo.findOne({ where: { name } });
      if (!existing) {
        await this.giftsRepo.save(
          this.giftsRepo.create({
            name,
            description: `هدية علم متحركة · ${c?.nameEn || ''}`.trim().slice(0, 255),
            iconUrl,
            animationUrl: animationUrl || iconUrl,
            coinPrice,
            diamondValue: Math.floor(coinPrice * ECONOMY.giftDiamondRatio),
            type: GiftType.NORMAL,
            category: 'country',
            isActive: true,
            sortOrder: Number(c?.sortOrder) || 400 + i,
          } as any),
        );
        flagsN += 1;
        continue;
      }
      let dirty = false;
      if (existing.iconUrl !== iconUrl) {
        existing.iconUrl = iconUrl;
        dirty = true;
      }
      if (animationUrl && existing.animationUrl !== animationUrl) {
        existing.animationUrl = animationUrl;
        dirty = true;
      }
      if ((existing as any).category !== 'country') {
        (existing as any).category = 'country';
        dirty = true;
      }
      if (!existing.isActive) {
        existing.isActive = true;
        dirty = true;
      }
      if (dirty) await this.giftsRepo.save(existing);
      flagsN += 1;
    }

    for (const [i, g] of premium.entries()) {
      const name = String(g?.nameAr || g?.nameEn || '').trim().slice(0, 64);
      const iconUrl = String(g?.iconUrl || '').trim();
      const animationUrl = String(g?.animationUrl || g?.previewUrl || '').trim();
      if (!name || !iconUrl) continue;
      const coinPrice = Math.max(1, Number(g?.coinPrice) || 999);
      let existing = await this.giftsRepo.findOne({ where: { name } });
      if (!existing) {
        await this.giftsRepo.save(
          this.giftsRepo.create({
            name,
            description: `هدية فيديو · ${g?.nameEn || ''}`.trim().slice(0, 255),
            iconUrl,
            animationUrl: animationUrl || iconUrl,
            coinPrice,
            diamondValue: Math.floor(coinPrice * ECONOMY.giftDiamondRatio),
            type: GiftType.PREMIUM,
            category: 'premium',
            isActive: true,
            sortOrder: Number(g?.sortOrder) || 50 + i,
          } as any),
        );
        premiumN += 1;
        continue;
      }
      let dirty = false;
      if (existing.iconUrl !== iconUrl) {
        existing.iconUrl = iconUrl;
        dirty = true;
      }
      if (animationUrl && existing.animationUrl !== animationUrl) {
        existing.animationUrl = animationUrl;
        dirty = true;
      }
      if ((existing as any).category !== 'premium') {
        (existing as any).category = 'premium';
        dirty = true;
      }
      if (existing.type !== GiftType.PREMIUM) {
        existing.type = GiftType.PREMIUM;
        dirty = true;
      }
      if (!existing.isActive) {
        existing.isActive = true;
        dirty = true;
      }
      if (dirty) await this.giftsRepo.save(existing);
      premiumN += 1;
    }

    this.log.log(
      `JEHO designed gifts synced (flags=${flagsN}, premium video=${premiumN})`,
    );
    return { flags: flagsN, premium: premiumN };
  }

  /**
   * Clone mall entry effects (الدخولية) into the gift panel as sendable video gifts.
   * Reuses same preview/animation URLs — plays via the gift effect queue in-room.
   * Idempotent: tagged by description `entry_code:<code>`.
   */
  async importEntryEffectsAsGifts(): Promise<{
    created: number;
    updated: number;
    total: number;
    source: 'db' | 'catalog_json' | 'empty';
  }> {
    // Ensure premium tab exists.
    let cat = await this.categoriesRepo.findOne({ where: { key: 'premium' } });
    if (!cat) {
      const createdCat = this.categoriesRepo.create({
        key: 'premium',
        labelAr: 'مميز',
        labelEn: 'Premium',
        sortOrder: 3,
        isActive: true,
      });
      cat = (await this.categoriesRepo.save(createdCat)) as GiftCategory;
    } else if (!cat.isActive) {
      cat.isActive = true;
      await this.categoriesRepo.save(cat);
    }

    type EntrySeed = {
      code: string;
      name: string;
      previewUrl: string;
      animationUrl: string | null;
      coinPrice: number;
      sortOrder: number;
    };

    let seeds: EntrySeed[] = [];
    let source: 'db' | 'catalog_json' | 'empty' = 'empty';

    try {
      const rows = await this.cosmeticsRepo.find({
        where: { type: CosmeticType.ENTRY_EFFECT },
        order: { sortOrder: 'ASC' },
      });
      for (const row of rows) {
        if (!row?.code || !row?.previewUrl) continue;
        if (row.isActive === false) continue;
        seeds.push({
          code: String(row.code).slice(0, 64),
          name: String(row.name || row.code).trim(),
          previewUrl: String(row.previewUrl).trim(),
          animationUrl: row.animationUrl ? String(row.animationUrl).trim() : null,
          coinPrice: Math.max(0, Number(row.coinPrice) || 0),
          sortOrder: Number(row.sortOrder) || 0,
        });
      }
      if (seeds.length) source = 'db';
    } catch (err) {
      this.log.warn(
        `importEntryEffectsAsGifts DB read: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (!seeds.length) {
      const catalogPath = join(
        process.cwd(),
        'public',
        'assets',
        'cosmetics',
        'catalog.json',
      );
      if (existsSync(catalogPath)) {
        try {
          const raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
          const items = Array.isArray(raw?.items) ? raw.items : [];
          for (const it of items) {
            if (String(it?.type || '') !== 'entry_effect') continue;
            const code = String(it?.code || '').trim();
            const previewUrl = String(it?.previewUrl || '').trim();
            if (!code || !previewUrl) continue;
            seeds.push({
              code: code.slice(0, 64),
              name: String(it?.name || code).trim(),
              previewUrl,
              animationUrl: it?.animationUrl
                ? String(it.animationUrl).trim()
                : null,
              coinPrice: Math.max(0, Number(it?.coinPrice) || 0),
              sortOrder: Number(it?.sortOrder) || 0,
            });
          }
          if (seeds.length) source = 'catalog_json';
        } catch (err) {
          this.log.warn(
            `importEntryEffectsAsGifts catalog: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    if (!seeds.length) {
      return { created: 0, updated: 0, total: 0, source };
    }

    // Load all gifts once for matching by tag / animation.
    const allGifts = await this.giftsRepo.find();
    const byTag = new Map<string, Gift>();
    const byAnim = new Map<string, Gift>();
    for (const g of allGifts) {
      const desc = String(g.description || '');
      const m = /entry_code:([a-zA-Z0-9_\-]+)/.exec(desc);
      if (m?.[1]) byTag.set(m[1], g);
      const anim = String(g.animationUrl || g.iconUrl || '')
        .split('?')[0]
        .trim();
      if (anim) byAnim.set(anim, g);
    }

    let created = 0;
    let updated = 0;
    let i = 0;
    for (const seed of seeds) {
      i += 1;
      const animRaw = (seed.animationUrl || seed.previewUrl || '').trim();
      if (!animRaw) continue;
      const preview = seed.previewUrl || animRaw;
      // Gift label: drop Arabic "دخول " prefix so the panel reads like a gift product.
      let giftName = seed.name
        .replace(/^دخول\s*[·•\-]?\s*/i, '')
        .replace(/^entry\s+/i, '')
        .trim();
      if (!giftName) giftName = seed.code;
      giftName = giftName.slice(0, 64);

      const coinPrice = Math.max(
        99,
        Math.min(999999, seed.coinPrice > 0 ? seed.coinPrice : 999),
      );
      const diamondValue = mintDiamondsPerUnit(
        coinPrice,
        recommendedGiftDiamonds(coinPrice, false),
        ECONOMY.giftDiamondRatio,
      );
      const tag = `entry_code:${seed.code}`;
      const desc = `هدية دخولية · ${tag}`.slice(0, 255);
      const animKey = animRaw.split('?')[0].trim();

      let existing = byTag.get(seed.code) || byAnim.get(animKey) || null;
      if (!existing) {
        const createdGift = this.giftsRepo.create({
          name: giftName,
          description: desc,
          iconUrl: preview,
          animationUrl: animRaw,
          coinPrice,
          diamondValue,
          type: GiftType.PREMIUM,
          category: 'premium',
          isActive: true,
          sortOrder: 5000 + (seed.sortOrder || i),
        } as Partial<Gift>);
        const row = (await this.giftsRepo.save(createdGift)) as Gift;
        byTag.set(seed.code, row);
        byAnim.set(animKey, row);
        created += 1;
        continue;
      }

      let dirty = false;
      if (existing.iconUrl !== preview) {
        existing.iconUrl = preview;
        dirty = true;
      }
      if (existing.animationUrl !== animRaw) {
        existing.animationUrl = animRaw;
        dirty = true;
      }
      // Keep admin-edited prices; only fill if zero/missing.
      if (!existing.coinPrice || existing.coinPrice <= 0) {
        existing.coinPrice = coinPrice;
        existing.diamondValue = diamondValue;
        dirty = true;
      }
      if ((existing as any).category !== 'premium') {
        (existing as any).category = 'premium';
        dirty = true;
      }
      if (existing.type !== GiftType.PREMIUM) {
        existing.type = GiftType.PREMIUM;
        dirty = true;
      }
      if (!String(existing.description || '').includes(tag)) {
        existing.description = desc;
        dirty = true;
      }
      if (!existing.isActive) {
        existing.isActive = true;
        dirty = true;
      }
      if (dirty) {
        await this.giftsRepo.save(existing);
        updated += 1;
      }
    }

    this.log.log(
      `Entry effects → gifts: created=${created} updated=${updated} total=${seeds.length} source=${source}`,
    );
    return { created, updated, total: seeds.length, source };
  }

  /** Public Mikoo country flags → gift tab "دولة" (does not need listV3 ticket). */
  private async importMikooCountryGiftsFile() {
    const countriesPath = join(
      process.cwd(),
      'public',
      'assets',
      'gifts',
      'mikoo',
      'countries.json',
    );
    if (!existsSync(countriesPath)) return;
    let items: any[] = [];
    try {
      const raw = JSON.parse(readFileSync(countriesPath, 'utf8'));
      items = Array.isArray(raw?.items) ? raw.items : [];
    } catch {
      return;
    }
    if (!items.length) return;

    let upserted = 0;
    for (const [i, c] of items.entries()) {
      const nameAr = String(c?.nameAr || c?.name || '').trim();
      const iconUrl = String(c?.icon || '').trim();
      if (!nameAr || !iconUrl) continue;
      const name = `علم ${nameAr}`.slice(0, 120);
      let existing = await this.giftsRepo.findOne({ where: { name } });
      const coinPrice = 99;
      if (!existing) {
        await this.giftsRepo.save(
          this.giftsRepo.create({
            name,
            description: `هدية علم دولة · ${c?.short || ''}`.trim(),
            iconUrl,
            animationUrl: '/visual-system/runtime.html',
            coinPrice,
            diamondValue: Math.floor(coinPrice * ECONOMY.giftDiamondRatio),
            type: GiftType.NORMAL,
            category: 'country',
            isActive: true,
            sortOrder: 400 + i,
          } as any),
        );
        upserted += 1;
        continue;
      }
      let dirty = false;
      if (existing.iconUrl !== iconUrl) {
        existing.iconUrl = iconUrl;
        dirty = true;
      }
      if ((existing as any).category !== 'country') {
        (existing as any).category = 'country';
        dirty = true;
      }
      if (!existing.isActive) {
        existing.isActive = true;
        dirty = true;
      }
      if (dirty) await this.giftsRepo.save(existing);
      upserted += 1;
    }
    if (upserted > 0) this.log.log(`Mikoo country gifts synced (${upserted} rows)`);
  }

  private async importMikooGiftCatalogFile() {
    const catalogPath = join(process.cwd(), 'public', 'assets', 'gifts', 'mikoo', 'catalog.json');
    if (!existsSync(catalogPath)) return;
    let items: any[] = [];
    try {
      const raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
      items = Array.isArray(raw?.items) ? raw.items : [];
    } catch {
      return;
    }
    if (!items.length) return;

    let upserted = 0;
    for (const item of items) {
      const name = String(item.name || '').trim();
      const iconUrl = String(item.iconUrl || '').trim();
      if (!name || !iconUrl) continue;
      const category = String(item.category || 'normal');
      const typeRaw = String(item.type || 'normal').toLowerCase();
      const type =
        typeRaw === 'lucky'
          ? GiftType.LUCKY
          : typeRaw === 'premium'
            ? GiftType.PREMIUM
            : typeRaw === 'combo'
              ? GiftType.COMBO
              : GiftType.NORMAL;
      const coinPrice = Math.max(0, Number(item.coinPrice) || 0);
      let existing = await this.giftsRepo.findOne({ where: { name } });
      if (!existing) {
        await this.giftsRepo.save(
          this.giftsRepo.create({
            name,
            description: `مستورد (${category})`,
            iconUrl,
            animationUrl: item.animationUrl || '/visual-system/runtime.html',
            coinPrice,
            diamondValue: Math.floor(
              coinPrice * (type === GiftType.LUCKY ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio),
            ),
            type,
            category,
            isActive: true,
            sortOrder: 1000 + upserted,
            luckyConfig:
              type === GiftType.LUCKY
                ? { winChance: 0.1, minMultiplier: 1, maxMultiplier: 5 }
                : null,
          } as any),
        );
        upserted += 1;
        continue;
      }
      // Keep coinPrice from DB — catalog file must not overwrite dashboard prices.
      existing.iconUrl = iconUrl;
      existing.animationUrl = item.animationUrl || existing.animationUrl;
      (existing as any).category = category;
      existing.type = type;
      existing.isActive = true;
      await this.giftsRepo.save(existing);
      upserted += 1;
    }
    if (upserted > 0) this.log.log(`Mikoo gift catalog synced (${upserted} rows)`);
  }

  private async assertGiftTarget(dto: SendGiftDto, allowSelfTarget = false) {
    // Chat / DM gifts: no room — only verify the receiver exists.
    if (!dto.roomId) {
      const receiver = await this.usersRepo.findOne({ where: { id: dto.receiverId } });
      if (!receiver) throw new NotFoundException('Receiver not found');
      return;
    }
    const room = await this.roomsRepo.findOne({ where: { id: dto.roomId } });
    if (!room) throw new NotFoundException('Room not found');
    // Dashboard-enabled self-gifting works even when the sender is alone and has no mic seat.
    if (allowSelfTarget) return;
    const rid = String(dto.receiverId || '');
    // Live host on stage (seat 0 / activeHost / owner) is always giftable.
    const isLiveHost =
      (!!room.hostId && String(room.hostId) === rid) ||
      (!!room.cohostId && String(room.cohostId) === rid) ||
      (!!room.activeHostId && String(room.activeHostId) === rid);
    if (isLiveHost) return;

    const seated = await this.seatsRepo.findOne({
      where: [
        { roomId: dto.roomId, userId: dto.receiverId },
        { roomId: dto.roomId, isHostSeat: true, userId: dto.receiverId },
      ],
    });
    if (seated) return;

    throw new BadRequestException('Receiver is not in this room');
  }

  /**
   * Server-authoritative lucky-gift roll. Probabilities are percentages per band;
   * the unallocated remainder is a complete loss (X0). Multipliers are integers.
   * Settings are read from the database on every send so dashboard changes apply
   * to the next operation without a process restart.
   */
  private async rollLuckyPayout(totalCoins: number, giftId: string): Promise<LuckyRoll> {
    const config = await this.getLuckyGiftOddsConfig();
    const override = config.giftOverrides?.[giftId];
    if (!config.enabled || override?.enabled === false) {
      return { luckyMultiplier: null, luckyCoinsWon: 0 };
    }
    const bands = override?.bands?.length ? override.bands : config.bands;
    const stake = Math.max(0, Math.floor(Number(totalCoins) || 0));
    if (bands.some(band => stake * band.maxMultiplier > Number.MAX_SAFE_INTEGER)) {
      throw new BadRequestException('قيمة الهدية مع أعلى مضاعف تتجاوز دقة الحساب الآمنة؛ خفّض المضاعف أو قيمة الإرسال');
    }
    const roll = randomInt(0, 100_000) / 1_000;
    let cumulative = 0;
    for (const band of bands) {
      cumulative += band.probability;
      if (roll < cumulative) {
        const min = Math.max(1, Math.floor(band.minMultiplier));
        const max = Math.max(min, Math.floor(band.maxMultiplier));
        const multiplier = randomInt(min, max + 1);
        return {
          luckyMultiplier: multiplier,
          luckyCoinsWon: Math.max(0, Math.floor(stake * multiplier)),
        };
      }
    }
    return { luckyMultiplier: null, luckyCoinsWon: 0 };
  }

  private normalizeLuckyOddsConfig(input: any): LuckyOddsConfig {
    if (!input || typeof input !== 'object') throw new BadRequestException('إعدادات هدايا الحظ غير صالحة');
    const maxMultiplier = Math.floor(Number(input.maxMultiplier));
    if (!Number.isFinite(maxMultiplier) || maxMultiplier < 1 || maxMultiplier > 1_000_000) {
      throw new BadRequestException('أعلى مضاعف يجب أن يكون بين X1 وX1,000,000');
    }
    const normalizeBands = (raw: any, label: string): LuckyOddsBand[] => {
      if (!Array.isArray(raw) || raw.length < 1 || raw.length > 100) {
        throw new BadRequestException(label + ': أضف نطاقاً واحداً على الأقل (بحد أقصى 100 نطاق)');
      }
      const bands = raw.map((item: any) => {
        const minMultiplier = Math.floor(Number(item?.minMultiplier));
        const maxBandMultiplier = Math.floor(Number(item?.maxMultiplier));
        const probability = Number(item?.probability);
        if (!Number.isInteger(minMultiplier) || !Number.isInteger(maxBandMultiplier) ||
            minMultiplier < 1 || maxBandMultiplier < minMultiplier || maxBandMultiplier > 1_000_000 ||
            !Number.isFinite(probability) || probability < 0 || probability > 100) {
          throw new BadRequestException(label + ': نطاق مضاعف أو نسبة غير صالحة');
        }
        if (maxBandMultiplier > maxMultiplier) throw new BadRequestException(label + ': يوجد نطاق أعلى من الحد الأعلى للمضاعف');
        return { minMultiplier, maxMultiplier: maxBandMultiplier, probability: Math.round(probability * 10000) / 10000 };
      }).sort((a, b) => a.minMultiplier - b.minMultiplier);
      for (let i = 1; i < bands.length; i++) {
        if (bands[i].minMultiplier <= bands[i - 1].maxMultiplier) {
          throw new BadRequestException(label + ': نطاقات المضاعفات لا يجوز أن تتداخل');
        }
      }
      if (bands.reduce((sum, band) => sum + band.probability, 0) > 100.000001) {
        throw new BadRequestException(label + ': مجموع احتمالات الفوز لا يجوز أن يتجاوز 100%');
      }
      return bands;
    };
    const bands = normalizeBands(input.bands, 'الاحتمالات العامة');
    const giftOverrides: Record<string, LuckyGiftOverride> = {};
    const rawOverrides = input.giftOverrides && typeof input.giftOverrides === 'object' ? input.giftOverrides : {};
    for (const [giftId, raw] of Object.entries(rawOverrides)) {
      if (!giftId || !raw || typeof raw !== 'object') continue;
      const entry = raw as any;
      giftOverrides[giftId] = {
        enabled: entry.enabled !== false,
        bands: normalizeBands(entry.bands, 'إعدادات الهدية ' + giftId),
      };
    }
    return { enabled: input.enabled !== false, maxMultiplier, bands, giftOverrides };
  }

  async getLuckyGiftOddsConfig(): Promise<LuckyOddsConfig> {
    const row = await this.settingsRepo.findOne({ where: { key: 'lucky_gift_odds_config_v1' } });
    if (!row) return { ...DEFAULT_LUCKY_ODDS_CONFIG, bands: [...DEFAULT_LUCKY_ODDS_CONFIG.bands], giftOverrides: {} };
    try { return this.normalizeLuckyOddsConfig(JSON.parse(row.value)); }
    catch {
      this.log.error('Invalid lucky gift odds config; using safe defaults');
      return { ...DEFAULT_LUCKY_ODDS_CONFIG, bands: [...DEFAULT_LUCKY_ODDS_CONFIG.bands], giftOverrides: {} };
    }
  }

  async getLuckyGiftOddsDashboard() {
    const [config, gifts, audit] = await Promise.all([
      this.getLuckyGiftOddsConfig(),
      this.giftsRepo.find({ where: { type: GiftType.LUCKY }, order: { sortOrder: 'ASC', coinPrice: 'ASC' } }),
      this.settingsRepo.findOne({ where: { key: 'lucky_gift_odds_audit_v1' } }),
    ]);
    let auditRows: any[] = [];
    try { auditRows = audit ? JSON.parse(audit.value) : []; } catch {}
    let recentResults: any[] = [];
    let stats: any = { totalSends: 0, totalGiftCoins: 0, winCount: 0, lossCount: 0, totalPayout: 0 };
    try {
      const rows = await this.dataSource.query(
        `SELECT gs.id, gs."giftId", gs."giftName", gs."senderId", gs."receiverId",
                gs.quantity, gs."totalCoins", gs."luckyMultiplier", gs."createdAt"
         FROM gift_sends gs INNER JOIN gifts g ON g.id = gs."giftId"
         WHERE g.type = $1 ORDER BY gs."createdAt" DESC LIMIT 100`,
        [GiftType.LUCKY],
      );
      recentResults = rows;
      const totals = await this.dataSource.query(
        `SELECT COUNT(*)::int AS "totalSends",
                COALESCE(SUM(gs."totalCoins"), 0)::bigint AS "totalGiftCoins",
                COUNT(*) FILTER (WHERE gs."luckyMultiplier" IS NOT NULL)::int AS "winCount",
                COUNT(*) FILTER (WHERE gs."luckyMultiplier" IS NULL)::int AS "lossCount",
                COALESCE(SUM(CASE WHEN gs."luckyMultiplier" IS NOT NULL
                  THEN FLOOR(gs."totalCoins" * gs."luckyMultiplier") ELSE 0 END), 0)::bigint AS "totalPayout"
         FROM gift_sends gs INNER JOIN gifts g ON g.id = gs."giftId" WHERE g.type = $1`,
        [GiftType.LUCKY],
      );
      if (totals?.[0]) stats = {
        totalSends: Number(totals[0].totalSends || 0),
        totalGiftCoins: Number(totals[0].totalGiftCoins || 0),
        winCount: Number(totals[0].winCount || 0),
        lossCount: Number(totals[0].lossCount || 0),
        totalPayout: Number(totals[0].totalPayout || 0),
      };
    } catch (error) {
      this.log.warn('Could not read lucky gift result history or aggregate stats');
    }
    return {
      config,
      gifts: gifts.map(g => ({ id: g.id, name: g.name, coinPrice: g.coinPrice, isActive: g.isActive })),
      audit: auditRows.slice(0, 200),
      recentResults,
      stats,
    };
  }

  async updateLuckyGiftOddsConfig(input: unknown, actorId: string) {
    const next = this.normalizeLuckyOddsConfig(input);
    return this.dataSource.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['jeho:lucky-gift-odds-config-v1']);
      const repo = manager.getRepository(AppSetting);
      const configKey = 'lucky_gift_odds_config_v1';
      const auditKey = 'lucky_gift_odds_audit_v1';
      const oldRow = await repo.findOne({ where: { key: configKey }, lock: { mode: 'pessimistic_write' } });
      const auditRow = await repo.findOne({ where: { key: auditKey }, lock: { mode: 'pessimistic_write' } });
      let previous: any = DEFAULT_LUCKY_ODDS_CONFIG;
      let audit: any[] = [];
      try { if (oldRow) previous = this.normalizeLuckyOddsConfig(JSON.parse(oldRow.value)); } catch {}
      try { if (auditRow) audit = JSON.parse(auditRow.value); } catch {}
      const savedConfig = oldRow ?? repo.create({ key: configKey, description: 'Dashboard-managed lucky gift odds configuration', value: '' });
      savedConfig.value = JSON.stringify(next);
      savedConfig.description = 'Dashboard-managed lucky gift odds configuration';
      await repo.save(savedConfig);
      audit.unshift({ changedAt: new Date().toISOString(), actorId: String(actorId || 'unknown'), previous, next });
      audit = audit.slice(0, 500);
      const savedAudit = auditRow ?? repo.create({ key: auditKey, description: 'Lucky gift odds change audit log', value: '' });
      savedAudit.value = JSON.stringify(audit);
      savedAudit.description = 'Lucky gift odds change audit log';
      await repo.save(savedAudit);
      return { ok: true, config: next, auditCount: audit.length, appliedAt: new Date().toISOString() };
    });
  }

  async simulateLuckyGiftOdds(input: any) {
    const config = this.normalizeLuckyOddsConfig(input?.config ?? await this.getLuckyGiftOddsConfig());
    const giftId = String(input?.giftId || '');
    const override = giftId ? config.giftOverrides[giftId] : undefined;
    const bands = override?.bands?.length ? override.bands : config.bands;
    const iterations = Math.max(100, Math.min(100_000, Math.floor(Number(input?.iterations) || 10_000)));
    const stake = Math.max(1, Math.floor(Number(input?.giftPrice) || 1000));
    const counts: Record<string, number> = {};
    let lossCount = 0;
    let totalPayout = 0;
    if (!config.enabled || override?.enabled === false) lossCount = iterations;
    else {
      for (let i = 0; i < iterations; i++) {
        const roll = randomInt(0, 100_000) / 1_000;
        let cumulative = 0;
        let multiplier = 0;
        for (const band of bands) {
          cumulative += band.probability;
          if (roll < cumulative) {
            multiplier = randomInt(band.minMultiplier, band.maxMultiplier + 1);
            break;
          }
        }
        if (multiplier <= 0) lossCount++;
        else {
          const key = 'X' + multiplier;
          counts[key] = (counts[key] || 0) + 1;
          totalPayout += stake * multiplier;
        }
      }
    }
    return {
      iterations, giftPrice: stake, lossCount, winCount: iterations - lossCount,
      lossPercent: Number((lossCount * 100 / iterations).toFixed(2)),
      winPercent: Number(((iterations - lossCount) * 100 / iterations).toFixed(2)),
      totalSimulatedPayout: Math.floor(totalPayout),
      averagePayoutPerSend: Number((totalPayout / iterations).toFixed(2)),
      expectedReturnPercent: Number((totalPayout / (stake * iterations) * 100).toFixed(2)),
      multiplierCounts: counts,
    };
  }

  async catalog() {
    const gifts = await this.giftsRepo.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', coinPrice: 'ASC' },
    });
    // Final client-facing dedupe so the app never sees dual rows of the same art.
    // Also masks diamondValue when ECONOMY.showDiamondValueInApp is false so the
    // Play-Store build shows only the coin price under each gift. Diamonds are
    // still minted server-side on every send — this is a display mask only.
    const seen = new Set<string>();
    const out: typeof gifts = [];
    const showDiamonds = !!ECONOMY.showDiamondValueInApp;
    for (const g of gifts) {
      if (this.isLuckyBoxCatalogGift(g) || String(g.category || '').toLowerCase() === 'custom') continue;
      const effectiveCategory = String(g.category || 'normal').toLowerCase();
      const stem = this.giftArtStem(g.iconUrl) || this.giftNameKey(g.name);
      const key = effectiveCategory === 'cp'
        ? 'cp:' + String(g.id)
        : effectiveCategory + ':' + (stem || String(g.id));
      if (seen.has(key)) continue;
      seen.add(key);
      const price = Math.max(0, Math.floor(Number(g.coinPrice) || 0));
      // Category is dashboard-owned — do NOT overwrite.
      const isLucky = g.type === GiftType.LUCKY;
      const mintedDiamonds = mintDiamondsPerUnit(
        price,
        g.diamondValue,
        isLucky ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio,
      );
      // Return a lightweight clone so mutating diamondValue on the response
      // never triggers an implicit repo save.
      const view: any = { ...g };
      // Configured CB starter gifts get a dedicated gift-sheet tab without
      // changing the dashboard-owned category stored in the database.
      view.category = effectiveCategory;
      view.diamondValue = showDiamonds ? mintedDiamonds : 0;
      out.push(view);
    }
    return out;
  }

  /**
   * Active gift sheet tabs for the client — DB only (dashboard add/edit/deactivate).
   * If the admin panel has no active tabs, the client returns an empty list.
   */
  async listCategories() {
    const rows = await this.categoriesRepo.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
    const categories = rows.map((r) => ({
      id: r.id,
      key: r.key,
      labelAr: r.key === 'cp' ? 'هدايا CP' : r.labelAr,
      labelEn: r.key === 'cp' ? 'CP Gifts' : r.labelEn,
      sortOrder: r.sortOrder,
      isActive: r.isActive,
      iconUrl: (r as any).iconUrl ?? null,
    }));
    const [configuredCpGift] = await this.dataSource.query(
      "SELECT value FROM app_settings WHERE key LIKE 'cp.gift.%' LIMIT 1",
    ).catch(() => []);
    const activeCpGiftCount = await this.giftsRepo.count({ where: { category: 'cp', isActive: true } }).catch(() => 0);
    if ((configuredCpGift?.value || activeCpGiftCount > 0) && !categories.some(category => category.key === 'cp')) {
      categories.push({
        id: 'cp',
        key: 'cp',
        labelAr: 'هدايا CP',
        labelEn: 'CP Gifts',
        sortOrder: 5,
        isActive: true,
        iconUrl: null,
      });
    }
    return categories;
  }

  async listCategoriesAdmin() {
    await this.ensureDefaultGiftCategories();
    return this.categoriesRepo.find({
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
  }

  async upsertCategory(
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
    let row = id ? await this.categoriesRepo.findOne({ where: { id } }) : null;
    if (id && !row) throw new NotFoundException('Gift category not found');
    const keyRaw = (dto.key ?? row?.key ?? '').trim().toLowerCase();
    const key = keyRaw.replace(/[^a-z0-9_\-]/g, '').slice(0, 32);
    if (!key) throw new BadRequestException('category key required');
    if (!row) {
      const clash = await this.categoriesRepo.findOne({ where: { key } });
      if (clash) throw new BadRequestException('category key already exists');
      row = this.categoriesRepo.create({
        key,
        labelAr: (dto.labelAr || key).trim(),
        labelEn: dto.labelEn?.trim() || null,
        sortOrder: dto.sortOrder ?? 0,
        isActive: dto.isActive ?? true,
        iconUrl: dto.iconUrl ?? null,
      });
    } else {
      if (dto.key && key !== row.key) {
        const clash = await this.categoriesRepo.findOne({ where: { key } });
        if (clash && clash.id !== row.id) {
          throw new BadRequestException('category key already exists');
        }
        const oldKey = row.key;
        row.key = key;
        // Keep gifts pointing to the renamed tab.
        try {
          await this.giftsRepo
            .createQueryBuilder()
            .update()
            .set({ category: key })
            .where('category = :oldKey', { oldKey })
            .execute();
        } catch {
          /* column may lag */
        }
      }
      if (dto.labelAr != null) row.labelAr = dto.labelAr.trim() || row.labelAr;
      if (dto.labelEn !== undefined) row.labelEn = dto.labelEn?.trim() || null;
      if (dto.sortOrder != null) row.sortOrder = Number(dto.sortOrder) || 0;
      if (dto.isActive != null) row.isActive = !!dto.isActive;
      if (dto.iconUrl !== undefined) row.iconUrl = dto.iconUrl || null;
    }
    return this.categoriesRepo.save(row);
  }

  async deleteCategory(id: string) {
    const row = await this.categoriesRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Gift category not found');
    const total = await this.categoriesRepo.count();
    if (total <= 1) {
      throw new BadRequestException('يجب الإبقاء على فئة واحدة على الأقل');
    }
    // Move gifts off this tab so the sheet stays consistent.
    const others = await this.categoriesRepo.find({
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
    const fallback =
      others.find((c) => c.id !== row.id)?.key ||
      others.find((c) => c.key !== row.key)?.key ||
      'normal';
    try {
      await this.giftsRepo
        .createQueryBuilder()
        .update()
        .set({ category: fallback })
        .where('category = :key', { key: row.key })
        .execute();
    } catch (err) {
      this.log.warn(
        `deleteCategory reassign gifts: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await this.categoriesRepo.remove(row);
    return { ok: true, reassignedTo: fallback };
  }

  /** Dashboard-controlled self-gifting policy. Defaults to blocked for safety. */
  private async platformGiftCommissionPercent(): Promise<number> {
    try {
      const row = await this.settingsRepo.findOne({
        where: { key: 'economy.platform_commission_percent' },
      });
      const value = Number(row?.value);
      if (!Number.isFinite(value)) return 0;
      return Math.min(100, Math.max(0, value));
    } catch (err) {
      this.log.warn(
        'Platform gift commission read failed; defaulting to 0%: ' +
          (err instanceof Error ? err.message : String(err)),
      );
      return 0;
    }
  }

  async giftPolicy() {
    const [selfGiftAllowed, cannonRow] = await Promise.all([
      this.isSelfGiftBlocked().then((blocked) => !blocked),
      this.settingsRepo.findOne({ where: { key: 'lucky_gift_cannon_config' } }).catch(() => null),
    ]);
    const defaults = { enabled: true, durationSeconds: 2, soundEnabled: true };
    let cannon = defaults;
    try {
      if (cannonRow?.value) {
        const parsed = JSON.parse(cannonRow.value);
        cannon = {
          enabled: parsed.enabled !== false,
          durationSeconds: Math.max(1, Math.min(10, Math.floor(Number(parsed.durationSeconds) || 2))),
          soundEnabled: parsed.soundEnabled !== false,
        };
      }
    } catch {}
    return {
      selfGiftAllowed,
      luckyCannonEnabled: cannon.enabled,
      luckyCannonDurationSeconds: cannon.durationSeconds,
      luckyCannonSoundEnabled: cannon.soundEnabled,
    };
  }

  private async isSelfGiftBlocked(): Promise<boolean> {
    try {
      const row = await this.settingsRepo.findOne({
        where: { key: 'economy.self_gift_blocked' },
      });
      if (!row || row.value == null || row.value === '') return true;
      const value = String(row.value).trim().toLowerCase();
      return value === 'true' || value === '1' || value === 'yes' || value === 'on';
    } catch (err) {
      // Fail closed: a settings/database read failure must not enable self-gifting.
      this.log.warn(
        'Self-gift policy read failed; keeping self-gifting blocked: ' +
          (err instanceof Error ? err.message : String(err)),
      );
      return true;
    }
  }

  async getSupportChestState(roomId: string) {
    if (!roomId || !/^[0-9a-f-]{36}$/i.test(roomId)) {
      throw new BadRequestException('A valid roomId is required');
    }
    const configRow = await this.settingsRepo.findOne({ where: { key: 'support_chest_config' } });
    const defaultLevels = [
      { level: 1, title: 'الصندوق الذهبي', goalMode: 'coins', rewardDays: 0, coinTarget: 100000, diamondTarget: 0, giftCount: 1, giftCategories: ['normal', 'lucky', 'cp'], giftSelectionMode: 'all', giftIds: [], imageUrl: '', features: [], rewards: [{ type: 'coins', amount: 5000, itemId: '' }] },
      { level: 2, title: 'الصندوق الملكي', goalMode: 'coins', rewardDays: 0, coinTarget: 200000, diamondTarget: 0, giftCount: 1, giftCategories: ['normal', 'lucky', 'cp'], giftSelectionMode: 'all', giftIds: [], imageUrl: '', features: [], rewards: [{ type: 'coins', amount: 10000, itemId: '' }] },
      { level: 3, title: 'الصندوق الأسطوري', goalMode: 'coins', rewardDays: 0, coinTarget: 300000, diamondTarget: 0, giftCount: 1, giftCategories: ['normal', 'lucky', 'cp'], giftSelectionMode: 'all', giftIds: [], imageUrl: '', features: [], rewards: [{ type: 'coins', amount: 20000, itemId: '' }] },
    ];
    const defaults: any = {
      enabled: false, iconVisible: true, soundEnabled: true,
      explosionEffect: { enabled: true, mediaUrl: '', soundUrl: '', width: 100, height: 100, startX: 50, startY: 46, endX: 50, endY: 50, durationMs: 1800, opacity: 100 },
      toast: { enabled: true, backgroundUrl: '', height: 104, yOffset: 72, titleSizeSp: 17, bodySizeSp: 14, giftSizeDp: 58, showWinnerName: true },
      goalMode: 'coins',
      coinTarget: 100000, diamondTarget: 10000, giftIds: [],
      giftCategories: ['normal', 'lucky', 'cp'], giftSelectionMode: 'all',
      levels: defaultLevels, rewardType: 'none', rewardItemId: '', rewardAmount: 0, instructions: '',
    };
    let config: any = defaults;
    try {
      if (configRow?.value) {
        const parsed = JSON.parse(configRow.value);
        config = {
          ...defaults, ...parsed,
          giftSelectionMode: parsed.giftSelectionMode
            || (Array.isArray(parsed.giftIds) && parsed.giftIds.length ? 'selected' : 'all'),
        };
      }
    } catch {}
    const configuredLevels = Array.isArray(config.levels) ? config.levels.slice(0, 3) : [];
    while (configuredLevels.length < 3) {
      const next = configuredLevels.length;
      configuredLevels.push({ ...defaultLevels[next], giftCategories: [...(config.giftCategories || defaultLevels[next].giftCategories)] });
    }
    const levels = configuredLevels.map((level: any, index: number) => ({
      ...defaultLevels[index], ...level, level: index + 1,
      features: Array.isArray(level.features) ? level.features.map((x: any) => String(x || '').trim()).filter(Boolean)
        : String(level.featuresText || '').split(/\r?\n/).map((x: string) => x.trim()).filter(Boolean),
      rewards: Array.isArray(level.rewards) ? level.rewards : [],
    }));

    // Each room owns an independent progress record. Keep the historical per-room
    // key so any valid room-specific progress from older builds remains intact.
    const key = `support_chest_room:${roomId}`;
    let row = await this.settingsRepo.findOne({ where: { key } });
    if (!row) {
      await this.dataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const stateRepo = manager.getRepository(AppSetting);
        const existingRoomState = await stateRepo.findOne({
          where: { key },
          lock: { mode: 'pessimistic_write' },
        });
        if (!existingRoomState) {
          const initialState = {
            roomId, coins: 0, diamonds: 0, giftCount: 0, level: 1, cycle: 1,
          };
          await stateRepo.save(stateRepo.create({
            key,
            value: JSON.stringify(initialState),
            description: `Independent support chest progress for room ${roomId}`,
          }));
        }
      });
      row = await this.settingsRepo.findOne({ where: { key } });
    }
    let state: any = { roomId, coins: 0, diamonds: 0, giftCount: 0, level: 1, cycle: 1 };
    try { if (row?.value) state = { ...state, ...JSON.parse(row.value) }; } catch {}

    const globalAllowedCategories = Array.isArray(config.giftCategories)
      ? config.giftCategories.map(String) : ['normal', 'lucky', 'cp'];
    const globalGiftIds = Array.isArray(config.giftIds) ? config.giftIds.map(String) : [];
    const globalGiftSelectionMode = String(config.giftSelectionMode || (globalGiftIds.length ? 'selected' : 'all'));
    const allGifts = await this.giftsRepo.find({ where: { isActive: true }, order: { sortOrder: 'ASC' } as any });
    // The dashboard exposes three support-chest sections: normal, lucky and CP.
    // In the actual gift catalog, ordinary gifts use tab categories such as
    // basic/fancy/luxury/bag/friend/country/agency/premium rather than "normal".
    // Treat every non-CP, non-lucky catalog gift as a normal gift so those tabs
    // are not silently excluded from room support progress.
    const classifySupportGift = (gift: Gift): 'normal' | 'lucky' | 'cp' => {
      const rawCategory = String(gift.category || '').trim().toLowerCase();
      const rawType = String(gift.type || '').trim().toLowerCase();
      if (rawCategory === 'cp' || rawType === 'cp') return 'cp';
      if (rawType === 'lucky' || rawCategory === 'lucky') return 'lucky';
      return 'normal';
    };
    const enrichedLevels = await Promise.all(levels.map(async (level: any, index: number) => {
      const levelCategories = Array.isArray(level.giftCategories)
        ? level.giftCategories.map(String) : globalAllowedCategories;
      const allowedCategories = levelCategories.filter((category: string) => globalAllowedCategories.includes(category));
      const levelGiftIds = Array.isArray(level.giftIds) ? level.giftIds.map(String) : [];
      const levelGiftSelectionMode = String(level.giftSelectionMode || (levelGiftIds.length ? 'selected' : 'all'));
      const eligibleGifts = allGifts.filter(gift => {
        const category = classifySupportGift(gift);
        return allowedCategories.includes(category)
          && (globalGiftSelectionMode !== 'selected' || globalGiftIds.includes(String(gift.id)))
          && (levelGiftSelectionMode !== 'selected' || levelGiftIds.includes(String(gift.id)));
      }).map(gift => ({
        id: gift.id, name: gift.name, iconUrl: gift.iconUrl, animationUrl: gift.animationUrl || null,
        coinPrice: Number(gift.coinPrice) || 0, category: classifySupportGift(gift),
      }));
      const rawRewards = Array.isArray(level.rewards) ? level.rewards.filter((reward: any) => reward && String(reward.type || '') !== 'none') : [];
      const rewards = await Promise.all(rawRewards.map(async (reward: any) => {
        const type = String(reward?.type || '');
        const itemId = String(reward?.itemId || '');
        let item: any = null;
        if (type === 'frame' && itemId) item = await this.cosmeticsRepo.findOne({ where: { id: itemId } });
        else if (type === 'badge' && itemId) item = await this.dataSource.getRepository(Badge).findOne({ where: { id: itemId } });
        else if (type === 'vip' && itemId) item = await this.dataSource.getRepository(VipPlan).findOne({ where: { id: itemId } });
        else if (type === 'gift' && itemId) item = await this.giftsRepo.findOne({ where: { id: itemId } });
        return {
          type, amount: Math.max(1, Number(reward?.amount) || 1), itemId,
          name: item?.name || (type === 'coins' ? 'كوينزات' : type === 'diamonds' ? 'ماسات' : type.toUpperCase()),
          imageUrl: item?.iconUrl || item?.previewUrl || item?.imageUrl || item?.badgeUrl || item?.animationUrl || null,
          iconUrl: item?.iconUrl || null, animationUrl: item?.animationUrl || null,
        };
      }));
      return { ...level, level: index + 1, eligibleGifts, eligibleGiftCount: eligibleGifts.length, rewards, rewardCount: rewards.length };
    }));

    const levelIndex = Math.max(0, Math.min(2, Number(state.level || 1) - 1));
    const currentLevel = enrichedLevels[levelIndex];
    return {
      config: {
        ...config, levels: enrichedLevels,
        eligibleGifts: currentLevel.eligibleGifts,
        eligibleGiftCount: currentLevel.eligibleGiftCount,
        currentLevel,
      },
      state: { ...state, roomId, level: levelIndex + 1, currentLevel: currentLevel.title || ('المستوى ' + (levelIndex + 1)) },
      currentLevel,
    };
  }

  async applySupportChestGift(
    roomId: string,
    giftId: string,
    coins: number,
    diamonds: number,
    senderId: string,
    giftCategory?: string | null,
    giftType?: string | null,
    quantity = 1,
  ) {
    // Serialize contributions only within this room; other rooms never share progress.
    const key = `support_chest_room:${roomId}`;
    const result = await this.dataSource.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      const repo = manager.getRepository(AppSetting);
      const cfgRow = await repo.findOne({ where: { key: 'support_chest_config' } });
      if (!cfgRow) return null;
      let cfg: any;
      try { cfg = JSON.parse(cfgRow.value); } catch { return null; }
      if (cfg.enabled !== true) return null;
      const categoryRaw = String(giftCategory || '').trim().toLowerCase();
      const typeRaw = String(giftType || '').trim().toLowerCase();
      // Match getSupportChestState(): catalog tab names (basic, fancy, bag,
      // premium, etc.) all belong to the normal-gifts section unless explicitly
      // marked lucky or CP.
      const category = categoryRaw === 'cp' || typeRaw === 'cp' ? 'cp'
        : (typeRaw === 'lucky' || categoryRaw === 'lucky') ? 'lucky'
        : 'normal';
      const globalCategories = Array.isArray(cfg.giftCategories) ? cfg.giftCategories.map(String) : ['normal', 'lucky', 'cp'];
      if (!globalCategories.includes(category)) return null;
      const globalGiftIds = Array.isArray(cfg.giftIds) ? cfg.giftIds.map(String) : [];
      const globalGiftSelectionMode = String(cfg.giftSelectionMode || (globalGiftIds.length ? 'selected' : 'all'));
      if (globalGiftSelectionMode === 'selected' && !globalGiftIds.includes(String(giftId))) return null;
      let levels = Array.isArray(cfg.levels) ? cfg.levels.slice(0, 3) : [];
      if (!levels.length) {
        levels.push({
          level: 1, title: 'الصندوق الذهبي', goalMode: cfg.goalMode || 'coins',
          coinTarget: cfg.coinTarget || 100000, diamondTarget: cfg.diamondTarget || 0,
          giftCount: 1, giftCategories: globalCategories,
          giftSelectionMode: cfg.giftSelectionMode || (globalGiftIds.length ? 'selected' : 'all'),
          giftIds: globalGiftIds,
          rewards: [{ type: cfg.rewardType || 'coins', amount: cfg.rewardAmount || 5000, itemId: cfg.rewardItemId || '' }],
        });
      }
      const fallbackLevels = [
        { level: 1, title: 'الصندوق الذهبي', goalMode: 'coins', coinTarget: 100000, diamondTarget: 0, giftCount: 1, giftCategories: globalCategories, giftSelectionMode: 'all', giftIds: [], rewards: [{ type: 'coins', amount: 5000, itemId: '' }] },
        { level: 2, title: 'الصندوق الملكي', goalMode: 'coins', coinTarget: 200000, diamondTarget: 0, giftCount: 1, giftCategories: globalCategories, giftSelectionMode: 'all', giftIds: [], rewards: [{ type: 'coins', amount: 10000, itemId: '' }] },
        { level: 3, title: 'الصندوق الأسطوري', goalMode: 'coins', coinTarget: 300000, diamondTarget: 0, giftCount: 1, giftCategories: globalCategories, giftSelectionMode: 'all', giftIds: [], rewards: [{ type: 'coins', amount: 20000, itemId: '' }] },
      ];
      while (levels.length < 3) levels.push({ ...fallbackLevels[levels.length] });
      let row = await repo.findOne({ where: { key } });
      let state: any = { roomId, coins: 0, diamonds: 0, giftCount: 0, level: 1, cycle: 1 };
      try { if (row?.value) state = { ...state, ...JSON.parse(row.value) }; } catch {}
      let levelIndex = Math.max(0, Math.min(levels.length - 1, Number(state.level || 1) - 1));
      state.level = levelIndex + 1;
      const levelCfg = levels[levelIndex];
      const allowedCategories = (Array.isArray(levelCfg.giftCategories)
        ? levelCfg.giftCategories.map(String) : globalCategories).filter(value => globalCategories.includes(value));
      const configuredLevelGiftIds = Array.isArray(levelCfg.giftIds) ? levelCfg.giftIds.map(String) : [];
      const levelGiftSelectionMode = String(levelCfg.giftSelectionMode || (configuredLevelGiftIds.length ? 'selected' : 'all'));
      const levelGiftIds = configuredLevelGiftIds;
      if (!allowedCategories.includes(category)
          || (levelGiftSelectionMode === 'selected' && !levelGiftIds.includes(String(giftId)))) return null;
      state.coins = (Number(state.coins) || 0) + Math.max(0, Number(coins) || 0);
      state.diamonds = (Number(state.diamonds) || 0) + Math.max(0, Number(diamonds) || 0);
      state.giftCount = (Number(state.giftCount) || 0) + Math.max(1, Math.floor(Number(quantity) || 1));
      state.lastSenderId = senderId;
      state.updatedAt = new Date().toISOString();
      const mode = String(levelCfg.goalMode || cfg.goalMode || 'coins');
      const coinTarget = Math.max(0, Number(levelCfg.coinTarget ?? cfg.coinTarget) || 0);
      const diamondTarget = Math.max(0, Number(levelCfg.diamondTarget ?? cfg.diamondTarget) || 0);
      // In "both" mode a zero target means that currency is not required.
      // Keep this identical to support-chest.html, which treats a zero side as 100%.
      const coinReached = coinTarget > 0 && state.coins >= coinTarget;
      const diamondReached = diamondTarget > 0 && state.diamonds >= diamondTarget;
      const coinTargetSatisfied = coinTarget <= 0 || coinReached;
      const diamondTargetSatisfied = diamondTarget <= 0 || diamondReached;
      const countReached = state.giftCount >= Math.max(1, Number(levelCfg.giftCount) || 1);
      const targetReached = mode === 'both'
        ? coinTargetSatisfied && diamondTargetSatisfied
        : mode === 'diamonds' ? diamondReached : coinReached;
      state.goalReached = targetReached && countReached;
      const contributor = await manager.getRepository(User).findOne({ where: { id: senderId } });
      const contribution = {
        senderId, senderName: contributor?.displayName || contributor?.username || 'مستخدم',
        roomId, level: levelIndex + 1, levelTitle: levelCfg.title || ('المستوى ' + (levelIndex + 1)),
        coins: state.coins, diamonds: state.diamonds, giftCount: state.giftCount,
        goalReached: state.goalReached, cycle: Math.max(1, Number(state.cycle) || 1),
      };
      let opened: any = null;
      if (state.goalReached) {
        const rewards = Array.isArray(levelCfg.rewards)
          ? levelCfg.rewards.filter((entry: any) => entry && String(entry.type || '') !== 'none')
          : [];
        // An empty reward list must not block the completed level from opening.
        // The room still receives the opening event and the next level can start.
        // Every reward configured for this level is granted to the final contributor.
        const granted: any[] = [];
        for (let rewardIndex = 0; rewardIndex < rewards.length; rewardIndex++) {
          const reward = rewards[rewardIndex];
        {
          const rewardType = String(reward.type || '');
          const amount = Math.max(1, Math.floor(Number(reward.amount) || 1));
          const itemId = String(reward.itemId || '').trim();
          const rewardDays = Math.max(0, Math.min(3650, Math.floor(Number(reward.durationDays ?? levelCfg.rewardDays) || 0)));
          const rewardExpiresAt = rewardDays > 0 ? new Date(Date.now() + rewardDays * 24 * 60 * 60 * 1000) : null;
          if (rewardType === 'coins' || rewardType === 'diamonds') {
            const walletRepo = manager.getRepository(Wallet);
            const wallet = await walletRepo.findOne({ where: { userId: senderId }, lock: { mode: 'pessimistic_write' } });
            if (!wallet) throw new BadRequestException('Support chest winner wallet not found');
            if (rewardType === 'coins') wallet.coins = Number(wallet.coins || 0) + amount;
            else wallet.diamonds = Number(wallet.diamonds || 0) + amount;
            await walletRepo.save(wallet);
            await manager.getRepository(WalletTransaction).save(manager.getRepository(WalletTransaction).create({
              userId: senderId, type: TransactionType.ADMIN_ADJUST,
              currency: rewardType === 'coins' ? CurrencyType.COINS : CurrencyType.DIAMONDS,
              amount, balanceAfter: rewardType === 'coins' ? Number(wallet.coins) : Number(wallet.diamonds),
              referenceType: 'support_chest_reward',
              referenceId: 'support_chest:' + roomId + ':' + String(state.cycle || 1) + ':' + String(levelIndex + 1) + ':' + rewardIndex,
              description: 'JEHO support chest reward',
              metadata: { roomId, cycle: state.cycle || 1, giftId, level: levelIndex + 1 },
            }));
            granted.push({ type: rewardType, amount, name: rewardType === 'coins' ? 'كوينزات' : 'ماسات' });
          } else if (rewardType === 'frame') {
            if (!itemId) throw new BadRequestException('Support chest frame reward requires an item ID');
            const cosmetic = await manager.getRepository(Cosmetic).findOne({ where: { id: itemId, isActive: true } });
            if (!cosmetic) throw new BadRequestException('Support chest frame reward is not active');
            const ownership = manager.getRepository(UserCosmetic);
            const owned = await ownership.findOne({ where: { userId: senderId, cosmeticId: cosmetic.id } });
            if (!owned) await ownership.save(ownership.create({ userId: senderId, cosmeticId: cosmetic.id, equipped: false, expiresAt: rewardExpiresAt }));
            else if (rewardDays <= 0) { if (owned.expiresAt) { owned.expiresAt = null; await ownership.save(owned); } }
            else if (owned.expiresAt) { owned.expiresAt = new Date(Math.max(Date.now(), new Date(owned.expiresAt).getTime()) + rewardDays * 24 * 60 * 60 * 1000); await ownership.save(owned); }
            granted.push({ type: 'frame', itemId: cosmetic.id, name: cosmetic.name, imageUrl: cosmetic.previewUrl || null });
          } else if (rewardType === 'badge') {
            if (!itemId) throw new BadRequestException('Support chest badge reward requires an item ID');
            const badge = await manager.getRepository(Badge).findOne({ where: { id: itemId, isActive: true } });
            if (!badge) throw new BadRequestException('Support chest badge reward is not active');
            const ownership = manager.getRepository(UserBadge);
            const owned = await ownership.findOne({ where: { userId: senderId, badgeId: badge.id } });
            if (!owned) await ownership.save(ownership.create({ userId: senderId, badgeId: badge.id, grantedByAdminId: null, source: 'support_chest', expiresAt: rewardExpiresAt }));
            else if (rewardDays <= 0) { if (owned.expiresAt) { owned.expiresAt = null; await ownership.save(owned); } }
            else if (owned.expiresAt) { owned.expiresAt = new Date(Math.max(Date.now(), new Date(owned.expiresAt).getTime()) + rewardDays * 24 * 60 * 60 * 1000); await ownership.save(owned); }
            granted.push({ type: 'badge', itemId: badge.id, name: badge.name, imageUrl: badge.imageUrl || null });
          } else if (rewardType === 'gift') {
            if (!itemId) throw new BadRequestException('Support chest gift reward requires a gift ID');
            const gift = await manager.getRepository(Gift).findOne({ where: { id: itemId, isActive: true } });
            if (!gift) throw new BadRequestException('Support chest gift reward is not active');
            // Persist the free prize in gift history as a self-delivered system reward.
            await manager.getRepository(GiftSend).save(manager.getRepository(GiftSend).create({
              giftId: gift.id, giftName: gift.name, giftIconUrl: gift.iconUrl || null,
              senderId, receiverId: senderId, roomId,
              quantity: amount, comboCount: amount, totalCoins: 0, diamondsAwarded: 0,
              luckyMultiplier: null,
              expiresAt: rewardExpiresAt,
            }));
            granted.push({
              type: 'gift', itemId: gift.id, amount, name: gift.name,
              imageUrl: gift.iconUrl || gift.animationUrl || null,
              iconUrl: gift.iconUrl || null, animationUrl: gift.animationUrl || null,
            });
          } else if (rewardType === 'vip') {
            if (!itemId) throw new BadRequestException('Support chest VIP reward requires a VIP plan ID');
            const plan = await manager.getRepository(VipPlan).findOne({ where: { id: itemId, isActive: true } });
            if (!plan) throw new BadRequestException('Support chest VIP plan is not active');
            const startsAt = new Date();
            const expiresAt = new Date(startsAt.getTime() + amount * 24 * 60 * 60 * 1000);
            const userVipRepo = manager.getRepository(UserVip);
            const active = await userVipRepo.findOne({ where: { userId: senderId, isActive: true, expiresAt: MoreThan(new Date()) } });
            if (active) {
              active.expiresAt = new Date(Math.max(Date.now(), new Date(active.expiresAt).getTime()) + amount * 24 * 60 * 60 * 1000);
              if (Number(plan.level) >= Number(active.level || 0)) {
                active.level = Number(plan.level) || Number(active.level) || 0;
                active.vipPlanId = plan.id;
              }
              await userVipRepo.save(active);
            } else {
              await userVipRepo.save(userVipRepo.create({
                userId: senderId, vipPlanId: plan.id, level: plan.level,
                startsAt, expiresAt, isActive: true,
              }));
            }
            granted.push({ type: 'vip', amount, itemId: plan.id, name: plan.name, imageUrl: plan.badgeUrl || null });
          } else if (rewardType === 'none') {
            granted.push({ type: 'none', amount: 0, name: 'بدون مكافأة' });
          } else {
            throw new BadRequestException('Unsupported support chest reward type: ' + rewardType);
          }
          }
        }
        const winner = await manager.getRepository(User).findOne({ where: { id: senderId } });
        opened = {
          winnerId: senderId,
          winnerName: winner?.displayName || winner?.username || 'مستخدم',
          roomId, level: levelIndex + 1, cycle: Math.max(1, Number(state.cycle) || 1), levelTitle: levelCfg.title || ('المستوى ' + (levelIndex + 1)),
          rewards: granted, giftId, category, soundEnabled: cfg.soundEnabled !== false,
        };
        state.lastWinnerId = senderId;
        state.lastWinnerName = opened.winnerName;
        state.lastRewards = granted;
        state.lastReward = granted[0] || null;
        state.lastRewardType = granted[0]?.type || 'none';
        state.lastRewardAmount = granted[0]?.amount || 1;
        state.lastGiftId = giftId;
        state.coins = 0; state.diamonds = 0; state.giftCount = 0;
        state.goalReached = false;
        state.rewardPending = false;
        const next = levelIndex + 2;
        if (next > levels.length) {
          state.level = 1;
          state.cycle = Math.max(1, Number(state.cycle) || 1) + 1;
        } else {
          state.level = next;
        }
      }
      if (row) { row.value = JSON.stringify(state); await repo.save(row); }
      else await repo.save(repo.create({ key, value: JSON.stringify(state), description: `Independent support chest progress for room ${roomId}` }));
      return { config: cfg, state, opened, contribution };
    });
    if (result) {
      // Progress, level transitions, chest openings and reward animations are room-local.
      const targetRoomIds = [roomId];
      const at = new Date().toISOString();
      for (const targetRoomId of targetRoomIds) {
        const roomState = { ...result.state, roomId: targetRoomId };
        this.realtime?.emitToRoom(targetRoomId, 'room:event', {
          roomId: targetRoomId, event: 'support_chest:updated',
          payload: { config: result.config, state: roomState, contribution: result.contribution },
          at,
        });
        // Do not broadcast a live contribution toast. Progress is already included in
        // support_chest:updated; the room celebration is reserved for support_chest:opened.
        if (result.opened) {
          // One server timestamp is shared by every room member so the uploaded blast
          // video starts on the same timeline instead of 2 seconds after each client receives it.
          const playAtServerMs = Date.now() + 2500;
          this.realtime?.emitToRoom(targetRoomId, 'room:event', {
            roomId: targetRoomId, event: 'support_chest:opened',
            payload: { ...result.opened, roomId: targetRoomId, sourceRoomId: roomId, playAtServerMs },
            at,
          });
          // Dedicated room-wide blast signal for every connected room member.
          this.realtime?.emitToRoom(targetRoomId, 'room:event', {
            roomId: targetRoomId, event: 'support_chest:blast',
            payload: {
              roomId: targetRoomId,
              cycle: result.opened.cycle,
              level: result.opened.level,
              eventId: result.opened.eventId || null,
              delayMs: 2500,
              playAtServerMs,
            },
            at,
          });
        }
      }
      if (result.opened) {
        const win = result.opened;
        const awardedGifts = Array.isArray(win.rewards) ? win.rewards.filter((entry: any) => entry?.type === 'gift') : [];
        if (awardedGifts.length) {
          const winnerUser = await this.usersRepo.findOne({ where: { id: win.winnerId } });
          const winnerProfile = await this.profilesRepo.findOne({ where: { userId: win.winnerId } });
          for (const awardedGift of awardedGifts) {
            const giftPayload = {
              supportChestReward: true, giftId: awardedGift.itemId,
              giftName: awardedGift.name, giftType: 'normal',
              giftIconUrl: awardedGift.iconUrl || awardedGift.imageUrl || null,
              iconUrl: awardedGift.iconUrl || awardedGift.imageUrl || null,
              animationUrl: awardedGift.animationUrl || null,
              senderId: win.winnerId, senderName: 'صندوق الدعم', senderAvatarUrl: null,
              receiverId: win.winnerId,
              receiverName: winnerUser?.displayName || winnerUser?.username || win.winnerName,
              receiverAvatarUrl: winnerUser?.avatarUrl || null,
              quantity: awardedGift.amount || 1, comboCount: awardedGift.amount || 1,
              totalCoins: 0, diamondsAwarded: 0, roomId,
              at: new Date().toISOString(),
            };
            this.realtime?.emitToUser(win.winnerId, 'gift:animation', giftPayload);
            for (const targetRoomId of targetRoomIds) {
              const roomGiftPayload = { ...giftPayload, roomId: targetRoomId };
              this.realtime?.emitToRoom(targetRoomId, 'room:event', {
                roomId: targetRoomId, event: 'gift:animation', payload: roomGiftPayload,
                from: { userId: win.winnerId }, at: giftPayload.at,
              });
              this.realtime?.emitToRoom(targetRoomId, 'room:event', {
                roomId: targetRoomId, event: 'gift:send', payload: roomGiftPayload,
                from: { userId: win.winnerId }, at: giftPayload.at,
              });
              this.realtime?.emitToRoom(targetRoomId, 'room:event', {
                roomId: targetRoomId, event: 'support_chest:reward',
                payload: { ...roomGiftPayload, profileId: winnerProfile?.userId || null },
                at: giftPayload.at,
              });
            }
          }
        }
        const rewardNames = (Array.isArray(win.rewards) ? win.rewards : [])
          .map((reward: any) => String(reward?.name || reward?.type || 'جائزة')).filter(Boolean).join('، ');
        await this.notifications?.notifyUser(
          win.winnerId, NotificationType.SYSTEM,
          '🎁 مبروك! فجّرت صندوق الدعم',
          'حصلت على: ' + (rewardNames || 'مكافآت صندوق الدعم'),
          { type: 'support_chest_reward', roomId, level: win.level, rewards: win.rewards },
        ).catch(error => this.log.warn('Support chest winner notification failed: ' + String(error?.message || error)));
      }
    }
    return result;
  }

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

  private async mysteriousRoomIdentity(userId: string | null | undefined): Promise<{ enabled: boolean; frameUrl: string | null }> {
    if (!userId) return { enabled: false, frameUrl: null };
    try {
      const rows = await this.dataSource.query(
        `SELECT u."mysteriousMode" AS "mysteriousMode", active.benefits AS benefits, active.level AS "vipLevel"
           FROM users u
           LEFT JOIN LATERAL (
             SELECT vp.benefits, uv.level
               FROM user_vips uv
               JOIN vip_plans vp ON vp.id = uv."vipPlanId"
              WHERE uv."userId" = u.id
                AND uv."isActive" = true
                AND uv."expiresAt" > NOW()
              ORDER BY uv.level DESC
              LIMIT 1
           ) active ON true
          WHERE u.id = $1
          LIMIT 1`,
        [userId],
      );
      const row = rows?.[0];
      if (!row || row.mysteriousMode !== true) return { enabled: false, frameUrl: null };
      let benefits: any = row.benefits;
      if (typeof benefits === 'string') {
        try { benefits = JSON.parse(benefits); } catch { benefits = {}; }
      }
      const currentPolicy = await this.mysteriousPolicy();
      if (currentPolicy.failed) return { enabled: false, frameUrl: null };
      const policyRow = currentPolicy.row;
      if (policyRow) {
        let policy: any = {};
        try {
          policy = typeof policyRow.value === 'string' ? JSON.parse(policyRow.value) : (policyRow.value || {});
        } catch {
          return { enabled: false, frameUrl: null };
        }
        const allowedLevels = Array.isArray(policy.eligibleVipLevels)
          ? policy.eligibleVipLevels.map(Number).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 7)
          : [];
        if (policy.enabled !== true || !allowedLevels.includes(Number(row.vipLevel))) {
          return { enabled: false, frameUrl: null };
        }
      } else if (!Array.isArray(benefits?.extra) || !benefits.extra.includes('mysterious_man')) {
        return { enabled: false, frameUrl: null };
      }
      const visuals = benefits.visuals && typeof benefits.visuals === 'object' ? benefits.visuals : {};
      return {
        enabled: true,
        frameUrl: visuals.mysteriousManFrameMode === 'user' ? null : (visuals.mysteriousManFrameUrl || null),
      };
    } catch {
      // Fail closed for presentation: don't invent an anonymous state if settings cannot be read.
      return { enabled: false, frameUrl: null };
    }
  }

  private async findPriorCannonRequest(
    senderId: string,
    requestId: string,
    receiverIds: string[],
    manager?: any,
    expected?: { giftId?: string; quantity?: number; roomId?: string; comboCount?: number },
    compareRecipients = true,
  ): Promise<any | null> {
    const sendsRepo = manager ? manager.getRepository(GiftSend) : this.sendsRepo;
    const giftsRepo = manager ? manager.getRepository(Gift) : this.giftsRepo;
    const walletsRepo = manager ? manager.getRepository(Wallet) : this.walletsRepo;
    const rows = await sendsRepo.find({ where: { requestId, senderId } });
    if (!rows.length) return null;
    const requested = [...new Set(receiverIds.map(String))].sort();
    const recorded = [...new Set(rows.map((row) => String(row.receiverId)))].sort();
    if (compareRecipients && (requested.length !== recorded.length || requested.some((id, i) => id !== recorded[i]))) {
      throw new BadRequestException('This gift request ID was already used for a different recipient list');
    }
    const first = rows[0];
    const gift = first.giftId
      ? await giftsRepo.findOne({ where: { id: first.giftId } })
      : null;
    if (expected) {
      const lucky = gift?.type === GiftType.LUCKY;
      const qty = Math.max(1, Math.min(lucky ? 177 : 99, Math.floor(Number(expected.quantity) || 1)));
      const combo = lucky ? 1 : Math.max(1, Math.min(99, Math.floor(Number(expected.comboCount) || 1)));
      const roomId = expected.roomId || null;
      const payloadMatches = rows.every((row) =>
        String(row.giftId || '') === String(expected.giftId || '') &&
        Number(row.quantity || 1) === qty &&
        Number(row.comboCount || 1) === combo &&
        (row.roomId || null) === roomId,
      );
      if (!payloadMatches) {
        throw new BadRequestException('This gift request ID was already used for a different gift payload');
      }
    }
    const wallet = await walletsRepo.findOne({ where: { userId: senderId } });
    return {
      send: first,
      sends: rows,
      gift,
      comboCount: first.comboCount,
      luckyMultiplier: first.luckyMultiplier ? Number(first.luckyMultiplier) : null,
      luckyCoinsWon: 0,
      coinPrice: Number(gift?.coinPrice || 0),
      quantity: first.quantity,
      personCount: rows.length,
      totalCoins: rows.reduce((sum, row) => sum + Number(row.totalCoins || 0), 0),
      senderBalance: Number(wallet?.coins || 0),
      success: true,
      coinsSpent: 0,
      receiverIds: rows.map((row) => row.receiverId),
      wallet: wallet ? {
        coins: Number(wallet.coins || 0),
        diamonds: Number(wallet.diamonds || 0),
        agencyDiamonds: Number((wallet as any).agencyDiamonds || 0),
        silverCoins: Number(wallet.silverCoins || 0),
        gamePoints: Number(wallet.gamePoints || 0),
      } : null,
      alreadyProcessed: true,
    };
  }

  /**
   * Serialize wallet mutations in a stable global order. Reciprocal/concurrent gifts
   * previously locked sender first and receiver second, allowing A→B and B→A to
   * deadlock. Transaction-scoped advisory locks are acquired by sorted user id
   * before any wallet row lock; this also covers overlapping all-mic sends.
   */
  private async lockGiftWalletUsers(manager: any, userIds: Array<string | null | undefined>) {
    const ids = [...new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean))].sort();
    for (const id of ids) {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        ['jeho:gift-wallet:' + id],
      );
    }
  }

  /** Retry only fully rolled-back PostgreSQL deadlock/serialization failures. */
  private async runGiftTransaction<T>(work: (manager: any) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.dataSource.transaction(work);
      } catch (error: any) {
        const code = error?.driverError?.code || error?.code;
        const retryable = code === '40P01' || code === '40001';
        if (!retryable || attempt === 2) throw error;
        this.log.warn(`Gift transaction conflict (${code}); retry ${attempt + 1}/2`);
        await new Promise((resolve) => setTimeout(resolve, 35 * (attempt + 1)));
      }
    }
    throw new Error('Gift transaction failed after retries');
  }

  async send(senderId: string, dto: SendGiftDto) {
    let selfGift = String(senderId) === String(dto.receiverId);
    let selfGiftBlocked = selfGift && (await this.isSelfGiftBlocked());
    if (selfGiftBlocked) {
      throw new BadRequestException(
        'إرسال الهدية للنفس غير مسموح حاليًا من إعدادات المنصة',
      );
    }
    if (dto.requestId) {
      const prior = await this.findPriorCannonRequest(senderId, dto.requestId, [dto.receiverId], undefined, dto);
      if (prior) return prior;
    }
    const gift = await this.giftsRepo.findOne({ where: { id: dto.giftId, isActive: true } });
    if (!gift) throw new NotFoundException('Gift not found');
    if (String(gift.category || '').toLowerCase() === 'custom') {
      const owned = await this.dataSource.query(
        `SELECT id FROM custom_gift_grants WHERE \"giftId\" = $1 AND \"userId\" = $2 AND \"revokedAt\" IS NULL AND (\"expiresAt\" IS NULL OR \"expiresAt\" > now()) LIMIT 1`,
        [gift.id, senderId],
      );
      if (!owned?.length) throw new NotFoundException('هذه الهدية غير متاحة أو انتهت صلاحيتها');
    }
    // Never redirect a single-recipient gift to a different person.
    // If the selected user left the room, reject before wallet mutation so the client
    // can refresh the seat roster and let the sender choose again.
    await this.assertGiftTarget(dto, selfGift);

    // CB/CP starter gifts are ordinary catalog gifts. The configured gift-to-type
    // mapping creates an invitation after the gift transaction commits; linked users
    // can exchange the same gift normally and receive relationship points.

    const isLucky = gift.type === GiftType.LUCKY;
    const qtyCap = isLucky ? 177 : 99;
    const qty = Math.max(1, Math.min(qtyCap, Math.floor(Number(dto.quantity) || 1)));
    // Lucky gifts never ride a client combo streak (combo ≠ مردود).
    const comboCount = isLucky
      ? 1
      : Math.max(1, Math.min(99, Math.floor(Number(dto.comboCount) || 1)));
    const coinPrice = Math.max(0, Number(gift.coinPrice) || 0);
    const totalCoins = coinPrice * qty;
    const ratioCap = isLucky ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio;
    // The optional dashboard platform percentage adjusts the mint ratio itself.
    // It must not be deducted a second time from the already-minted diamond pool:
    // the clean economy model takes platform margin at coin → diamond mint.
    // Host diamonds are minted from the dashboard ratio only. The platform's
    // internal margin is accounted for separately and must never reduce host or agency earnings.
    // Ignore stale per-gift diamondValue so a 100-coin regular gift at 100% pays 100 diamonds.
    const cappedPerUnit = String(gift.category || '').toLowerCase() === 'custom'
      ? Math.max(0, Math.floor(Number(gift.diamondValue) || 0))
      : mintDiamondsPerUnit(coinPrice, 0, ratioCap);
    // Receiver diamonds are the final distributable pool. Lucky jackpot returns coins to sender.
    const diamondsAwarded = cappedPerUnit * qty;
    let luckyMultiplier: number | null = null;
    let luckyCoinsWon = 0;

    if (isLucky) {
      const rolled = await this.rollLuckyPayout(totalCoins, gift.id);
      luckyMultiplier = rolled.luckyMultiplier;
      luckyCoinsWon = rolled.luckyCoinsWon;
    }

    // No platform commission fields are returned to gift clients.
    // The host payout and any agency bonus are independent credits.

    const sendResult = await this.runGiftTransaction(async (manager) => {
      // Lock both accounts in deterministic order before taking row-level wallet locks.
      await this.lockGiftWalletUsers(manager, [senderId, dto.receiverId]);
      const wallet = await manager.findOne(Wallet, {
        where: { userId: senderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new BadRequestException('Insufficient coins');
      // Re-check after acquiring the sender lock: concurrent retries with the same
      // requestId now return the committed result instead of reaching the unique index.
      if (dto.requestId) {
        const prior = await this.findPriorCannonRequest(
          senderId, dto.requestId, [dto.receiverId], manager, dto,
        );
        if (prior) return prior;
      }
      if (Number(wallet.coins) < totalCoins) {
        throw new BadRequestException('Insufficient coins');
      }

      wallet.coins = Number(wallet.coins) - totalCoins;
      if (luckyCoinsWon > 0) {
        wallet.coins = Number(wallet.coins) + luckyCoinsWon;
      }
      await manager.save(wallet);

      // Persist the gift row first so every wallet ledger line can reference a unique send.id
      // (uq_wallet_tx_user_reference forbids reusing agency.id for every commission).
      const send = await manager.save(
        manager.create(GiftSend, {
          giftId: gift.id,
          giftName: gift.name,
          giftIconUrl: gift.iconUrl,
          senderId,
          receiverId: dto.receiverId,
          requestId: dto.requestId || null,
          roomId: dto.roomId || null,
          quantity: qty,
          comboCount,
          totalCoins,
          diamondsAwarded,
          luckyMultiplier,
        }),
      );

      // Private platform accounting is an ADDITIONAL ledger total, never a deduction.
      // The percentage and amount stay server-side and are not included in sender/host/agency responses.
      const platformDiamonds = Math.floor(
        (diamondsAwarded * Math.min(100, Math.max(0, Number(ECONOMY.platformCommissionPercent) || 0))) / 100,
      );
      if (platformDiamonds > 0) {
        await manager.query(
          `INSERT INTO app_settings (id, key, value, description, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), 'platform_gift_revenue_diamonds', $1,
                   'Cumulative private platform gift accounting (diamonds)', now(), now())
           ON CONFLICT (key) DO UPDATE
             SET value = (COALESCE(NULLIF(app_settings.value, ''), '0')::numeric + EXCLUDED.value::numeric)::text,
                 description = EXCLUDED.description,
                 "updatedAt" = now()`,
          [String(platformDiamonds)],
        );
      }

      // ── INDEPENDENT EARNINGS: host receives the full gift value.
      // Agency commission is an additional credit, never deducted from host diamonds.
      // Platform accounting is separate, additive and never exposed to clients.
      let hostDiamonds = diamondsAwarded;
      let agentShare = 0;
      const distributableDiamonds = diamondsAwarded;
      let agencyId: string | null = null;
      let earningsStream: 'personal' | 'agency' = 'personal';

      let giftRoom: Room | null = null;
      if (dto.roomId) {
        giftRoom = await manager.findOne(Room, { where: { id: dto.roomId } });
      }
      const roomAgencyId =
        giftRoom?.agencyId ||
        (giftRoom?.roomKind === RoomKind.AGENCY ? giftRoom.agencyId : null) ||
        null;

      let membership: AgencyMember | null = null;
      if (roomAgencyId) {
        membership = await manager.findOne(AgencyMember, {
          where: {
            userId: dto.receiverId,
            agencyId: roomAgencyId,
            isActive: true,
            status: AgencyMemberStatus.ACTIVE,
          },
        });
      }

      if (membership && roomAgencyId) {
        const agency = await manager.findOne(Agency, { where: { id: roomAgencyId } });
        if (agency?.status === AgencyStatus.ACTIVE) {
          agencyId = agency.id;
          earningsStream = 'agency';
          // Dashboard commission is the single live source of truth for gift payouts.
          const ownerPct = Math.min(
            100,
            Math.max(0, Number(ECONOMY.defaultGiftSplit.agencyOwnerPercent) || 0),
          );
          // Host always receives the entire minted gift value.
          hostDiamonds = distributableDiamonds;
          // Agency commission is an independent bonus, even when the host is also the agency owner.
          agentShare = Math.floor((distributableDiamonds * ownerPct) / 100);
          if (agentShare > 0 && agency.ownerId) {
            let agentWallet = await manager.findOne(Wallet, {
              where: { userId: agency.ownerId },
              lock: { mode: 'pessimistic_write' },
            });
            if (!agentWallet) {
              agentWallet = manager.create(Wallet, { userId: agency.ownerId });
            }
            agentWallet.diamonds = Number(agentWallet.diamonds || 0) + agentShare;
            await manager.save(agentWallet);
            await manager.save(
              manager.create(WalletTransaction, {
                userId: agency.ownerId,
                type: TransactionType.GIFT_RECEIVE,
                currency: CurrencyType.DIAMONDS,
                amount: agentShare,
                balanceAfter: Number(agentWallet.diamonds || 0),
                referenceType: 'agency_commission',
                referenceId: send.id,
                description: `عمولة وكالة — ${gift.name}`,
                metadata: {
                  agencyId: agency.id,
                  giftSendId: send.id,
                  stream: 'agency',
                  roomId: dto.roomId || null,
                },
              }),
            );
          }
          await manager.increment(
            Agency,
            { id: agency.id },
            'totalDiamonds',
            distributableDiamonds + agentShare,
          );
        }
      }

      let recvWallet: Wallet = wallet;
      if (!selfGift) {
        const found = await manager.findOne(Wallet, {
          where: { userId: dto.receiverId },
          lock: { mode: 'pessimistic_write' },
        });
        recvWallet = found ?? manager.create(Wallet, { userId: dto.receiverId });
      }
      recvWallet.diamonds = Number(recvWallet.diamonds) + hostDiamonds;
      await manager.save(recvWallet);

      await manager.save(
        manager.create(WalletTransaction, {
          userId: senderId,
          type: TransactionType.GIFT_SEND,
          currency: CurrencyType.COINS,
          amount: -totalCoins,
          balanceAfter: Number(wallet.coins) - luckyCoinsWon,
          referenceType: 'gift_send',
          referenceId: send.id,
          description: `Sent ${qty}x ${gift.name}`,
        }),
      );
      if (luckyCoinsWon > 0 && luckyMultiplier) {
        await manager.save(
          manager.create(WalletTransaction, {
            userId: senderId,
            type: TransactionType.LUCKY_REWARD,
            currency: CurrencyType.COINS,
            amount: luckyCoinsWon,
            balanceAfter: Number(wallet.coins),
            referenceType: 'lucky_gift',
            referenceId: send.id,
            description: `Lucky ×${luckyMultiplier} on ${gift.name}`,
            metadata: {
              luckyMultiplier,
              giftId: gift.id,
              giftName: gift.name,
              coinPrice,
              quantity: qty,
              totalCoins,
            },
          }),
        );
      }
      await manager.save(
        manager.create(WalletTransaction, {
          userId: dto.receiverId,
          type: TransactionType.GIFT_RECEIVE,
          currency: CurrencyType.DIAMONDS,
          amount: hostDiamonds,
          balanceAfter: Number(recvWallet.diamonds),
          referenceType:
            earningsStream === 'agency' ? 'gift_receive_agency' : 'gift_receive',
          referenceId: send.id,
          description:
            earningsStream === 'agency'
              ? `هدية روم وكالة ${qty}x ${gift.name}`
              : `هدية روم شخصي ${qty}x ${gift.name}`,
          metadata: {
            ...(luckyMultiplier ? { luckyMultiplier } : {}),
            hostDiamonds,
            stream: earningsStream,
            ...(agencyId ? { agencyId, agentShare } : {}),
            roomId: dto.roomId || null,
          },
        }),
      );

      await manager.increment(UserProfile, { userId: senderId }, 'totalSentCoins', totalCoins);
      await manager.increment(
        UserProfile,
        { userId: dto.receiverId },
        'totalReceivedDiamonds',
        diamondsAwarded,
      );

      return {
        send,
        gift,
        comboCount,
        luckyMultiplier,
        luckyCoinsWon,
        coinPrice,
        quantity: qty,
        totalCoins,
        hostDiamonds,
        agentShare,
        stream: earningsStream,
        senderBalance: Number(wallet.coins),
        receiverDiamonds: Number(recvWallet.diamonds),
        success: true,
        coinsSpent: totalCoins,
        // Transparent Mikoo-style breakdown for client UI.
        breakdown: {
          coinsSpent: totalCoins,
          luckyReturn: luckyCoinsWon,
          luckyMultiplier: luckyMultiplier || 0,
          diamondsToHost: hostDiamonds,
          diamondsAgency: agentShare,
          diamondPool: diamondsAwarded,
          stream: earningsStream,
        },
        wallet: {
          coins: Number(wallet.coins),
          diamonds: Number(wallet.diamonds || 0),
          agencyDiamonds: 0,
          silverCoins: Number(wallet.silverCoins || 0),
          gamePoints: Number(wallet.gamePoints || 0),
        },
      };
    }).then(async (result) => {
      // An idempotent replay must not repeat progress, scoring, or realtime effects.
      if (result?.alreadyProcessed) return result;
      if (result.send?.id && result.send?.receiverId) {
        await this.cpService.createInitiationRequestFromGift(
          senderId,
          result.send.receiverId,
          result.send.giftId || gift.id,
          result.send.id,
          dto.roomId || null,
          String(gift.category || '').toLowerCase() === 'cp' && gift.cpPoints != null
            ? Math.max(0, Math.floor(Number(gift.cpPoints) || 0)) * Math.max(1, Number(result.send.quantity) || qty)
            : null,
        ).catch((err) => {
          this.log.warn(`CP initiation request failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      // Credit shared CB points only after the gift row and wallet transaction committed.
      // The CP ledger uses giftSendId as its idempotency reference, so retries cannot double-award.
      if (result.send?.id && result.send?.receiverId) {
        await this.cpService.recordGiftInteraction(
          senderId,
          result.send.receiverId,
          result.send.id,
          Number(result.send.totalCoins || totalCoins),
          String(gift.category || '').toLowerCase() === 'cp' && gift.cpPoints != null
            ? Math.max(0, Number(gift.cpPoints) || 0) * Math.max(1, Number(result.send.quantity) || qty)
            : undefined,
        ).catch((err) => {
          this.log.warn(`CP gift progress failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      const taskRoom = dto.roomId
        ? await this.roomsRepo.findOne({ where: { id: dto.roomId } })
        : null;
      void this.tasksService
        .recordProgress(senderId, 'gift', 1, {
          roomId: dto.roomId,
          agencyId: taskRoom?.agencyId || undefined,
        })
        .catch(() => undefined);
      if (result.send?.receiverId) {
        void this.tasksService
          .recordProgress(result.send.receiverId, 'host_gift', 1, {
            roomId: dto.roomId,
            agencyId: taskRoom?.agencyId || undefined,
          })
          .catch(() => undefined);
        const spentCoins = gift.coinPrice * qty;
        // Diamonds progress = the receiver's ACTUAL share after platform/agency split.
        // Never fall back to the raw gift pool: target progress is host earnings only.
        const hostDiamondShare = Math.max(0, Number(result.hostDiamonds ?? 0));
        const diamondProgress = hostDiamondShare;
        // Coins progress = proportional to the receiver's diamond share.
        // Old behaviour credited the FULL sticker price to the receiver even when
        // the platform (40%) and agency owner (15%) already skimmed most of it,
        // which let a single 1 000 000-coin gift jump five host-target stages in
        // one shot. Now we scale by the actual host cut, matching sendAllMic.
        const diamondPool = Math.max(
          1,
          Number(result.breakdown?.diamondPool ?? hostDiamondShare ?? 0),
        );
        const hostCoinsShare = Math.max(
          0,
          Math.floor((spentCoins * hostDiamondShare) / diamondPool),
        );
        void hostCoinsShare;
        const hostTarget = this.hostTarget;
        if (hostTarget) {
          void hostTarget
            .getConfig()
            .then((cfg) => {
              if (!cfg?.enabled) return null;
              // CLEAN ECONOMY: host target counts DIAMONDS the host actually earned.
              const amount = diamondProgress;
              if (amount <= 0) return null;
              return hostTarget.recordHostProgress(
                result.send.receiverId,
                amount,
              );
            })
            .catch((err) => {
              this.log.warn(
                `hostTarget.recordHostProgress failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
        }
      }
      const spent = gift.coinPrice * qty;
      const contestContext = {
        roomId: dto.roomId,
        agencyId: taskRoom?.agencyId || undefined,
        occurredAt: result.send?.createdAt,
        giftId: result.send?.giftId || gift.id,
        quantity: result.send?.quantity || qty,
        diamondsAwarded: result.send?.diamondsAwarded || 0,
      };
      // Finish scoring from the persisted gift row before returning the send
      // result, so end-of-event settlement sees the latest eligible gift.
      await this.contestsService
        ?.addScore(senderId, spent, 'gifts', contestContext)
        .catch(() => undefined);
      const receiverId = result.send?.receiverId;
      if (receiverId) {
        await this.contestsService
          ?.addScore(receiverId, spent, 'popular', contestContext)
          .catch(() => undefined);
      }
      if (dto.roomId && result.send?.receiverId) {
        const supportMetrics = {
          coins: Number(result.send.totalCoins || totalCoins),
          diamonds: Number(result.hostDiamonds || result.send.diamondsAwarded || 0),
          gifts: Math.max(1, Number(result.send.quantity) || qty),
        };
        for (const [targetUserId, role] of [
          [senderId, 'supporter' as const],
          [result.send.receiverId, 'receiver' as const],
        ] as const) {
          const roomSupportMedal = await this.badgesService.recordRoomSupportProgress(
            targetUserId, dto.roomId, role, supportMetrics,
          ).catch((err) => {
            this.log.warn(`room ${role} medal progress failed: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          });
          if (roomSupportMedal) {
            this.realtime?.emitToRoom(dto.roomId, 'room:event', {
              roomId: dto.roomId,
              event: 'room_support_medal:earned',
              payload: roomSupportMedal,
              from: { userId: targetUserId },
              at: new Date().toISOString(),
            });
          }
        }
      }

      const sender = await this.usersRepo.findOne({ where: { id: senderId } });
      const senderProfile = await this.profilesRepo.findOne({ where: { userId: senderId } });
      const vip = await this.userVipRepo.findOne({
        where: {
          userId: senderId,
          isActive: true,
          expiresAt: MoreThan(new Date()),
        },
        order: { level: 'DESC' },
      });
      const vipLevel = effectiveVipLevel(
        Number(vip?.level || 0),
        Number(senderProfile?.totalSentCoins || 0),
      );
      let roomSpend = gift.coinPrice * qty;
      if (dto.roomId) {
        const qb = this.sendsRepo
          .createQueryBuilder('g')
          .select('COALESCE(SUM(g.totalCoins), 0)', 'total')
          .where('g.senderId = :senderId', { senderId })
          .andWhere('g.roomId = :roomId', { roomId: dto.roomId });
        const raw = await qb.getRawOne<{ total: string }>();
        roomSpend = Math.max(roomSpend, Number(raw?.total || 0));
      }
      const supporterMin = Number(
        (await this.settingsRepo.findOne({ where: { key: 'room.supporter_min_coins' } }))?.value,
      );
      const legendaryMin = Number(
        (await this.settingsRepo.findOne({ where: { key: 'room.legendary_min_coins' } }))?.value,
      );
      const sMin = Number.isFinite(supporterMin) ? supporterMin : 10000;
      const lMin = Number.isFinite(legendaryMin) ? legendaryMin : 50000;
      const supporterTier =
        roomSpend >= lMin
          ? 'legendary'
          : roomSpend >= sMin
            ? 'supporter'
            : vipLevel > 0
              ? 'vip'
              : 'normal';

      const receiverUser = await this.usersRepo.findOne({ where: { id: dto.receiverId } });
      const receiverProfile = await this.profilesRepo.findOne({
        where: { userId: dto.receiverId },
      });
      let receiverSeatIndex: number | null = null;
      if (dto.roomId) {
        const receiverSeat = await this.seatsRepo.findOne({
          where: { roomId: dto.roomId, userId: dto.receiverId },
        });
        if (receiverSeat) receiverSeatIndex = receiverSeat.seatIndex;
      }
      let receiverRoomGiftTotal = 0;
      if (dto.roomId) {
        const totalRow = await this.sendsRepo
          .createQueryBuilder('g')
          .select('COALESCE(SUM(g.totalCoins), 0)', 'total')
          .where('g.roomId = :roomId', { roomId: dto.roomId })
          .andWhere('g.receiverId = :receiverId', { receiverId: dto.receiverId })
          .getRawOne<{ total: string }>();
        receiverRoomGiftTotal = Number(totalRow?.total || 0);
      }

      const animationPayload: Record<string, unknown> = {
        cannonLaunch: dto.cannonLaunch === true,
        giftId: gift.id,
        giftName: gift.name,
        giftType: gift.type,
        giftIconUrl: gift.iconUrl,
        iconUrl: gift.iconUrl,
        animationUrl:
          resolvePlayableGiftAnimation({
            giftName: gift.name,
            iconUrl: gift.iconUrl,
            animationUrl: gift.animationUrl,
          }) || gift.animationUrl,
        senderId,
        senderName: sender?.displayName || sender?.username || 'User',
        senderAvatarUrl: sender?.avatarUrl || null,
        senderHostBadgeUrl: senderProfile?.hostBadgeUrl || null,
        senderVipBadgeUrl: senderProfile?.vipBadgeUrl || null,
        senderVipLevel: vipLevel,
        senderUserLevel: Math.max(1, Number(sender?.level || 1)),
        senderWealthScore: Math.max(0, Number(senderProfile?.totalSentCoins || 0)),
        senderCharmScore: Math.max(0, Number(senderProfile?.totalReceivedDiamonds || 0)),
        supporterTier,
        roomSpendCoins: roomSpend,
        effectPriority:
          supporterTier === 'legendary' || gift.coinPrice * qty >= 5000
            ? 100
            : supporterTier === 'supporter'
              ? 80
              : 40,
        receiverId: dto.receiverId,
        receiverName: receiverUser?.displayName || receiverUser?.username || 'User',
        receiverAvatarUrl: receiverUser?.avatarUrl || null,
        receiverHostBadgeUrl: receiverProfile?.hostBadgeUrl || null,
        receiverVipBadgeUrl: receiverProfile?.vipBadgeUrl || null,
        receiverSeatIndex,
        receiverRoomGiftTotal,
        brandAgencyId: null as string | null,
        brandAgencyName: null as string | null,
        brandAgencyLogoUrl: null as string | null,
        brandAgencyPublicId: null as string | null,
        roomId: dto.roomId || null,
        quantity: qty,
        comboCount,
        totalCoins: gift.coinPrice * qty,
        diamondsAwarded: result.send?.diamondsAwarded ?? 0,
        luckyMultiplier: result.luckyMultiplier || null,
        luckyCoinsWon: result.luckyCoinsWon || 0,
        at: new Date().toISOString(),
      };

      if (dto.roomId) {
        const [senderIdentity, receiverIdentity] = await Promise.all([
          this.mysteriousRoomIdentity(senderId),
          this.mysteriousRoomIdentity(dto.receiverId),
        ]);
        if (senderIdentity.enabled) {
          animationPayload.senderName = 'الرجل الغامض';
          animationPayload.senderAvatarUrl = null;
          animationPayload.senderHostBadgeUrl = null;
          if (senderIdentity.frameUrl) animationPayload.senderVipBadgeUrl = senderIdentity.frameUrl;
          animationPayload.senderMysteriousMan = true;
        }
        if (receiverIdentity.enabled) {
          animationPayload.receiverName = 'الرجل الغامض';
          animationPayload.receiverAvatarUrl = null;
          animationPayload.receiverHostBadgeUrl = null;
          if (receiverIdentity.frameUrl) animationPayload.receiverVipBadgeUrl = receiverIdentity.frameUrl;
          animationPayload.receiverMysteriousMan = true;
        }
      }

      // Optional branded gift (admin-linked agency on gift catalog).
      const brandId = (gift as any).brandAgencyId || null;
      if (brandId) {
        const brandAgency = await this.dataSource.getRepository(Agency).findOne({
          where: { id: brandId },
        });
        if (brandAgency) {
          animationPayload.brandAgencyId = brandAgency.id;
          animationPayload.brandAgencyName = brandAgency.name;
          animationPayload.brandAgencyLogoUrl = brandAgency.logoUrl;
          animationPayload.brandAgencyPublicId = brandAgency.publicId || null;
        }
      } else if (taskRoom?.agencyId) {
        const brandAg = await this.dataSource.getRepository(Agency).findOne({
          where: { id: taskRoom.agencyId },
        });
        if (brandAg && brandAg.isVerified && brandAg.status === AgencyStatus.ACTIVE) {
          animationPayload.brandAgencyId = brandAg.id;
          animationPayload.brandAgencyName = brandAg.name;
          animationPayload.brandAgencyLogoUrl = brandAg.logoUrl;
          animationPayload.brandAgencyPublicId = brandAg.publicId || null;
        }
      }
      if (isLucky && dto.roomId) {
        const luckyEventId = String(result.send?.id || dto.requestId || `lucky:${senderId}:${Date.now()}`);
        const luckySenderName = String(animationPayload.senderName || 'لاعب');
        const luckySenderAvatar = typeof animationPayload.senderAvatarUrl === 'string'
          ? animationPayload.senderAvatarUrl : null;
        const luckyPayload = {
          senderId,
          senderName: luckySenderName,
          senderAvatarUrl: luckySenderAvatar,
          luckyMultiplier: Number(result.luckyMultiplier || 0),
          luckyCoinsWon: Number(result.luckyCoinsWon || 0),
          eventId: luckyEventId,
          sendId: luckyEventId,
          roomId: dto.roomId,
        };
        // Room members receive the normal/private high-win presentation from this event.
        this.realtime?.emitToRoom(dto.roomId, 'room:event', {
          roomId: dto.roomId,
          event: 'lucky:hit',
          payload: luckyPayload,
          from: { userId: senderId },
          at: animationPayload.at,
        });
        // This helper broadcasts only results that meet the dashboard-configured high-win threshold.
        await this.broadcastLuckyCelebration({
          roomId: dto.roomId,
          senderId,
          displayName: luckySenderName,
          avatarUrl: luckySenderAvatar || undefined,
          giftName: gift.name,
          giftIconUrl: gift.iconUrl || undefined,
          coinPrice,
          quantity: qty,
          luckyMultiplier: Number(result.luckyMultiplier || 0),
          luckyCoinsWon: Number(result.luckyCoinsWon || 0),
          personCount: 1,
          eventId: luckyEventId,
        });
      }

      if (dto.roomId) {
        this.realtime?.emitToRoom(dto.roomId, 'room:event', {
          roomId: dto.roomId,
          event: 'gift:animation',
          payload: animationPayload,
          from: { userId: senderId },
          at: animationPayload.at,
        });
        this.realtime?.emitToRoom(dto.roomId, 'room:event', {
          roomId: dto.roomId,
          event: 'gift:send',
          payload: animationPayload,
          from: { userId: senderId },
          at: animationPayload.at,
        });
        if (taskRoom?.agencyId) {
          const agencyRooms = await this.roomsRepo.find({
            where: { agencyId: taskRoom.agencyId, status: RoomStatus.OPEN },
          });
          for (const agencyRoom of agencyRooms) {
            if (agencyRoom.id === dto.roomId) continue;
            this.realtime?.emitToRoom(agencyRoom.id, 'room:event', {
              roomId: agencyRoom.id,
              event: 'agency:supporters_updated',
              payload: {
                agencyId: taskRoom.agencyId,
                sourceRoomId: dto.roomId,
              },
              from: { userId: senderId },
              at: animationPayload.at,
            });
          }
        }
      }
      this.realtime?.emitToUser(dto.receiverId, 'gift:animation', animationPayload);
      this.realtime?.emitToUser(senderId, 'gift:animation', animationPayload);
      return result;
    });

    if (dto.roomId && !sendResult?.alreadyProcessed) this.scheduleRoomTopCardsRefresh(dto.roomId);

    // Process support-chest progress after the gift transaction and gift fan-out
    // complete. This keeps the room reward/opening flow isolated from gift delivery
    // and ensures a chest-side failure cannot roll back or interrupt the sent gift.
    if (dto.roomId && !sendResult?.alreadyProcessed) {
      try {
        await this.applySupportChestGift(
          dto.roomId,
          String(dto.giftId),
          Number(sendResult?.totalCoins || 0),
          Number(sendResult?.hostDiamonds || 0),
          senderId,
          gift.category,
          gift.type,
          qty,
        );
      } catch (error) {
        this.log.error('Support chest progress update failed after gift commit', error instanceof Error ? error.stack : String(error));
      }
    }
    return sendResult;
  }

  /**
   * All-mic send (Mikoo-style bill × personCount):
   * - Charge coinPrice × qty × N once
   * - One lucky roll on the full bill (coins rebate to sender only)
   * - Diamond pool from ratio; platform cut first
   * - Remainder: 50% → room host, 50% → seated mics (equal split)
   */
  async sendAllMic(senderId: string, dto: SendAllMicGiftDto) {
    const room = await this.roomsRepo.findOne({ where: { id: dto.roomId } });
    if (!room) throw new NotFoundException('Room not found');
    // The room owner is the canonical recipient for the host portion of an
    // all-mic gift. activeHostId is a stage/publishing role and must not redirect
    // the owner's gift share to another account.
    const roomHostId = String(room.hostId || room.activeHostId || '').trim();
    if (!roomHostId) throw new BadRequestException('Room has no host');

    // For "all mics", the database is the source of truth: include every currently
    // occupied mic plus the room host, independent of a delayed Android seat snapshot.
    // For a manually selected group, preserve the exact selected IDs without additions.
    let receiverIds: string[];
    if (dto.includeHost === true) {
      const occupiedSeats = await this.seatsRepo.find({ where: { roomId: dto.roomId } });
      const explicitlySelectedIds = Array.isArray(dto.receiverIds) ? dto.receiverIds : [];
      receiverIds = [
        ...new Set([
          ...occupiedSeats.map((seat) => String(seat.userId || '').trim()),
          ...explicitlySelectedIds.map((id) => String(id || '').trim()),
        ].filter(Boolean)),
      ];
      // Always deliver the all-mic host share to the persistent room owner, even
      // when the owner is shown on the fixed upper stage and has no numbered seat.
      if (!receiverIds.includes(roomHostId)) receiverIds.push(roomHostId);
      // The active broadcaster may differ from the persistent room owner and
      // may be on the fixed host stage rather than a numbered seat. Include both.
      const activeHostId = String(room.activeHostId || '').trim();
      if (activeHostId && !receiverIds.includes(activeHostId)) receiverIds.push(activeHostId);
    } else {
      receiverIds = [
        ...new Set((Array.isArray(dto.receiverIds) ? dto.receiverIds : [])
          .map((id) => String(id || '').trim()).filter((id) => id.length > 0)),
      ];
      if (receiverIds.length === 0) receiverIds.push(roomHostId);
    }
    if (receiverIds.length > 32) throw new BadRequestException('Too many gift recipients');

    const selfGiftBlocked = await this.isSelfGiftBlocked();
    if (selfGiftBlocked && dto.includeHost === true) {
      // The server expands "all mics" from authoritative occupied seats, so the
      // sender may also be present in that list. Match the Android recipient strip:
      // when self-gifting is disabled, omit only the sender and still deliver to
      // every other selected/occupied recipient (including a seated room owner).
      receiverIds = receiverIds.filter((id) => id !== String(senderId));
      if (receiverIds.length === 0) {
        throw new BadRequestException('لا يوجد مستلم آخر على المايك لإرسال الهدية إليه');
      }
    } else if (selfGiftBlocked && receiverIds.some((id) => id === String(senderId))) {
      throw new BadRequestException('إرسال الهدية للنفس غير مسموح حاليًا من إعدادات المنصة');
    }
    if (dto.requestId) {
      const prior = await this.findPriorCannonRequest(senderId, dto.requestId, receiverIds, undefined, dto, dto.includeHost !== true);
      if (prior) return prior;
    }

    // Validate every selected ID against authoritative room state. Never silently
    // drop a selected recipient or redirect their gift to the host on a stale snapshot.
    for (const rid of receiverIds) {
      await this.assertGiftTarget({
        giftId: dto.giftId,
        receiverId: rid,
        roomId: dto.roomId,
        quantity: dto.quantity,
      }, rid === String(senderId));
    }
    // Preserve legacy single-recipient behavior for callers that use this endpoint
    // without all-mic mode. An all-mic send with one host target is equivalent to
    // a normal host gift and must still be charged exactly once.
    if (receiverIds.length === 1) {
      return this.send(senderId, {
        giftId: dto.giftId,
        receiverId: receiverIds[0],
        quantity: dto.quantity,
        roomId: dto.roomId,
        comboCount: dto.comboCount,
        cannonLaunch: dto.cannonLaunch,
        requestId: dto.requestId,
      });
    }
    const gift = await this.giftsRepo.findOne({
      where: { id: dto.giftId, isActive: true },
    });
    if (!gift) throw new NotFoundException('Gift not found');
    if (String(gift.category || '').toLowerCase() === 'custom') throw new BadRequestException('الهدايا المخصصة تُرسل لمستلم واحد فقط');

    const isLucky = gift.type === GiftType.LUCKY;
    const qtyCap = isLucky ? 177 : 99;
    const qty = Math.max(1, Math.min(qtyCap, Math.floor(Number(dto.quantity) || 1)));
    const comboCount = isLucky
      ? 1
      : Math.max(1, Math.min(99, Math.floor(Number(dto.comboCount) || 1)));
    const personCount = receiverIds.length;
    const coinPrice = Math.max(0, Number(gift.coinPrice) || 0);
    const totalCoins = coinPrice * qty * personCount;
    const ratioCap = isLucky ? ECONOMY.luckyGiftDiamondRatio : ECONOMY.giftDiamondRatio;
    // All-mic gifts use the same live ratio as regular sends; stale catalog values cannot reduce payouts.
    const cappedPerUnit = mintDiamondsPerUnit(coinPrice, 0, ratioCap);
    const diamondPool = cappedPerUnit * qty * personCount;

    let luckyMultiplier: number | null = null;
    let luckyCoinsWon = 0;
    if (isLucky) {
      const rolled = await this.rollLuckyPayout(totalCoins, gift.id);
      luckyMultiplier = rolled.luckyMultiplier;
      luckyCoinsWon = rolled.luckyCoinsWon;
    }

    // Platform accounting is additional and private: it never reduces the host/mic pool.
    const platformCut = Math.floor(
      (diamondPool * Math.min(100, Math.max(0, Number(ECONOMY.platformCommissionPercent) || 0))) / 100,
    );
    const rem = diamondPool;
    const hostDiamonds = Math.floor(rem / 2);
    const micsPool = rem - hostDiamonds;
    const baseMic = Math.floor(micsPool / personCount);
    let leftover = micsPool - baseMic * personCount;
    const micShares = new Map<string, number>();
    for (const rid of receiverIds) {
      const extra = leftover > 0 ? 1 : 0;
      if (leftover > 0) leftover -= 1;
      micShares.set(rid, baseMic + extra);
    }

    const sendResult = await this.runGiftTransaction(async (manager) => {
      // Lock every wallet participating in the split in sorted order. This prevents
      // overlapping all-mic sends from acquiring the same wallets in opposite orders.
      await this.lockGiftWalletUsers(manager, [senderId, ...receiverIds, roomHostId]);
      const wallet = await manager.findOne(Wallet, {
        where: { userId: senderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new BadRequestException('Insufficient coins');
      // Re-check after the sender wallet lock so simultaneous all-mic retries
      // reuse the first committed send and never attempt another charge.
      if (dto.requestId) {
        const prior = await this.findPriorCannonRequest(
          senderId, dto.requestId, receiverIds, manager, dto, dto.includeHost !== true,
        );
        if (prior) return prior;
      }
      if (Number(wallet.coins) < totalCoins) {
        throw new BadRequestException('Insufficient coins');
      }
      wallet.coins = Number(wallet.coins) - totalCoins;
      if (luckyCoinsWon > 0) {
        wallet.coins = Number(wallet.coins) + luckyCoinsWon;
      }
      await manager.save(wallet);

      if (platformCut > 0) {
        await manager.query(
          `INSERT INTO app_settings (id, key, value, description, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), 'platform_gift_revenue_diamonds', $1,
                   'Cumulative private platform gift accounting (diamonds)', now(), now())
           ON CONFLICT (key) DO UPDATE
             SET value = (COALESCE(NULLIF(app_settings.value, ''), '0')::numeric + EXCLUDED.value::numeric)::text,
                 description = EXCLUDED.description,
                 "updatedAt" = now()`,
          [String(platformCut)],
        );
      }

      const unitCoins = coinPrice * qty;
      const sends: GiftSend[] = [];
      for (const rid of receiverIds) {
        const d = micShares.get(rid) || 0;
        const send = await manager.save(
          manager.create(GiftSend, {
            giftId: gift.id,
            giftName: gift.name,
            giftIconUrl: gift.iconUrl,
            senderId,
            receiverId: rid,
            requestId: dto.requestId || null,
            roomId: dto.roomId,
            quantity: qty,
            comboCount,
            totalCoins: unitCoins,
            diamondsAwarded: d,
            luckyMultiplier: rid === receiverIds[0] ? luckyMultiplier : null,
          }),
        );
        sends.push(send);
      }
      const primary = sends[0];

      await manager.save(
        manager.create(WalletTransaction, {
          userId: senderId,
          type: TransactionType.GIFT_SEND,
          currency: CurrencyType.COINS,
          amount: -totalCoins,
          balanceAfter: Number(wallet.coins) - luckyCoinsWon,
          referenceType: 'gift_send_all_mic',
          referenceId: primary.id,
          description: `All-mic ${qty}x ${gift.name} ×${personCount}`,
          metadata: {
            personCount,
            receiverIds,
            hostDiamonds,
            diamondPool,
          },
        }),
      );
      if (luckyCoinsWon > 0 && luckyMultiplier) {
        await manager.save(
          manager.create(WalletTransaction, {
            userId: senderId,
            type: TransactionType.LUCKY_REWARD,
            currency: CurrencyType.COINS,
            amount: luckyCoinsWon,
            balanceAfter: Number(wallet.coins),
            referenceType: 'lucky_gift',
            referenceId: primary.id,
            description: `Lucky ×${luckyMultiplier} on all-mic ${gift.name}`,
            metadata: {
              luckyMultiplier,
              giftId: gift.id,
              totalCoins,
              personCount,
            },
          }),
        );
      }

      // CLEAN ECONOMY: each mic's share → their single wallet.diamonds pool.
      // A self-target share (sender seated on a mic) is simply not paid out.
      const roomAgencyId = room.agencyId || null;
      for (let i = 0; i < receiverIds.length; i++) {
        const rid = receiverIds[i];
        const share = micShares.get(rid) || 0;
        if (share <= 0) continue;
        // When self-gifting is enabled, the sender's own selected share is paid to their wallet too.
        let rw = await manager.findOne(Wallet, {
          where: { userId: rid },
          lock: { mode: 'pessimistic_write' },
        });
        if (!rw) rw = manager.create(Wallet, { userId: rid });
        rw.diamonds = Number(rw.diamonds) + share;
        await manager.save(rw);
        await manager.save(
          manager.create(WalletTransaction, {
            userId: rid,
            type: TransactionType.GIFT_RECEIVE,
            currency: CurrencyType.DIAMONDS,
            amount: share,
            balanceAfter: Number(rw.diamonds),
            referenceType: 'gift_receive_mic',
            referenceId: sends[i].id,
            description: `All-mic share ${qty}x ${gift.name}`,
            metadata: {
              allMic: true,
              personCount,
              stream: roomAgencyId ? 'agency' : 'personal',
              ...(roomAgencyId ? { agencyId: roomAgencyId } : {}),
            },
          }),
        );
        await manager.increment(
          UserProfile,
          { userId: rid },
          'totalReceivedDiamonds',
          share,
        );
      }

      // Host half (on top of mic share if host is seated) → wallet.diamonds.
      if (hostDiamonds > 0) {
        let hw = await manager.findOne(Wallet, {
          where: { userId: roomHostId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!hw) hw = manager.create(Wallet, { userId: roomHostId });
        hw.diamonds = Number(hw.diamonds) + hostDiamonds;
        await manager.save(hw);
        await manager.save(
          manager.create(WalletTransaction, {
            userId: roomHostId,
            type: TransactionType.GIFT_RECEIVE,
            currency: CurrencyType.DIAMONDS,
            amount: hostDiamonds,
            balanceAfter: Number(hw.diamonds),
            referenceType: 'gift_receive_host',
            referenceId: primary.id,
            description: `All-mic host 50% from ${gift.name}`,
            metadata: {
              allMic: true,
              personCount,
              micsPool,
              stream: roomAgencyId ? 'agency' : 'personal',
              ...(roomAgencyId ? { agencyId: roomAgencyId } : {}),
            },
          }),
        );
        await manager.increment(
          UserProfile,
          { userId: roomHostId },
          'totalReceivedDiamonds',
          hostDiamonds,
        );
      }

      await manager.increment(
        UserProfile,
        { userId: senderId },
        'totalSentCoins',
        totalCoins,
      );

      const senderWalletOut = await manager.findOne(Wallet, {
        where: { userId: senderId },
      });

      return {
        send: primary,
        sends,
        gift,
        comboCount,
        luckyMultiplier,
        luckyCoinsWon,
        coinPrice,
        quantity: qty,
        personCount,
        totalCoins,
        hostDiamonds,
        micsDiamonds: micsPool,
        agentShare: 0,
        stream: roomAgencyId ? 'agency' : 'personal',
        senderBalance: Number(wallet.coins),
        success: true,
        coinsSpent: totalCoins,
        receiverIds,
        micShares: Object.fromEntries(micShares),
        breakdown: {
          coinsSpent: totalCoins,
          luckyReturn: luckyCoinsWon,
          luckyMultiplier: luckyMultiplier || 0,
          diamondsToHost: hostDiamonds,
          diamondsToMics: micsPool,
          diamondsAgency: 0,
          diamondPool,
          stream: roomAgencyId ? 'agency' : 'personal',
        },
        wallet: {
          coins: Number(wallet.coins),
          diamonds: Number(senderWalletOut?.diamonds || wallet.diamonds || 0),
          agencyDiamonds: 0,
          silverCoins: Number(wallet.silverCoins || 0),
          gamePoints: Number(wallet.gamePoints || 0),
        },
      };
    }).then(async (result) => {
      // An idempotent replay must not repeat progress, scoring, or room animations.
      if (result?.alreadyProcessed) return result;
      void this.tasksService
        .recordProgress(senderId, 'gift', 1, {
          roomId: dto.roomId,
          agencyId: room.agencyId || undefined,
        })
        .catch(() => undefined);
      await this.contestsService
        ?.addScore(senderId, totalCoins, 'gifts', {
          roomId: dto.roomId,
          agencyId: room.agencyId || undefined,
          occurredAt: result.sends?.[0]?.createdAt,
          giftId: gift.id,
          quantity: qty,
          diamondsAwarded: Number(result.breakdown?.diamondPool || 0),
        })
        .catch(() => undefined);
      // Host target: all-mic gifts must count for the room host (was missing → under-target).
      if (roomHostId && this.hostTarget && Number(result.hostDiamonds || 0) > 0) {
        const ht = this.hostTarget;
        const hostDiamonds = Number(result.hostDiamonds || 0);
        const diamondPool = Math.max(1, Number(result.breakdown?.diamondPool || hostDiamonds));
        const hostCoinsShare = Math.max(
          1,
          Math.floor((Number(result.totalCoins || totalCoins) * hostDiamonds) / diamondPool),
        );
        void hostCoinsShare;
        void ht
          .getConfig()
          .then((cfg) => {
            if (!cfg?.enabled) return null;
            // CLEAN ECONOMY: host target counts DIAMONDS the host earned.
            const amount = hostDiamonds;
            if (amount <= 0) return null;
            return ht.recordHostProgress(roomHostId, amount);
          })
          .catch((err) => {
            this.log.warn(
              `hostTarget all-mic progress failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      }
      if (dto.roomId) {
        const supportMetrics = { coins: coinPrice * qty, diamonds: 0, gifts: Math.max(1, qty) };
        const supporterMedal = await this.badgesService.recordRoomSupportProgress(
          senderId, dto.roomId, 'supporter', supportMetrics,
        ).catch((err) => {
          this.log.warn(`room supporter medal progress failed: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        if (supporterMedal) this.realtime?.emitToRoom(dto.roomId, 'room:event', {
          roomId: dto.roomId, event: 'room_support_medal:earned', payload: supporterMedal,
          from: { userId: senderId }, at: new Date().toISOString(),
        });
        for (const rid of receiverIds) {
          const roomSupportMedal = await this.badgesService.recordRoomSupportProgress(
            rid, dto.roomId, 'receiver', {
              coins: coinPrice * qty,
              diamonds: Number(result.micShares?.[rid] || 0),
              gifts: Math.max(1, qty),
            },
          ).catch((err) => {
            this.log.warn(`room receiver medal progress failed: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          });
          if (roomSupportMedal) this.realtime?.emitToRoom(dto.roomId, 'room:event', {
            roomId: dto.roomId, event: 'room_support_medal:earned', payload: roomSupportMedal,
            from: { userId: rid }, at: new Date().toISOString(),
          });
        }
      }

      const perTargetCoins = coinPrice * qty;
      for (const rid of receiverIds) {
        await this.contestsService
          ?.addScore(rid, perTargetCoins, 'popular', {
            roomId: dto.roomId,
            agencyId: room.agencyId || undefined,
            occurredAt: result.sends?.find((send) => send.receiverId === rid)?.createdAt,
            giftId: gift.id,
            quantity: qty,
            diamondsAwarded: Number(result.micShares?.[rid] || 0),
          })
          .catch(() => undefined);
      }

      const sender = await this.usersRepo.findOne({ where: { id: senderId } });
      const senderProfile = await this.profilesRepo.findOne({
        where: { userId: senderId },
      });
      const vip = await this.userVipRepo.findOne({
        where: {
          userId: senderId,
          isActive: true,
          expiresAt: MoreThan(new Date()),
        },
        order: { level: 'DESC' },
      });
      const vipLevel = effectiveVipLevel(
        Number(vip?.level || 0),
        Number(senderProfile?.totalSentCoins || 0),
      );
      const at = new Date().toISOString();
      const animationPayload = {
        cannonLaunch: dto.cannonLaunch === true,
        giftId: gift.id,
        giftName: gift.name,
        giftType: gift.type,
        giftIconUrl: gift.iconUrl,
        iconUrl: gift.iconUrl,
        animationUrl:
          resolvePlayableGiftAnimation({
            giftName: gift.name,
            iconUrl: gift.iconUrl,
            animationUrl: gift.animationUrl,
          }) || gift.animationUrl,
        senderId,
        senderName: sender?.displayName || sender?.username || 'User',
        senderAvatarUrl: sender?.avatarUrl || null,
        senderHostBadgeUrl: senderProfile?.hostBadgeUrl || null,
        senderVipBadgeUrl: senderProfile?.vipBadgeUrl || null,
        senderVipLevel: vipLevel,
        senderUserLevel: Math.max(1, Number(sender?.level || 1)),
        allMic: true,
        // Keep the room owner's identity explicit for the top host-card target,
        // even when that owner also occupies a numbered guest seat.
        roomOwnerId: room.hostId,
        activeHostId: room.activeHostId || null,
        receiverIds,
        recipientDisplayMode: 'group',
        recipientCount: personCount,
        roomId: dto.roomId,
        quantity: qty,
        comboCount,
        personCount,
        totalCoins,
        diamondsAwarded: diamondPool,
        hostDiamonds: result.hostDiamonds,
        micsDiamonds: result.micsDiamonds,
        luckyMultiplier: result.luckyMultiplier || null,
        luckyCoinsWon: result.luckyCoinsWon || 0,
        at,
      };
      const senderIdentity = await this.mysteriousRoomIdentity(senderId);
      if (senderIdentity.enabled) {
        animationPayload.senderName = 'الرجل الغامض';
        animationPayload.senderAvatarUrl = null;
        animationPayload.senderHostBadgeUrl = null;
        if (senderIdentity.frameUrl) animationPayload.senderVipBadgeUrl = senderIdentity.frameUrl;
        (animationPayload as any).senderMysteriousMan = true;
      }
      if (isLucky) {
        const luckyEventId = String(result.sends?.[0]?.id || result.send?.id || dto.requestId
          || `lucky:${senderId}:${Date.now()}`);
        const luckySenderName = String(animationPayload.senderName || 'لاعب');
        const luckySenderAvatar = typeof animationPayload.senderAvatarUrl === 'string'
          ? animationPayload.senderAvatarUrl : null;
        const luckyPayload = {
          senderId,
          senderName: luckySenderName,
          senderAvatarUrl: luckySenderAvatar,
          luckyMultiplier: Number(result.luckyMultiplier || 0),
          luckyCoinsWon: Number(result.luckyCoinsWon || 0),
          eventId: luckyEventId,
          sendId: luckyEventId,
          roomId: dto.roomId,
        };
        this.realtime?.emitToRoom(dto.roomId, 'room:event', {
          roomId: dto.roomId,
          event: 'lucky:hit',
          payload: luckyPayload,
          from: { userId: senderId },
          at,
        });
        await this.broadcastLuckyCelebration({
          roomId: dto.roomId,
          senderId,
          displayName: luckySenderName,
          avatarUrl: luckySenderAvatar || undefined,
          giftName: gift.name,
          giftIconUrl: gift.iconUrl || undefined,
          coinPrice,
          quantity: qty,
          luckyMultiplier: Number(result.luckyMultiplier || 0),
          luckyCoinsWon: Number(result.luckyCoinsWon || 0),
          personCount,
          eventId: luckyEventId,
        });
      }
      this.realtime?.emitToRoom(dto.roomId, 'room:event', {
        roomId: dto.roomId,
        event: 'gift:animation',
        payload: animationPayload,
        from: { userId: senderId },
        at,
      });
      this.realtime?.emitToRoom(dto.roomId, 'room:event', {
        roomId: dto.roomId,
        event: 'gift:send',
        payload: animationPayload,
        from: { userId: senderId },
        at,
      });
      this.realtime?.emitToUser(senderId, 'gift:animation', animationPayload);
      return result;
    });
    if (dto.roomId && !sendResult?.alreadyProcessed) this.scheduleRoomTopCardsRefresh(dto.roomId);
    if (dto.roomId && !sendResult?.alreadyProcessed) {
      try {
        await this.applySupportChestGift(
          dto.roomId, String(gift.id), totalCoins,
          Number(sendResult.hostDiamonds || hostDiamonds || 0),
          senderId, gift.category, gift.type, qty * personCount,
        );
      } catch (error) {
        this.log.error('Support chest all-mic progress update failed', error instanceof Error ? error.stack : String(error));
      }
    }
    return sendResult;
  }

  /**
   * Room-only toast for OUR lucky gifts (catalog lucky_* rolls). Never notify followers,
   * friends, or users who are not currently in the room where the win happened.
   */
  private async broadcastLuckyCelebration(opts: {
    roomId: string;
    senderId: string;
    displayName?: string;
    avatarUrl?: string;
    giftName?: string;
    giftIconUrl?: string;
    coinPrice: number;
    quantity: number;
    personCount?: number;
    luckyMultiplier: number;
    luckyCoinsWon: number;
    eventId?: string;
  }) {
    const stake = Math.max(0, Math.floor(Number(opts.coinPrice) || 0))
      * Math.max(1, Math.floor(Number(opts.quantity) || 1))
      * Math.max(1, Math.floor(Number(opts.personCount) || 1));
    const mul = Number(opts.luckyMultiplier) || 0;
    const won = Math.max(0, Math.floor(Number(opts.luckyCoinsWon) || 0));
    // Read the same thresholds saved by the Toast Manager dashboard. A zero value
    // disables that criterion; either enabled threshold may classify the result as high.
    let minMultiplier = 10;
    let minCoins = 1000;
    try {
      const setting = await this.settingsRepo.findOne({ where: { key: 'toast_manager_config' } });
      const config = setting?.value ? JSON.parse(setting.value) : {};
      const parsedMultiplier = Number(config?.highWinMinMultiplier);
      const parsedCoins = Number(config?.highWinMinCoins);
      if (Number.isFinite(parsedMultiplier)) minMultiplier = Math.max(0, parsedMultiplier);
      if (Number.isFinite(parsedCoins)) minCoins = Math.max(0, Math.floor(parsedCoins));
    } catch {
      // Preserve current safe defaults if dashboard settings cannot be read.
    }
    const isHighWin = (minMultiplier > 0 && mul >= minMultiplier)
      || (minCoins > 0 && won >= minCoins);
    if (!this.realtime || !opts.roomId || !isHighWin) return;
    const name = (opts.displayName || 'لاعب').trim() || 'لاعب';
    const soft = mul > 0 && mul < 1;
    const times = Math.max(1, Math.round(mul));
    const giftLabel = (opts.giftName || '').trim();
    // This method exits before formatting if there is no payout; only wins/returns
    // are eligible for a user-facing celebration.
    const noPayout = won <= 0;
    const title = soft ? 'مردود جزئي' : noPayout ? 'حظ أوفر' : 'حظ سعيد!';
    const body = noPayout
      ? `حظ أوفر ${name} في المحاولة القادمة`
      : soft
        ? `مبروك ${name} حصل على ${won} · مردود جزئي`
        : `مبروك ${name} حصل على ${won}${times >= 2 ? ` · ×${times}` : ''}`;
    // Keep the existing in-room celebration UI, but never fan it out to all users.
    this.realtime.emitToRoom(opts.roomId, 'celebration:toast', {
      kind: 'lucky_hit',
      id: opts.eventId || `lucky:${opts.senderId}:${Date.now()}`,
      userId: opts.senderId,
      displayName: name,
      avatarUrl: opts.avatarUrl || '',
      giftName: giftLabel,
      giftIconUrl: opts.giftIconUrl || '',
      multiplier: mul,
      coinsWon: won,
      stake,
      roomId: opts.roomId,
      title,
      body,
      at: new Date().toISOString(),
    });
  }

  async history(userId: string, query: PaginationDto) {
    const [items, total] = await this.sendsRepo.findAndCount({
      where: [
        { senderId: userId, expiresAt: Or(IsNull(), MoreThan(new Date())) },
        { receiverId: userId, expiresAt: Or(IsNull(), MoreThan(new Date())) },
      ],
      relations: ['gift', 'sender', 'receiver'],
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    const normalized = items.map((send) => ({
      ...send,
      gift:
        send.gift ??
        (send.giftName
          ? {
              id: send.giftId,
              name: send.giftName,
              description: null,
              iconUrl: send.giftIconUrl,
              animationUrl: null,
              coinPrice: Math.max(0, Math.floor(send.totalCoins / Math.max(1, send.quantity))),
              diamondValue: 0,
              type: GiftType.NORMAL,
              isActive: false,
              sortOrder: 0,
            }
          : null),
    }));
    return paginate(normalized, total, query.page || 1, query.limit || 20);
  }
  /** Public profile gift cabinet: aggregate received gifts only, without sender identities. */
  async receivedHistorySummary(userId: string) {
    if (!userId || !String(userId).trim()) {
      throw new BadRequestException('معرّف المستخدم مطلوب');
    }
    const rows = await this.sendsRepo.createQueryBuilder('giftSend')
      .leftJoin('giftSend.gift', 'gift')
      .select('giftSend.giftId', 'giftId')
      .addSelect("COALESCE(giftSend.giftName, gift.name, 'هدية')", 'giftName')
      .addSelect('COALESCE(giftSend.giftIconUrl, gift.iconUrl)', 'giftIconUrl')
      .addSelect('SUM(giftSend.quantity)', 'quantity')
      .addSelect('SUM(giftSend.totalCoins)', 'totalCoins')
      .addSelect('SUM(giftSend.diamondsAwarded)', 'diamondsAwarded')
      .where('giftSend.receiverId = :userId', { userId })
      .andWhere('giftSend.senderId <> giftSend.receiverId')
      .andWhere('(giftSend.expiresAt IS NULL OR giftSend.expiresAt > :now)', { now: new Date() })
      .groupBy('giftSend.giftId')
      .addGroupBy("COALESCE(giftSend.giftName, gift.name, 'هدية')")
      .addGroupBy('COALESCE(giftSend.giftIconUrl, gift.iconUrl)')
      .orderBy('SUM(giftSend.diamondsAwarded)', 'DESC')
      .addOrderBy('SUM(giftSend.quantity)', 'DESC')
      .getRawMany();
    return rows.map((row) => ({
      giftId: row.giftId || null,
      giftName: String(row.giftName || 'هدية'),
      giftIconUrl: row.giftIconUrl || null,
      quantity: Math.max(0, Number(row.quantity) || 0),
      totalCoins: Math.max(0, Number(row.totalCoins) || 0),
      diamondsAwarded: Math.max(0, Number(row.diamondsAwarded) || 0),
    }));
  }

  /** Public profile supporters: rank distinct gift senders by delivered support diamonds. */
  async receivedSupporters(userId: string) {
    if (!userId || !String(userId).trim()) {
      throw new BadRequestException('معرّف المستخدم مطلوب');
    }
    const rows = await this.sendsRepo.createQueryBuilder('giftSend')
      .innerJoin('giftSend.sender', 'sender')
      .leftJoin('sender.profile', 'senderProfile')
      .select('sender.id', 'id')
      .addSelect('sender.username', 'username')
      .addSelect('sender.displayName', 'displayName')
      .addSelect('sender.avatarUrl', 'avatarUrl')
      .addSelect('senderProfile.hostBadgeUrl', 'frameUrl')
      .addSelect('SUM(giftSend.diamondsAwarded)', 'totalSupport')
      .addSelect('SUM(giftSend.quantity)', 'giftCount')
      .where('giftSend.receiverId = :userId', { userId })
      // Weekly leaderboard resets automatically at Monday 00:00 (database week boundary).
      .andWhere('giftSend.createdAt >= date_trunc(\'week\', CURRENT_TIMESTAMP)')
      .andWhere('giftSend.senderId <> giftSend.receiverId')
      .andWhere('(giftSend.expiresAt IS NULL OR giftSend.expiresAt > :now)', { now: new Date() })
      .groupBy('sender.id')
      .addGroupBy('sender.username')
      .addGroupBy('sender.displayName')
      .addGroupBy('sender.avatarUrl')
      .addGroupBy('senderProfile.hostBadgeUrl')
      .orderBy('SUM(giftSend.diamondsAwarded)', 'DESC')
      .addOrderBy('SUM(giftSend.totalCoins)', 'DESC')
      .limit(100)
      .getRawMany();
    return rows.map((row) => ({
      id: String(row.id),
      username: String(row.username || ''),
      displayName: String(row.displayName || row.username || ''),
      avatarUrl: row.avatarUrl || null,
      frameUrl: row.frameUrl || null,
      totalSupport: Math.max(0, Number(row.totalSupport) || 0),
      totalDiamonds: Math.max(0, Number(row.totalSupport) || 0),
      giftCount: Math.max(0, Number(row.giftCount) || 0),
    }));
  }


}
