<template>
  <div>
    <PageHeader
      :title="pageTitle"
      :subtitle="pageSubtitle"
    >
      <template #actions>
        <button
          v-if="isWithdrawals && tab === 'withdrawPackages'"
          class="btn btn-ghost btn-sm"
          type="button"
          @click="addWithdrawPackage"
        >
          <i class="bi bi-plus-lg me-1"></i> {{ t('wallet.newWithdrawPackage') }}
        </button>
        <button
          v-if="!isWithdrawals"
          class="btn btn-aurora btn-sm"
          type="button"
          @click="showAdjust = true"
        >
          <i class="bi bi-plus-slash-minus me-1"></i> {{ t('wallet.adjustBalance') }}
        </button>
      </template>
    </PageHeader>

    <AlertMessage v-if="error" :message="error" type="warning" @dismiss="error = ''" />
    <AlertMessage v-if="success" :message="success" type="success" @dismiss="success = ''" />

    <!-- Economy rates only on Wallet page (not mixed into withdrawals list) -->
    <div v-if="!isWithdrawals" class="glass p-3 mb-3">
      <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
        <div>
          <h6 class="mb-1">{{ t('wallet.diamondEconomy') }}</h6>
          <div class="small text-muted">{{ t('wallet.economyHint') }}</div>
        </div>
        <button class="btn btn-aurora btn-sm" type="button" :disabled="savingEconomy" @click="saveEconomy">
          {{ t('wallet.saveEconomy') }}
        </button>
      </div>

      <div class="row g-3">
        <div class="col-md-4">
          <label class="form-label">{{ t('wallet.withdrawTarget') }}</label>
          <input v-model.number="economy.minWithdrawDiamonds" type="number" min="1" step="1" class="form-control" />
          <div class="form-text">{{ t('wallet.withdrawTargetHint') }}</div>
        </div>
        <div class="col-md-4">
          <label class="form-label">{{ t('wallet.diamondUsdRate') }}</label>
          <input v-model.number="economy.diamondUsdRate" type="number" min="0.0000001" step="0.0000001" class="form-control" />
          <div class="form-text">{{ t('wallet.diamondUsdRateHint') }}</div>
        </div>
        <div class="col-md-4">
          <label class="form-label">{{ t('wallet.diamondCoinRate') }}</label>
          <input v-model.number="economy.diamondCoinRate" type="number" min="0.01" step="0.01" class="form-control" />
          <div class="form-text">{{ t('wallet.diamondCoinRateHint') }}</div>
        </div>
      </div>

      <hr class="border-secondary opacity-25 my-3" />

      <div class="row g-3">
        <div class="col-md-4">
          <label class="form-label">{{ t('wallet.silverToCoinRate') }}</label>
          <input v-model.number="economy.silverToCoinRate" type="number" min="0.0001" step="0.0001" class="form-control" />
          <div class="form-text">{{ t('wallet.silverToCoinRateHint') }}</div>
        </div>
        <div class="col-md-4">
          <label class="form-label">{{ t('wallet.minSilverExchange') }}</label>
          <input v-model.number="economy.minSilverExchange" type="number" min="1" step="1" class="form-control" />
          <div class="form-text">{{ t('wallet.minSilverExchangeHint') }}</div>
        </div>
        <div class="col-md-4">
          <label class="form-label">{{ t('wallet.coinToSilverRate') }}</label>
          <input v-model.number="economy.coinToSilverRate" type="number" min="1" step="1" class="form-control" />
          <div class="form-text">{{ t('wallet.coinToSilverRateHint') }}</div>
        </div>
      </div>

      <div class="alert alert-info mt-3 mb-0 small">
        <div><strong>{{ t('wallet.livePreview') }}</strong></div>
        <div>{{ economyPreviewLine }}</div>
      </div>
      <div class="alert alert-secondary mt-2 mb-0 small">
        {{ t('wallet.packagesMovedHint') }}
        <RouterLink class="ms-1" :to="{ name: 'coins' }">{{ t('nav.coins') }}</RouterLink>
      </div>
    </div>

    <ul class="nav nav-pills gap-2 mb-3">
      <li class="nav-item" v-for="tabItem in tabs" :key="tabItem.id">
        <button class="btn" :class="tab === tabItem.id ? 'btn-aurora' : 'btn-ghost'" type="button" @click="switchTab(tabItem.id)">
          {{ tabItem.label }}
        </button>
      </li>
    </ul>

    <div v-if="tab === 'packages'" class="glass p-3">
      <LoadingSpinner v-if="loading" />
      <template v-else>
        <p class="small text-muted mb-3">
          {{ t('wallet.packagesHint') }}
        </p>
        <div class="widget-grid mb-3">
          <article v-for="(p, idx) in packages" :key="p.id || idx" class="widget-card">
            <div class="widget-card-body">
              <div class="d-flex justify-content-between align-items-start mb-2">
                <div>
                  <div class="widget-card-title">{{ p.label || formatNumber(p.coins) }}</div>
                  <div class="widget-card-meta">{{ p.sku }}</div>
                </div>
                <span v-if="p.popular" class="badge text-bg-warning">{{ t('common.popular') }}</span>
              </div>
              <div class="mb-2">
                <strong class="text-warning">{{ formatNumber(p.coins) }}</strong> {{ t('common.coins') }}
                <span v-if="p.bonusCoins" class="text-success small"> +{{ formatNumber(p.bonusCoins) }}</span>
              </div>
              <div class="mb-3"><span class="neo-price">${{ Number(p.priceUsd || 0).toFixed(2) }}</span></div>
              <div class="row g-2 small">
                <div class="col-6">
                  <label class="form-label mb-1">{{ t('common.coins') }}</label>
                  <input v-model.number="p.coins" type="number" min="1" class="form-control form-control-sm" />
                </div>
                <div class="col-6">
                  <label class="form-label mb-1">{{ t('common.bonus') }}</label>
                  <input v-model.number="p.bonusCoins" type="number" min="0" class="form-control form-control-sm" />
                </div>
                <div class="col-6">
                  <label class="form-label mb-1">{{ t('common.priceUsd') }}</label>
                  <input v-model.number="p.priceUsd" type="number" min="0" step="0.01" class="form-control form-control-sm" />
                </div>
                <div class="col-6">
                  <label class="form-label mb-1">{{ t('common.title') }}</label>
                  <input v-model="p.label" class="form-control form-control-sm" />
                </div>
                <div class="col-8">
                  <label class="form-label mb-1">{{ t('common.sku') }}</label>
                  <input v-model="p.sku" class="form-control form-control-sm" dir="ltr" />
                </div>
                <div class="col-4 d-flex align-items-end">
                  <div class="form-check">
                    <input :id="'pop'+idx" v-model="p.popular" class="form-check-input" type="checkbox" />
                    <label class="form-check-label" :for="'pop'+idx">{{ t('common.popular') }}</label>
                  </div>
                </div>
              </div>
              <button class="btn btn-sm btn-outline-danger mt-3" type="button" @click="askRemovePackage(idx)">{{ t('common.delete') }}</button>
            </div>
          </article>
        </div>
        <button class="btn btn-aurora" type="button" :disabled="saving" @click="savePackages">{{ t('wallet.savePackages') }}</button>
      </template>
    </div>

    <div v-else-if="tab === 'withdrawPackages'" class="glass p-3">
      <LoadingSpinner v-if="loading" />
      <template v-else>
        <p class="small text-muted mb-3">{{ t('wallet.withdrawPackagesHint') }}</p>
        <div class="widget-grid mb-3">
          <article v-for="(p, idx) in withdrawPackages" :key="p.id || idx" class="widget-card">
            <div class="widget-card-body">
              <div class="widget-card-title mb-2">{{ p.label || ('$' + Number(p.usd || 0).toFixed(2)) }}</div>
              <div class="mb-2 text-warning">${{ Number(p.usd || 0).toFixed(2) }}</div>
              <div class="mb-2"><strong>{{ formatNumber(p.diamonds) }}</strong> {{ t('wallet.diamondsLabel') }}</div>
              <div class="row g-2 small">
                <div class="col-6">
                  <label class="form-label mb-1">USD</label>
                  <input v-model.number="p.usd" type="number" min="0.01" step="0.01" class="form-control form-control-sm" />
                </div>
                <div class="col-6">
                  <label class="form-label mb-1">{{ t('wallet.diamondsLabel') }}</label>
                  <input v-model.number="p.diamonds" type="number" min="1" class="form-control form-control-sm" />
                </div>
                <div class="col-12">
                  <label class="form-label mb-1">{{ t('common.title') }}</label>
                  <input v-model="p.label" class="form-control form-control-sm" />
                </div>
              </div>
              <button class="btn btn-sm btn-outline-danger mt-3" type="button" @click="askRemoveWithdraw(idx)">{{ t('common.delete') }}</button>
            </div>
          </article>
        </div>
        <button class="btn btn-aurora" type="button" :disabled="saving" @click="saveWithdrawPackages">{{ t('wallet.saveWithdrawPackages') }}</button>
      </template>
    </div>

    <div v-else class="glass p-0 overflow-hidden">
      <div v-if="tab === 'withdraws'" class="px-3 pt-2">
        <div class="stream-filter-row mb-3">
          <button
            type="button"
            class="stream-chip"
            :class="{ active: withdrawStreamFilter === 'all' }"
            @click="withdrawStreamFilter = 'all'"
          >الكل</button>
          <button
            type="button"
            class="stream-chip stream-chip--personal"
            :class="{ active: withdrawStreamFilter === 'personal' }"
            @click="withdrawStreamFilter = 'personal'"
          >روم شخصي</button>
          <button
            type="button"
            class="stream-chip stream-chip--agency"
            :class="{ active: withdrawStreamFilter === 'agency' }"
            @click="withdrawStreamFilter = 'agency'"
          >وكالة</button>
          <button
            type="button"
            class="stream-chip"
            :class="{ active: withdrawStreamFilter === 'agent' }"
            @click="withdrawStreamFilter = 'agent'"
          >وكيل شحن</button>
        </div>
        <BulkActionBar
          :count="withdrawSelectableRows.length"
          :selected-count="withdrawSelectedCount"
          :all-selected="withdrawAllSelected"
          :some-selected="withdrawSomeSelected"
          :busy="bulkBusy"
          :actions="withdrawBulkActions"
          @toggle-all="withdrawToggleAll"
          @clear="withdrawClear"
          @action="onWithdrawBulkAction"
        />
      </div>
      <div v-if="tab === 'recharges'" class="px-3 pt-2">
        <BulkActionBar
          :count="rows.length"
          :selected-count="rechargeSelectedCount"
          :all-selected="rechargeAllSelected"
          :some-selected="rechargeSomeSelected"
          :busy="bulkBusy"
          :actions="rechargeBulkActions"
          @toggle-all="rechargeToggleAll"
          @clear="rechargeClear"
          @action="onRechargeBulkAction"
        />
      </div>
      <LoadingSpinner v-if="loading" />
      <section v-else-if="tab === 'recharges'" class="recharge-review-workspace">
        <div class="recharge-review-summary">
          <div>
            <span class="recharge-eyebrow">JEHO · PAYMENTS</span>
            <h3>مركز مراجعة الشحن</h3>
            <p>راجع بيانات التحويل والإيصال قبل اعتماد الشحن. لا تُضاف الكوينز إلا بعد الموافقة.</p>
          </div>
          <div class="recharge-summary-count">
            <strong>{{ pendingRechargeCount }}</strong>
            <span>طلبات بانتظار المراجعة</span>
          </div>
        </div>
        <div v-if="!rows.length" class="recharge-empty-state">
          <i class="bi bi-receipt-cutoff"></i>
          <strong>لا توجد طلبات شحن حالياً</strong>
          <span>ستظهر هنا طلبات المستخدمين فور إرسال إيصالاتهم.</span>
        </div>
        <div v-else class="recharge-card-grid">
          <article v-for="r in rows" :key="r.id" class="recharge-review-card">
            <header class="recharge-card-header">
              <label class="recharge-select">
                <input type="checkbox" class="form-check-input" :checked="rechargeIsSelected(r.id)" @change="rechargeToggle(r.id)" />
                <span>طلب {{ shortId(r.id) }}</span>
              </label>
              <StatusBadge :status="r.status || 'pending'" />
            </header>
            <div class="recharge-card-main">
              <div>
                <span class="recharge-label">قيمة الباقة</span>
                <strong class="recharge-amount">{{ formatMoney(r.amountFiat ?? r.amount ?? 0, r.currency || 'USD') }}</strong>
                <span class="recharge-provider"><i class="bi bi-bank"></i> {{ r.providerLabel || r.provider || r.gateway || '—' }}</span>
              </div>
              <div class="recharge-coins">
                <strong>{{ formatNumber(Number(r.coins || r.credits || 0) + Number(r.bonusCoins || 0)) }}</strong>
                <span>كوينز مستحقة</span>
              </div>
            </div>
            <div class="recharge-card-details">
              <div><span>المستخدم</span><strong>{{ r.userName || displayUser(r) }}</strong><small>{{ r.userPublicId || r.userId || '—' }}</small></div>
              <div><span>الباقة</span><strong>{{ r.sku || r.label || '—' }}</strong></div>
              <div v-if="r.shamCashReceipt?.senderName"><span>اسم المرسل</span><strong>{{ r.shamCashReceipt.senderName }}</strong></div>
              <div v-if="r.shamCashReceipt?.amountSent != null"><span>المبلغ المحوّل</span><strong>{{ r.shamCashReceipt.amountSent }}</strong></div>
              <div v-if="r.shamCashReceipt?.transferReference"><span>رقم العملية</span><strong class="font-monospace">{{ r.shamCashReceipt.transferReference }}</strong></div>
            </div>
            <footer class="recharge-card-actions">
              <button v-if="r.provider === 'sham_cash'" class="btn btn-aurora" type="button" @click="openRechargeDetails(r)">
                <i class="bi bi-eye me-1"></i> مراجعة الإيصال
              </button>
              <button v-else-if="(r.status || '').toLowerCase() === 'pending'" class="btn btn-success" type="button" @click="approveRecharge(r)">
                <i class="bi bi-check2-circle me-1"></i> تأكيد الشحن
              </button>
              <button v-if="(r.status || '').toLowerCase() === 'pending'" class="btn btn-outline-danger" type="button" @click="cancelRecharge(r)">إلغاء الطلب</button>
              <span v-else class="small text-secondary">تمت معالجة هذا الطلب</span>
            </footer>
          </article>
        </div>
      </section>
      <div v-else class="table-responsive">
        <table class="table table-glass table-hover align-middle">
          <thead>
            <tr>
              <th v-if="tab === 'withdraws' || tab === 'recharges'" style="width:2.2rem"></th>
              <th v-for="h in headers" :key="h">{{ h }}</th>
              <th v-if="tab === 'withdraws' || tab === 'recharges'"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!displayRows.length">
              <td :colspan="(tab === 'withdraws' || tab === 'recharges' ? 1 : 0) + headers.length + (tab === 'withdraws' || tab === 'recharges' ? 1 : 0)" class="empty-state">{{ t('common.noRecords') }}</td>
            </tr>

            <template v-if="tab === 'transactions'">
              <tr v-for="r in displayRows" :key="r.id">
                <td class="small text-muted">{{ shortId(r.id) }}</td>
                <td>
                  <div class="fw-medium">{{ displayUser(r) }}</div>
                  <div class="small text-muted" v-if="r.userId">{{ shortId(r.userId) }}</div>
                </td>
                <td>{{ r.type || r.direction || '—' }}</td>
                <td>{{ formatNumber(r.amount ?? r.coins ?? 0) }} {{ r.currency || 'coins' }}</td>
                <td><StatusBadge :status="r.status || 'completed'" /></td>
                <td>{{ formatDate(r.createdAt) }}</td>
              </tr>
            </template>

            <template v-else-if="tab === 'withdraws'">
              <tr v-for="r in displayRows" :key="r.id">
                <td>
                  <input
                    v-if="!isAgentWithdraw(r)"
                    type="checkbox"
                    class="form-check-input"
                    :checked="withdrawIsSelected(r.id)"
                    @change="withdrawToggle(r.id)"
                  />
                  <span v-else class="small text-muted">متابعة</span>
                </td>
                <td class="small text-muted">{{ shortId(r.id) }}</td>
                <td>
                  <div class="fw-medium">{{ displayUser(r) }}</div>
                  <div class="small text-muted" v-if="r.userId">{{ shortId(r.userId) }}</div>
                </td>
                <td>{{ formatNumber(r.amount ?? r.diamonds ?? 0) }} {{ t('common.diamonds') }}</td>
                <td>
                  <div class="d-flex flex-wrap gap-1 mb-1">
                    <span
                      v-if="isAgentWithdraw(r)"
                      class="badge text-bg-info"
                    >وكيل شحن · متابعة فقط</span>
                    <span
                      v-else-if="isAgencyHostWithdraw(r)"
                      class="badge stream-badge stream-badge--agency"
                    >مضيف وكالة</span>
                    <span
                      v-else-if="isAgencyCommissionWithdraw(r)"
                      class="badge stream-badge stream-badge--agency"
                    >عمولة وكالة</span>
                    <span
                      v-else
                      class="badge stream-badge stream-badge--personal"
                    >روم شخصي</span>
                    <span class="badge text-bg-secondary">{{ r.method || r.paymentMethod || '—' }}</span>
                  </div>
                  <div class="small text-warning" v-if="payoutAccount(r)">{{ payoutAccount(r) }}</div>
                  <div class="small text-muted" v-if="agencyNameFromWithdraw(r)">{{ agencyNameFromWithdraw(r) }}</div>
                  <div class="small text-muted" v-if="r.amountFiat != null">${{ Number(r.amountFiat).toFixed(2) }}</div>
                </td>
                <td><StatusBadge :status="r.status || 'pending'" /></td>
                <td>{{ formatDate(r.createdAt) }}</td>
                <td class="text-end">
                  <div class="action-btns justify-content-end" v-if="(r.status || '').toLowerCase() === 'pending' && !isAgentWithdraw(r)">
                    <button class="btn btn-sm btn-outline-success" type="button" @click="approve(r)">{{ t('wallet.approvePaid') }}</button>
                    <button class="btn btn-sm btn-outline-danger" type="button" @click="reject(r)">{{ t('wallet.reject') }}</button>
                  </div>
                  <button v-else-if="isAgentWithdraw(r)" class="btn btn-sm btn-outline-info" type="button" @click="openAgentWithdrawDetails(r)">
                    <i class="bi bi-receipt me-1"></i> تفاصيل العملية والإيصال
                  </button>
                </td>
              </tr>
            </template>

            <template v-else>
              <tr v-for="r in rows" :key="r.id">
                <td v-if="tab === 'recharges'">
                  <input
                    type="checkbox"
                    class="form-check-input"
                    :checked="rechargeIsSelected(r.id)"
                    @change="rechargeToggle(r.id)"
                  />
                </td>
                <td class="small text-muted">{{ shortId(r.id) }}</td>
                <td>
                  <div class="fw-medium">{{ displayUser(r) }}</div>
                  <div class="small text-muted" v-if="r.userId">{{ shortId(r.userId) }}</div>
                </td>
                <td>{{ formatMoney(r.amountFiat ?? r.amount ?? 0, r.currency || 'USD') }}</td>
                <td>
                  {{ formatNumber(r.coins ?? r.credits ?? 0) }}
                  <span v-if="r.bonusCoins" class="text-success small"> +{{ formatNumber(r.bonusCoins) }}</span>
                </td>
                <td>{{ r.providerLabel || r.provider || r.gateway || '—' }}</td>
                <td><StatusBadge :status="r.status || 'completed'" /></td>
                <td v-if="tab !== 'recharges'">{{ formatDate(r.createdAt) }}</td>
                <td class="text-end">
                  <div
                    class="action-btns justify-content-end"
                    v-if="tab === 'recharges' && (r.status || '').toLowerCase() === 'pending'"
                  >
                    <button
                      v-if="r.provider === 'sham_cash'"
                      class="btn btn-sm btn-outline-primary"
                      type="button"
                      @click="openRechargeDetails(r)"
                    >مراجعة الإيصال</button>
                    <button
                      v-else
                      class="btn btn-sm btn-outline-success"
                      type="button"
                      @click="approveRecharge(r)"
                    >تأكيد الشحن</button>
                    <button class="btn btn-sm btn-outline-danger" type="button" @click="cancelRecharge(r)">
                      إلغاء
                    </button>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="selectedRecharge" class="modal fade show d-block" tabindex="-1" style="background: rgba(0,0,0,.62); z-index: 1060">
      <div class="modal-dialog modal-dialog-centered modal-lg modal-dialog-scrollable">
        <div class="modal-content glass-modal recharge-review-modal">
          <div class="modal-header recharge-modal-header">
            <div>
              <h5 class="modal-title mb-1">مراجعة إيصال شام كاش</h5>
              <div class="small text-muted">طلب {{ shortId(selectedRecharge.id) }} · المستخدم {{ selectedRecharge.userPublicId || selectedRecharge.userId }}</div>
            </div>
            <button type="button" class="btn-close" @click="selectedRecharge = null"></button>
          </div>
          <div class="modal-body recharge-modal-body">
            <div class="recharge-detail-grid">
              <div class="recharge-detail-item">
                <div class="small text-muted">اسم المستخدم</div>
                <div class="fw-semibold">{{ selectedRecharge.userName || '—' }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">معرّف الحساب (User ID)</div>
                <div class="fw-semibold font-monospace text-break">{{ selectedRecharge.userPublicId || selectedRecharge.userId }}</div>
                <div class="small text-muted font-monospace text-break">{{ selectedRecharge.userId }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">الباقة</div>
                <div class="fw-semibold">{{ selectedRecharge.sku || '—' }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">الكوينز المستحقة</div>
                <div class="fw-semibold">{{ formatNumber(Number(selectedRecharge.coins || 0) + Number(selectedRecharge.bonusCoins || 0)) }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">السعر المحدد للباقة</div>
                <div class="fw-semibold">{{ formatMoney(selectedRecharge.amountFiat || 0, selectedRecharge.currency || 'USD') }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">اسم المرسل في الحوالة</div>
                <div class="fw-semibold">{{ selectedRecharge.shamCashReceipt?.senderName || '—' }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">المبلغ المرسل</div>
                <div class="fw-semibold">{{ selectedRecharge.shamCashReceipt?.amountSent ?? '—' }}</div>
              </div>
              <div class="recharge-detail-item">
                <div class="small text-muted">رقم العملية</div>
                <div class="fw-semibold font-monospace">{{ selectedRecharge.shamCashReceipt?.transferReference || '—' }}</div>
              </div>
              <div class="col-12" v-if="selectedRecharge.shamCashReceipt?.note">
                <div class="small text-muted">ملاحظة المستخدم</div>
                <div class="rounded p-2 bg-dark-subtle">{{ selectedRecharge.shamCashReceipt.note }}</div>
              </div>
              <div class="col-12">
                <div class="small text-muted mb-2">ملف إيصال التحويل</div>
                <img
                  v-if="String(selectedRecharge.shamCashReceipt?.receiptMimeType || '').startsWith('image/')"
                  :src="selectedRecharge.shamCashReceipt.receiptUrl"
                  alt="إيصال شام كاش"
                  class="img-fluid rounded border"
                  style="max-height:420px; width:100%; object-fit:contain; background:#fff"
                />
                <a
                  v-if="selectedRecharge.shamCashReceipt?.receiptUrl"
                  class="btn btn-outline-info btn-sm mt-2"
                  :href="selectedRecharge.shamCashReceipt.receiptUrl"
                  target="_blank"
                  rel="noopener"
                ><i class="bi bi-file-earmark-arrow-down me-1"></i>فتح / تنزيل الإيصال</a>
                <div v-if="!selectedRecharge.shamCashReceipt?.receiptUrl" class="text-warning">لم يتم إرفاق إيصال لهذا الطلب.</div>
              </div>
            </div>
          </div>
          <div class="modal-footer recharge-modal-footer">
            <button class="btn btn-ghost" type="button" @click="selectedRecharge = null">إغلاق</button>
            <button
              class="btn btn-outline-danger"
              type="button"
              :disabled="reviewingRecharge"
              @click="rejectShamCashReceipt(selectedRecharge)"
            >رفض الطلب</button>
            <button
              class="btn btn-success"
              type="button"
              :disabled="reviewingRecharge || !selectedRecharge.shamCashReceipt?.receiptSubmittedAt"
              @click="approveShamCashReceipt(selectedRecharge)"
            ><span v-if="reviewingRecharge" class="spinner-border spinner-border-sm me-1"></span>موافقة وتفعيل وشحن الكوينز</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="selectedAgentWithdraw || loadingAgentWithdraw" class="modal fade show d-block" tabindex="-1" style="background:rgba(3,8,18,.78);z-index:1070">
      <div class="modal-dialog modal-dialog-centered modal-lg modal-dialog-scrollable">
        <div class="modal-content glass-modal agent-withdraw-modal">
          <div class="modal-header">
            <div>
              <div class="small text-info fw-bold mb-1">JEHO · AGENT WITHDRAWAL</div>
              <h5 class="modal-title mb-0">تفاصيل طلب السحب عبر وكيل الشحن</h5>
              <div class="small text-muted mt-1">متابعة إدارية فقط — القبول والرفض وتأكيد الدفع من صلاحية الوكيل</div>
            </div>
            <button type="button" class="btn-close" :disabled="loadingAgentWithdraw || agentWithdrawPdfBusy" @click="closeAgentWithdrawDetails"></button>
          </div>
          <div v-if="loadingAgentWithdraw" class="modal-body py-5 text-center">
            <LoadingSpinner />
            <div class="small text-muted mt-2">جارٍ تحميل تفاصيل العملية...</div>
          </div>
          <template v-else-if="selectedAgentWithdraw">
            <div class="modal-body agent-withdraw-modal-body">
              <div ref="agentReceiptEl" class="agent-receipt-paper" dir="rtl">
                <header class="agent-receipt-header">
                  <div class="agent-receipt-appmark"><i class="bi bi-gem"></i></div>
                  <div class="agent-receipt-brand">JEHO CHAT</div>
                  <h2>{{ selectedAgentWithdraw.status === 'paid' ? 'إيصال دفع سحب عبر وكيل' : 'سجل طلب سحب عبر وكيل' }}</h2>
                  <div class="agent-receipt-subtitle">{{ selectedAgentWithdraw.status === 'paid' ? 'إيصال دفع رسمي بعد تأكيد الوكيل' : 'سجل متابعة — لم يثبت الدفع بعد' }}</div>
                </header>
                <div class="agent-receipt-number"><span>رقم الإيصال</span><strong>{{ selectedAgentWithdraw.receiptSnapshot?.receiptNumber || selectedAgentWithdraw.receiptNumber || selectedAgentWithdraw.id }}</strong></div>
                <div class="agent-receipt-grid">
                  <div class="agent-receipt-field"><span>رقم عملية السحب</span><strong>{{ selectedAgentWithdraw.id || '—' }}</strong></div>
                  <div class="agent-receipt-field"><span>اسم المستخدم و ID</span><strong>{{ selectedAgentWithdraw.receiptSnapshot?.userName || selectedAgentWithdraw.user?.displayName || selectedAgentWithdraw.user?.username || '—' }} · {{ selectedAgentWithdraw.receiptSnapshot?.userPublicId || selectedAgentWithdraw.user?.publicId || selectedAgentWithdraw.user?.id || '—' }}</strong></div>
                  <div class="agent-receipt-field"><span>كمية الألماسات</span><strong>{{ formatNumber(selectedAgentWithdraw.receiptSnapshot?.diamonds ?? selectedAgentWithdraw.diamonds ?? 0) }} ألماسة</strong></div>
                  <div class="agent-receipt-field"><span>المبلغ / القيمة</span><strong>{{ formatMoney(selectedAgentWithdraw.receiptSnapshot?.amountFiat ?? selectedAgentWithdraw.amountFiat ?? 0, selectedAgentWithdraw.currency || 'USD') }}</strong></div>
                  <div class="agent-receipt-field"><span>اسم وكيل الشحن و ID</span><strong>{{ selectedAgentWithdraw.receiptSnapshot?.agentName || selectedAgentWithdraw.agent?.displayName || selectedAgentWithdraw.agent?.username || '—' }} · {{ selectedAgentWithdraw.receiptSnapshot?.agentPublicId || selectedAgentWithdraw.agent?.publicId || selectedAgentWithdraw.agent?.id || '—' }}</strong></div>
                  <div class="agent-receipt-field"><span>تاريخ الطلب</span><strong>{{ formatDate(selectedAgentWithdraw.receiptSnapshot?.createdAt || selectedAgentWithdraw.createdAt) }}</strong></div>
                  <div class="agent-receipt-field"><span>حالة الطلب</span><strong>{{ selectedAgentWithdraw.status === 'paid' ? 'مكتملة — تم تأكيد الدفع' : selectedAgentWithdraw.status === 'approved' ? 'وافق الوكيل — بانتظار الدفع' : selectedAgentWithdraw.status === 'rejected' ? 'مرفوضة من الوكيل' : 'بانتظار رد وكيل الشحن' }}</strong></div>
                  <div class="agent-receipt-field"><span>عمولة الوكيل</span><strong>{{ formatMoney(selectedAgentWithdraw.receiptSnapshot?.commissionFiat ?? selectedAgentWithdraw.commissionFiat ?? 0, selectedAgentWithdraw.currency || 'USD') }}</strong></div>
                  <div class="agent-receipt-field"><span>المبلغ المسلم صافي</span><strong>{{ formatMoney(selectedAgentWithdraw.receiptSnapshot?.netPayoutFiat ?? selectedAgentWithdraw.netPayoutFiat ?? selectedAgentWithdraw.amountFiat ?? 0, selectedAgentWithdraw.currency || 'USD') }}</strong></div>
                  <div class="agent-receipt-field"><span>رقم الإيصال</span><strong>{{ selectedAgentWithdraw.receiptSnapshot?.receiptNumber || selectedAgentWithdraw.receiptNumber || '—' }}</strong></div>
                </div>
                <div class="agent-receipt-note">
                  <strong>ملاحظة مهمة</strong>
                  <p>{{ selectedAgentWithdraw.status === 'paid' ? 'أكد وكيل الشحن استلام المبلغ وتنفيذ العملية، وتم تسجيل الخصم وفق حالة الطلب.' : 'هذا سجل متابعة فقط وليس إيصال دفع. لا يُعد المبلغ مدفوعاً ولا تُخصم الألماسات إلا بعد تأكيد وكيل الشحن تنفيذ العملية.' }}</p>
                  <small>يرجى الاحتفاظ برقم العملية للرجوع إليه عند الحاجة.</small>
                </div>
                <footer class="agent-receipt-footer"><span>اعتماد وكيل الشحن</span><span>JEHO CHAT · سجل عملية رسمي</span></footer>
              </div>
              <div v-if="selectedAgentWithdraw.status !== 'paid'" class="alert alert-info mt-3 mb-0 small">
                يمكنك معاينة وتنزيل سجل PDF للمتابعة الآن. يتحول إلى إيصال دفع رسمي فقط بعد تأكيد الوكيل إتمام الدفع.
              </div>
              <section v-if="agentWithdrawPdfUrl" class="agent-pdf-preview mt-3" aria-label="معاينة ملف PDF">
                <div class="d-flex align-items-center justify-content-between gap-2 p-2">
                  <strong><i class="bi bi-file-earmark-pdf me-1"></i> معاينة ملف PDF</strong>
                  <button class="btn btn-sm btn-outline-light" type="button" @click="clearAgentWithdrawPdf">إغلاق المعاينة</button>
                </div>
                <iframe :src="agentWithdrawPdfUrl" title="ملف طلب السحب PDF" class="agent-pdf-frame"></iframe>
              </section>
            </div>
            <div class="modal-footer">
              <button class="btn btn-ghost" type="button" :disabled="agentWithdrawPdfBusy" @click="closeAgentWithdrawDetails">إغلاق</button>
              <button class="btn btn-outline-info" type="button" :disabled="agentWithdrawPdfBusy" @click="previewAgentWithdrawPdf">
                <span v-if="agentWithdrawPdfBusy" class="spinner-border spinner-border-sm me-1"></span>
                <i v-else class="bi bi-eye me-1"></i> عرض ملف PDF
              </button>
              <button class="btn btn-aurora" type="button" :disabled="agentWithdrawPdfBusy" @click="downloadAgentWithdrawPdf">
                <i class="bi bi-download me-1"></i> {{ selectedAgentWithdraw.status === 'paid' ? 'تحميل إيصال PDF' : 'تحميل سجل PDF' }}
              </button>
            </div>
          </template>
        </div>
      </div>
    </div>

    <div v-if="showAdjust" class="modal fade show d-block" tabindex="-1" style="background: rgba(0,0,0,.45)">
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content glass-modal">
          <div class="modal-header">
            <h5 class="modal-title">{{ t('wallet.adjustBalance') }}</h5>
            <button type="button" class="btn-close" @click="showAdjust = false"></button>
          </div>
          <form @submit.prevent="adjust">
            <div class="modal-body">
              <div class="mb-3">
                <label class="form-label">{{ t('wallet.adjustUserId') }}</label>
                <input
                  v-model="adjustForm.userId"
                  class="form-control"
                  :placeholder="t('wallet.adjustUserIdHint')"
                  required
                />
              </div>
              <div class="mb-3">
                <label class="form-label">{{ t('wallet.adjustAmount') }}</label>
                <input v-model.number="adjustForm.amount" type="number" class="form-control" required />
              </div>
              <div class="mb-3">
                <label class="form-label">{{ t('common.reason') }}</label>
                <input v-model="adjustForm.reason" class="form-control" required />
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-ghost" @click="showAdjust = false">{{ t('common.cancel') }}</button>
              <button type="submit" class="btn btn-aurora" :disabled="saving">{{ t('wallet.apply') }}</button>
            </div>
          </form>
        </div>
      </div>
    </div>

    <ConfirmDialog
      v-model="confirmOpen"
      :title="confirmTitle"
      :message="confirmMsg"
      @confirm="runConfirm"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import html2pdf from 'html2pdf.js'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { settingsApi, walletApi } from '@/api'
import { extractList, formatNumber, formatMoney, formatDate } from '@/composables/useUtils'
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
const route = useRoute()

/** Wallet = balances/tx/recharges. Withdrawals = pull-requests page alone. */
const isWithdrawals = computed(
  () => route.name === 'withdrawals' || route.meta?.walletMode === 'withdrawals',
)

const pageTitle = computed(() =>
  isWithdrawals.value ? t('wallet.titleWithdrawals') : t('wallet.title'),
)
const pageSubtitle = computed(() =>
  isWithdrawals.value ? t('wallet.subtitleWithdrawals') : t('wallet.subtitle'),
)

const tabs = computed(() => {
  if (isWithdrawals.value) {
    return [
      { id: 'withdraws', label: t('wallet.withdrawals') },
      { id: 'withdrawPackages', label: t('wallet.withdrawPackages') },
    ]
  }
  return [
    { id: 'transactions', label: t('wallet.transactions') },
    { id: 'recharges', label: t('wallet.orders') },
  ]
})

const tab = ref('transactions')
const rows = ref([])
const withdrawStreamFilter = ref('all')
const packages = ref([])
const withdrawPackages = ref([])

watch(
  isWithdrawals,
  (wd) => {
    tab.value = wd ? 'withdraws' : 'transactions'
    load()
  },
  { immediate: false },
)

const filteredWithdrawRows = computed(() => {
  if (tab.value !== 'withdraws') return rows.value
  if (withdrawStreamFilter.value === 'all') return rows.value
  if (withdrawStreamFilter.value === 'agent') return rows.value.filter(isAgentWithdraw)
  return rows.value.filter((r) => {
    const agency = isAgencyCommissionWithdraw(r) || isAgencyHostWithdraw(r)
    if (withdrawStreamFilter.value === 'agency') return agency
    return !agency && !isAgentWithdraw(r)
  })
})
const withdrawSelectableRows = computed(() =>
  filteredWithdrawRows.value.filter((row) => !isAgentWithdraw(row)),
)

const displayRows = computed(() =>
  tab.value === 'withdraws' ? filteredWithdrawRows.value : rows.value,
)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const success = ref('')
const showAdjust = ref(false)
const selectedRecharge = ref(null)
const selectedAgentWithdraw = ref(null)
const loadingAgentWithdraw = ref(false)
const agentReceiptEl = ref(null)
const agentWithdrawPdfUrl = ref('')
const agentWithdrawPdfBusy = ref(false)
const reviewingRecharge = ref(false)
const pendingRechargeCount = computed(() => rows.value.filter((row) => (row.status || 'pending').toLowerCase() === 'pending').length)
let rechargePollTimer = null
let rechargeSnapshotReady = false
let knownPendingShamCashIds = new Set()
const savingEconomy = ref(false)
const economy = reactive({
  diamondUsdRate: 0.00005,
  diamondCoinRate: 0.55,
  minWithdrawDiamonds: 10000,
  silverToCoinRate: 0.04,
  minSilverExchange: 4000,
  coinToSilverRate: 20,
})
const adjustForm = reactive({ userId: '', amount: 0, reason: '' })
const bulkBusy = ref(false)

const {
  selectedIds: withdrawSelectedIds,
  selectedCount: withdrawSelectedCount,
  allSelected: withdrawAllSelected,
  someSelected: withdrawSomeSelected,
  isSelected: withdrawIsSelected,
  toggle: withdrawToggle,
  clear: withdrawClear,
  toggleAll: withdrawToggleAll,
} = useBulkSelection(withdrawSelectableRows)

const {
  selectedIds: rechargeSelectedIds,
  selectedCount: rechargeSelectedCount,
  allSelected: rechargeAllSelected,
  someSelected: rechargeSomeSelected,
  isSelected: rechargeIsSelected,
  toggle: rechargeToggle,
  clear: rechargeClear,
  toggleAll: rechargeToggleAll,
} = useBulkSelection(rows)

const withdrawBulkActions = computed(() => [
  { key: 'approve', label: t('bulk.approveSelected'), icon: 'bi-check2', variant: 'btn-outline-success' },
  { key: 'reject', label: t('bulk.rejectSelected'), icon: 'bi-x-lg', variant: 'btn-outline-danger' },
])

const rechargeBulkActions = computed(() => [
  { key: 'complete', label: t('bulk.completeSelected'), icon: 'bi-check2', variant: 'btn-outline-success' },
  { key: 'cancel', label: t('bulk.cancelSelected'), icon: 'bi-x-lg', variant: 'btn-outline-danger' },
])

async function onWithdrawBulkAction(key) {
  const ids = withdrawSelectedIds.value
  if (!ids.length) return
  confirmTitle.value = t('bulk.selectAll')
  confirmMsg.value = key === 'approve'
    ? t('bulk.confirmApprove', { count: ids.length })
    : t('bulk.confirmReject', { count: ids.length })
  pendingAction.value = async () => {
    bulkBusy.value = true
    const data = await runBulk({
      resource: 'withdraws',
      action: key,
      ids,
      reason: key === 'reject' ? t('wallet.defaultRejectReason') : undefined,
      t,
    })
    bulkBusy.value = false
    if (data) {
      withdrawClear()
      await load()
    }
  }
  confirmOpen.value = true
}

async function onRechargeBulkAction(key) {
  const ids = rechargeSelectedIds.value
  if (!ids.length) return
  confirmTitle.value = t('bulk.selectAll')
  confirmMsg.value = key === 'complete'
    ? t('bulk.confirmApprove', { count: ids.length })
    : t('bulk.confirmReject', { count: ids.length })
  pendingAction.value = async () => {
    bulkBusy.value = true
    const data = await runBulk({
      resource: 'recharges',
      action: key,
      ids,
      t,
    })
    bulkBusy.value = false
    if (data) {
      rechargeClear()
      await load()
    }
  }
  confirmOpen.value = true
}

const economyPreviewLine = computed(() => {
  const target = Math.max(1, Math.floor(Number(economy.minWithdrawDiamonds) || 0))
  const usd = Number(economy.diamondUsdRate) || 0
  const coins = Number(economy.diamondCoinRate) || 0
  const targetUsd = (target * usd).toFixed(2)
  const oneDiamondCoins = coins.toFixed(2)
  const silverMin = Math.max(1, Math.floor(Number(economy.minSilverExchange) || 0))
  const silverRate = Number(economy.silverToCoinRate) || 0
  const silverCoins = Math.floor(silverMin * silverRate)
  return t('wallet.economyPreview', {
    target,
    targetUsd,
    oneDiamondCoins,
    silverMin,
    silverCoins,
  })
})

const headers = computed(() => {
  if (tab.value === 'transactions') return [t('common.id'), t('common.user'), t('common.type'), t('common.amount'), t('common.status'), t('common.date')]
  if (tab.value === 'withdraws') return [t('common.id'), t('common.user'), t('common.amount'), t('wallet.payout'), t('common.status'), t('common.date'), t('common.actions')]
  return [t('common.id'), t('common.user'), t('common.amount'), t('common.coins'), t('wallet.provider'), t('common.status')]
})

function shortId(id) {
  if (!id) return '—'
  const s = String(id)
  return s.length > 10 ? s.slice(0, 8) + '…' : s
}

function displayUser(r) {
  return r.userName || r.user?.displayName || r.user?.username || r.user?.name || '—'
}

function payoutAccount(r) {
  const details = r?.payoutDetails
  if (!details) return ''
  if (typeof details === 'string') return details
  return details.account || details.email || details.iban || details.wallet || details.address || JSON.stringify(details)
}

function isAgencyCommissionWithdraw(r) {
  if (r?.isAgencyHost === true || r?.agencyKind === 'host') return false
  if (r?.isAgencyCommission === true || r?.stream === 'agency') return true
  const d = r?.payoutDetails
  if (!d || typeof d !== 'object') return false
  const src = String(d.source || d.channel || d.stream || '').toLowerCase()
  if (src.includes('host')) return false
  return src.includes('agency')
}

function isAgentWithdraw(r) {
  const method = String(r?.method || r?.paymentMethod || '').toLowerCase()
  const details = r?.payoutDetails && typeof r.payoutDetails === 'object' ? r.payoutDetails : {}
  const source = String(details.source || details.channel || '').toLowerCase()
  return method === 'agent' || source === 'agent_withdraw' || Boolean(r?.agentId)
}

function isAgencyHostWithdraw(r) {
  if (r?.isAgencyHost === true || r?.agencyKind === 'host') return true
  const d = r?.payoutDetails
  if (!d || typeof d !== 'object') return false
  const src = String(d.source || d.channel || d.stream || '').toLowerCase()
  return src === 'agency_host' || (src.includes('agency') && src.includes('host'))
}

function agencyNameFromWithdraw(r) {
  const d = r?.payoutDetails
  if (!d || typeof d !== 'object') return ''
  const name = d.agencyName ? String(d.agencyName) : ''
  return name ? `وكالة: ${name}` : ''
}

function switchTab(id) {
  tab.value = id
  withdrawClear()
  rechargeClear()
  load()
}

function addPackage() {
  const n = packages.value.length + 1
  packages.value.push({
    id: String(Date.now()),
    sku: `coins_new_${n}`,
    coins: 10000,
    bonusCoins: 0,
    priceUsd: 0.99,
    label: '10,000',
    popular: false,
  })
}

function addWithdrawPackage() {
  const n = withdrawPackages.value.length + 1
  const usd = n === 1 ? 1 : n === 2 ? 5 : 10
  withdrawPackages.value.push({
    id: String(Date.now()),
    usd,
    diamonds: Math.max(1, Math.floor(Number(economy.minWithdrawDiamonds) || 10000)),
    label: `$${usd}`,
  })
}

async function load() {
  loading.value = true
  error.value = ''
  if (tab.value === 'packages') {
    const result = await walletApi.packages()
    loading.value = false
    if (result.error) {
      error.value = result.error.message
      packages.value = []
      return
    }
    const data = result.data?.data ?? result.data
    packages.value = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : []
    return
  }
  if (tab.value === 'withdrawPackages') {
    const result = await walletApi.withdrawPackages()
    loading.value = false
    if (result.error) {
      error.value = result.error.message
      withdrawPackages.value = []
      return
    }
    const data = result.data?.data ?? result.data
    withdrawPackages.value = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : []
    return
  }
  let result
  if (tab.value === 'withdraws') result = await walletApi.withdraws({ limit: 50 })
  else if (tab.value === 'recharges') result = await walletApi.recharges({ limit: 50 })
  else result = await walletApi.transactions({ limit: 50 })
  loading.value = false
  if (result.error) {
    error.value = result.error.message
    rows.value = []
    return
  }
  const nextRows = extractList(result.data)
  if (tab.value === 'recharges') trackNewShamCashReceipts(nextRows)
  rows.value = nextRows
}

function trackNewShamCashReceipts(rechargeRows) {
  const pendingShamCash = rechargeRows.filter((row) =>
    String(row.provider || '').toLowerCase() === 'sham_cash'
    && String(row.status || 'pending').toLowerCase() === 'pending'
    && Boolean(row.shamCashReceipt?.receiptSubmittedAt),
  )
  const freshRequests = pendingShamCash.filter((row) => !knownPendingShamCashIds.has(String(row.id)))
  if (rechargeSnapshotReady && freshRequests.length) {
    const first = freshRequests[0]
    toast().success(
      freshRequests.length === 1
        ? `وصل طلب شام كاش جديد من ${displayUser(first)} · ${first.userPublicId || first.userId || ''}`
        : `وصلت ${freshRequests.length} طلبات شحن شام كاش جديدة للمراجعة`,
    )
  }
  knownPendingShamCashIds = new Set(pendingShamCash.map((row) => String(row.id)))
  rechargeSnapshotReady = true
}

async function pollShamCashReceipts() {
  const result = await walletApi.recharges({ limit: 50 })
  if (result.error) return
  const rechargeRows = extractList(result.data)
  trackNewShamCashReceipts(rechargeRows)
  if (tab.value === 'recharges' && !loading.value) rows.value = rechargeRows
}

async function loadEconomy() {
  const result = await settingsApi.get()
  if (result.error) return
  const data = result.data?.data ?? result.data
  const rows = Array.isArray(data) ? data : []
  const map = Object.fromEntries(rows.map((row) => [row.key, row.value]))
  const num = (key, fallback) => {
    const value = Number(map[key])
    return Number.isFinite(value) ? value : fallback
  }
  economy.diamondUsdRate = num('economy.diamondUsdRate', economy.diamondUsdRate)
  economy.diamondCoinRate = num('economy.diamondCoinRate', economy.diamondCoinRate)
  economy.minWithdrawDiamonds = num('economy.minWithdrawDiamonds', economy.minWithdrawDiamonds)
  economy.silverToCoinRate = num('economy.silverToCoinRate', economy.silverToCoinRate)
  economy.minSilverExchange = num('economy.minSilverExchange', economy.minSilverExchange)
  economy.coinToSilverRate = num('economy.coinToSilverRate', economy.coinToSilverRate)
}

async function saveEconomy() {
  savingEconomy.value = true
  const result = await settingsApi.update({
    'economy.diamondUsdRate': String(economy.diamondUsdRate),
    'economy.diamondCoinRate': String(economy.diamondCoinRate),
    'economy.minWithdrawDiamonds': String(Math.floor(economy.minWithdrawDiamonds)),
    'economy.silverToCoinRate': String(economy.silverToCoinRate),
    'economy.minSilverExchange': String(Math.floor(economy.minSilverExchange)),
    'economy.coinToSilverRate': String(Math.floor(economy.coinToSilverRate)),
  })
  savingEconomy.value = false
  if (result.error) {
    error.value = result.error.message
    toast().danger(result.error.message)
  } else {
    success.value = t('wallet.economySaved')
    toast().success(success.value)
  }
}

const confirmOpen = ref(false)
const confirmTitle = ref('')
const confirmMsg = ref('')
const pendingAction = ref(null)

function askRemovePackage(idx) {
  pendingAction.value = { type: 'pkg', idx }
  confirmTitle.value = t('common.delete')
  confirmMsg.value = t('common.delete') + '؟'
  confirmOpen.value = true
}
function askRemoveWithdraw(idx) {
  pendingAction.value = { type: 'withdraw', idx }
  confirmTitle.value = t('common.delete')
  confirmMsg.value = t('common.delete') + '؟'
  confirmOpen.value = true
}
async function runConfirm() {
  const a = pendingAction.value
  pendingAction.value = null
  if (typeof a === 'function') {
    await a()
    return
  }
  if (!a) return
  if (a.type === 'pkg') packages.value.splice(a.idx, 1)
  else if (a.type === 'withdraw') withdrawPackages.value.splice(a.idx, 1)
}

async function savePackages() {
  saving.value = true
  const { error: err } = await walletApi.savePackages({ items: packages.value })
  saving.value = false
  if (err) {
    error.value = err.message
    toast().danger(err.message)
  } else {
    success.value = t('wallet.packagesSaved')
    toast().success(success.value)
  }
}

async function saveWithdrawPackages() {
  saving.value = true
  const { error: err } = await walletApi.saveWithdrawPackages({ items: withdrawPackages.value })
  saving.value = false
  if (err) {
    error.value = err.message
    toast().danger(err.message)
  } else {
    success.value = t('wallet.withdrawPackagesSaved')
    toast().success(success.value)
    await load()
  }
}

async function approve(r) {
  if (isAgentWithdraw(r)) {
    error.value = 'طلبات وكيل الشحن للمتابعة فقط ولا يمكن للإدارة اعتمادها'
    return
  }
  const { error: err } = await walletApi.approveWithdraw(r.id)
  if (err) {
    error.value = err.message
    toast().danger(err.message)
  } else {
    success.value = t('wallet.withdrawPaid')
    toast().success(success.value)
    await load()
  }
}

async function openAgentWithdrawDetails(row) {
  if (!row?.id || loadingAgentWithdraw.value) return
  loadingAgentWithdraw.value = true
  closeAgentWithdrawDetails()
  const result = await walletApi.agentWithdrawDetails(row.id)
  loadingAgentWithdraw.value = false
  if (result.error) {
    toast().danger(result.error.message || 'تعذر تحميل تفاصيل طلب السحب')
    return
  }
  const data = result.data?.data ?? result.data
  selectedAgentWithdraw.value = { ...row, ...(data || {}) }
}

function agentWithdrawPdfOptions(receipt) {
  const number = String(receipt?.receiptSnapshot?.receiptNumber || receipt?.receiptNumber || receipt?.id || 'withdrawal').replace(/[^a-zA-Z0-9_-]/g, '_')
  const paid = String(receipt?.status || '').toLowerCase() === 'paid'
  return {
    margin: [8, 8, 8, 8],
    filename: `JEHO-Withdrawal-${paid ? 'Receipt' : 'Record'}-${number}.pdf`,
    image: { type: 'jpeg', quality: 0.98 },
    // Capture the browser-shaped Arabic text as rendered, rather than asking
    // jsPDF to encode Arabic glyphs (which breaks joining and RTL ordering).
    html2canvas: {
      scale: 3,
      useCORS: true,
      backgroundColor: '#f4f2ec',
      logging: false,
      letterRendering: true,
      onclone: async (clonedDocument) => {
        if (clonedDocument.fonts?.ready) await clonedDocument.fonts.ready
        const receiptNode = clonedDocument.querySelector('.agent-receipt-paper')
        if (receiptNode) {
          receiptNode.setAttribute('dir', 'rtl')
          receiptNode.style.direction = 'rtl'
          receiptNode.style.unicodeBidi = 'plaintext'
          receiptNode.style.fontFamily = 'JEHOAmiri, Tahoma, Arial, sans-serif'
        }
      },
    },
    jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
    pagebreak: { mode: ['avoid-all', 'css', 'legacy'] },
  }
}

function clearAgentWithdrawPdf() {
  if (agentWithdrawPdfUrl.value) URL.revokeObjectURL(agentWithdrawPdfUrl.value)
  agentWithdrawPdfUrl.value = ''
}

function closeAgentWithdrawDetails() {
  clearAgentWithdrawPdf()
  selectedAgentWithdraw.value = null
}

async function previewAgentWithdrawPdf() {
  const receipt = selectedAgentWithdraw.value
  const element = agentReceiptEl.value
  if (!receipt || !element || agentWithdrawPdfBusy.value) return
  agentWithdrawPdfBusy.value = true
  try {
    await document.fonts.load('16px JEHOAmiri')
    await document.fonts.ready
    const blob = await html2pdf().set(agentWithdrawPdfOptions(receipt)).from(element).outputPdf('blob')
    if (!(blob instanceof Blob) || blob.size === 0) throw new Error('ملف PDF فارغ')
    clearAgentWithdrawPdf()
    agentWithdrawPdfUrl.value = URL.createObjectURL(blob)
  } catch (error) {
    toast().danger(error?.message || 'تعذر إنشاء معاينة PDF')
  } finally {
    agentWithdrawPdfBusy.value = false
  }
}

async function downloadAgentWithdrawPdf() {
  const receipt = selectedAgentWithdraw.value
  const element = agentReceiptEl.value
  if (!receipt || !element || agentWithdrawPdfBusy.value) return
  agentWithdrawPdfBusy.value = true
  try {
    await document.fonts.load('16px JEHOAmiri')
    await document.fonts.ready
    await html2pdf().set(agentWithdrawPdfOptions(receipt)).from(element).save()
    toast().success(receipt.status === 'paid' ? 'تم تنزيل إيصال الدفع PDF' : 'تم تنزيل سجل متابعة السحب PDF')
  } catch (error) {
    toast().danger(error?.message || 'تعذر إنشاء ملف PDF')
  } finally {
    agentWithdrawPdfBusy.value = false
  }
}

function openRechargeDetails(r) {
  selectedRecharge.value = r
}

async function approveShamCashReceipt(r) {
  if (!r?.id || reviewingRecharge.value) return
  reviewingRecharge.value = true
  const { error: err } = await walletApi.completeRecharge(r.id, {
    note: 'تمت مراجعة إيصال شام كاش والموافقة عليه',
  })
  reviewingRecharge.value = false
  if (err) {
    error.value = err.message
    toast().danger(err.message)
    return
  }
  selectedRecharge.value = null
  success.value = 'تمت الموافقة وشحن الكوينز وإرسال إشعار للمستخدم'
  toast().success(success.value)
  await load()
}

async function rejectShamCashReceipt(r) {
  if (!r?.id || reviewingRecharge.value) return
  const reason = await askPrompt({
    title: 'رفض إيصال شام كاش',
    message: 'اكتب سبب رفض التحويل ليصل للمستخدم ضمن الإشعار.',
    defaultValue: 'تعذر التحقق من بيانات التحويل أو الإيصال',
  })
  if (reason === null) return
  reviewingRecharge.value = true
  const { error: err } = await walletApi.cancelRecharge(r.id, { note: reason })
  reviewingRecharge.value = false
  if (err) {
    error.value = err.message
    toast().danger(err.message)
    return
  }
  selectedRecharge.value = null
  success.value = 'تم رفض الطلب وإشعار المستخدم'
  toast().success(success.value)
  await load()
}

async function approveRecharge(r) {
  const { error: err } = await walletApi.completeRecharge(r.id, {
    note: 'تأكيد يدوي بعد إثبات شام كاش / تحويل',
  })
  if (err) {
    error.value = err.message
    toast().danger(err.message)
  } else {
    success.value = 'تم شحن الكوينز للمستخدم'
    toast().success(success.value)
    await load()
  }
}

async function cancelRecharge(r) {
  const { error: err } = await walletApi.cancelRecharge(r.id)
  if (err) {
    error.value = err.message
    toast().danger(err.message)
  } else {
    success.value = 'تم إلغاء الطلب'
    toast().success(success.value)
    await load()
  }
}

async function reject(r) {
  if (isAgentWithdraw(r)) {
    error.value = 'طلبات وكيل الشحن للمتابعة فقط ولا يمكن للإدارة رفضها'
    return
  }
  const reason = await askPrompt({
    title: t('wallet.reject') || 'رفض',
    message: t('wallet.rejectReason'),
    defaultValue: t('wallet.defaultRejectReason'),
  })
  if (reason === null) return
  const { error: err } = await walletApi.rejectWithdraw(r.id, { reason, adminNote: reason })
  if (err) {
    error.value = err.message
    toast().danger(err.message)
  } else {
    success.value = t('wallet.withdrawRejected')
    toast().success(success.value)
    await load()
  }
}

async function adjust() {
  saving.value = true
  const { error: err } = await walletApi.adjust({
    userId: adjustForm.userId,
    coinsDelta: Number(adjustForm.amount) || 0,
    diamondsDelta: 0,
    amount: Number(adjustForm.amount) || 0,
    note: adjustForm.reason,
    reason: adjustForm.reason,
  })
  saving.value = false
  if (err) {
    error.value = err.message
    toast().danger(err.message)
    return
  }
  showAdjust.value = false
  success.value = t('wallet.balanceAdjusted')
  toast().success(success.value)
  await load()
}

onMounted(() => {
  tab.value = isWithdrawals.value ? 'withdraws' : 'transactions'
  loadEconomy()
  load()
  // Prime the pending-receipt snapshot, then watch it even while another
  // wallet tab is visible so the dashboard surfaces new requests immediately.
  pollShamCashReceipts()
  rechargePollTimer = window.setInterval(() => {
    if (!loading.value) pollShamCashReceipts()
  }, 20000)
})

onUnmounted(() => {
  if (rechargePollTimer) window.clearInterval(rechargePollTimer)
  rechargePollTimer = null
})
</script>

<style scoped>
.stream-filter-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.stream-chip {
  border: 1px solid rgba(167, 139, 250, 0.28);
  background: rgba(0, 0, 0, 0.28);
  color: #c4b5fd;
  border-radius: 999px;
  padding: 0.35rem 0.9rem;
  font-size: 0.78rem;
  font-weight: 700;
}
.stream-chip.active {
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.45), rgba(56, 189, 248, 0.25));
  border-color: rgba(167, 139, 250, 0.7);
  color: #fff;
  box-shadow: 0 0 18px rgba(139, 92, 246, 0.25);
}
.stream-chip--personal.active {
  background: linear-gradient(135deg, rgba(34, 211, 238, 0.4), rgba(56, 189, 248, 0.2));
}
.stream-chip--agency.active {
  background: linear-gradient(135deg, rgba(251, 191, 36, 0.35), rgba(245, 158, 11, 0.2));
  color: #fef3c7;
}
.stream-badge {
  font-size: 0.68rem;
  font-weight: 800;
  letter-spacing: 0.02em;
}
.stream-badge--personal {
  background: rgba(34, 211, 238, 0.18);
  color: #a5f3fc;
  border: 1px solid rgba(34, 211, 238, 0.35);
}
.stream-badge--agency {
  background: rgba(251, 191, 36, 0.16);
  color: #fde68a;
  border: 1px solid rgba(251, 191, 36, 0.4);
}

.recharge-review-workspace { padding: 1.15rem; }
.recharge-review-summary {
  display:flex; align-items:center; justify-content:space-between; gap:1rem;
  padding:1.35rem 1.5rem; border-radius:1.25rem;
  background:linear-gradient(125deg,rgba(24,38,65,.96),rgba(22,31,50,.96) 58%,rgba(27,48,61,.96));
  border:1px solid rgba(126,164,215,.22); margin-bottom:1rem;
}
.recharge-eyebrow { display:block; color:#79d7e8; font-size:.66rem; font-weight:850; letter-spacing:.16em; margin-bottom:.4rem; }
.recharge-review-summary h3 { margin:0; color:#f7f9ff; font-size:1.12rem; font-weight:850; }
.recharge-review-summary p { margin:.4rem 0 0; color:#b5c2d6; font-size:.82rem; }
.recharge-summary-count { min-width:145px; padding:.75rem 1rem; text-align:center; border-radius:1rem; background:rgba(7,15,28,.48); border:1px solid rgba(130,185,211,.2); }
.recharge-summary-count strong { display:block; color:#fff; font-size:1.65rem; line-height:1.2; }
.recharge-summary-count span { color:#b7c8dc; font-size:.72rem; }
.recharge-card-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,330px),1fr)); gap:.9rem; }
.recharge-review-card { min-width:0; padding:1rem; border-radius:1.15rem; border:1px solid rgba(143,164,196,.2); background:linear-gradient(155deg,rgba(25,34,52,.96),rgba(15,23,38,.96)); box-shadow:0 12px 30px rgba(0,0,0,.14); }
.recharge-card-header,.recharge-card-main,.recharge-card-actions { display:flex; align-items:center; justify-content:space-between; gap:.75rem; }
.recharge-card-header { padding-bottom:.8rem; border-bottom:1px solid rgba(154,174,205,.14); }
.recharge-select { display:flex; align-items:center; gap:.55rem; color:#c8d4e5; font-size:.78rem; font-weight:750; }
.recharge-card-main { align-items:flex-start; padding:1rem 0; }
.recharge-label,.recharge-card-details span { display:block; color:#8fa3bf; font-size:.7rem; margin-bottom:.25rem; }
.recharge-amount { display:block; color:#fff; font-size:1.55rem; font-weight:900; letter-spacing:-.03em; }
.recharge-provider { display:inline-flex; gap:.35rem; align-items:center; margin-top:.4rem; color:#b7c9df; font-size:.74rem; }
.recharge-coins { min-width:112px; padding:.65rem .8rem; border-radius:.85rem; text-align:center; background:rgba(20,157,120,.12); border:1px solid rgba(52,211,153,.22); }
.recharge-coins strong { display:block; color:#7ee6c0; font-size:1.1rem; }
.recharge-coins span { color:#9ab9b1; font-size:.68rem; }
.recharge-card-details { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.75rem; padding:.85rem 0; border-top:1px solid rgba(154,174,205,.12); }
.recharge-card-details > div { min-width:0; }
.recharge-card-details strong,.recharge-card-details small { display:block; color:#e7edf7; font-size:.8rem; overflow-wrap:anywhere; }
.recharge-card-details small { margin-top:.15rem; color:#8fa3bf; font-size:.68rem; }
.recharge-card-actions { justify-content:flex-start; flex-wrap:wrap; padding-top:.8rem; border-top:1px solid rgba(154,174,205,.12); }
.recharge-card-actions .btn { border-radius:.75rem; font-size:.76rem; font-weight:750; }
.recharge-empty-state { display:grid; justify-items:center; gap:.5rem; padding:3rem 1rem; color:#aebdd2; text-align:center; }
.recharge-empty-state i { font-size:2rem; color:#76cfe1; }
.recharge-empty-state strong { color:#f2f6ff; }
.recharge-empty-state span { font-size:.8rem; }
.recharge-review-modal { border:1px solid rgba(135,167,210,.25); border-radius:1.25rem; overflow:hidden; background:linear-gradient(160deg,#172238,#101827); color:#f5f7fb; }
.recharge-modal-header { background:rgba(35,52,77,.55); border-bottom:1px solid rgba(150,175,208,.16); }
.recharge-modal-body { padding:1.2rem; }
.recharge-detail-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.75rem; }
.recharge-detail-item { min-width:0; padding:.8rem; border-radius:.85rem; background:rgba(7,14,25,.35); border:1px solid rgba(145,169,202,.13); }
.recharge-detail-item .small { color:#91a6c1 !important; }
.recharge-detail-item .fw-semibold { color:#f3f6fc; overflow-wrap:anywhere; }
.recharge-modal-footer { border-top:1px solid rgba(145,169,202,.16); background:rgba(12,20,33,.55); }
@media (max-width:640px) {
  .recharge-review-workspace { padding:.65rem; }
  .recharge-review-summary { align-items:flex-start; flex-direction:column; padding:1rem; }
  .recharge-summary-count { width:100%; display:flex; align-items:center; justify-content:center; gap:.6rem; }
  .recharge-summary-count strong { font-size:1.3rem; }
  .recharge-detail-grid { grid-template-columns:1fr; }
  .recharge-card-details { grid-template-columns:1fr 1fr; }
}


.agent-withdraw-modal { border:1px solid rgba(216,180,90,.32); border-radius:1.2rem; overflow:hidden; background:linear-gradient(155deg,#17263a,#0e1828); color:#f4f7fb; }
.agent-withdraw-modal .modal-header,.agent-withdraw-modal .modal-footer { border-color:rgba(216,180,90,.18); background:rgba(7,15,28,.38); }
.agent-withdraw-modal-body { padding:1.15rem; background:#101a29; }
@font-face {
  font-family: 'JEHOAmiri';
  src: url('../assets/fonts/Amiri-Regular.ttf') format('truetype');
  font-style: normal;
  font-weight: 400;
  font-display: swap;
}
.agent-receipt-paper { max-width:760px; margin:0 auto; padding:1.25rem; border-radius:1rem; color:#172a2a; background:#f4f2ec; box-shadow:0 18px 45px rgba(0,0,0,.24); font-family:'JEHOAmiri',Tahoma,Arial,sans-serif; direction:rtl; unicode-bidi:plaintext; }
.agent-receipt-header,.agent-receipt-number,.agent-receipt-grid,.agent-receipt-field,.agent-receipt-note,.agent-receipt-footer { direction:rtl; }
.agent-receipt-field strong,.agent-receipt-number strong,.agent-receipt-note p { unicode-bidi:plaintext; line-height:1.75; }
.agent-receipt-header { padding:1.35rem 1rem 1.15rem; text-align:center; color:#fff; border-radius:.85rem; background:linear-gradient(135deg,#102b34,#15544a); }
.agent-receipt-appmark { display:grid; place-items:center; width:54px; height:54px; margin:0 auto .55rem; border-radius:16px; color:#183b38; background:linear-gradient(145deg,#f3d994,#c99c42); font-size:1.55rem; }
.agent-receipt-brand { color:#e7d39b; font-size:.72rem; font-weight:900; letter-spacing:.16em; }
.agent-receipt-header h2 { margin:.25rem 0; color:#fff; font-size:1.65rem; font-weight:900; }
.agent-receipt-subtitle { color:#d5e5dd; font-size:.78rem; }
.agent-receipt-number { display:flex; align-items:center; justify-content:space-between; gap:1rem; margin:.9rem 0; padding:.75rem .9rem; border:1px solid #e1d6b9; border-radius:.7rem; background:#fffdf7; }
.agent-receipt-number span,.agent-receipt-field span { color:#63736e; font-size:.72rem; font-weight:700; }
.agent-receipt-number strong { color:#986d20; font-size:.92rem; overflow-wrap:anywhere; }
.agent-receipt-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.55rem; }
.agent-receipt-field { min-width:0; padding:.72rem .8rem; border:1px solid #e3e7df; border-radius:.65rem; background:#fff; }
.agent-receipt-field strong { display:block; margin-top:.28rem; color:#172a2a; font-size:.86rem; font-weight:850; overflow-wrap:anywhere; }
.agent-receipt-note { margin-top:.85rem; padding:.85rem .95rem; border-radius:.7rem; color:#eff7f2; background:#244844; }
.agent-receipt-note strong { color:#e8d39b; font-size:.8rem; }
.agent-receipt-note p { margin:.3rem 0; font-size:.78rem; line-height:1.65; }
.agent-receipt-note small { color:#d7e3d9; font-size:.7rem; }
.agent-receipt-footer { display:flex; justify-content:space-between; gap:1rem; margin-top:.85rem; padding-top:.7rem; border-top:1px solid #d6c9a6; color:#68756f; font-size:.68rem; font-weight:700; }
.agent-pdf-preview { overflow:hidden; border:1px solid rgba(125,190,220,.28); border-radius:.9rem; background:#0b1422; }
.agent-pdf-preview > div { color:#dcebf7; background:rgba(31,53,75,.7); }
.agent-pdf-frame { display:block; width:100%; height:min(72vh,780px); border:0; background:#fff; }
@media (max-width:640px) { .agent-receipt-grid { grid-template-columns:1fr; } .agent-receipt-header h2 { font-size:1.35rem; } .agent-pdf-frame { height:65vh; } }

</style>