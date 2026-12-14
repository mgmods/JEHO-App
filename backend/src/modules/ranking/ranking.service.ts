import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  RankingSnapshot,
  RankingPeriod,
  RankingCategory,
} from '../../database/entities/ranking-snapshot.entity';
import { Agency } from '../../database/entities/agency.entity';
import { Room } from '../../database/entities/room.entity';
import { GiftSend } from '../../database/entities/gift-send.entity';
import { User } from '../../database/entities/user.entity';
import { Follow } from '../../database/entities/follow.entity';
import { AppSetting } from '../../database/entities/app-setting.entity';

type RankingBoardItem = {
  targetId: string;
  targetName: string | null;
  score: number;
  rank?: number;
  meta?: Record<string, unknown> | null;
  user?: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    level: number;
    hostBadgeUrl: string | null;
    vipBadgeUrl: string | null;
    frameUrl: string | null;
    followersCount: number;
    countryCode: string | null;
    totalReceivedDiamonds: number;
    nameStyle: Record<string, unknown> | null;
  } | null;
};

@Injectable()
export class RankingService {
  constructor(
    @InjectRepository(RankingSnapshot)
    private readonly snapshotsRepo: Repository<RankingSnapshot>,
    @InjectRepository(Agency)
    private readonly agenciesRepo: Repository<Agency>,
    @InjectRepository(Room)
    private readonly roomsRepo: Repository<Room>,
    @InjectRepository(GiftSend)
    private readonly giftSendsRepo: Repository<GiftSend>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(Follow)
    private readonly followsRepo: Repository<Follow>,
    @InjectRepository(AppSetting)
    private readonly settingsRepo: Repository<AppSetting>,
  ) {}

  // Rewards are stored in the existing app_settings table; no schema migration is required.
  async getRewardConfig() {
    const row = await this.settingsRepo.findOne({ where: { key: 'ranking_reward_config' } });
    const defaults = { enabled: true, weekly: [], monthly: [] };
    if (!row) return defaults;
    try {
      const parsed = JSON.parse(row.value || '{}');
      const normalize = (items: unknown) => Array.isArray(items) ? items.slice(0, 3).map((item: any, index: number) => ({
        rank: index + 1,
        name: String(item?.name || '').slice(0, 80),
        imageUrl: String(item?.imageUrl || '').slice(0, 2048),
        description: String(item?.description || '').slice(0, 180),
        cosmeticId: String(item?.cosmeticId || '').slice(0, 128),
      })) : [];
      return { enabled: parsed.enabled !== false, weekly: normalize(parsed.weekly), monthly: normalize(parsed.monthly) };
    } catch { return defaults; }
  }

  async patchRewardConfig(input: Record<string, unknown>) {
    const normalize = (items: unknown) => {
      if (!Array.isArray(items)) return [];
      return items.slice(0, 3).map((item: any, index: number) => {
        const name = String(item?.name || '').trim().slice(0, 80);
        const imageUrl = String(item?.imageUrl || '').trim().slice(0, 2048);
        const description = String(item?.description || '').trim().slice(0, 180);
        const isHttpsUrl = (() => {
          try {
            const parsed = new URL(imageUrl);
            return parsed.protocol === 'https:' && !!parsed.hostname
              && !parsed.username && !parsed.password;
          } catch {
            return false;
          }
        })();
        const isSafeLocalAsset = (() => {
          try {
            if (!imageUrl.startsWith('/') || imageUrl.startsWith('//') || imageUrl.includes('\\')) {
              return false;
            }
            const parsed = new URL(imageUrl, 'https://jeho-local.invalid');
            if (parsed.origin !== 'https://jeho-local.invalid') return false;
            const decodedPath = decodeURIComponent(parsed.pathname);
            const allowedRoot = /^\/(?:uploads|assets|visual-system)\//i.test(decodedPath);
            const unsafeSegment = decodedPath.split('/').some((part) => part === '.' || part === '..');
            return allowedRoot && !unsafeSegment && !decodedPath.includes('\\');
          } catch {
            return false;
          }
        })();
        if (imageUrl && !isHttpsUrl && !isSafeLocalAsset) {
          throw new BadRequestException('Reward image must be HTTPS or a safe app asset path');
        }
        const cosmeticId = String(item?.cosmeticId || '').trim().slice(0, 128);
        return { rank: index + 1, name, imageUrl, description, cosmeticId };
      });
    };
    const current = await this.getRewardConfig();
    const next = {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
      weekly: input.weekly !== undefined ? normalize(input.weekly) : current.weekly,
      monthly: input.monthly !== undefined ? normalize(input.monthly) : current.monthly,
    };
    let row = await this.settingsRepo.findOne({ where: { key: 'ranking_reward_config' } });
    if (row) { row.value = JSON.stringify(next); await this.settingsRepo.save(row); }
    else await this.settingsRepo.save(this.settingsRepo.create({
      key: 'ranking_reward_config', value: JSON.stringify(next),
      description: 'Dashboard-managed weekly and monthly ranking rewards',
    }));
    return next;
  }

  private weekStart(date: Date): Date {
    const start = new Date(Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
    ));
    const day = start.getUTCDay() || 7;
    start.setUTCDate(start.getUTCDate() - day + 1);
    return start;
  }

  periodKey(period: RankingPeriod, date = new Date()): string {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    if (period === RankingPeriod.DAILY) return `${y}-${m}-${d}`;
    if (period === RankingPeriod.WEEKLY) {
      const start = this.weekStart(date);
      const thursday = new Date(start);
      thursday.setUTCDate(thursday.getUTCDate() + 3);
      const isoYear = thursday.getUTCFullYear();
      const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
      const firstWeekStart = this.weekStart(firstThursday);
      const week = Math.floor((start.getTime() - firstWeekStart.getTime()) / 604800000) + 1;
      return `${isoYear}-W${String(week).padStart(2, '0')}`;
    }
    return `${y}-${m}`;
  }

  private lastSnapshotPruneAt = 0;

  /**
   * Ranking snapshots are rebuildable cache rows, not financial history.
   * Keep daily 14d, weekly 90d and monthly 400d; delete in bounded batches.
   */
  private async pruneExpiredSnapshots(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSnapshotPruneAt < 24 * 60 * 60 * 1000) return;
    // Throttle failures too; a transient database issue must not retry on every board read.
    this.lastSnapshotPruneAt = now;

    try {
      const rows = await this.snapshotsRepo.manager.query(`
        WITH expired_rows AS (
          SELECT ctid
          FROM "jeho_own"."ranking_snapshots"
          WHERE
            ("period" = 'daily' AND "createdAt" < now() - INTERVAL '14 days')
            OR ("period" = 'weekly' AND "createdAt" < now() - INTERVAL '90 days')
            OR ("period" = 'monthly' AND "createdAt" < now() - INTERVAL '400 days')
          ORDER BY "createdAt" ASC
          LIMIT 2000
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM "jeho_own"."ranking_snapshots" AS target
        USING expired_rows
        WHERE target.ctid = expired_rows.ctid
        RETURNING 1
      `);
      if (Array.isArray(rows) && rows.length > 0) {
        console.info(`[JEHO ranking retention] Removed ${rows.length} expired cache snapshots.`);
      }
    } catch (error) {
      // A cache-retention failure must never break ranking reads or writes.
      console.warn('[JEHO ranking retention] Cleanup pass failed:', error);
    }
  }

  async getBoard(period: RankingPeriod, category: RankingCategory, limit = 50) {
    await this.pruneExpiredSnapshots();
    const key = this.periodKey(period);
    // Room ranking is a live occupancy board: never serve a time-window snapshot.
    if (category === RankingCategory.ROOM) {
      const liveRooms = await this.compute(period, category, limit);
      return {
        period,
        category,
        periodKey: key,
        items: liveRooms.map((item, index) => ({ ...item, rank: index + 1 })),
      };
    }
    const cached = await this.snapshotsRepo.find({
      where: { period, category, periodKey: key },
      order: { rank: 'ASC' },
      take: limit,
    });
    // User ranking rows can use the same short cache: names and profile
    // decorations are refreshed by withUserNames() below. Excluding user
    // categories forced every board request to DELETE + INSERT the same
    // snapshot rows, generating avoidable dead tuples and WAL churn.
    const cacheIsFresh =
      cached.length > 0 &&
      Date.now() - new Date(cached[0].updatedAt || cached[0].createdAt).getTime() < 60_000;
    if (cacheIsFresh) {
      const items = this.isUserCategory(category)
        ? await this.withUserNames(
            cached.map((item) => ({
              targetId: item.targetId,
              targetName: item.targetName,
              score: Number(item.score),
              rank: item.rank,
              meta: item.meta,
            })),
          )
        : cached.map((item) => ({ ...item, score: Number(item.score) }));
      return { period, category, periodKey: key, items };
    }

    const items = await this.compute(period, category, limit);
    const snapshotRows = items.map((item, idx) => ({
      period,
      category,
      periodKey: key,
      targetId: item.targetId,
      targetName: item.targetName,
      rank: idx + 1,
      score: item.score,
      // simple-json values are plain JSON objects; keep the partial entity's
      // value un-narrowed for TypeORM's QueryDeepPartialEntity upsert type.
      meta: item.meta ? JSON.parse(JSON.stringify(item.meta)) : null,
    }));

    if (snapshotRows.length) {
      // The bootstrap adds a unique cache key. PostgreSQL updates only changed
      // rows, avoiding a full DELETE + INSERT cycle (dead tuples and WAL churn)
      // every time a board cache expires.
      await this.snapshotsRepo.upsert(snapshotRows, {
        conflictPaths: ['period', 'category', 'periodKey', 'targetId'],
        skipUpdateIfNoValuesChanged: true,
      });
    }

    // Remove only entries that fell out of the current top-N board. Keep all
    // matching cache rows stable; financial source tables are never modified.
    const staleRows = this.snapshotsRepo.createQueryBuilder()
      .delete()
      .where('"period" = :period', { period })
      .andWhere('"category" = :category', { category })
      .andWhere('"periodKey" = :periodKey', { periodKey: key });
    if (items.length) {
      staleRows.andWhere('"targetId" NOT IN (:...targetIds)', {
        targetIds: items.map((item) => item.targetId),
      });
    }
    await staleRows.execute();
    return {
      period,
      category,
      periodKey: key,
      items: items.map((item, idx) => ({ ...item, rank: idx + 1 })),
    };
  }

  private since(period: RankingPeriod): Date {
    const now = new Date();
    if (period === RankingPeriod.DAILY) {
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    }
    if (period === RankingPeriod.WEEKLY) {
      return this.weekStart(now);
    }
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }

  private async compute(
    period: RankingPeriod,
    category: RankingCategory,
    limit: number,
  ): Promise<RankingBoardItem[]> {
    const since = this.since(period);

    if (category === RankingCategory.RICH) {
      const rows = await this.giftSendsRepo
        .createQueryBuilder('g')
        .select('g.senderId', 'targetId')
        .addSelect('SUM(g.totalCoins)', 'score')
        .where('g.createdAt >= :since', { since })
        .groupBy('g.senderId')
        .orderBy('score', 'DESC')
        .limit(Math.min(limit * 5, 500))
        .getRawMany();
      return (await this.withUserNames(rows)).slice(0, limit);
    }

    if (category === RankingCategory.POPULAR) {
      // Popularity = support received (diamonds from gifts), not follow count.
      const rows = await this.giftSendsRepo
        .createQueryBuilder('g')
        .select('g.receiverId', 'targetId')
        .addSelect('SUM(g.diamondsAwarded)', 'score')
        .where('g.createdAt >= :since', { since })
        .groupBy('g.receiverId')
        .orderBy('score', 'DESC')
        .limit(Math.min(limit * 5, 500))
        .getRawMany();
      return (await this.withUserNames(rows)).slice(0, limit);
    }

    if (category === RankingCategory.GIFTS) {
      const rows = await this.giftSendsRepo
        .createQueryBuilder('g')
        .select('g.receiverId', 'targetId')
        .addSelect('SUM(g.diamondsAwarded)', 'score')
        .where('g.createdAt >= :since', { since })
        .groupBy('g.receiverId')
        .orderBy('score', 'DESC')
        .limit(Math.min(limit * 5, 500))
        .getRawMany();
      return (await this.withUserNames(rows)).slice(0, limit);
    }

    if (category === RankingCategory.HOST) {
      const rows = await this.giftSendsRepo
        .createQueryBuilder('g')
        .select('g.receiverId', 'targetId')
        .addSelect('SUM(g.totalCoins)', 'score')
        .where('g.createdAt >= :since', { since })
        .andWhere('g.roomId IS NOT NULL')
        .groupBy('g.receiverId')
        .orderBy('score', 'DESC')
        .limit(Math.min(limit * 5, 500))
        .getRawMany();
      return (await this.withUserNames(rows)).slice(0, limit);
    }

    if (category === RankingCategory.AGENCY) {
      const rows = await this.agenciesRepo.find({
        order: { totalDiamonds: 'DESC' },
        take: limit,
      });
      return rows.map((a) => ({
        targetId: a.id,
        targetName: a.name,
        score: Number(a.totalDiamonds),
      }));
    }

    if (category === RankingCategory.ROOM) {
      const rows = await this.roomsRepo.find({
        where: { status: 'open' as any, isPublic: true },
        order: { viewerCount: 'DESC', updatedAt: 'DESC' },
        take: limit,
      });
      return rows.map((r) => ({
        targetId: r.id,
        targetName: r.title,
        score: r.viewerCount,
        meta: {
          publicId: r.publicId,
          coverUrl: r.coverUrl,
          roomStatus: r.status,
          hostId: r.hostId,
        },
      }));
    }

    return [];
  }

  private async withUserNames(
    rows: Array<{
      targetId: string;
      targetName?: string | null;
      score: string | number;
      rank?: number;
      meta?: Record<string, unknown> | null;
    }>,
  ): Promise<RankingBoardItem[]> {
    const ids = rows.map((r) => r.targetId).filter(Boolean);
    if (!ids.length) return [];
    const users = await this.usersRepo.find({
      where: { id: In(ids) },
      relations: { profile: true, vips: { vipPlan: true } },
    });
    // Hide only accounts whose anonymous mode is currently valid under the same
    // VIP + dashboard policy used by room identity. Expired/disabled modes rank normally.
    const policyRow = await this.settingsRepo.findOne({ where: { key: 'mysterious_man_config' } }).catch(() => null);
    let policy: any = null;
    if (policyRow) {
      try {
        policy = typeof policyRow.value === 'string' ? JSON.parse(policyRow.value) : (policyRow.value || {});
      } catch {
        policy = { enabled: false };
      }
    }
    const allowedLevels = Array.isArray(policy?.eligibleVipLevels)
      ? policy.eligibleVipLevels.map(Number).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 7)
      : [];
    const hiddenIds = new Set<string>();
    for (const user of users) {
      if (!user.mysteriousMode) continue;
      const activeVip = (user.vips || [])
        .filter((vip) => vip.isActive && (!vip.expiresAt || new Date(vip.expiresAt).getTime() > Date.now()))
        .sort((a, b) => Number(b.level || 0) - Number(a.level || 0))[0];
      if (!activeVip) continue;
      const benefits = activeVip.vipPlan?.benefits as any;
      const extra = Array.isArray(benefits) ? benefits : benefits?.extra;
      const eligible = policyRow
        ? policy?.enabled === true && allowedLevels.includes(Number(activeVip.level))
        : Array.isArray(extra) && extra.includes('mysterious_man');
      if (eligible) hiddenIds.add(user.id);
    }
    const map = new Map(users.filter((u) => !hiddenIds.has(u.id)).map((u) => [u.id, u]));
    return rows.filter((r) => map.has(r.targetId)).map((r, rankIndex) => {
      const user = map.get(r.targetId)!;
      const activeVip = (user.vips || [])
        .filter((vip) => vip.isActive && (!vip.expiresAt || new Date(vip.expiresAt).getTime() > Date.now()))
        .sort((a, b) => Number(b.level || 0) - Number(a.level || 0))[0];
      const benefits = activeVip?.vipPlan?.benefits as any;
      const nameStyle = benefits?.visuals?.nameStyle && typeof benefits.visuals.nameStyle === 'object'
        ? benefits.visuals.nameStyle as Record<string, unknown>
        : null;
      return {
        ...r,
        targetId: r.targetId,
        targetName: user.displayName || user.username || r.targetName || null,
        rank: rankIndex + 1,
        score: Number(r.score),
        user: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          level: user.level,
          hostBadgeUrl: user.profile?.hostBadgeUrl || null,
          vipBadgeUrl: user.profile?.vipBadgeUrl || null,
          frameUrl: user.profile?.hostBadgeUrl || user.profile?.vipBadgeUrl || null,
          followersCount: user.profile?.followersCount || 0,
          countryCode: user.profile?.country || null,
          totalReceivedDiamonds: Number(user.profile?.totalReceivedDiamonds) || 0,
          totalSentCoins: Number(user.profile?.totalSentCoins) || 0,
          nameStyle,
        },
      };
    });
  }

  private isUserCategory(category: RankingCategory): boolean {
    return (
      category === RankingCategory.RICH ||
      category === RankingCategory.POPULAR ||
      category === RankingCategory.GIFTS ||
      category === RankingCategory.HOST
    );
  }
}
