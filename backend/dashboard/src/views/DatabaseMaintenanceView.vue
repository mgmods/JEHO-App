<template>
  <div class="container-fluid py-2" dir="rtl">
    <PageHeader title="صيانة قاعدة البيانات" subtitle="تشخيص المساحة الفعلية ومراجعة التنظيف الآمن" />
    <div v-if="error" class="alert alert-warning">{{ error }}</div>
    <div
      v-if="overview?.databaseBudget?.configured"
      class="alert mb-3"
      :class="overview.databaseBudget.alertLevel === 'critical' ? 'alert-danger' : overview.databaseBudget.alertLevel === 'high' ? 'alert-warning' : overview.databaseBudget.alertLevel === 'warning' ? 'alert-info' : 'alert-success'"
    >
      <strong>مراقبة ميزانية PostgreSQL:</strong>
      {{ formatBytes(overview.databaseBudget.usedBytes) }} من {{ formatBytes(overview.databaseBudget.limitBytes) }}
      ({{ Number(overview.databaseBudget.usagePercent).toFixed(1) }}%).
      مستوى التنبيه:
      {{ overview.databaseBudget.alertLevel === 'critical' ? 'حرج — 95%' : overview.databaseBudget.alertLevel === 'high' ? 'مرتفع — 85%' : overview.databaseBudget.alertLevel === 'warning' ? 'تحذير — 70%' : 'طبيعي' }}.
      <div class="small mt-1">{{ overview.databaseBudget.note }}</div>
    </div>
    <div v-else-if="overview" class="alert alert-info mb-3">
      مراقبة النسب غير مفعّلة بعد. اضبط JEHO_DATABASE_SIZE_BUDGET_BYTES على خدمة التطبيق لعرض تنبيهات 70% و85% و95%.
      قياس Volume الكامل ما زال يحتاج تكاملاً مباشراً مع Ghaymah.
    </div>
    <div class="row g-3 mb-3">
      <div class="col-12 col-md-3">
        <div class="glass p-3 h-100">
          <div class="text-muted small">حجم قاعدة البيانات الفعلي</div>
          <div class="fs-3 fw-bold mt-1">{{ formatBytes(overview?.databaseBytes || 0) }}</div>
          <div class="small text-muted">{{ overview?.database || '—' }}</div>
        </div>
      </div>
      <div class="col-6 col-md-3">
        <div class="glass p-3 h-100">
          <div class="text-muted small">رموز OTP المنتهية</div>
          <div class="fs-3 fw-bold mt-1">{{ overview?.safeCandidates?.expiredOtp ?? '—' }}</div>
        </div>
      </div>
      <div class="col-6 col-md-3">
        <div class="glass p-3 h-100">
          <div class="text-muted small">إشارات المقاعد المنتهية</div>
          <div class="fs-3 fw-bold mt-1">{{ overview?.safeCandidates?.expiredSeatSignals ?? '—' }}</div>
        </div>
      </div>
      <div class="col-6 col-md-3">
        <div class="glass p-3 h-100">
          <div class="text-muted small">حجم مخطط JEHO / الصفوف الميتة</div>
          <div class="fs-4 fw-bold mt-1">{{ formatBytes(overview?.storageDiagnostics?.schemaBytes || 0) }}</div>
          <div class="small text-muted">ميتة تقديرياً: {{ Number(overview?.storageDiagnostics?.estimatedDeadRows || 0).toLocaleString('en-US') }}</div>
        </div>
      </div>
    </div>

    <section class="glass p-3 mb-3">
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <div>
          <h5 class="mb-1">تشخيص المساحة على مستوى PostgreSQL</h5>
          <p class="text-muted small mb-0">قراءة فقط — لا يحذف ملفات ولا يغيّر بيانات التطبيق.</p>
        </div>
        <span class="badge text-bg-info">فحص تفصيلي</span>
      </div>
      <div class="row g-2 mb-3">
        <div class="col-6 col-lg-3"><div class="rounded p-3 bg-body-tertiary h-100">
          <div class="small text-muted">حجم القاعدة</div><div class="fs-5 fw-bold">{{ formatBytes(overview?.physicalAccounting?.databaseBytes) }}</div>
        </div></div>
        <div class="col-6 col-lg-3"><div class="rounded p-3 bg-body-tertiary h-100">
          <div class="small text-muted">العلاقات الفيزيائية</div><div class="fs-5 fw-bold">{{ formatBytes(overview?.physicalAccounting?.allRelationBytes) }}</div>
        </div></div>
        <div class="col-6 col-lg-3"><div class="rounded p-3 bg-body-tertiary h-100">
          <div class="small text-muted">فرق المحاسبة</div><div class="fs-5 fw-bold">{{ formatBytes(overview?.physicalAccounting?.differenceBytes) }}</div>
        </div></div>
        <div class="col-6 col-lg-3"><div class="rounded p-3 bg-body-tertiary h-100">
          <div class="small text-muted">WAL الحالي</div>
          <div class="fs-5 fw-bold">{{ overview?.walDiagnostics?.files?.available ? formatBytes(overview.walDiagnostics.files.bytes) : 'غير متاح' }}</div>
          <div class="small text-muted">{{ overview?.walDiagnostics?.files?.available ? overview.walDiagnostics.files.fileCount + ' ملف' : 'صلاحيات الاستضافة' }}</div>
        </div></div>
      </div>
      <div class="alert alert-info small mb-3">
        {{ overview?.physicalAccounting?.note }}
        قياس حجم Volume الخاص بغيمة يحتاج بيانات من منصة الاستضافة، ولا يجوز اعتبار فرق المحاسبة مساحة قابلة للحذف.
      </div>
      <div class="row g-3">
        <div class="col-12 col-xl-6">
          <h6 class="mb-2">توزيع المساحة حسب المخطط</h6>
          <div v-if="!overview?.schemaBreakdown?.length" class="text-muted small">لا توجد بيانات مخططات.</div>
          <div v-else class="table-responsive"><table class="table table-sm align-middle">
            <thead><tr><th>المخطط</th><th>العلاقات</th><th class="text-start">الحجم</th></tr></thead>
            <tbody><tr v-for="row in overview.schemaBreakdown" :key="row.schema">
              <td>{{ row.schema }}</td><td>{{ row.relationCount }}</td><td class="text-start">{{ formatBytes(row.bytes) }}</td>
            </tr></tbody>
          </table></div>
        </div>
        <div class="col-12 col-xl-6">
          <h6 class="mb-2">أكبر العلاقات في قاعدة البيانات كاملة</h6>
          <div v-if="!overview?.largestRelations?.length" class="text-muted small">لا توجد بيانات.</div>
          <div v-else class="table-responsive"><table class="table table-sm align-middle">
            <thead><tr><th>المخطط / العلاقة</th><th>النوع</th><th class="text-start">الإجمالي</th></tr></thead>
            <tbody><tr v-for="row in overview.largestRelations" :key="row.schema + '.' + row.name">
              <td><div>{{ row.schema }}</div><div class="small text-muted">{{ row.name }}</div></td>
              <td>{{ relationKindLabel(row.kind) }}</td><td class="text-start">{{ formatBytes(row.bytes) }}</td>
            </tr></tbody>
          </table></div>
        </div>
      </div>
      <div class="row g-3 mt-1">
        <div class="col-12 col-md-4"><div class="border rounded p-3 h-100">
          <h6>نشاط WAL</h6>
          <div v-if="overview?.walDiagnostics?.activity?.available">
            <div class="fw-bold">{{ formatBytes(overview.walDiagnostics.activity.generatedBytesSinceReset) }}</div>
            <div class="small text-muted">إجمالي مُولّد منذ آخر تصفير للإحصاءات</div>
          </div><div v-else class="small text-muted">إحصاءات WAL غير متاحة من صلاحيات الاتصال.</div>
        </div></div>
        <div class="col-12 col-md-4"><div class="border rounded p-3 h-100">
          <h6>الملفات المؤقتة الحالية</h6>
          <div v-if="overview?.liveTempDiagnostics?.available">
            <div class="fw-bold">{{ formatBytes(overview.liveTempDiagnostics.bytes) }}</div>
            <div class="small text-muted">{{ overview.liveTempDiagnostics.fileCount }} ملف حالي</div>
          </div><div v-else class="small text-muted">قائمة الملفات غير متاحة؛ راجع عدادات الاستخدام أدناه.</div>
        </div></div>
        <div class="col-12 col-md-4"><div class="border rounded p-3 h-100">
          <h6>مساحة Ghaymah Volume</h6><div class="fw-bold">تحتاج قياس المنصة</div>
          <div class="small text-muted">{{ overview?.providerStorage?.note }}</div>
        </div></div>
      </div>
      <div class="border rounded p-3 mt-3">
        <h6 class="mb-2">جرد ملفات مجلد قاعدة البيانات</h6>
        <div v-if="overview?.databaseFileInventory?.available" class="row g-2">
          <div class="col-6 col-lg-3"><div class="small text-muted">إجمالي الملفات</div><div class="fw-bold">{{ Number(overview.databaseFileInventory.totalFiles || 0).toLocaleString('en-US') }}</div></div>
          <div class="col-6 col-lg-3"><div class="small text-muted">ملفات بعناوين رقمية</div><div class="fw-bold">{{ Number(overview.databaseFileInventory.numericRelationFiles || 0).toLocaleString('en-US') }}</div></div>
          <div class="col-6 col-lg-3"><div class="small text-muted">غير المطابق لفهارس العلاقات</div><div class="fw-bold">{{ Number(overview.databaseFileInventory.unmatchedNumericFiles || 0).toLocaleString('en-US') }}</div></div>
          <div class="col-6 col-lg-3"><div class="small text-muted">حجم الملفات المرشحة</div><div class="fw-bold">{{ formatBytes(overview.databaseFileInventory.unmatchedNumericBytes) }}</div></div>
        </div>
        <div v-else class="small text-muted">مزود قاعدة البيانات لا يسمح حالياً بقراءة مجلد القاعدة من صلاحيات التطبيق. هذا لا يعني أن الملفات غير موجودة؛ نحتاج صلاحية قراءة من Ghaymah أو فحص دعمها.</div>
        <div class="small text-muted mt-2">{{ overview?.databaseFileInventory?.note || overview?.databaseFileInventory?.reason }}</div>
      </div>
    </section>

    <section class="glass p-3 mb-3">
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
        <div>
          <h5 class="mb-1">التنظيف الآمن</h5>
          <p class="text-muted small mb-0">يحذف فقط OTP المنتهية منذ 7 أيام وإشارات المقاعد المنتهية منذ يوم.</p>
        </div>
        <div class="d-flex gap-2">
          <button class="btn btn-ghost" type="button" :disabled="loading || cleaning" @click="load">تحديث المعاينة</button>
          <button class="btn btn-danger" type="button" :disabled="loading || cleaning || !hasCandidates || !cleanupEnabled" @click="cleanup">
            <span v-if="cleaning" class="spinner-border spinner-border-sm ms-1"></span>
            {{ cleaning ? 'جارٍ التنظيف…' : cleanupEnabled ? 'حذف البيانات المنتهية' : 'التنظيف معطّل افتراضياً' }}
          </button>
        </div>
      </div>
      <div v-if="cleanupEnabled" class="alert alert-warning mb-0 small">
        التنظيف مفعّل لهذه القاعدة بعد تأكيد النسخة الاحتياطية ووجود اسمها ضمن قائمة السماح الصريحة. يحذف دفعات محدودة من OTP المنتهية منذ 7 أيام وإشارات المقاعد المنتهية منذ يوم، وتُنظّف مفاتيح تقدم/مطالبات المهام اليومية المولدة فقط بعد 14 يوماً بدفعات محدودة. لا يلمس الحسابات أو الأرصدة أو المعاملات أو الهدايا أو المحادثات أو الإشعارات أو إعدادات التطبيق العامة. المساحة المحررة تصبح قابلة لإعادة الاستخدام داخل PostgreSQL، ولا نضمن تقلص Volume.
      </div>
      <div v-else class="alert alert-secondary mb-0 small">
        التنظيف التلقائي واليدوي معطّلان افتراضياً. لا يعمل الحذف إلا بعد تفعيل JEHO_DB_CLEANUP_ENABLED=true وJEHO_DB_CLEANUP_BACKUP_VERIFIED=true وإضافة اسم قاعدة البيانات الحالي حرفياً إلى JEHO_DB_CLEANUP_ALLOWED_DATABASES بعد اختبار استعادة النسخة الاحتياطية. الإنتاج يبقى للقراءة فقط ما لم يُضف اسمه صراحةً.
      </div>
    </section>


    <section class="glass p-3">
      <h5 class="mb-3">أكبر الجداول</h5>
      <div v-if="loading" class="text-muted small">جارٍ قراءة الأحجام…</div>
      <div v-else-if="!overview?.largestTables?.length" class="text-muted small">لا توجد بيانات لعرضها.</div>
      <div v-else class="table-responsive">
        <table class="table table-sm align-middle mb-0">
          <thead>
            <tr>
              <th>الجدول</th>
              <th class="text-start">الإجمالي</th>
              <th class="text-start">البيانات</th>
              <th class="text-start">الفهارس</th>
              <th class="text-start">TOAST</th>
              <th class="text-start">الصفوف الحية / الميتة</th>
              <th>آخر تنظيف / تحليل</th>
              <th>إدخال / تحديث / حذف</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in overview.largestTables" :key="row.name">
              <td>{{ row.name }}</td>
              <td class="text-start">{{ formatBytes(row.bytes) }}</td>
              <td class="text-start">{{ formatBytes(row.tableBytes) }}</td>
              <td class="text-start">{{ formatBytes(row.indexBytes) }}</td>
              <td class="text-start">{{ formatBytes(row.toastBytes) }}</td>
              <td class="text-start">
                {{ Number(row.estimatedLiveRows || 0).toLocaleString('en-US') }}
                <span class="text-muted">/ {{ Number(row.estimatedDeadRows || 0).toLocaleString('en-US') }}</span>
              </td>
              <td>
                <div>{{ row.lastAutovacuum ? new Date(row.lastAutovacuum).toLocaleString() : 'لم يسجل' }}</div>
                <div class="small text-muted">تحليل: {{ row.lastAutoanalyze ? new Date(row.lastAutoanalyze).toLocaleString() : 'لم يسجل' }}</div>
              </td>
              <td class="small text-start">
                {{ Number(row.insertedRows || 0).toLocaleString('en-US') }} /
                {{ Number(row.updatedRows || 0).toLocaleString('en-US') }} /
                {{ Number(row.deletedRows || 0).toLocaleString('en-US') }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="overview?.storageDiagnostics" class="small text-muted mt-3">
        مجموع أحجام مخطط JEHO: {{ formatBytes(overview.storageDiagnostics.schemaBytes) }}.
        الفرق عن حجم القاعدة: {{ formatBytes(overview.storageDiagnostics.databaseMinusSchemaBytes) }}.
        الملفات المؤقتة منذ آخر تصفير للإحصاءات: {{ Number(overview.storageDiagnostics.temporaryFilesSinceStatsReset || 0).toLocaleString('en-US') }}
        ({{ formatBytes(overview.storageDiagnostics.temporaryBytesSinceStatsReset || 0) }}).
        آخر إعادة ضبط للإحصاءات: {{ overview.storageDiagnostics.statisticsResetAt ? new Date(overview.storageDiagnostics.statisticsResetAt).toLocaleString() : 'غير متاح' }}.
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { databaseMaintenanceApi } from '@/api'
import { toast } from '@/composables/useToast'
import PageHeader from '@/components/PageHeader.vue'

const overview = ref(null)
const loading = ref(false)
const cleaning = ref(false)
const error = ref('')
const hasCandidates = computed(() =>
  Number(overview.value?.safeCandidates?.expiredOtp || 0) > 0 ||
  Number(overview.value?.safeCandidates?.expiredSeatSignals || 0) > 0,
)
const cleanupEnabled = computed(() => overview.value?.cleanupPolicy?.enabled === true)
let refreshTimer = null

function formatBytes(value) {
  const bytes = Math.max(0, Number(value || 0))
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1 }
  return `${size.toFixed(2)} ${units[index]}`
}

function relationKindLabel(kind) {
  if (kind === 'r') return 'جدول'
  if (kind === 'm') return 'عرض مادي'
  return kind || '—'
}

async function load() {
  loading.value = true
  error.value = ''
  const { data, error: err } = await databaseMaintenanceApi.overview()
  loading.value = false
  if (err) {
    error.value = err.message || 'تعذر قراءة بيانات قاعدة البيانات'
    return
  }
  overview.value = data?.data ?? data
}


async function cleanup() {
  if (!cleanupEnabled.value || !hasCandidates.value || !window.confirm('تأكيد حذف السجلات المؤقتة المنتهية فقط؟ لن يتم حذف بيانات الحسابات أو الأموال أو المحادثات.')) return
  cleaning.value = true
  const { data, error: err } = await databaseMaintenanceApi.cleanup()
  cleaning.value = false
  if (err) {
    toast().danger(err.message || 'فشل التنظيف')
    return
  }
  toast().success(data?.message || 'اكتملت دورة التنظيف')
  await load()
}

onMounted(() => {
  void load()
  refreshTimer = window.setInterval(() => {
    if (!loading.value && !cleaning.value) void load()
  }, 5 * 60 * 1000)
})

onBeforeUnmount(() => {
  if (refreshTimer) window.clearInterval(refreshTimer)
})
</script>
