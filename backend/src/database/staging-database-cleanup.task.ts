import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { runStagingDatabaseCleanup } from './staging-database-cleanup';
import { runDailyTaskStateRetention } from './daily-task-state-retention';
import { runRankingSnapshotRetention } from './ranking-snapshot-retention';

const CLEANUP_PROCESS_STARTED_AT = new Date().toISOString();
let cleanupRunSequence = 0;

/**
 * Runs database diagnostics daily; deletion is controlled by the exact database allowlist.
 * The cleanup function itself verifies current_database() against the explicit allowlist
 * and takes a PostgreSQL advisory lock before deleting any expired rows.
 */
@Injectable()
export class StagingDatabaseCleanupTask implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StagingDatabaseCleanupTask.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly dataSource: DataSource) {}

  onModuleInit(): void {
    // Run one conservative pass shortly after startup, then continue daily.
    this.timer = setTimeout(() => void this.runAndReschedule(), 60_000);
    this.timer.unref?.();
    const cleanupEnabled =
      String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true' &&
      String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true';
    const allowlist = String(process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES || 'jeho-staging');
    this.logger.log(`Initial JEHO database storage diagnostics scheduled 60 seconds after startup; daily diagnostics follow at 03:20 UTC. Row deletion is ${cleanupEnabled ? `enabled only for explicitly allowlisted databases (${allowlist})` : 'disabled (default; both cleanup and verified-backup flags are required'}.`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNextRun(): void {
    if (this.timer) clearTimeout(this.timer);

    const now = new Date();
    const next = new Date(now);
    next.setUTCHours(3, 20, 0, 0);
    if (next.getTime() <= now.getTime()) {
      next.setUTCDate(next.getUTCDate() + 1);
    }

    this.timer = setTimeout(() => {
      void this.runAndReschedule();
    }, next.getTime() - now.getTime());
    this.timer.unref?.();
  }

  private async runAndReschedule(): Promise<void> {
    const runId = `${process.pid}-${++cleanupRunSequence}`;
    this.logger.log(`Cleanup run starting: runId=${runId} pid=${process.pid} processStartedAt=${CLEANUP_PROCESS_STARTED_AT} uptimeSeconds=${Math.floor(process.uptime())}`);
    if (this.running) {
      this.logger.warn('Previous cleanup pass is still running; skipping overlapping run.');
      this.scheduleNextRun();
      return;
    }

    this.running = true;
    try {
      const result = await runStagingDatabaseCleanup(this.dataSource);
      this.logger.log(`Storage diagnostics result: status=${result.status} database=${result.database || 'unknown'} databaseBytes=${result.databaseBytes ?? 'unavailable'} budgetBytes=${result.budgetBytes ?? 'unconfigured'} usagePercent=${result.usagePercent == null ? 'unconfigured' : result.usagePercent.toFixed(1)} alertLevel=${result.alertLevel || 'unknown'} deletedOtp=${result.deleted.otp} deletedSeatSignals=${result.deleted.roomSeatSignals}`);
      if (result.alertLevel === 'critical') this.logger.error('CRITICAL: PostgreSQL database size reached or exceeded 95% of its configured internal budget.');
      else if (result.alertLevel === 'high') this.logger.warn('HIGH: PostgreSQL database size reached or exceeded 85% of its configured internal budget.');
      else if (result.alertLevel === 'warning') this.logger.warn('WARNING: PostgreSQL database size reached or exceeded 70% of its configured internal budget.');
      try {
        const deletedTaskState = await runDailyTaskStateRetention(this.dataSource);
        if (deletedTaskState > 0) {
          this.logger.log(`Daily task-state retention removed ${deletedTaskState} expired generated keys (14-day grace, bounded batch).`);
        }
      } catch (error) {
        this.logger.warn('Daily task-state retention failed safely; the next scheduled pass can retry.', error instanceof Error ? error.message : String(error));
      }
      try {
        const deletedSnapshots = await runRankingSnapshotRetention(this.dataSource);
        if (deletedSnapshots > 0) {
          this.logger.log(`Ranking snapshot retention removed ${deletedSnapshots} expired rebuildable cache rows (daily 14d, weekly 90d, monthly 400d; bounded batch).`);
        }
      } catch (error) {
        this.logger.warn('Ranking snapshot retention failed safely; the next scheduled pass can retry.', error instanceof Error ? error.message : String(error));
      }
    } catch (error) {
      this.logger.error(
        'Scheduled JEHO storage diagnostics/maintenance pass failed safely.',
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.logger.log(`Cleanup run finished: runId=${runId} pid=${process.pid}`);
      this.running = false;
      this.scheduleNextRun();
    }
  }
}
