<template>
  <div>
    <PageHeader
      :title="t('rechargeAgents.title')"
      subtitle="وكلاء البيع الداخلي +     <div class="glass p-3 mb-4">
      <div class="d-flex justify-content-between align-items-center gap-3 flex-wrap">
        <div>
          <h5 class="mb-1">زر وكيل الشحن داخل التطبيق</h5>
          <div class="small text-muted">يتحكم هذا المفتاح بظهور زر «وكيل الشحن» للمستخدمين العاديين فقط. لا يوقف الوكيل ولا صلاحياته ولا عمليات الشحن.</div>
        </div>
        <div class="form-check form-switch">
          <input id="rechargeAgentProfileButtonEnabled" v-model="profileRechargeAgentButtonEnabled" class="form-check-input" type="checkbox" />
          <label class="form-check-label fw-semibold" for="rechargeAgentProfileButtonEnabled">
            {{ profileRechargeAgentButtonEnabled ? 'تشغيل الزر' : 'إيقاف الزر' }}
          </label>
        </div>
      </div>
      <div class="small mt-2" :class="profileRechargeAgentButtonEnabled ? 'text-success' : 'text-warning'">
        {{ profileRechargeAgentButtonEnabled ? 'الزر ظاهر للمستخدمين العاديين، ويظل ظاهراً تلقائياً لوكيل الشحن النشط.' : 'الزر مخفي عن المستخدمين العاديين فقط، ويظل ظاهراً تلقائياً لوكيل الشحن النشط.' }}
      </div>
      <div class="d-flex justify-content-end mt-3">
        <button type="button" class="btn btn-aurora btn-sm" :disabled="profileRechargeAgentButtonSaving" @click="saveProfileRechargeAgentButton">
          {{ profileRechargeAgentButtonSaving ? 'جارٍ الحفظ…' : 'حفظ إعداد زر وكيل الشحن' }}
        </button>
      </div>
    </div>

طلبات الانضمام من التطبيق (موافقة الإدارة + رصيد float)"
    />
    <AlertMessage v-if="error" :message="error" type="warning" @dismiss="error = ''" />
    <AlertMessage v-if="success" :message="success" type="success" @dismiss="success = ''" />

    <div class="row g-3 mb-4">
      <div class="col-md-3" v-for="stat in stats" :key="stat.label">
        <div class="glass p-3 h-100">
          <div class="text-secondary small">{{ stat.label }}</div>
          <div class="fs-3 fw-bold mt-1">{{ stat.value }}</div>
        </div>
      </div>
    </div>

    <div class="glass p-0 overflow-hidden mb-4">
      <div class="p-3 border-bottom d-flex justify-content-between align-items-center">
        <h5 class="mb-0">طلبات الانضمام من التطبيق</h5>
        <span class="badge text-bg-secondary">{{ pendingApps.length }} قيد المراجعة</span>
      </div>
      <div class="table-responsive">
        <table class="table table-glass table-hover align-middle mb-0">
          <thead>
            <tr>
              <th>المستخدم</th>
              <th>التواصل</th>
              <th>المنطقة</th>
              <th>السبب</th>
              <th>الحالة</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!applications.length">
              <td colspan="6" class="empty-state">لا توجد طلبات بعد</td>
            </tr>
            <tr v-for="app in applications" :key="app.id">
              <td>
                <div class="fw-semibold">{{ userName(app) }}</div>
                <small class="text-muted">{{ app.userId }}</small>
              </td>
              <td>{{ app.contact || '—' }}</td>
              <td>{{ app.region || '—' }}</td>
              <td class="small" style="max-width:16rem">{{ app.reason || '—' }}</td>
              <td><StatusBadge :status="app.status" /></td>
              <td>
                <div class="d-flex gap-2 justify-content-end flex-wrap" v-if="app.status === 'pending'">
                  <button class="btn btn-sm btn-outline-success" @click="approveApp(app)">قبول + float</button>
                  <button class="btn btn-sm btn-outline-danger" @click="rejectApp(app)">رفض</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="glass p-4 mb-4">
      <div class="d-flex justify-content-between align-items-center mb-3">
        <div>
          <h5 class="mb-1">أسعار الجملة (للمرجعية الإدارية)</h5>
          <p class="text-secondary small mb-0">التعيين اليدوي يبقى متاحاً. الطلبات المجانية من التطبيق تحتاج موافقة ثم float.</p>
        </div>
        <button class="btn btn-aurora" :disabled="saving" @click="savePricing">حفظ الأسعار</button>
      </div>
      <div class="row g-3">
        <div class="col-md-4">
          <label class="form-label">سعر الجملة لكل 100 عملة (USDT)</label>
          <input v-model.number="pricing.wholesalePer100CoinsUsdt" type="number" min="0" step="0.00000001" class="form-control" />
        </div>
        <div class="col-md-4">
          <label class="form-label">سعر البيع المقترح لكل 100 عملة</label>
          <input v-model.number="pricing.suggestedRetailPer100CoinsUsdt" type="number" min="0" step="0.00000001" class="form-control" />
        </div>
        <div class="col-md-4">
          <label class="form-label">مثال: تكلفة 100,000 عملة</label>
          <div class="form-control bg-transparent">{{ quoteExample }} USDT</div>
        </div>
      </div>
    </div>

    <div class="glass p-3 mb-4">
      <h5 class="mb-3">تعيين وكيل بيع داخلي</h5>
      <form class="row g-2 align-items-end" @submit.prevent="assign">
        <div class="col-lg-5">
          <label class="form-label">{{ t('rechargeAgents.userId') }}</label>
          <input v-model.trim="assignForm.userId" class="form-control" required placeholder="userId / UUID" />
        </div>
        <div class="col-lg-3">
          <label class="form-label">{{ t('rechargeAgents.initialFloat') }}</label>
          <input v-model.number="assignForm.floatCoins" type="number" min="0" class="form-control" />
        </div>
        <div class="col-lg-2">
          <label class="form-label">العمولة %</label>
          <input v-model.number="assignForm.commissionPercent" type="number" min="0" max="100" step=".01" class="form-control" />
        </div>
        <div class="col-auto">
          <button class="btn btn-aurora" :disabled="saving">تعيين الوكيل</button>
        </div>
      </form>
    </div>

    <div class="glass p-0 overflow-hidden">
      <div class="p-3 border-bottom"><h5 class="mb-0">وكلاء البيع الداخلي</h5></div>
      <div class="px-3 pt-2">
        <BulkActionBar
          :count="agents.length"
          :selected-count="agentSelectedCount"
          :all-selected="agentAllSelected"
          :some-selected="agentSomeSelected"
          :busy="bulkBusy"
          :actions="agentBulkActions"
          @toggle-all="agentToggleAll"
          @clear="agentClear"
          @action="onAgentBulkAction"
        />
      </div>
      <LoadingSpinner v-if="loading" />
      <div v-else class="table-responsive">
        <table class="table table-glass table-hover align-middle mb-0">
          <thead>
            <tr>
              <th style="width:2.2rem"></th>
              <th>الوكيل</th>
              <th>الرصيد (float)</th>
              <th>مبيعات اليوم</th>
              <th>العمولة</th>
              <th>الحالة</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!agents.length">
              <td colspan="7" class="empty-state">لا يوجد وكلاء بيع داخلي — عيّن من النموذج أعلاه</td>
            </tr>
            <tr v-for="agent in agents" :key="agent.id">
              <td>
                <input
                  type="checkbox"
                  class="form-check-input"
                  :checked="agentIsSelected(agent.id)"
                  @change="agentToggle(agent.id)"
                />
              </td>
              <td>
                <div class="fw-semibold">{{ userName(agent) }}</div>
                <small class="text-muted">{{ agent.userId }}</small>
              </td>
              <td>{{ formatNumber(agent.floatCoins) }}</td>
              <td>{{ formatNumber(agent.dailySoldCoins) }}</td>
              <td>{{ ((agent.commissionBps || 0) / 100).toFixed(2) }}%</td>
              <td><StatusBadge :status="agent.status" /></td>
              <td>
                <div class="d-flex gap-2 justify-content-end flex-wrap">
                  <button class="btn btn-sm btn-outline-light" @click="adjustFloat(agent)">تعديل الرصيد</button>
                  <button
                    v-if="agent.status === 'active'"
                    class="btn btn-sm btn-outline-warning"
                    @click="setStatus(agent, 'suspended')"
                  >تعليق</button>
                  <button
                    v-else
                    class="btn btn-sm btn-outline-success"
                    @click="setStatus(agent, 'active')"
                  >تفعيل</button>
                  <button class="btn btn-sm btn-outline-danger" @click="removeAgent(agent)">حذف نهائي</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <ConfirmDialog
      v-model="confirmOpen"
      :title="confirmTitle"
      :message="confirmMsg"
      @confirm="runConfirm"
      @cancel="pendingAction = null"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { rechargeAgentsApi, settingsApi } from '@/api'
import { extractList, formatNumber } from '@/composables/useUtils'
import { toast } from '@/composables/useToast'
import { askPrompt } from '@/composables/usePrompt'
import { useBulkSelection } from '@/composables/useBulkSelection'
import { runBulk } from '@/composables/useBulk'
import PageHeader from '@/components/PageHeader.vue'
import AlertMessage from '@/components/AlertMessage.vue'
import LoadingSpinner from '@/components/LoadingSpinner.vue'
import StatusBadge from '@/components/StatusBadge.vue'
import BulkActionBar from '@/components/BulkActionBar.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'

const { t } = useI18n()
const agents = ref([])
const applications = ref([])
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const success = ref('')
const profileRechargeAgentButtonEnabled = ref(true)
const profileRechargeAgentButtonSaving = ref(false)
const bulkBusy = ref(false)
const pricing = reactive({
  membershipFeeUsdt: 0,
  wholesalePer100CoinsUsdt: 0.01,
  suggestedRetailPer100CoinsUsdt: 0.015,
  minInitialCoins: 10000,
  maxInitialCoins: 10000000,
})
const assignForm = reactive({ userId: '', floatCoins: 0, commissionPercent: 0 })

const pendingApps = computed(() =>
  applications.value.filter((a) => String(a.status || '').toLowerCase() === 'pending'),
)

const {
  selectedIds: agentSelectedIds,
  selectedCount: agentSelectedCount,
  allSelected: agentAllSelected,
  someSelected: agentSomeSelected,
  isSelected: agentIsSelected,
  toggle: agentToggle,
  clear: agentClear,
  toggleAll: agentToggleAll,
} = useBulkSelection(agents)

const agentBulkActions = computed(() => [
  { key: 'activate', label: t('bulk.activateSelected'), icon: 'bi-check2-circle', variant: 'btn-outline-success' },
  { key: 'suspend', label: t('bulk.suspendSelected'), icon: 'bi-pause', variant: 'btn-outline-warning' },
  { key: 'delete', label: t('bulk.deleteSelected'), icon: 'bi-trash', variant: 'btn-outline-danger' },
])

async function onAgentBulkAction(key) {
  const ids = agentSelectedIds.value
  if (!ids.length) return
  const messages = {
    activate: t('bulk.confirmApprove', { count: ids.length }),
    suspend: t('bulk.confirmSuspend', { count: ids.length }),
    delete: t('bulk.confirmDelete', { count: ids.length }),
  }
  confirmTitle.value = t('bulk.selectAll')
  confirmMsg.value = messages[key] || messages.delete
  pendingAction.value = async () => {
    bulkBusy.value = true
    const data = await runBulk({ resource: 'recharge-agents', action: key, ids, t })
    bulkBusy.value = false
    if (data) {
      agentClear()
      await load()
    }
  }
  confirmOpen.value = true
}

const stats = computed(() => [
  { label: 'الوكلاء النشطون', value: agents.value.filter((x) => x.status === 'active').length },
  {
    label: 'طلبات معلّقة',
    value: pendingApps.value.length,
  },
  {
    label: 'إجمالي أرصدة الوكلاء (float)',
    value: formatNumber(agents.value.reduce((n, x) => n + Number(x.floatCoins || 0), 0)),
  },
  {
    label: 'مبيعات اليوم (عملات)',
    value: formatNumber(agents.value.reduce((n, x) => n + Number(x.dailySoldCoins || 0), 0)),
  },
])
const quoteExample = computed(() =>
  money((100000 / 100) * Number(pricing.wholesalePer100CoinsUsdt || 0)),
)

function money(value) {
  return Number(value || 0).toLocaleString(undefined, { maximumFractionDigits: 8 })
}
function userName(item) {
  return item.user?.displayName || item.user?.username || item.userId
}
function unwrap(data) {
  return data?.data || data || {}
}

async function loadProfileRechargeAgentButton() {
  const { data, error: err } = await settingsApi.get()
  if (err) { error.value = err.message; return }
  const rows = Array.isArray(data) ? data : (data?.data || [])
  const row = Array.isArray(rows) ? rows.find((item) => item?.key === 'features.profile_recharge_agent_button_enabled') : null
  const raw = String(row?.value ?? 'true').trim().toLowerCase()
  profileRechargeAgentButtonEnabled.value = !['false', '0', 'no', 'off'].includes(raw)
}

async function saveProfileRechargeAgentButton() {
  profileRechargeAgentButtonSaving.value = true
  error.value = ''
  try {
    const { error: err } = await settingsApi.update({
      'features.profile_recharge_agent_button_enabled': String(!!profileRechargeAgentButtonEnabled.value),
    })
    if (err) throw new Error(err.message || 'تعذر حفظ إعداد زر وكيل الشحن.')
    await loadProfileRechargeAgentButton()
    success.value = 'تم حفظ إعداد ظهور زر وكيل الشحن في التطبيق.'
    toast().success(success.value)
  } catch (e) {
    error.value = e?.message || 'تعذر حفظ إعداد زر وكيل الشحن.'
    toast().danger(error.value)
  } finally { profileRechargeAgentButtonSaving.value = false }
}

async function load() {
  loading.value = true
  error.value = ''
  const [agentsResult, pricingResult, appsResult] = await Promise.all([
    rechargeAgentsApi.agents(),
    rechargeAgentsApi.pricing(),
    rechargeAgentsApi.applications(),
  ])
  loading.value = false
  const failed = agentsResult.error || pricingResult.error || appsResult.error
  if (failed) return (error.value = failed.message)
  agents.value = extractList(agentsResult.data)
  applications.value = extractList(appsResult.data)
  Object.assign(pricing, unwrap(pricingResult.data))
}

async function approveApp(app) {
  const floatRaw = await askPrompt({
    title: 'قبول طلب وكيل شحن',
    label: 'رصيد float (عملات) عند التفعيل — 0 = بدون رصيد الآن',
    defaultValue: String(app.requestedCoins || 0),
    required: true,
  })
  if (floatRaw === null) return
  const floatCoins = Math.max(0, Math.floor(Number(floatRaw) || 0))
  const noteRaw = await askPrompt({
    title: 'ملاحظة (اختياري)',
    label: 'ملاحظة الموافقة',
    defaultValue: '',
  })
  if (noteRaw === null) return
  const result = await rechargeAgentsApi.approveApplication(app.id, {
    floatCoins,
    note: noteRaw,
  })
  if (result.error) {
    error.value = result.error.message
    toast().danger(error.value)
  } else {
    success.value = 'تم قبول الطلب وتفعيل الوكيل'
    toast().success(success.value)
    await load()
  }
}

async function rejectApp(app) {
  const noteRaw = await askPrompt({
    title: 'رفض الطلب',
    label: 'سبب الرفض',
    defaultValue: '',
  })
  if (noteRaw === null) return
  const result = await rechargeAgentsApi.rejectApplication(app.id, { note: noteRaw })
  if (result.error) {
    error.value = result.error.message
    toast().danger(error.value)
  } else {
    success.value = 'تم رفض الطلب'
    toast().success(success.value)
    await load()
  }
}

async function savePricing() {
  saving.value = true
  const result = await rechargeAgentsApi.updatePricing({ ...pricing })
  saving.value = false
  if (result.error) return (error.value = result.error.message)
  Object.assign(pricing, unwrap(result.data))
  success.value = 'تم حفظ الأسعار'
}

async function assign() {
  saving.value = true
  const result = await rechargeAgentsApi.assign({
    userId: assignForm.userId,
    floatCoins: Number(assignForm.floatCoins || 0),
    commissionBps: Math.round(Number(assignForm.commissionPercent || 0) * 100),
  })
  saving.value = false
  if (result.error) {
    error.value = result.error.message
    toast().danger(error.value)
    return
  }
  Object.assign(assignForm, { userId: '', floatCoins: 0, commissionPercent: 0 })
  success.value = 'تم تعيين وكيل البيع الداخلي'
  toast().success(success.value)
  await load()
}

async function setStatus(agent, status) {
  const noteRaw = await askPrompt({
    title: status === 'suspended' ? 'تعليق الوكيل' : 'تفعيل الوكيل',
    label: status === 'suspended' ? 'سبب التعليق' : 'ملاحظة التفعيل',
    defaultValue: '',
  })
  if (noteRaw === null) return
  const result = await rechargeAgentsApi.update(agent.id, { status, notes: noteRaw })
  if (result.error) {
    error.value = result.error.message
    toast().danger(error.value)
  } else {
    success.value = status === 'active' ? 'تم تفعيل الوكيل' : 'تم تعليق الوكيل'
    toast().success(success.value)
    await load()
  }
}

async function adjustFloat(agent) {
  const raw = await askPrompt({
    title: 'تعديل الرصيد',
    label: 'كمية الإضافة (+) أو الخصم (-)',
    defaultValue: '0',
    required: true,
  })
  if (raw === null) return
  const amount = Number(raw)
  if (!Number.isInteger(amount) || amount === 0) {
    error.value = 'الكمية غير صحيحة'
    toast().danger(error.value)
    return
  }
  let usdPaid
  if (amount > 0) {
    const usdRaw = await askPrompt({
      title: 'بونص الوكيل',
      label: 'كم دولار دُفع؟ (200→+12% · 500→+15% · 1000→+20%)',
      defaultValue: '',
    })
    if (usdRaw === null) return
    if (String(usdRaw).trim() !== '') {
      usdPaid = Number(usdRaw)
      if (!Number.isFinite(usdPaid) || usdPaid < 0) {
        error.value = 'مبلغ الدولار غير صحيح'
        toast().danger(error.value)
        return
      }
    }
  }
  const noteRaw = await askPrompt({
    title: 'تعديل الرصيد',
    label: 'سبب تعديل الرصيد',
    defaultValue: '',
  })
  if (noteRaw === null) return
  const payload = { amount, note: noteRaw }
  if (usdPaid !== undefined) payload.usdPaid = usdPaid
  const result = await rechargeAgentsApi.adjustFloat(agent.id, payload)
  if (result.error) {
    error.value = result.error.message
    toast().danger(error.value)
  } else {
    const data = result.data?.data ?? result.data
    const bonus = Number(data?.bonusCoins || 0)
    success.value =
      bonus > 0
        ? `تم التعديل · بونص +${data.bonusPercent}% (+${bonus.toLocaleString()} كوين)`
        : 'تم تعديل الرصيد'
    toast().success(success.value)
    await load()
  }
}

async function removeAgent(agent) {
  pendingAction.value = { type: 'removeAgent', payload: agent }
  confirmTitle.value = 'حذف نهائي'
  confirmMsg.value = `حذف الوكيل ${userName(agent)} نهائياً مع سجله؟ لا يمكن التراجع.`
  confirmOpen.value = true
}

const confirmOpen = ref(false)
const confirmTitle = ref('')
const confirmMsg = ref('')
const pendingAction = ref(null)

async function runConfirm() {
  const action = pendingAction.value
  pendingAction.value = null
  if (!action) return
  if (typeof action === 'function') {
    await action()
    return
  }
  if (action.type === 'removeAgent') {
    const result = await rechargeAgentsApi.remove(action.payload.id)
    if (result.error) {
      error.value = result.error.message
      toast().danger(error.value)
    } else {
      success.value = 'تم حذف الوكيل نهائياً'
      toast().success(success.value)
      await load()
    }
  }
}

onMounted(load)
</script>
