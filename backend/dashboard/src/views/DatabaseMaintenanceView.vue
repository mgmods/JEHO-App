<template>
  <div class="container-fluid py-2" dir="rtl">
    <PageHeader title="صيانة قاعدة البيانات" subtitle="مراجعة الحجم وتنظيف السجلات المؤقتة المنتهية فقط" />
    <div v-if="error" class="alert alert-warning">{{ error }}</div>
    <div class="row g-3 mb-3">
      <div class="col-12 col-md-4">
        <div class="glass p-3 h-100">
          <div class="text-muted small">حجم قاعدة البيانات الفعلي</div>
          <div class="fs-3 fw-bold mt-1">{{ formatBytes(overview?.databaseBytes || 0) }}</div>
          <div class="small text-muted">{{ overview?.database || '—' }}</div>
        </div>
      </div>
      <div class="col-6 col-md-4">
        <div class="glass p-3 h-100">
          <div class="text-muted small">رموز OTP المنتهية</div>
          <div class="fs-3 fw-bold mt-1">{{ overview?.safeCandidates?.expiredOtp ?? '—' }}</div>
        </div>
      </div>
      <div class="col-6 col-md-4">
        <div class="glass p-3 h-100">
          <div class="text-muted small">إشارات المقاعد المنتهية</div>
          <div class="fs-3 fw-bold mt-1">{{ overview?.safeCandidates?.expiredSeatSignals ?? '—' }}</div>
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

    <section class="glass p-3">
      <h5 class="mb-3">أكبر الجداول</h5>
      <div v-if="loading" class="text-muted small">جارٍ قراءة الأحجام…</div>
      <div v-else-if="!overview?.largestTables?.length" class="text-muted small">لا توجد بيانات لعرضها.</div>
      <div v-else class="table-responsive">
        <table class="table table-sm align-middle mb-0">
          <thead><tr><th>الجدول</th><th class="text-start">الحجم</th></tr></thead>
          <tbody>
            <tr v-for="row in overview.largestTables" :key="row.name">
              <td>{{ row.name }}</td><td class="text-start">{{ formatBytes(row.bytes) }}</td>
            </tr>
          </tbody>
        </table>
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
