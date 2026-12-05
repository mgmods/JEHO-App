<template>
  <div class="container-fluid py-2" dir="rtl">
    <PageHeader title="صيانة قاعدة البيانات" subtitle="مراجعة الحجم وتنظيف السجلات المؤقتة المنتهية فقط" />
    <div v-if="error" class="alert alert-warning">{{ error }}</div>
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
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
        <div>
          <h5 class="mb-1">التنظيف الآمن</h5>
          <p class="text-muted small mb-0">يحذف فقط OTP المنتهية منذ 7 أيام وإشارات المقاعد المنتهية منذ يوم.</p>
        </div>
        <div class="d-flex gap-2">
          <button class="btn btn-ghost" type="button" :disabled="loading || cleaning" @click="load">تحديث المعاينة</button>
          <button class="btn btn-danger" type="button" :disabled="loading || cleaning || !hasCandidates" @click="cleanup">
            <span v-if="cleaning" class="spinner-border spinner-border-sm ms-1"></span>
            {{ cleaning ? 'جارٍ التنظيف…' : 'حذف البيانات المنتهية' }}
          </button>
        </div>
      </div>
      <div class="alert alert-info mb-0 small">لا يتم حذف الحسابات أو الأرصدة أو المعاملات أو الهدايا أو المحادثات أو الإشعارات. هذا الإجراء لا يوقف عمليات التطبيق عند بلوغ 500 ميغا.</div>
    </section>


    <section class="glass p-3 mb-3 border border-danger">
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
        <div>
          <h5 class="mb-1 text-danger">تصفير بيانات قاعدة البيانات بالكامل</h5>
          <p class="text-muted small mb-0">يمسح بيانات JEHO من الجداول مع إبقاء بنية الجداول ودخول الإدارة وإعدادات التطبيق.</p>
        </div>
        <button class="btn btn-outline-danger" type="button" :disabled="resetLoading || resetRunning" @click="loadResetPreview">
          {{ resetLoading ? 'جارٍ فحص الجداول…' : 'فحص ما سيتم حذفه' }}
        </button>
      </div>
      <div v-if="resetPreview" class="alert alert-warning small">
        <div><strong>قاعدة البيانات:</strong> {{ resetPreview.database }}</div>
        <div><strong>الجداول التي ستُصفّر:</strong> {{ resetPreview.tableCount }}</div>
        <div><strong>عدد الصفوف التقديري:</strong> {{ Number(resetPreview.estimatedRows || 0).toLocaleString('en-US') }}</div>
        <div><strong>الحجم الحالي:</strong> {{ formatBytes(resetPreview.databaseBytes) }}</div>
        <div class="mt-1">المحفوظ: حسابات دخول الإدارة وإعدادات التطبيق فقط. بقية بيانات التطبيق ستُحذف نهائيًا.</div>
      </div>
      <div v-if="resetPreview" class="row g-2">
        <div class="col-12">
          <label class="form-label small">اكتب اسم قاعدة البيانات كما يظهر أعلاه</label>
          <input v-model="expectedDatabase" class="form-control" autocomplete="off" :placeholder="resetPreview.database">
        </div>
        <div class="col-12">
          <label class="form-label small">اكتب عبارة التأكيد حرفيًا: امسح كل بيانات JEHO</label>
          <input v-model="resetConfirmation" class="form-control" autocomplete="off" placeholder="امسح كل بيانات JEHO">
        </div>
        <div class="col-12">
          <button class="btn btn-danger w-100" type="button" :disabled="resetRunning || expectedDatabase.trim() !== resetPreview.database || resetConfirmation.trim() !== 'امسح كل بيانات JEHO'" @click="resetDatabase">
            <span v-if="resetRunning" class="spinner-border spinner-border-sm ms-1"></span>
            {{ resetRunning ? 'جارٍ تصفير البيانات…' : 'حذف جميع بيانات JEHO الآن' }}
          </button>
        </div>
      </div>
      <div v-if="resetResult" class="alert alert-success small mt-2 mb-0">
        تم تصفير {{ resetResult.truncatedTables }} جدولًا. الحجم بعد العملية: {{ formatBytes(resetResult.databaseBytesAfter) }}.
        <div>{{ resetResult.note }}</div>
      </div>
      <div class="small text-muted mt-2">ملاحظة: قد لا ينخفض حجم التخزين الفيزيائي مباشرة؛ PostgreSQL قد يعيد استخدام المساحة المحررة. لا يتم حذف إعدادات Ghaymah أو ملفات التخزين الخارجية.</div>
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
import { computed, onMounted, ref } from 'vue'
import { databaseMaintenanceApi } from '@/api'
import { toast } from '@/composables/useToast'
import PageHeader from '@/components/PageHeader.vue'

const overview = ref(null)
const loading = ref(false)
const cleaning = ref(false)
const error = ref('')
const resetPreview = ref(null)
const resetLoading = ref(false)
const resetRunning = ref(false)
const expectedDatabase = ref('')
const resetConfirmation = ref('')
const resetResult = ref(null)
const hasCandidates = computed(() =>
  Number(overview.value?.safeCandidates?.expiredOtp || 0) > 0 ||
  Number(overview.value?.safeCandidates?.expiredSeatSignals || 0) > 0,
)

function formatBytes(value) {
  const bytes = Math.max(0, Number(value || 0))
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1 }
  return `${size.toFixed(2)} ${units[index]}`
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


async function loadResetPreview() {
  resetLoading.value = true
  resetResult.value = null
  const { data, error: err } = await databaseMaintenanceApi.resetPreview()
  resetLoading.value = false
  if (err) {
    toast().danger(err.message || 'تعذر فحص جداول قاعدة البيانات')
    return
  }
  resetPreview.value = data?.data ?? data
  expectedDatabase.value = ''
  resetConfirmation.value = ''
}

async function resetDatabase() {
  if (!resetPreview.value || expectedDatabase.value.trim() !== resetPreview.value.database ||
      resetConfirmation.value.trim() !== 'امسح كل بيانات JEHO') return
  if (!window.confirm('تحذير نهائي: سيتم حذف بيانات المستخدمين والغرف والهدايا والأرصدة والمعاملات والمحادثات وكل بيانات JEHO، ولا يمكن التراجع. هل تؤكد؟')) return
  resetRunning.value = true
  resetResult.value = null
  const { data, error: err } = await databaseMaintenanceApi.reset({
    expectedDatabase: expectedDatabase.value.trim(),
    confirmation: resetConfirmation.value.trim(),
  })
  resetRunning.value = false
  if (err) {
    toast().danger(err.message || 'فشل تصفير قاعدة البيانات')
    return
  }
  resetResult.value = data?.data ?? data
  toast().success('اكتمل تصفير بيانات قاعدة JEHO')
  expectedDatabase.value = ''
  resetConfirmation.value = ''
  await load()
  await loadResetPreview()
}

async function cleanup() {
  if (!hasCandidates.value || !window.confirm('تأكيد حذف السجلات المؤقتة المنتهية فقط؟ لن يتم حذف بيانات الحسابات أو الأموال أو المحادثات.')) return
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

onMounted(load)
</script>
