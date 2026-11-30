import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { tryAcquireJehoSchemaLock, releaseJehoSchemaLock } from '../../database/schema-migration-lock';
import { Wallet } from '../../database/entities/wallet.entity';
import {
  WalletTransaction,
  TransactionType,
  CurrencyType,
} from '../../database/entities/wallet-transaction.entity';
import {
  RechargeOrder,
  RechargeStatus,
  PaymentProvider,
} from '../../database/entities/recharge-order.entity';
import {
  WithdrawRequest,
  WithdrawStatus,
} from '../../database/entities/withdraw-request.entity';
import { AppSetting } from '../../database/entities/app-setting.entity';
import {
  RechargeAgent,
  RechargeAgentStatus,
} from '../../database/entities/recharge-agent.entity';
import { User } from '../../database/entities/user.entity';
import {
  AgencyMember,
  AgencyMemberStatus,
  AgencyRole,
} from '../../database/entities/agency-member.entity';
import { AgencyStatus } from '../../database/entities/agency.entity';
import { paginate, PaginationDto } from '../../common/dto/pagination.dto';
import {
  PRICING_VERSION,
  STANDARD_RECHARGE_PACKAGES,
  HOST_DIAMOND_TRADE,
} from '../../common/pricing-catalog';
import { bootCatalogSeedEnabled } from '../../common/db-authoritative';
import { ECONOMY } from '../../common/economy-config';
import { CreateRechargeDto, ExchangeDto, WithdrawDto } from './dto/wallet.dto';
import { TasksService } from '../tasks/tasks.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../../database/entities/notification.entity';
import { PromotionsService } from '../promotions/promotions.service';
import { HostTargetService } from '../host-target/host-target.service';

const DIAMOND_TO_COIN_RATE = 0.55;
/**
 * Withdraw USD per diamond. Must stay BELOW effective coin buy price
 * (~$0.000099 at $0.99/10k) so gift→diamond→cashout cannot bankrupt the store.
 */
const DIAMOND_TO_FIAT = 0.00005;
/** Cashout policy: never list packages under $10 (matches host target min). */
const MIN_WITHDRAW_USD = 10;

/** Fallback identical to canonical catalog (Play productId = sku). */
const DEFAULT_PACKAGES = STANDARD_RECHARGE_PACKAGES.map((p) => ({ ...p }));

@Injectable()
export class WalletService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WalletService.name);
  private schemaRetryTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @InjectRepository(Wallet) private readonly walletsRepo: Repository<Wallet>,
    @InjectRepository(WalletTransaction)
    private readonly txRepo: Repository<WalletTransaction>,
    @InjectRepository(RechargeOrder)
    private readonly rechargeRepo: Repository<RechargeOrder>,
    @InjectRepository(WithdrawRequest)
    private readonly withdrawRepo: Repository<WithdrawRequest>,
    @InjectRepository(AppSetting)
    private readonly settingsRepo: Repository<AppSetting>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(AgencyMember)
    private readonly membersRepo: Repository<AgencyMember>,
    private readonly dataSource: DataSource,
    private readonly tasksService: TasksService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly promotions?: PromotionsService,
    @Optional() private readonly hostTarget?: HostTargetService,
  ) {}

  onModuleInit(): void {
    void this.initializeSchemaAndCatalog();
  }

  private async initializeSchemaAndCatalog(): Promise<void> {
    const schemaRunner = this.dataSource.createQueryRunner();
    let schemaLockAcquired = false;
    try {
      await schemaRunner.connect();
      await schemaRunner.query("SET lock_timeout = '250ms'");
      await schemaRunner.query("SET statement_timeout = '8s'");
      schemaLockAcquired = await tryAcquireJehoSchemaLock(schemaRunner);
      if (!schemaLockAcquired) throw new Error('JEHO schema migration lock is owned by another API replica');
      await schemaRunner.query(`ALTER TABLE wallets ADD COLUMN IF NOT EXISTS "traderDiamonds" BIGINT NOT NULL DEFAULT 0`);
      await schemaRunner.query(`ALTER TABLE wallets ADD COLUMN IF NOT EXISTS "agencyDiamonds" BIGINT NOT NULL DEFAULT 0`);
      await schemaRunner.query(`ALTER TABLE wallets ADD COLUMN IF NOT EXISTS "reservedDiamonds" BIGINT NOT NULL DEFAULT 0`);
    } catch (err) {
      this.logger.warn(`Wallet schema migration deferred: ${(err as Error).message}`);
      if (!this.schemaRetryTimer) {
        this.schemaRetryTimer = setInterval(() => void this.initializeSchemaAndCatalog(), 30_000);
        this.schemaRetryTimer.unref?.();
      }
      return;
    } finally {
      if (schemaLockAcquired) {
        await releaseJehoSchemaLock(schemaRunner).catch((unlockError) =>
          this.logger.error(`Wallet schema lock release failed; connection discarded: ${(unlockError as Error).message}`),
        );
      }
      await schemaRunner.query('RESET lock_timeout').catch(() => undefined);
      await schemaRunner.query('RESET statement_timeout').catch(() => undefined);
      await schemaRunner.release().catch(() => undefined);
    }
    // These startup data repairs previously ran independently on every API
    // replica. In particular, the silverCoins UPDATE could make every replica
    // contend for the same wallet rows during a rolling deployment. Elect one
    // cluster-wide maintainer and keep the session pinned for the whole repair.
    const runner = this.dataSource.createQueryRunner();
    let maintenanceLockAcquired = false;
    try {
      await runner.connect();
      await runner.query("SET lock_timeout = '250ms'");
      await runner.query("SET statement_timeout = '30s'");
      maintenanceLockAcquired = await tryAcquireJehoSchemaLock(runner);
      if (!maintenanceLockAcquired) {
        // Another replica is performing the shared repair. Retry later in case
        // that process exits before completing the idempotent conversion.
        if (!this.schemaRetryTimer) {
          this.schemaRetryTimer = setInterval(() => void this.initializeSchemaAndCatalog(), 30_000);
          this.schemaRetryTimer.unref?.();
        }
        return;
      }

      // Idempotent one-time balance conversion. Only one replica can execute it.
      const result = await runner.query(`
        UPDATE wallets
        SET coins = COALESCE(coins, 0) + COALESCE("silverCoins", 0),
            "silverCoins" = 0
        WHERE COALESCE("silverCoins", 0) <> 0
      `);
      this.logger.log('Silver-coin retirement completed under the cluster maintenance lock.');
      void result;
      await this.ensureCanonicalPackages();
      if (this.schemaRetryTimer) clearInterval(this.schemaRetryTimer);
      this.schemaRetryTimer = null;
    } catch (err) {
      this.logger.warn(`Wallet startup maintenance deferred: ${(err as Error).message}`);
      if (!this.schemaRetryTimer) {
        this.schemaRetryTimer = setInterval(() => void this.initializeSchemaAndCatalog(), 30_000);
        this.schemaRetryTimer.unref?.();
      }
    } finally {
      if (maintenanceLockAcquired) {
        if (maintenanceLockAcquired) await releaseJehoSchemaLock(runner).catch((unlockError) => this.logger.error(`Wallet maintenance lock release failed; connection discarded: ${(unlockError as Error).message}`));
      }
      await runner.query('RESET lock_timeout').catch(() => undefined);
      await runner.query('RESET statement_timeout').catch(() => undefined);
      await runner.release().catch(() => undefined);
    }
  }

  onModuleDestroy(): void {
    if (this.schemaRetryTimer) clearInterval(this.schemaRetryTimer);
    this.schemaRetryTimer = null;
  }

  /** Force-safe packages if missing, outdated version, or fat density (owner-risk). */
  async ensureCanonicalPackages() {
    const pkgRow = await this.settingsRepo.findOne({
      where: { key: 'recharge_packages' },
    });
    const verKey = 'pricing.version';
    const verRow = await this.settingsRepo.findOne({ where: { key: verKey } });
    const versionOk = String(verRow?.value || '') === PRICING_VERSION;

    let packagesFat = false;
    if (pkgRow?.value) {
      try {
        const list = JSON.parse(pkgRow.value) as Array<{
          coins?: number;
          bonusCoins?: number;
          priceUsd?: number;
        }>;
        for (const p of list || []) {
          const total = Math.max(0, Number(p.coins || 0) + Number(p.bonusCoins || 0));
          const usd = Math.max(0.01, Number(p.priceUsd || 0));
          // >14k coins/$ exceeds owner-safe band after gift cashout math.
          if (total / usd > 14_000) {
            packagesFat = true;
            break;
          }
        }
      } catch {
        packagesFat = true;
      }
    }

    const shouldWrite = !pkgRow?.value || !versionOk || packagesFat;
    if (!shouldWrite) {
      return;
    }

    this.logger.warn(
      `Applying canonical packages ${PRICING_VERSION} (empty=${!pkgRow?.value} staleVer=${!versionOk} fat=${packagesFat})`,
    );
    await this.savePackages([...STANDARD_RECHARGE_PACKAGES] as any);

    const offersRow = await this.settingsRepo.findOne({ where: { key: 'store_offers' } });
    const offersValue = JSON.stringify(
      STANDARD_RECHARGE_PACKAGES.map((pkg) => ({
        sku: pkg.sku,
        coins: pkg.coins,
        bonusCoins: pkg.bonusCoins,
        priceUsd: pkg.priceUsd,
        active: true,
      })),
    );
    if (!offersRow) {
      await this.settingsRepo.save(
        this.settingsRepo.create({
          key: 'store_offers',
          value: offersValue,
          description: 'Play/store offer fallbacks (canonical)',
        }),
      );
    } else {
      offersRow.value = offersValue;
      await this.settingsRepo.save(offersRow);
    }

    if (!verRow) {
      await this.settingsRepo.save(
        this.settingsRepo.create({
          key: verKey,
          value: PRICING_VERSION,
          description: 'Canonical pricing catalog version',
        }),
      );
    } else {
      verRow.value = PRICING_VERSION;
      await this.settingsRepo.save(verRow);
    }
  }

  async getWallet(userId: string) {
    let wallet = await this.walletsRepo.findOne({ where: { userId } });
    if (!wallet) {
      wallet = await this.walletsRepo.save(
        this.walletsRepo.create({ userId }),
      );
    }
    // Legacy: migrate leftover game points into coins (one-shot per wallet).
    const leftoverPoints = Math.max(0, Math.floor(Number(wallet.gamePoints || 0)));
    if (leftoverPoints > 0) {
      wallet.coins = Number(wallet.coins || 0) + leftoverPoints;
      wallet.gamePoints = 0;
      wallet = await this.walletsRepo.save(wallet);
    }
    // CLEAN ECONOMY: ONE diamond pool. Host earnings, agency commission and
    // personal-room earnings all live in wallet.diamonds. The legacy split
    // fields are kept in the response (zeroed / mirrored) only so the current
    // app build keeps parsing without a crash.
    // wallet.diamonds is the actual total balance. reservedDiamonds is a
    // subset of that balance, not an additional balance. Keep it unavailable
    // to every spend path while an agent cash-out is pending.
    const diamonds = Number(wallet.diamonds || 0);
    const reservedDiamonds = Math.max(0, Number(wallet.reservedDiamonds || 0));
    const availableDiamonds = Math.max(0, diamonds - reservedDiamonds);
    const economy = await this.economyConfig();
    const target = economy.withdrawTargetDiamonds;
    const fiatRate = economy.diamondUsdRate;
    const netFiatRate = economy.withdrawalNetUsdRate;
    return {
      ...wallet,
      coins: Number(wallet.coins),
      /** The one and only diamond balance. */
      diamonds,
      availableDiamonds,
      reservedDiamonds,
      personalDiamonds: diamonds,
      personalUsd: Number((diamonds * netFiatRate).toFixed(4)),
      agencyDiamonds: 0,
      agencyUsd: 0,
      diamondsUsd: Number((diamonds * netFiatRate).toFixed(4)),
      traderDiamonds: 0,
      silverCoins: 0,
      gamePoints: 0,
      withdrawTargetDiamonds: target,
      withdrawProgress: target > 0 ? Math.min(1, availableDiamonds / target) : 1,
      canWithdraw: availableDiamonds >= target,
      canWithdrawAgency: availableDiamonds >= target,
      diamondUsdRate: fiatRate,
      withdrawalNetUsdRate: netFiatRate,
      withdrawalMarginPercent: economy.withdrawalMarginPercent,
    };
  }

  async economyConfig() {
    // CLEAN ECONOMY: the diamond USD rate and withdraw threshold are owned by
    // the live ECONOMY config (dashboard → Economy Settings), not scattered keys.
    const coinRate = await this.numberSetting(
      'economy.diamondCoinRate',
      DIAMOND_TO_COIN_RATE,
      0.01,
      1,
    );
    const rate = Number(ECONOMY.diamondUsd) || DIAMOND_TO_FIAT;
    const withdrawalMarginPercent = await this.numberSetting(
      'economy.withdrawal_margin_percent',
      0,
      0,
      100,
    );
    const withdrawalNetUsdRate =
      rate * (1 - withdrawalMarginPercent / 100);
    const minFromUsd = Math.max(1, Math.round(MIN_WITHDRAW_USD / rate));
    const target = Math.max(minFromUsd, Math.floor(ECONOMY.minWithdrawDiamonds || 200000));
    return {
      diamondUsdRate: rate,
      withdrawalNetUsdRate,
      withdrawalMarginPercent,
      diamondCoinRate: coinRate,
      /** التارجت = الحد الأدنى للسحب بالألماس القابل للسحب */
      minWithdrawDiamonds: target,
      withdrawTargetDiamonds: target,
      minWithdrawUsd: MIN_WITHDRAW_USD,
      currency: 'USD',
      managedByAdmin: true,
    };
  }

  /**
   * Cashout package grid: USD + diamonds. Never under $10 (matches host target min).
   * Admin may override via setting `withdraw_packages` JSON array (sub-$10 rows dropped).
   */
  async listWithdrawPackages() {
    const economy = await this.economyConfig();
    const rate = Number(economy.diamondUsdRate) || DIAMOND_TO_FIAT;
    const netRate = Number(economy.withdrawalNetUsdRate) || rate;
    const min = Math.max(
      Math.round(MIN_WITHDRAW_USD / rate),
      Math.floor(Number(economy.minWithdrawDiamonds) || 200000),
    );
    const raw = await this.settingsRepo.findOne({ where: { key: 'withdraw_packages' } });
    let configured: Array<{ id?: string; diamonds?: number; usd?: number; label?: string }> = [];
    if (raw?.value) {
      try {
        const parsed = JSON.parse(raw.value);
        if (Array.isArray(parsed)) configured = parsed;
        else if (Array.isArray(parsed?.items)) configured = parsed.items;
      } catch {
        configured = [];
      }
    }
    const defaultsUsd = [10, 20, 50, 100, 200, 500, 1000];
    let source =
      configured.length > 0
        ? configured
        : defaultsUsd.map((usd, i) => ({
            id: String(i + 1),
            usd,
            diamonds: Math.max(min, Math.round(usd / netRate)),
            label: `$${usd % 1 === 0 ? usd.toFixed(0) : usd.toFixed(2)}`,
          }));
    let items = source
      .map((row, i) => {
        const usd =
          Number(row.usd) > 0
            ? Number(row.usd)
            : Number(row.diamonds) > 0
              ? Number((Number(row.diamonds) * netRate).toFixed(2))
              : 0;
        const diamonds =
          Number(row.diamonds) > 0
            ? Math.floor(Number(row.diamonds))
            : usd > 0
              ? Math.max(min, Math.round(usd / netRate))
              : 0;
        if (usd < MIN_WITHDRAW_USD - 0.001 || diamonds < min) return null;
        const label =
          (row.label && String(row.label).trim()) ||
          `$${usd % 1 === 0 ? usd.toFixed(0) : usd.toFixed(2)}`;
        return {
          id: String(row.id || i + 1),
          diamonds,
          usd: Number(usd.toFixed(2)),
          label,
          currency: 'USD',
        };
      })
      .filter(Boolean);
    // Admin grid may be all sub-$10 legacy rows — promote defaults.
    if (items.length === 0) {
      items = defaultsUsd.map((usd, i) => ({
        id: String(i + 1),
        diamonds: Math.max(min, Math.round(usd / rate)),
        usd,
        label: `$${usd}`,
        currency: 'USD',
      }));
    }
    return {
      items,
      diamondUsdRate: rate,
      withdrawalNetUsdRate: netRate,
      withdrawalMarginPercent: Number(economy.withdrawalMarginPercent) || 0,
      minWithdrawDiamonds: min,
      minWithdrawUsd: MIN_WITHDRAW_USD,
      currency: 'USD',
    };
  }

  /** Admin: persist withdraw package grid (USD + diamonds). */
  async saveWithdrawPackages(items: Array<Record<string, unknown>>) {
    const economy = await this.economyConfig();
    const rate = Number(economy.diamondUsdRate) || DIAMOND_TO_FIAT;
    const netRate = Number(economy.withdrawalNetUsdRate) || rate;
    const min = Math.max(
      Math.round(MIN_WITHDRAW_USD / rate),
      Math.floor(Number(economy.minWithdrawDiamonds) || 200000),
    );
    const cleaned = (Array.isArray(items) ? items : [])
      .map((row, i) => {
        const usd = Number(row?.usd) || 0;
        let diamonds = Math.floor(Number(row?.diamonds) || 0);
        if (usd > 0 && diamonds <= 0) {
          diamonds = Math.max(min, Math.round(usd / netRate));
        }
        if (usd < MIN_WITHDRAW_USD - 0.001 || diamonds < min) return null;
        const label =
          (row?.label && String(row.label).trim()) ||
          `$${usd % 1 === 0 ? usd.toFixed(0) : Number(usd).toFixed(2)}`;
        return {
          id: String(row?.id || i + 1),
          usd: Number(Number(usd).toFixed(2)),
          diamonds,
          label,
        };
      })
      .filter(Boolean);
    let row = await this.settingsRepo.findOne({ where: { key: 'withdraw_packages' } });
    if (!row) {
      row = this.settingsRepo.create({
        key: 'withdraw_packages',
        value: JSON.stringify(cleaned),
        description: 'JEHO withdraw packages (USD + diamonds)',
      });
    } else {
      row.value = JSON.stringify(cleaned);
    }
    await this.settingsRepo.save(row);
    return this.listWithdrawPackages();
  }

  async transactions(userId: string, query: PaginationDto) {
    const [items, total] = await this.txRepo.findAndCount({
      where: { userId },
      skip: query.skip,
      take: query.limit || 20,
      order: { createdAt: 'DESC' },
    });
    return paginate(items, total, query.page || 1, query.limit || 20);
  }

  async resolvePackageBySku(sku: string) {
    if (!sku || !String(sku).trim()) {
      throw new BadRequestException('sku required');
    }
    const { items } = await this.listPackages();
    const pkg = (items || []).find(
      (p: { sku?: string }) => p && String(p.sku) === String(sku),
    ) as
      | {
          sku: string;
          coins: number;
          bonusCoins?: number;
          priceUsd: number;
          label?: string;
        }
      | undefined;
    if (!pkg || !Number(pkg.coins) || !Number.isFinite(Number(pkg.priceUsd))) {
      throw new BadRequestException(`Unknown package SKU: ${sku}`);
    }
    return {
      sku: String(pkg.sku),
      coins: Math.max(1, Math.floor(Number(pkg.coins))),
      bonusCoins: Math.max(0, Math.floor(Number(pkg.bonusCoins) || 0)),
      priceUsd: Number(pkg.priceUsd),
      label: pkg.label ? String(pkg.label) : String(pkg.coins),
    };
  }

  async createRecharge(userId: string, dto: CreateRechargeDto) {
    const provider = dto.provider as PaymentProvider;
    if (!Object.values(PaymentProvider).includes(provider)) {
      throw new BadRequestException('Invalid payment provider');
    }
    const pkg = await this.resolvePackageBySku(dto.sku);
    const order = await this.rechargeRepo.save(
      this.rechargeRepo.create({
        userId,
        sku: pkg.sku,
        coins: pkg.coins,
        bonusCoins: pkg.bonusCoins,
        amountFiat: pkg.priceUsd,
        currency: dto.currency || 'USD',
        provider,
        status: RechargeStatus.PENDING,
      }),
    );
    return order;
  }

  async getOrderForUser(orderId: string, userId: string) {
    const order = await this.rechargeRepo.findOne({ where: { id: orderId } });
    if (!order || order.userId !== userId) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  async completeShamCashRecharge(
    orderId: string,
    providerPaymentId: string,
    note?: string,
    adminId?: string,
  ) {
    const completed = await this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(RechargeOrder, {
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order || order.provider !== PaymentProvider.SHAM_CASH) {
        throw new NotFoundException('طلب شام كاش غير موجود');
      }
      if (order.status !== RechargeStatus.PENDING) {
        throw new BadRequestException('تمت معالجة طلب الشحن مسبقاً');
      }
      const payload = (order.providerPayload || {}) as Record<string, any>;
      if (!payload.receiptSubmittedAt || payload.receiptStatus !== 'pending_review') {
        throw new BadRequestException('لا يمكن اعتماد الطلب قبل استلام إيصال قيد المراجعة');
      }
      const wallet = await manager.findOne(Wallet, {
        where: { userId: order.userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new NotFoundException('Wallet not found');
      const creditCoins = Number(order.coins || 0) + Math.max(0, Number(order.bonusCoins || 0));
      if (!Number.isSafeInteger(creditCoins) || creditCoins <= 0) {
        throw new BadRequestException('قيمة الكوينز للطلب غير صالحة');
      }
      wallet.coins = Number(wallet.coins) + creditCoins;
      wallet.totalRecharged = Number(wallet.totalRecharged) + creditCoins;
      await manager.save(wallet);
      await manager.save(manager.create(WalletTransaction, {
        userId: order.userId,
        type: TransactionType.RECHARGE,
        currency: CurrencyType.COINS,
        amount: creditCoins,
        balanceAfter: Number(wallet.coins),
        referenceType: 'recharge_order',
        referenceId: order.id,
        description: `Sham Cash approved recharge ${creditCoins} coins`,
      }));
      order.status = RechargeStatus.COMPLETED;
      order.completedAt = new Date();
      order.providerPaymentId = providerPaymentId;
      order.providerPayload = {
        ...payload,
        receiptStatus: 'approved',
        adminNote: String(note || '').trim().slice(0, 300),
        confirmedAt: new Date().toISOString(),
        ...(adminId ? { confirmedBy: adminId } : {}),
      };
      return manager.save(order);
    });
    void this.tasksService.recordProgress(completed.userId, 'recharge', 1).catch(() => undefined);
    const usd = Number(completed.amountFiat) || 0;
    if (usd > 0 && this.promotions) {
      void this.promotions.onUserRechargeCompleted(completed.userId, usd).catch((err) =>
        this.logger.warn(`promo after Sham Cash recharge: ${(err as Error).message}`),
      );
    }
    return completed;
  }

  async completeRecharge(orderId: string, providerPaymentId?: string) {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(RechargeOrder, {
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) throw new NotFoundException('Order not found');
      if (order.status === RechargeStatus.COMPLETED) return order;
      if (order.status !== RechargeStatus.PENDING) {
        throw new BadRequestException('Order not payable');
      }

      const wallet = await manager.findOne(Wallet, {
        where: { userId: order.userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new NotFoundException('Wallet not found');

      const creditCoins =
        Number(order.coins) + Math.max(0, Number(order.bonusCoins) || 0);
      if (creditCoins > 0) {
        wallet.coins = Number(wallet.coins) + creditCoins;
        wallet.totalRecharged = Number(wallet.totalRecharged) + creditCoins;
        await manager.save(wallet);
      }

      order.status = RechargeStatus.COMPLETED;
      order.completedAt = new Date();
      order.providerPaymentId = providerPaymentId || order.providerPaymentId;
      await manager.save(order);

      if (creditCoins > 0) {
        await manager.save(
          manager.create(WalletTransaction, {
            userId: order.userId,
            type: TransactionType.RECHARGE,
            currency: CurrencyType.COINS,
            amount: creditCoins,
            balanceAfter: Number(wallet.coins),
            referenceType: 'recharge_order',
            referenceId: order.id,
            description: `Recharged ${creditCoins} coins`,
          }),
        );
      }
      return order;
    }).then(async (order) => {
      void this.tasksService.recordProgress(order.userId, 'recharge', 1).catch(() => undefined);
      const usd = Number(order.amountFiat) || 0;
      if (usd > 0 && this.promotions) {
        void this.promotions
          .onUserRechargeCompleted(order.userId, usd)
          .catch((err) =>
            this.logger.warn(`promo after recharge: ${(err as Error).message}`),
          );
      }
      return order;
    });
  }

  async exchange(userId: string, dto: ExchangeDto) {
    const rate = await this.numberSetting(
      'economy.diamondCoinRate',
      DIAMOND_TO_COIN_RATE,
      0.01,
      1,
    );
    return this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      const reserved = Number(wallet?.reservedDiamonds || 0);
      const available = Number(wallet?.diamonds || 0) - reserved;
      if (!wallet || available < dto.diamonds) {
        throw new BadRequestException('Insufficient available diamonds');
      }
      const coins = Math.floor(dto.diamonds * rate);
      wallet.diamonds = Number(wallet.diamonds) - dto.diamonds;
      wallet.coins = Number(wallet.coins) + coins;
      await manager.save(wallet);

      await manager.save(
        manager.create(WalletTransaction, {
          userId,
          type: TransactionType.EXCHANGE,
          currency: CurrencyType.DIAMONDS,
          amount: -dto.diamonds,
          balanceAfter: Number(wallet.diamonds),
          description: `Exchanged ${dto.diamonds} diamonds for ${coins} coins`,
        }),
      );
      await manager.save(
        manager.create(WalletTransaction, {
          userId,
          type: TransactionType.EXCHANGE,
          currency: CurrencyType.COINS,
          amount: coins,
          balanceAfter: Number(wallet.coins),
          description: `Received ${coins} coins from diamond exchange`,
        }),
      );
      return this.getWallet(userId);
    }).then(async (wallet) => {
      void this.tasksService.recordProgress(userId, 'recharge', 1).catch(() => undefined);
      return wallet;
    });
  }

  private async assertActiveAgencyHost(userId: string) {
    const member = await this.membersRepo.findOne({
      where: {
        userId,
        isActive: true,
        status: AgencyMemberStatus.ACTIVE,
      },
      relations: ['agency'],
    });
    if (
      !member ||
      ![AgencyRole.OWNER, AgencyRole.MANAGER, AgencyRole.HOST].includes(member.role)
    ) {
      throw new ForbiddenException('التبادل متاح للمضيفات المسجّلات بوكالة فقط');
    }
    if (member.agency?.status !== AgencyStatus.ACTIVE) {
      throw new ForbiddenException('الوكالة غير نشطة — لا يمكن التبادل حالياً');
    }
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (String(user?.gender || '').toLowerCase() !== 'female') {
      throw new ForbiddenException('التبادل بين المضيفات فقط');
    }
    return member;
  }

  /**
   * Hostess↔hostess diamond swap: deducted from sender withdrawable diamonds,
   * credited to receiver traderDiamonds (تاجر collection).
   */
  async tradeDiamondsWithHost(
    fromUserId: string,
    toUserId: string,
    amount: number,
  ) {
    const diamonds = Math.floor(Number(amount) || 0);
    if (diamonds < HOST_DIAMOND_TRADE.minAmount) {
      throw new BadRequestException(
        `الحد الأدنى للتبادل ${HOST_DIAMOND_TRADE.minAmount} ماسة`,
      );
    }
    if (diamonds > HOST_DIAMOND_TRADE.maxAmount) {
      throw new BadRequestException(
        `الحد الأقصى للتبادل ${HOST_DIAMOND_TRADE.maxAmount} ماسة`,
      );
    }
    if (!toUserId || toUserId === fromUserId) {
      throw new BadRequestException('اختر مضيفة أخرى للتبادل');
    }
    await this.assertActiveAgencyHost(fromUserId);
    await this.assertActiveAgencyHost(toUserId);

    const refId = `host_trade:${fromUserId}:${toUserId}:${Date.now()}`;
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `host-trade:${fromUserId}`,
      ]);
      const sender = await manager.findOne(Wallet, {
        where: { userId: fromUserId },
        lock: { mode: 'pessimistic_write' },
      });
      const senderAvailable = Number(sender?.diamonds || 0) - Number(sender?.reservedDiamonds || 0);
      if (!sender || senderAvailable < diamonds) {
        throw new BadRequestException('رصيد الماس المتاح غير كافٍ');
      }
      let receiver = await manager.findOne(Wallet, {
        where: { userId: toUserId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!receiver) {
        receiver = await manager.save(
          manager.create(Wallet, {
            userId: toUserId,
            coins: 0,
            diamonds: 0,
            traderDiamonds: 0,
            gamePoints: 0,
          }),
        );
        receiver = await manager.findOne(Wallet, {
          where: { userId: toUserId },
          lock: { mode: 'pessimistic_write' },
        });
      }
      if (!receiver) throw new NotFoundException('محفظة المستلمة غير موجودة');

      // CLEAN ECONOMY: swap moves diamonds between the two single pools.
      sender.diamonds = Number(sender.diamonds) - diamonds;
      receiver.diamonds = Number(receiver.diamonds || 0) + diamonds;
      await manager.save(sender);
      await manager.save(receiver);

      await manager.save(
        manager.create(WalletTransaction, {
          userId: fromUserId,
          type: TransactionType.EXCHANGE,
          currency: CurrencyType.DIAMONDS,
          amount: -diamonds,
          balanceAfter: Number(sender.diamonds),
          referenceType: 'host_trade_send',
          referenceId: refId,
          description: `تبديل ماس مع مضيفة`,
          metadata: { toUserId, diamonds },
        }),
      );
      await manager.save(
        manager.create(WalletTransaction, {
          userId: toUserId,
          type: TransactionType.EXCHANGE,
          currency: CurrencyType.DIAMONDS,
          amount: diamonds,
          balanceAfter: Number(receiver.diamonds || 0),
          referenceType: 'host_trade_receive',
          referenceId: `${refId}:recv`,
          description: `استلام ماس من مضيفة`,
          metadata: { fromUserId, diamonds },
        }),
      );

      return {
        ok: true,
        sent: diamonds,
        toUserId,
        sender: {
          diamonds: Number(sender.diamonds),
          traderDiamonds: 0,
        },
        receiver: {
          diamonds: Number(receiver.diamonds),
          traderDiamonds: 0,
        },
      };
    }).then(async (result) => {
      const senderUser = await this.usersRepo.findOne({ where: { id: fromUserId } });
      const senderName =
        senderUser?.displayName || senderUser?.username || 'مضيفة';
      void this.notifications.notifyUser(
        toUserId,
        NotificationType.WALLET,
        'استلام ماس تاجر',
        `استلمت ${diamonds} ماسة تاجر من ${senderName}.`,
        {
          fromUserId,
          diamonds,
          officialNews: true,
          action: 'host_trade_receive',
        },
      );
      void this.notifications.notifyUser(
        fromUserId,
        NotificationType.WALLET,
        'تم تحويل الماس',
        `أرسلت ${diamonds} ماسة بنجاح.`,
        {
          toUserId,
          diamonds,
          officialNews: true,
          action: 'host_trade_send',
        },
      );
      return result;
    });
  }

  async listPackages() {
    const row = await this.settingsRepo.findOne({ where: { key: 'recharge_packages' } });
    let items = DEFAULT_PACKAGES;
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed) && parsed.length) items = parsed;
      } catch {
        /* keep defaults */
      }
    }
    return { items };
  }

  async savePackages(items: Array<Record<string, unknown>>) {
    if (!Array.isArray(items) || !items.length) {
      throw new BadRequestException('packages required');
    }
    const normalized = items.map((p, i) => {
      const imageUrl = String(p.imageUrl || p.iconUrl || '').trim();
      const row: Record<string, unknown> = {
        id: String(p.id || i + 1),
        sku: String(p.sku || `coins_${p.coins || i}`),
        coins: Number(p.coins) || 0,
        bonusCoins: Number(p.bonusCoins) || 0,
        priceUsd: Number(p.priceUsd) || 0,
        label: String(p.label || p.coins || ''),
        popular: !!p.popular,
      };
      if (imageUrl) {
        row.imageUrl = imageUrl;
        row.iconUrl = imageUrl;
      }
      return row;
    });
    let row = await this.settingsRepo.findOne({ where: { key: 'recharge_packages' } });
    if (!row) {
      row = this.settingsRepo.create({
        key: 'recharge_packages',
        value: JSON.stringify(normalized),
        description: 'In-app coin recharge packages',
      });
    } else {
      row.value = JSON.stringify(normalized);
    }
    await this.settingsRepo.save(row);
    return { items: normalized };
  }

  /** Read a boolean withdrawal policy from dashboard settings. Existing installs default to enabled. */
  private async withdrawalSetting(key: string): Promise<boolean> {
    const row = await this.settingsRepo.findOne({ where: { key } });
    if (!row || row.value == null || row.value === '') return true;
    const value = String(row.value).trim().toLowerCase();
    return value === 'true' || value === '1' || value === 'yes' || value === 'on';
  }

  async requestWithdraw(userId: string, dto: WithdrawDto) {
    const fiatRate = Number(ECONOMY.diamondUsd) || DIAMOND_TO_FIAT;
    const withdrawalMarginPercent = await this.numberSetting(
      'economy.withdrawal_margin_percent',
      0,
      0,
      100,
    );
    const netFiatRate = fiatRate * (1 - withdrawalMarginPercent / 100);
    const configuredMinWithdraw = await this.numberSetting(
      'economy.min_withdraw_diamonds',
      Number(ECONOMY.minWithdrawDiamonds || 200000),
      1,
      1_000_000_000,
    );
    const minWithdraw = Math.floor(configuredMinWithdraw);
    const minFromUsd = Math.max(1, Math.round(MIN_WITHDRAW_USD / (Number(fiatRate) || DIAMOND_TO_FIAT)));
    const minW = Math.max(minFromUsd, Math.floor(minWithdraw));

    const viaAgent = dto.method === 'agent';
    const sourceRaw = String((dto.payoutDetails as any)?.source || '')
      .trim()
      .toLowerCase();
    const isAgencySource =
      sourceRaw === 'agency_commission' ||
      sourceRaw === 'agency_host' ||
      sourceRaw === 'agency' ||
      sourceRaw === 'agency_room' ||
      sourceRaw === 'agency_earnings';
    // Dashboard controls the withdrawal channels. The general wallet switch
    // gates all withdrawals; host/agency switches then gate their stream.
    if (!(await this.withdrawalSetting('withdrawal.wallet_enabled'))) {
      throw new ForbiddenException('السحب من المحفظة معطّل حاليًا من إعدادات المنصة');
    }
    if (
      isAgencySource &&
      !(await this.withdrawalSetting('withdrawal.agency_enabled'))
    ) {
      throw new ForbiddenException('سحب أرباح الوكالة معطّل حاليًا من إعدادات المنصة');
    }
    if (
      !isAgencySource &&
      !(await this.withdrawalSetting('withdrawal.host_enabled'))
    ) {
      throw new ForbiddenException('سحب أرباح المضيف معطّل حاليًا من إعدادات المنصة');
    }
    const stageIdRaw = String(
      (dto.payoutDetails as any)?.stageId ||
        (dto.payoutDetails as any)?.targetStageId ||
        '',
    ).trim();
    let hostTargetStageApproved = false;
    if (isAgencySource && sourceRaw === 'agency_host' && this.hostTarget) {
      const cfg = await this.hostTarget.getConfig().catch(() => null);
      if (cfg?.enabled) {
        const agencyId = String((dto.payoutDetails as any)?.agencyId || '').trim();
        await this.hostTarget.assertTargetWithdrawAllowed(
          userId,
          'host',
          agencyId || null,
          dto.diamonds,
          stageIdRaw || null,
        );
        hostTargetStageApproved = !!stageIdRaw;
      }
    }
    // Global min applies to agency commission + non-target host. Target host uses stage gate.
    if (!hostTargetStageApproved && dto.diamonds < minW) {
      throw new BadRequestException(
        `Minimum withdrawal is ${Math.floor(minW)} diamonds (≈ $${MIN_WITHDRAW_USD})`,
      );
    }
    let agentId: string | null = null;
    if (viaAgent) {
      const rawAgentId = (dto.agentId || '').trim();
      if (!rawAgentId) {
        throw new BadRequestException('اختر وكيلاً للسحب عبر الوكيل');
      }
      const agent = await this.dataSource.getRepository(RechargeAgent).findOne({
        where: {
          id: rawAgentId,
          status: RechargeAgentStatus.ACTIVE,
        },
      });
      if (!agent) {
        throw new BadRequestException('وكيل الشحن غير متاح — اختر وكيل شحن معتمد');
      }
      if (agent.userId === userId) {
        throw new BadRequestException('لا يمكنك السحب عبر حساب الوكيل الخاص بك');
      }
      agentId = agent.id;
    }

    const assignedAgent = viaAgent && agentId
      ? await this.dataSource.getRepository(RechargeAgent).findOne({ where: { id: agentId } })
      : null;
    if (viaAgent && !assignedAgent) {
      throw new BadRequestException('وكيل الشحن المحدد غير متاح');
    }
    // RechargeAgent.commissionBps is the existing per-agent commission setting.
    const agentCommissionPercent = viaAgent
      ? Math.min(50, Math.max(0, Number(assignedAgent?.commissionBps || 0) / 100))
      : 0;
    const request = await this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new BadRequestException('Insufficient diamonds');
      const bal = Number(wallet.diamonds || 0);
      const reserved = Math.max(0, Number(wallet.reservedDiamonds || 0));
      const available = bal - reserved;
      if (available < dto.diamonds) throw new BadRequestException('رصيد الألماس المتاح غير كافٍ');
      if (viaAgent) {
        // Keep the user's displayed total unchanged, but hold the amount so it
        // cannot be exchanged/spent while the agent is processing the request.
        const activeRequest = await manager.findOne(WithdrawRequest, {
          where: [
            { userId, method: 'agent', status: WithdrawStatus.PENDING },
            { userId, method: 'agent', status: WithdrawStatus.APPROVED },
          ],
        });
        if (activeRequest) throw new BadRequestException('لديك طلب سحب عبر وكيل قيد المعالجة بالفعل');
        wallet.reservedDiamonds = Number(wallet.reservedDiamonds || 0) + dto.diamonds;
        await manager.save(wallet);
      } else {
        wallet.diamonds = bal - dto.diamonds;
        await manager.save(wallet);
      }
      const amountFiat = Number((dto.diamonds * netFiatRate).toFixed(2));
      const commissionFiat = Number((amountFiat * agentCommissionPercent / 100).toFixed(2));
      const netPayoutFiat = Number((amountFiat - commissionFiat).toFixed(2));
      const stream = isAgencySource ? 'agency' : 'personal';
      const agencyKind = sourceRaw === 'agency_host' || sourceRaw === 'host'
        ? 'agency_host' : 'agency_commission';
      const sourceTag = isAgencySource ? agencyKind : 'personal_room';
      const created = await manager.save(manager.create(WithdrawRequest, {
        userId, diamonds: dto.diamonds, amountFiat, method: dto.method, agentId,
        payoutDetails: {
          ...(dto.payoutDetails || {}),
          channel: viaAgent ? 'agent' : isAgencySource ? 'agency_pool' : 'personal_room',
          source: viaAgent ? 'agent_withdraw' : sourceTag,
          stream, currency: 'USD',
          ...(viaAgent ? { commissionPercent: agentCommissionPercent, commissionFiat, netPayoutFiat,
            receiptNumber: null, paymentConfirmedAt: null } : {}),
        },
        status: WithdrawStatus.PENDING,
      }));
      if (!viaAgent) {
        await manager.save(manager.create(WalletTransaction, {
          userId, type: TransactionType.WITHDRAW, currency: CurrencyType.DIAMONDS,
          amount: -dto.diamonds, balanceAfter: Number(wallet.diamonds),
          referenceType: isAgencySource ? 'withdraw_request_agency' : 'withdraw_request_personal',
          referenceId: created.id,
          description: isAgencySource
            ? agencyKind === 'agency_host' ? `سحب أرباح مضيفة (روم وكالة) ${dto.diamonds} ماسة` : `سحب عمولة وكالة ${dto.diamonds} ماسة`
            : `سحب أرباح روم شخصي ${dto.diamonds} ماسة`,
          metadata: { stream, source: sourceTag, method: dto.method, grossDiamondUsdRate: fiatRate,
            withdrawalMarginPercent, netDiamondUsdRate: netFiatRate },
        }));
      }
      return { request: created, agencyKind };
    });

    if (viaAgent) {
      const agent = assignedAgent;
      const requester = await this.usersRepo.findOne({ where: { id: userId } });
      const adminUsers = await this.usersRepo.find({ where: [{ staffRole: 'super' }, { staffRole: 'manager' }, { isAdmin: true }] });
      const payload = {
        action: 'agent_withdraw_request', withdrawId: request.request.id, receiptNumber: request.request.id,
        userId, userPublicId: requester?.publicId || null, agentId, diamonds: dto.diamonds,
        amountFiat: Number(request.request.amountFiat),
        commissionFiat: Number((request.request.payoutDetails as any)?.commissionFiat || 0),
        netPayoutFiat: Number((request.request.payoutDetails as any)?.netPayoutFiat || request.request.amountFiat),
        status: request.request.status,
      };
      const requestBody = `طلب سحب من ${requester?.displayName || requester?.username || 'مستخدم'} بقيمة ${Number(request.request.amountFiat).toFixed(2)}. عدد الألماسات: ${Number(dto.diamonds).toLocaleString('en-US')}. رقم العملية: ${request.request.id}`;
      // Persist each delivery before returning success. Keep the two admin inboxes
      // in sync: Official News for the system feed and CHAT for Admin Messages.
      for (const admin of adminUsers) {
        try {
          await this.notifications.create({
            userId: admin.id, type: NotificationType.WALLET,
            title: 'طلب سحب جديد عبر وكيل الشحن', body: requestBody,
            data: { ...payload, officialNews: true, action: 'agent_withdraw_request', deepLink: 'agent_withdraw', withdrawId: request.request.id },
            sendPush: true,
          });
        } catch (err) {
          this.logger.warn(`Official-news withdrawal alert failed for admin=${admin.id} request=${request.request.id}: ${(err as Error).message}`);
        }
        try {
          await this.notifications.create({
            userId: admin.id, type: NotificationType.CHAT,
            title: 'طلب سحب جديد عبر وكيل الشحن', body: requestBody,
            data: { ...payload, adminMessage: true, source: 'agent_withdraw', withdrawId: request.request.id },
            sendPush: false,
          });
        } catch (err) {
          this.logger.warn(`Admin-message withdrawal log failed for admin=${admin.id} request=${request.request.id}: ${(err as Error).message}`);
        }
      }
      if (!agent?.userId) {
        this.logger.error(`Agent withdrawal ${request.request.id} has no assigned agent userId`);
        throw new BadRequestException('تعذر إرسال الطلب إلى وكيل الشحن المحدد');
      }
      // Agent and requester receive persisted Official News + realtime + FCM.
      await this.notifications.notifyUser(userId, NotificationType.WALLET, 'تم تسجيل طلب السحب',
        `تم تسجيل طلبك لدى وكيل الشحن. رقم العملية: ${request.request.id}`,
        { ...payload, officialNews: true, action: 'agent_withdraw_request', deepLink: 'agent_withdraw', withdrawId: request.request.id });
      const agentNotice = await this.notifications.notifyUser(agent.userId, NotificationType.WALLET, 'طلب سحب جديد',
        `لديك طلب سحب جديد بقيمة ${Number(dto.diamonds).toLocaleString('en-US')} ألماس. رقم العملية: ${request.request.id}`,
        { ...payload, officialNews: true, action: 'agent_withdraw_request', deepLink: 'agent_withdraw', withdrawId: request.request.id });
      if (!agentNotice) {
        this.logger.error(`Agent withdrawal notification could not be persisted for agent=${agent.userId} request=${request.request.id}`);
      }
    }

    if (
      this.hostTarget &&
      isAgencySource &&
      request.agencyKind === 'agency_host'
    ) {
      const stageId = String(
        (dto.payoutDetails as any)?.stageId ||
          (dto.payoutDetails as any)?.targetStageId ||
          '',
      ).trim();
      if (stageId) {
        try {
          const marked = await this.hostTarget.markStageSalaryWithdrawn(
            userId,
            stageId,
          );
          if (!marked) {
            this.logger.warn(
              `Host target stage mark returned null after withdraw user=${userId} stage=${stageId}`,
            );
          }
        } catch (err) {
          // Withdraw request already created — never lose money silently without a log.
          this.logger.error(
            `Host target markStageSalaryWithdrawn FAILED after withdraw user=${userId} stage=${stageId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
    return request.request;
  }

  async listWithdraws(userId: string, query: PaginationDto) {
    const [items, total] = await this.withdrawRepo.findAndCount({
      where: { userId },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit || 20,
    });
    return paginate(
      items.map((w) => ({
        id: w.id,
        diamonds: Number(w.diamonds),
        amountFiat: Number(w.amountFiat),
        method: w.method,
        agentId: w.agentId || null,
        channel: w.method === 'agent' ? 'agent' : 'self',
        payoutDetails: w.payoutDetails,
        status: w.status,
        adminNote: w.adminNote || null,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
      })),
      total,
      query.page || 1,
      query.limit || 20,
    );
  }

  async adminAdjust(
    userId: string,
    coinsDelta: number,
    diamondsDelta: number,
    note: string,
    _silverCoinsDelta = 0,
    gamePointsDelta = 0,
  ) {
    // silverCoinsDelta + gamePointsDelta folded into coins (game points currency retired).
    const coins =
      Number(coinsDelta || 0) +
      Number(_silverCoinsDelta || 0) +
      Number(gamePointsDelta || 0);
    return this.dataSource.transaction(async (manager) => {
      let wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        wallet = await manager.save(manager.create(Wallet, { userId }));
      }
      // Absorb any leftover points into coins once.
      const leftover = Math.max(0, Math.floor(Number(wallet.gamePoints || 0)));
      wallet.coins = Number(wallet.coins) + coins + leftover;
      wallet.diamonds = Number(wallet.diamonds) + diamondsDelta;
      wallet.gamePoints = 0;
      if (
        wallet.coins < 0 ||
        wallet.diamonds < 0 ||
        wallet.diamonds < Number(wallet.reservedDiamonds || 0)
      ) {
        throw new BadRequestException('Balance cannot go negative or below reserved diamonds');
      }
      await manager.save(wallet);
      if (coins !== 0 || leftover > 0) {
        await manager.save(
          manager.create(WalletTransaction, {
            userId,
            type: TransactionType.ADMIN_ADJUST,
            currency: CurrencyType.COINS,
            amount: coins + leftover,
            balanceAfter: Number(wallet.coins),
            description: note,
          }),
        );
      }
      if (diamondsDelta !== 0) {
        await manager.save(
          manager.create(WalletTransaction, {
            userId,
            type: TransactionType.ADMIN_ADJUST,
            currency: CurrencyType.DIAMONDS,
            amount: diamondsDelta,
            balanceAfter: Number(wallet.diamonds),
            description: note,
          }),
        );
      }
      return wallet;
    }).then(async (wallet) => {
      const parts: string[] = [];
      if (coins !== 0) {
        parts.push(
          coins > 0
            ? `تم إضافة ${coins} عملة إلى محفظتك`
            : `تم خصم ${Math.abs(coins)} عملة من محفظتك`,
        );
      }
      if (diamondsDelta !== 0) {
        parts.push(
          diamondsDelta > 0
            ? `تم إضافة ${diamondsDelta} ماسة`
            : `تم خصم ${Math.abs(diamondsDelta)} ماسة`,
        );
      }
      if (gamePointsDelta !== 0) {
        // Folded into coins above — no separate game-points notification.
      }
      if (parts.length) {
        const reason = (note || '').trim();
        void this.notifications.notifyUser(
          userId,
          NotificationType.WALLET,
          'تحديث المحفظة',
          parts.join(' · ') + (reason ? `\n${reason}` : ''),
          {
            officialNews: true,
            action: 'admin_adjust',
            coinsDelta: coins,
            diamondsDelta,
            targetUserId: userId,
          },
        );
      }
      return wallet;
    });
  }

  /** Credit coins after a game rewarded ad (capped per UTC day). */
  async creditGameAdReward(
    userId: string,
    coins: number,
    dailyCap: number,
  ) {
    const amount = Math.max(0, Math.floor(Number(coins) || 0));
    const cap = Math.max(0, Math.floor(Number(dailyCap) || 0));
    if (amount <= 0) {
      return { credited: false, coins: 0, remainingToday: 0, balance: 0 };
    }
    return this.dataSource.transaction(async (manager) => {
      const day = new Date().toISOString().slice(0, 10);
      const dayPrefix = `game_ad:${day}:`;
      // Serialize reward claims for the same user/day. Without this lock,
      // concurrent requests can calculate the same claimIndex and collide
      // with uq_wallet_tx_user_reference.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `game-ad:${userId}:${day}`,
      ]);
      const claimedToday = await manager
        .createQueryBuilder(WalletTransaction, 't')
        .where('t.userId = :userId', { userId })
        .andWhere('t.referenceType = :rt', { rt: 'game_ad_reward' })
        .andWhere('t.referenceId LIKE :prefix', { prefix: `${dayPrefix}%` })
        .getCount();

      if (cap > 0 && claimedToday >= cap) {
        const wallet = await manager.findOne(Wallet, { where: { userId } });
        return {
          credited: false,
          coins: 0,
          remainingToday: 0,
          balance: Number(wallet?.coins || 0),
          dailyCapReached: true,
        };
      }

      let wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        wallet = await manager.save(manager.create(Wallet, { userId }));
      }
      wallet.coins = Number(wallet.coins) + amount;
      await manager.save(wallet);
      const claimIndex = claimedToday + 1;
      await manager.save(
        manager.create(WalletTransaction, {
          userId,
          type: TransactionType.GAME_AD_REWARD,
          currency: CurrencyType.COINS,
          amount,
          balanceAfter: Number(wallet.coins),
          description: `مكافأة إعلان لعبة`,
          referenceType: 'game_ad_reward',
          referenceId: `${dayPrefix}${claimIndex}`,
        }),
      );
      const remaining =
        cap > 0 ? Math.max(0, cap - claimIndex) : Number.MAX_SAFE_INTEGER;
      return {
        credited: true,
        coins: amount,
        remainingToday: remaining === Number.MAX_SAFE_INTEGER ? -1 : remaining,
        balance: Number(wallet.coins),
        dailyCapReached: false,
      };
    });
  }

  /** Credit coins for watching a drama episode (once per user+episode). */
  async creditDramaWatchReward(
    userId: string,
    episodeId: string,
    coins: number,
  ) {
    const amount = Math.max(0, Math.floor(Number(coins) || 0));
    if (amount <= 0) {
      return { credited: false, coins: 0, alreadyClaimed: false, balance: 0 };
    }
    return this.dataSource.transaction(async (manager) => {
      // Serialize the same user/episode claim so two simultaneous requests
      // cannot both pass the existence check before the unique insert.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `drama-watch:${userId}:${String(episodeId)}`,
      ]);
      const existing = await manager.findOne(WalletTransaction, {
        where: {
          userId,
          referenceType: 'drama_episode',
          referenceId: String(episodeId),
        },
      });
      if (existing) {
        const wallet = await manager.findOne(Wallet, { where: { userId } });
        return {
          credited: false,
          coins: 0,
          alreadyClaimed: true,
          balance: Number(wallet?.coins || 0),
        };
      }

      let wallet = await manager.findOne(Wallet, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        wallet = await manager.save(manager.create(Wallet, { userId }));
      }
      wallet.coins = Number(wallet.coins) + amount;
      await manager.save(wallet);
      await manager.save(
        manager.create(WalletTransaction, {
          userId,
          type: TransactionType.DRAMA_WATCH,
          currency: CurrencyType.COINS,
          amount,
          balanceAfter: Number(wallet.coins),
          description: `مكافأة مشاهدة حلقة دراما`,
          referenceType: 'drama_episode',
          referenceId: String(episodeId),
        }),
      );
      return {
        credited: true,
        coins: amount,
        alreadyClaimed: false,
        balance: Number(wallet.coins),
      };
    });
  }

  private async numberSetting(
    key: string,
    fallback: number,
    min: number,
    max: number,
  ): Promise<number> {
    const row = await this.settingsRepo.findOne({ where: { key } });
    const parsed = Number(row?.value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  }
}
