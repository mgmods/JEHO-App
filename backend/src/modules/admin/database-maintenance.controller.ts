import { Body, Controller, Get, Post, UseGuards, ServiceUnavailableException, ForbiddenException, BadRequestException } from '@nestjs/common';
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
    if (!['jeho-staging', 'jeho-mg'].includes(String(db?.database_name || ''))) {
      throw new ForbiddenException('Database maintenance is restricted to approved JEHO databases.');
    }
    const tables = await this.dataSource.query(`
      SELECT c.relname AS table_name,
             pg_total_relation_size(c.oid)::bigint AS total_bytes,
             pg_relation_size(c.oid)::bigint AS table_bytes,
             pg_indexes_size(c.oid)::bigint AS index_bytes,
             CASE WHEN c.reltoastrelid = 0 THEN 0
               ELSE pg_total_relation_size(c.reltoastrelid) END::bigint AS toast_bytes,
             COALESCE(s.n_live_tup, 0)::bigint AS estimated_live_rows,
             COALESCE(s.n_dead_tup, 0)::bigint AS estimated_dead_rows,
             s.last_autovacuum,
             s.last_autoanalyze,
             COALESCE(s.n_tup_ins, 0)::bigint AS inserted_rows,
             COALESCE(s.n_tup_upd, 0)::bigint AS updated_rows,
             COALESCE(s.n_tup_del, 0)::bigint AS deleted_rows
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'jeho_own' AND c.relkind IN ('r', 'm')
      ORDER BY pg_total_relation_size(c.oid) DESC
      LIMIT 20
    `);
    const [storage] = await this.dataSource.query(`
      SELECT
        COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS schema_bytes,
        COALESCE(SUM(COALESCE(s.n_live_tup, 0)), 0)::bigint AS estimated_live_rows,
        COALESCE(SUM(COALESCE(s.n_dead_tup, 0)), 0)::bigint AS estimated_dead_rows
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'jeho_own' AND c.relkind IN ('r', 'm')
    `);
    const [activity] = await this.dataSource.query(`
      SELECT COALESCE(temp_files, 0)::bigint AS temp_files,
             COALESCE(temp_bytes, 0)::bigint AS temp_bytes_since_reset,
             stats_reset
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const [candidates] = await this.dataSource.query(`
      SELECT
        CASE WHEN to_regclass('jeho_own.otp_codes') IS NULL THEN 0
          ELSE (SELECT count(*) FROM \"jeho_own\".\"otp_codes\" WHERE \"expiresAt\" < now() - interval '7 days') END AS expired_otp,
        CASE WHEN to_regclass('jeho_own.room_seat_signals') IS NULL THEN 0
          ELSE (SELECT count(*) FROM \"jeho_own\".\"room_seat_signals\" WHERE \"expiresAt\" < now() - interval '1 day') END AS expired_seat_signals
    `);

    // Read-only physical accounting across every schema in the current database.
    // pg_total_relation_size(table) includes its indexes and TOAST, so indexes
    // and TOAST relations are intentionally not counted as separate rows.
    const [allRelations] = await this.dataSource.query(`
      SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS relation_bytes
      FROM pg_class c
      WHERE c.relkind IN ('r', 'm')
    `);
    const schemaRows = await this.dataSource.query(`
      SELECT n.nspname AS schema_name,
             COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS relation_bytes,
             COUNT(c.oid)::bigint AS relation_count
      FROM pg_namespace n
      LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'm')
      GROUP BY n.nspname
      HAVING COALESCE(SUM(pg_total_relation_size(c.oid)), 0) > 0
      ORDER BY SUM(pg_total_relation_size(c.oid)) DESC
      LIMIT 30
    `);
    const largestRelations = await this.dataSource.query(`
      SELECT n.nspname AS schema_name, c.relname AS relation_name,
             c.relkind AS relation_kind,
             pg_total_relation_size(c.oid)::bigint AS total_bytes,
             pg_relation_size(c.oid)::bigint AS heap_bytes,
             pg_indexes_size(c.oid)::bigint AS index_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'm')
      ORDER BY pg_total_relation_size(c.oid) DESC
      LIMIT 20
    `);

    // Best-effort read-only scan of the current database's own directory.
    // Numeric filenames that do not map to any catalog filenode are only
    // reported as candidates; they are never deleted or treated as safe garbage.
    let databaseFileInventory: any = {
      available: false,
      totalFiles: null,
      numericRelationFiles: null,
      unmatchedNumericFiles: null,
      unmatchedNumericBytes: null,
      reason: 'صلاحيات قراءة ملفات مجلد قاعدة البيانات غير متاحة من اتصال التطبيق.',
    };
    try {
      const [inventory] = await this.dataSource.query(`
        WITH db AS (
          SELECT oid::text AS oid
          FROM pg_database
          WHERE datname = current_database()
        ),
        known_filenodes AS (
          SELECT DISTINCT pg_relation_filenode(c.oid)::text AS filenode
          FROM pg_class c
          WHERE c.relkind IN ('r', 'm', 'i', 'S', 't')
            AND pg_relation_filenode(c.oid) IS NOT NULL
        ),
        files AS (
          SELECT f.filename,
                 substring(f.filename from '^([0-9]+)') AS filenode,
                 st.size::bigint AS bytes,
                 st.isdir
          FROM db
          CROSS JOIN LATERAL pg_ls_dir('base/' || db.oid) AS f(filename)
          CROSS JOIN LATERAL pg_stat_file('base/' || db.oid || '/' || f.filename, true) AS st
        )
        SELECT
          COUNT(*) FILTER (WHERE NOT isdir)::bigint AS total_files,
          COUNT(*) FILTER (WHERE NOT isdir AND filenode IS NOT NULL)::bigint AS numeric_relation_files,
          COUNT(*) FILTER (
            WHERE NOT isdir AND filenode IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM known_filenodes k WHERE k.filenode = files.filenode)
          )::bigint AS unmatched_numeric_files,
          COALESCE(SUM(bytes) FILTER (
            WHERE NOT isdir AND filenode IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM known_filenodes k WHERE k.filenode = files.filenode)
          ), 0)::bigint AS unmatched_numeric_bytes
        FROM files
      `);
      databaseFileInventory = {
        available: !!inventory,
        totalFiles: Number(inventory?.total_files || 0),
        numericRelationFiles: Number(inventory?.numeric_relation_files || 0),
        unmatchedNumericFiles: Number(inventory?.unmatched_numeric_files || 0),
        unmatchedNumericBytes: Number(inventory?.unmatched_numeric_bytes || 0),
        note: 'الأسماء الرقمية غير المطابقة لفهارس العلاقات الحالية مرشّحات تحتاج مراجعة؛ لا تُحذف تلقائيًا.',
      };
    } catch {
      // pg_ls_dir/pg_stat_file commonly require elevated managed-Postgres privileges.
    }

    let walFiles: any = { available: false, fileCount: null, bytes: null, reason: 'صلاحية قراءة مجلد WAL غير متاحة من اتصال قاعدة البيانات.' };
    try {
      const [wal] = await this.dataSource.query(`
        SELECT COUNT(*)::bigint AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_waldir()
      `);
      walFiles = {
        available: true,
        fileCount: Number(wal?.file_count || 0),
        bytes: Number(wal?.file_bytes || 0),
      };
    } catch {
      // Managed PostgreSQL providers may deny directory inspection to app roles.
    }

    let walStats: any = { available: false, generatedBytesSinceReset: null, statsResetAt: null };
    try {
      const [wal] = await this.dataSource.query(`
        SELECT wal_bytes::numeric AS wal_bytes, stats_reset
        FROM pg_stat_wal
      `);
      walStats = {
        available: !!wal,
        generatedBytesSinceReset: wal?.wal_bytes == null ? null : Number(wal.wal_bytes),
        statsResetAt: wal?.stats_reset || null,
      };
    } catch {
      // Keep the rest of the diagnostics available on restricted/older servers.
    }

    let liveTempFiles: any = { available: false, fileCount: null, bytes: null, reason: 'صلاحية قراءة مجلد الملفات المؤقتة غير متاحة.' };
    try {
      const [temp] = await this.dataSource.query(`
        SELECT COUNT(*)::bigint AS file_count,
               COALESCE(SUM(size), 0)::bigint AS file_bytes
        FROM pg_ls_tmpdir()
      `);
      liveTempFiles = {
        available: true,
        fileCount: Number(temp?.file_count || 0),
        bytes: Number(temp?.file_bytes || 0),
      };
    } catch {
      // pg_stat_database counters below remain available when directory listing is denied.
    }
    return {
      database: db.database_name,
      databaseBytes: Number(db.database_bytes || 0),
      safeCandidates: {
        expiredOtp: Number(candidates?.expired_otp || 0),
        expiredSeatSignals: Number(candidates?.expired_seat_signals || 0),
      },
      physicalAccounting: {
        databaseBytes: Number(db.database_bytes || 0),
        allRelationBytes: Number(allRelations?.relation_bytes || 0),
        differenceBytes: Number(db.database_bytes || 0) - Number(allRelations?.relation_bytes || 0),
        note: 'الفرق بين pg_database_size ومجموع أحجام العلاقات تقدير محاسبي داخل قاعدة البيانات، وليس قياسًا للمساحة الحرة على Volume أو دليلًا على ملفات يتيمة.',
      },
      schemaBreakdown: (schemaRows || []).map((row: Record<string, unknown>) => ({
        schema: String(row.schema_name || ''),
        bytes: Number(row.relation_bytes || 0),
        relationCount: Number(row.relation_count || 0),
      })),
      largestRelations: (largestRelations || []).map((row: Record<string, unknown>) => ({
        schema: String(row.schema_name || ''),
        name: String(row.relation_name || ''),
        kind: String(row.relation_kind || ''),
        bytes: Number(row.total_bytes || 0),
        heapBytes: Number(row.heap_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
      })),
      databaseFileInventory,
      walDiagnostics: {
        files: walFiles,
        activity: walStats,
        note: 'حجم ملفات WAL الحالي يختلف عن إجمالي WAL المُولّد منذ آخر تصفير للإحصاءات.',
      },
      liveTempDiagnostics: liveTempFiles,
      providerStorage: {
        available: false,
        note: 'استهلاك Volume لدى Ghaymah لا يمكن قراءته من SQL الخاص بقاعدة البيانات وحده؛ يلزم مصدر قياس من منصة الاستضافة.',
      },
      storageDiagnostics: {
        schemaBytes: Number(storage?.schema_bytes || 0),
        databaseMinusSchemaBytes: Number(db.database_bytes || 0) - Number(storage?.schema_bytes || 0),
        estimatedLiveRows: Number(storage?.estimated_live_rows || 0),
        estimatedDeadRows: Number(storage?.estimated_dead_rows || 0),
        temporaryFilesSinceStatsReset: Number(activity?.temp_files || 0),
        temporaryBytesSinceStatsReset: Number(activity?.temp_bytes_since_reset || 0),
        statisticsResetAt: activity?.stats_reset || null,
        note: 'أحجام الصفوف والصفوف الميتة تقديرية من إحصاءات PostgreSQL؛ حجم القاعدة يشمل عناصر خارج مخطط JEHO أيضاً.',
      },
      largestTables: (tables || []).map((row: Record<string, unknown>) => ({
        name: String(row.table_name || ''),
        bytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0),
        toastBytes: Number(row.toast_bytes || 0),
        estimatedLiveRows: Number(row.estimated_live_rows || 0),
        estimatedDeadRows: Number(row.estimated_dead_rows || 0),
        lastAutovacuum: row.last_autovacuum || null,
        lastAutoanalyze: row.last_autoanalyze || null,
        insertedRows: Number(row.inserted_rows || 0),
        updatedRows: Number(row.updated_rows || 0),
        deletedRows: Number(row.deleted_rows || 0),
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

  @Get('reset-preview')
  @ApiOperation({ summary: 'Preview the full JEHO application-data reset scope' })
  async resetPreview(@CurrentUser() actor: any) {
    this.assertSuperAdmin(actor);
    const [db] = await this.dataSource.query(`
      SELECT current_database() AS database_name,
             pg_database_size(current_database())::bigint AS database_bytes
    `);
    if (String(db?.database_name || '') !== 'jeho-staging') {
      throw new ForbiddenException('Full reset preview is restricted to the approved legacy jeho-staging database.');
    }
    const tables = await this.dataSource.query(`
      SELECT c.relname AS table_name,
             COALESCE(s.n_live_tup, 0)::bigint AS estimated_rows,
             pg_total_relation_size(c.oid)::bigint AS total_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'jeho_own'
        AND c.relkind IN ('r', 'p')
        AND NOT c.relispartition
        AND c.relname NOT IN ('admin_users', 'app_settings')
      ORDER BY pg_total_relation_size(c.oid) DESC
    `);
    return {
      database: db.database_name,
      databaseBytes: Number(db.database_bytes || 0),
      tableCount: tables.length,
      estimatedRows: tables.reduce((sum: number, row: any) => sum + Number(row.estimated_rows || 0), 0),
      tables: tables.map((row: any) => ({
        name: String(row.table_name),
        estimatedRows: Number(row.estimated_rows || 0),
        bytes: Number(row.total_bytes || 0),
      })),
      preservedTables: ['admin_users (للحفاظ على دخول لوحة الإدارة)', 'app_settings (للحفاظ على إعدادات تشغيل التطبيق)'],
      warning: 'سيتم حذف جميع الصفوف من جداول بيانات JEHO الأخرى مع إعادة تسلسل المعرفات. لا يمكن التراجع عن العملية.',
    };
  }

  @Post('reset')
  @ApiOperation({ summary: 'Destructively reset all JEHO application data while preserving admin access and app settings' })
  async reset(@CurrentUser() actor: any, @Body() body: any) {
    this.assertSuperAdmin(actor);
    const expectedDatabase = String(body?.expectedDatabase || '').trim();
    const confirmation = String(body?.confirmation || '').trim();
    if (!expectedDatabase || confirmation !== 'امسح كل بيانات JEHO') {
      throw new BadRequestException('اكتب اسم قاعدة البيانات وعبارة التأكيد المطلوبة حرفيًا.');
    }

    const runner = this.dataSource.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction();
      await runner.query("SET LOCAL lock_timeout = '5s'");
      await runner.query("SET LOCAL statement_timeout = '120s'");
      const [db] = await runner.query(`
        SELECT current_database() AS database_name,
               pg_database_size(current_database())::bigint AS database_bytes
      `);
      if (String(db?.database_name || '') !== 'jeho-staging') {
        throw new ForbiddenException('Full reset is restricted to the approved legacy jeho-staging database.');
      }
      if (String(db?.database_name || '') !== expectedDatabase) {
        throw new BadRequestException('اسم قاعدة البيانات لا يطابق الاتصال الحالي؛ تم إلغاء الحذف.');
      }

      const tables = await runner.query(`
        SELECT c.relname AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'jeho_own'
          AND c.relkind IN ('r', 'p')
          AND NOT c.relispartition
          AND c.relname NOT IN ('admin_users', 'app_settings')
        ORDER BY c.relname
      `);
      if (!Array.isArray(tables) || tables.length === 0) {
        throw new BadRequestException('لم يتم العثور على جداول بيانات JEHO للحذف.');
      }

      // Never let TRUNCATE ... CASCADE reach preserved control tables or
      // tables outside the application schema.
      const [unsafeReference] = await runner.query(`
        SELECT child_ns.nspname AS child_schema,
               child.relname AS child_table,
               parent.relname AS parent_table
        FROM pg_constraint fk
        JOIN pg_class child ON child.oid = fk.conrelid
        JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
        JOIN pg_class parent ON parent.oid = fk.confrelid
        JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
        WHERE fk.contype = 'f'
          -- The reset truncates every JEHO table except the two control tables.
          -- Abort if a table outside that deletion set depends on a table being truncated.
          AND parent_ns.nspname = 'jeho_own'
          AND parent.relname NOT IN ('admin_users', 'app_settings')
          AND (
            child_ns.nspname <> 'jeho_own'
            OR child.relname IN ('admin_users', 'app_settings')
          )
        LIMIT 1
      `);
      if (unsafeReference) {
        throw new BadRequestException(
          'أُوقف الحذف لحماية جدول مرتبط خارج نطاق التصفير أو جدول الإدارة والإعدادات. يلزم مراجعة العلاقة أولًا.',
        );
      }

      const quotedTables = tables.map((row: any) =>
        '"jeho_own"."' + String(row.table_name).replace(/"/g, '""') + '"',
      );
      await runner.query(`TRUNCATE TABLE ${quotedTables.join(', ')} RESTART IDENTITY CASCADE`);
      await runner.commitTransaction();

      const [after] = await this.dataSource.query(`
        SELECT pg_database_size(current_database())::bigint AS database_bytes
      `);
      return {
        ok: true,
        database: db.database_name,
        truncatedTables: tables.length,
        preservedTables: ['admin_users', 'app_settings'],
        databaseBytesBefore: Number(db.database_bytes || 0),
        databaseBytesAfter: Number(after?.database_bytes || 0),
        note: 'تم تصفير صفوف جداول بيانات JEHO. قد لا ينخفض الحجم الفيزيائي فورًا؛ PostgreSQL قد يعيد استخدام المساحة المحررة بدل إرجاعها لنظام التخزين.',
      };
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
      if (error instanceof BadRequestException || error instanceof ForbiddenException) throw error;
      throw new ServiceUnavailableException('فشل تصفير قاعدة البيانات وتم التراجع عن العملية.');
    } finally {
      await runner.release().catch(() => undefined);
    }
  }

}
