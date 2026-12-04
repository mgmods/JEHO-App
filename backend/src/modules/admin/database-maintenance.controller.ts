import { Controller, Get, Post, UseGuards, ServiceUnavailableException, ForbiddenException } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AdminGuard } from '../../common/guards/admin.guard';
import { CurrentUser } from '../../common/decorators';
import { runStagingDatabaseCleanup } from '../../database/staging-database-cleanup';

@ApiTags('Admin database maintenance')
@Controller('admin/database-maintenance')
@UseGuards(JwtAuthGuard, AdminGuard)
@ApiBearerAuth()
export class DatabaseMaintenanceController {
  constructor(private readonly dataSource: DataSource) {}

  private assertSuperAdmin(actor: any): void {
    if (!actor?.isSuperAdmin && String(actor?.staffRole || '').toLowerCase() !== 'super') {
      throw new ForbiddenException('Super Admin access is required for database maintenance.');
    }
  }

  @Get('overview')
  @ApiOperation({ summary: 'Read-only database size and safe cleanup candidates' })
  async overview(@CurrentUser() actor: any) {
    this.assertSuperAdmin(actor);
    const [db] = await this.dataSource.query(`
      SELECT current_database() AS database_name,
             pg_database_size(current_database())::bigint AS database_bytes
    `);
    if (db?.database_name !== 'jeho-staging') {
      throw new ForbiddenException('Database maintenance is restricted to jeho-staging.');
    }
    const tables = await this.dataSource.query(`
      SELECT c.relname AS table_name,
             pg_total_relation_size(c.oid)::bigint AS total_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'jeho_own' AND c.relkind IN ('r', 'm')
      ORDER BY pg_total_relation_size(c.oid) DESC
      LIMIT 12
    `);
    const [candidates] = await this.dataSource.query(`
      SELECT
        CASE WHEN to_regclass('jeho_own.otp_codes') IS NULL THEN 0
          ELSE (SELECT count(*) FROM \"jeho_own\".\"otp_codes\" WHERE \"expiresAt\" < now() - interval '7 days') END AS expired_otp,
        CASE WHEN to_regclass('jeho_own.room_seat_signals') IS NULL THEN 0
          ELSE (SELECT count(*) FROM \"jeho_own\".\"room_seat_signals\" WHERE \"expiresAt\" < now() - interval '1 day') END AS expired_seat_signals
    `);
    return {
      database: db.database_name,
      databaseBytes: Number(db.database_bytes || 0),
      safeCandidates: {
        expiredOtp: Number(candidates?.expired_otp || 0),
        expiredSeatSignals: Number(candidates?.expired_seat_signals || 0),
      },
      largestTables: (tables || []).map((row: Record<string, unknown>) => ({
        name: String(row.table_name || ''),
        bytes: Number(row.total_bytes || 0),
      })),
      deletionScope: ['OTP المنتهية منذ أكثر من 7 أيام', 'إشارات المقاعد المنتهية منذ أكثر من يوم'],
      protectedData: ['الحسابات', 'الأرصدة والمعاملات', 'الهدايا', 'المحادثات', 'الإشعارات'],
    };
  }

  @Post('cleanup')
  @ApiOperation({ summary: 'Delete only expired OTP and room-seat signal rows' })
  async cleanup(@CurrentUser() actor: any) {
    this.assertSuperAdmin(actor);
    const [db] = await this.dataSource.query('SELECT current_database() AS database_name');
    if (db?.database_name !== 'jeho-staging') {
      throw new ForbiddenException('Database cleanup is restricted to jeho-staging.');
    }
    const [before] = await this.dataSource.query(`
      SELECT
        (SELECT count(*) FROM "jeho_own"."otp_codes" WHERE "expiresAt" < now() - interval '7 days')::int AS expired_otp,
        (SELECT count(*) FROM "jeho_own"."room_seat_signals" WHERE "expiresAt" < now() - interval '1 day')::int AS expired_seat_signals
    `);
    try {
      await runStagingDatabaseCleanup(this.dataSource);
      const [after] = await this.dataSource.query(`
        SELECT
          (SELECT count(*) FROM "jeho_own"."otp_codes" WHERE "expiresAt" < now() - interval '7 days')::int AS expired_otp,
          (SELECT count(*) FROM "jeho_own"."room_seat_signals" WHERE "expiresAt" < now() - interval '1 day')::int AS expired_seat_signals
      `);
      const deletedOtp = Math.max(0, Number(before?.expired_otp || 0) - Number(after?.expired_otp || 0));
      const deletedSeatSignals = Math.max(0, Number(before?.expired_seat_signals || 0) - Number(after?.expired_seat_signals || 0));
      return {
        ok: true,
        database: db.database_name,
        deleted: { otp: deletedOtp, roomSeatSignals: deletedSeatSignals, total: deletedOtp + deletedSeatSignals },
        remaining: { otp: Number(after?.expired_otp || 0), roomSeatSignals: Number(after?.expired_seat_signals || 0) },
      };
    } catch {
      throw new ServiceUnavailableException('تعذر تنفيذ التنظيف. لم يتم تنفيذ حذف خارج نطاق السياسة الآمنة.');
    }
  }
}
