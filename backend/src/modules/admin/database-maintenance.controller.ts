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
    // Read-only diagnostics include the current JEHO test DB; cleanup still requires an explicit allowlist entry and both safety flags.
    const allowedCleanupDatabases = String(process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES || 'jeho-staging')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    if (!['jeho-staging', 'jeho-mg', 'jeho-prod', 'jehotest'].includes(String(db?.database_name || ''))) {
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
    const [otpExpiryColumn] = await this.dataSource.query(`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'jeho_own' AND table_name = 'otp_codes' AND column_name = 'expiresAt'
      ) AS available
    `);
    const [seatExpiryColumn] = await this.dataSource.query(`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'jeho_own' AND table_name = 'room_seat_signals' AND column_name = 'expiresAt'
      ) AS available
    `);
    let expiredOtp = 0;
    let expiredSeatSignals = 0;
    if (otpExpiryColumn?.available === true) {
      const [count] = await this.dataSource.query(`
        SELECT count(*)::bigint AS total FROM "jeho_own"."otp_codes"
        WHERE "expiresAt" < now() - interval '7 days'
      `);
      expiredOtp = Number(count?.total || 0);
    }
    if (seatExpiryColumn?.available === true) {
      const [count] = await this.dataSource.query(`
        SELECT count(*)::bigint AS total FROM "jeho_own"."room_seat_signals"
        WHERE "expiresAt" < now() - interval '1 day'
      `);
      expiredSeatSignals = Number(count?.total || 0);
    }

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

    let replicationSlots: any = { available: false, slots: [], reason: 'صلاحية قراءة replication slots غير متاحة.' };
    try {
      const slots = await this.dataSource.query(`
        SELECT slot_name, slot_type, active,
               CASE WHEN restart_lsn IS NULL THEN 0
                    ELSE pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::numeric END AS retained_bytes
        FROM pg_replication_slots
        ORDER BY retained_bytes DESC NULLS LAST
        LIMIT 20
      `);
      replicationSlots = {
        available: true,
        slots: (slots || []).map((slot: Record<string, unknown>) => ({
          name: String(slot.slot_name || ''),
          type: String(slot.slot_type || ''),
          active: slot.active === true,
          retainedBytes: Number(slot.retained_bytes || 0),
        })),
      };
    } catch {
      // Managed PostgreSQL may restrict replication-slot visibility.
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
        expiredOtp,
        expiredSeatSignals,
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
        replicationSlots,
        note: 'حجم ملفات WAL الحالي يختلف عن إجمالي WAL المُولّد منذ آخر تصفير للإحصاءات.',
      },
      liveTempDiagnostics: liveTempFiles,
      databaseBudget: (() => {
        const limitBytes = Math.max(0, Number(process.env.JEHO_DATABASE_SIZE_BUDGET_BYTES || 0));
        const usedBytes = Number(db.database_bytes || 0);
        const usagePercent = limitBytes > 0 ? (usedBytes / limitBytes) * 100 : null;
        return {
          configured: limitBytes > 0,
          limitBytes,
          usedBytes,
          usagePercent,
          alertLevel: usagePercent === null ? 'unconfigured' : usagePercent >= 95 ? 'critical' : usagePercent >= 85 ? 'high' : usagePercent >= 70 ? 'warning' : 'normal',
          thresholds: [70, 85, 95],
          note: 'هذه ميزانية PostgreSQL داخلية قابلة للضبط عبر JEHO_DATABASE_SIZE_BUDGET_BYTES، وليست قياساً لاستهلاك Volume لدى Ghaymah.',
        };
      })(),
      cleanupPolicy: {
        enabled: String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true'
          && String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true'
          && allowedCleanupDatabases.includes(db.database_name),
        configured: String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() === 'true',
        backupVerified: String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() === 'true',
        allowedDatabases: allowedCleanupDatabases,
        defaultMode: 'disabled',
        retention: { otpCodesDays: 7, roomSeatSignalsDays: 1, dailyTaskStateDays: 14, dailyTaskStateKeyFamilies: ['task claims/progress', 'daily chat-task peers/paid/session', 'daily host-room invite/count/dwell'], dailyTaskStateMaxRowsPerPass: 2000 },
        maxRowsPerTablePerRun: 10000,
        protectedData: ['users', 'wallets', 'transactions', 'gifts', 'chat', 'notifications', 'rooms', 'moderation history'],
      },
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
      deletionScope: ['OTP المنتهية منذ أكثر من 7 أيام', 'إشارات المقاعد المنتهية منذ أكثر من يوم', 'مفاتيح تقدم/مطالبات المهام اليومية المولدة فقط بعد 14 يوماً'],
      protectedData: ['الحسابات', 'الأرصدة والمعاملات', 'الهدايا', 'المحادثات', 'الإشعارات'],
    };
  }

  @Post('cleanup')
  @ApiOperation({ summary: 'Delete only expired temporary OTP and room-seat rows on an explicitly allowlisted database when enabled' })
  async cleanup(@CurrentUser() actor: any) {
    this.assertSuperAdmin(actor);
    const [db] = await this.dataSource.query('SELECT current_database() AS database_name');
    const allowedCleanupDatabases = String(process.env.JEHO_DB_CLEANUP_ALLOWED_DATABASES || 'jeho-staging')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    if (!db?.database_name || !allowedCleanupDatabases.includes(db.database_name)) {
      throw new ForbiddenException('قاعدة البيانات الحالية غير موجودة ضمن قائمة قواعد البيانات المسموح تنظيفها صراحةً.');
    }
    if (String(process.env.JEHO_DB_CLEANUP_ENABLED || '').toLowerCase() !== 'true'
      || String(process.env.JEHO_DB_CLEANUP_BACKUP_VERIFIED || '').toLowerCase() !== 'true') {
      throw new ForbiddenException('التنظيف معطل. يلزم تفعيل JEHO_DB_CLEANUP_ENABLED=true وJEHO_DB_CLEANUP_BACKUP_VERIFIED=true وإضافة اسم قاعدة البيانات الحالي حرفياً إلى JEHO_DB_CLEANUP_ALLOWED_DATABASES بعد اختبار استعادة نسخة احتياطية.');
    }

    const result = await runStagingDatabaseCleanup(this.dataSource);
    if (result.status !== 'completed') {
      throw new ServiceUnavailableException({
        status: result.status,
        message: result.reason || 'لم تكتمل دورة التنظيف بالكامل.',
        deleted: { ...result.deleted, total: result.deleted.otp + result.deleted.roomSeatSignals },
        note: result.status === 'partial'
          ? 'حدث حذف جزئي قبل ظهور الخطأ؛ راجع سجلات الصيانة قبل إعادة المحاولة.'
          : 'لم يتم تأكيد حذف أي سجل.',
      });
    }
    const total = result.deleted.otp + result.deleted.roomSeatSignals;
    return {
      ok: true,
      database: result.database,
      deleted: { ...result.deleted, total },
      note: 'تم حذف السجلات المنتهية المحددة فقط. المساحة المحررة قابلة لإعادة الاستخدام داخل PostgreSQL ولا يعني ذلك تقلص Volume.',
    };
  }

}
