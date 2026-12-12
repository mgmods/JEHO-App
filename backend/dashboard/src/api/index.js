import api, { safeRequest } from './client'

export const bulkApi = {
  run: (payload) => safeRequest(() => api.post('/admin/bulk', payload)),
}

export const authApi = {
  login: (payload) => safeRequest(() => api.post('/admin/auth/login', payload)),
  me: () => safeRequest(() => api.get('/admin/auth/me')),
  updateCredentials: (payload) =>
    safeRequest(() => api.patch('/admin/auth/credentials', payload)),
}

export const operatorsApi = {
  list: () => safeRequest(() => api.get('/admin/operators')),
  create: (data) => safeRequest(() => api.post('/admin/operators', data)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/operators/${id}`, data)),
  remove: (id) => safeRequest(() => api.delete(`/admin/operators/${id}`)),
}

export const cpAdminApi = {
  // CP editor requests use bounded timeouts so a stalled backend cannot leave
  // the dashboard's save controls spinning indefinitely.
  config: () => safeRequest(() => api.get('/admin/cp/config', {
    timeout: 20000,
    // CP settings are edited immediately before read-back verification. A cached
    // GET can return the previous levels and falsely report that a saved write failed.
    params: { _cpReadAt: Date.now() },
    headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' },
  })),
  updateType: (type, payload) => safeRequest(() => api.patch(`/admin/cp/config/${encodeURIComponent(type)}`, payload, { timeout: 30000 })),
  updatePolicy: (payload) => safeRequest(() => api.patch('/admin/cp/policy', payload)),
  updateFeatures: (payload) => safeRequest(() => api.patch('/admin/cp/features', payload)),
  adjustPoints: (payload) => safeRequest(() => api.post('/admin/cp/relationships/points', payload)),
  requests: (params) => safeRequest(() => api.get('/admin/cp/requests', { params })),
  audit: (params) => safeRequest(() => api.get('/admin/cp/audit', { params })),
  storeItems: () => safeRequest(() => api.get('/admin/cp/store', { timeout: 20000, headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' } })),
  createStoreItem: (data) => safeRequest(() => api.post('/admin/cp/store', data, { timeout: 30000 })),
  updateStoreItem: (id, data) => safeRequest(() => api.patch(`/admin/cp/store/${id}`, data, { timeout: 30000 })),
  removeStoreItem: (id) => safeRequest(() => api.delete(`/admin/cp/store/${id}`, { timeout: 30000 })),
}

export const paidMessagesApi = {
  settings: () => safeRequest(() => api.get('/admin/paid-messages/settings')),
  updateSettings: (payload) => safeRequest(() => api.patch('/admin/paid-messages/settings', payload)),
  stats: () => safeRequest(() => api.get('/admin/paid-messages/stats')),
}

export const dashboardApi = {
  overview: () => safeRequest(() => api.get('/admin/dashboard/overview', { timeout: 15000 })),
  charts: (params) => safeRequest(() => api.get('/admin/dashboard/charts', { params, timeout: 15000 })),
  liveStats: () => safeRequest(() => api.get('/admin/dashboard/live', { timeout: 12000 })),
  systemHealth: () => safeRequest(() => api.get('/admin/system/health', { timeout: 8000 })),
}

export const databaseMaintenanceApi = {
  overview: () => safeRequest(() => api.get('/admin/database-maintenance/overview', { timeout: 15000 })),
  cleanup: () => safeRequest(() => api.post('/admin/database-maintenance/cleanup', {}, { timeout: 60000 })),
}

export const logsApi = {
  list: (params) => safeRequest(() => api.get('/admin/logs', { params })),
  cleanup: (data = {}) => safeRequest(() => api.post('/admin/logs/cleanup', data)),
}

export const policyBrochureApi = {
  snapshot: () => safeRequest(() => api.get('/admin/policy-brochure/snapshot')),
}

export const usersApi = {
  list: (params) => safeRequest(() => api.get('/admin/users', { params })),
  get: (id) => safeRequest(() => api.get(`/admin/users/${id}`)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/users/${id}`, data)),
  ban: (id, data = {}) => safeRequest(() => api.post(`/admin/users/${id}/ban`, data)),
  unban: (id) => safeRequest(() => api.post(`/admin/users/${id}/unban`)),
  delete: (id) => safeRequest(() => api.delete(`/admin/users/${id}`)),
  resetBaseline: (id) => safeRequest(() => api.post(`/admin/users/${id}/reset-baseline`)),
  resetAllBaseline: () =>
    safeRequest(() => api.post('/admin/users/maintenance/reset-all-baseline')),
}

export const roomsApi = {
  list: (params) => safeRequest(() => api.get('/admin/rooms', { params })),
  get: (id) => safeRequest(() => api.get(`/admin/rooms/${id}`)),
  createPlatform: (data) => safeRequest(() => api.post('/admin/rooms/platform', data)),
  platformStaff: (id) => safeRequest(() => api.get(`/admin/rooms/${id}/platform-staff`)),
  addPlatformStaff: (id, publicId) => safeRequest(() => api.post(`/admin/rooms/${id}/platform-staff`, { publicId })),
  removePlatformStaff: (id, publicId) => safeRequest(() => api.delete(`/admin/rooms/${id}/platform-staff/${encodeURIComponent(publicId)}`)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/rooms/${id}`, data)),
  setCustomerService: (id, enabled) =>
    safeRequest(() =>
      enabled
        ? api.post(`/admin/rooms/${id}/customer-service`, { enabled: true })
        : api.delete(`/admin/rooms/${id}/customer-service`),
    ),
  createPlatform: (data) => safeRequest(() => api.post('/admin/rooms/platform', data)),
  addPlatformModerator: (id, publicId) =>
    safeRequest(() => api.post(`/admin/rooms/${id}/platform-moderators`, { publicId })),
  removePlatformModerator: (id, publicId) =>
    safeRequest(() => api.delete(`/admin/rooms/${id}/platform-moderators/${encodeURIComponent(publicId)}`)),
  setPlatformModerators: (id, moderatorIds) =>
    safeRequest(() => api.patch(`/admin/rooms/${id}/platform-moderators`, { moderatorIds })),
  close: (id) => safeRequest(() => api.post(`/admin/rooms/${id}/close`)),
  forceEnd: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/streams/${id}/force-end`, data)),
  delete: (id, opts = {}) =>
    safeRequest(() =>
      api.delete(`/admin/rooms/${id}`, {
        params: opts.force ? { force: '1' } : undefined,
      }),
    ),
}

export const streamsApi = {
  list: (params) => safeRequest(() => api.get('/admin/streams', { params })),
  get: (id) => safeRequest(() => api.get(`/admin/streams/${id}`)),
  end: (id) => safeRequest(() => api.post(`/admin/streams/${id}/end`)),
  forceEnd: (id, data = {}) => safeRequest(() => api.post(`/admin/streams/${id}/force-end`, data)),
}

export const giftsApi = {
  list: (params) => safeRequest(() => api.get('/admin/gifts', { params })),
  get: (id) => safeRequest(() => api.get(`/admin/gifts/${id}`)),
  create: (data) => safeRequest(() => api.post('/admin/gifts', data)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/gifts/${id}`, data)),
  delete: (id) => safeRequest(() => api.delete(`/admin/gifts/${id}`)),
  categories: () => safeRequest(() => api.get('/admin/gift-categories')),
  createCategory: (data) => safeRequest(() => api.post('/admin/gift-categories', data)),
  updateCategory: (id, data) => safeRequest(() => api.patch(`/admin/gift-categories/${id}`, data)),
  deleteCategory: (id) => safeRequest(() => api.delete(`/admin/gift-categories/${id}`)),
  /** Clone mall entry effects (الدخولية) into gift panel. */
  importEntryEffects: () =>
    safeRequest(() => api.post('/admin/gifts/import-entry-effects')),
  luckyCannonConfig: () => safeRequest(() => api.get('/admin/lucky-gift-cannon/config')),
  saveLuckyCannonConfig: (data) => safeRequest(() => api.patch('/admin/lucky-gift-cannon/config', data)),
  luckyOddsConfig: () => safeRequest(() => api.get('/admin/lucky-gift-odds/config')),
  saveLuckyOddsConfig: (data) => safeRequest(() => api.patch('/admin/lucky-gift-odds/config', data)),
  simulateLuckyOdds: (data) => safeRequest(() => api.post('/admin/lucky-gift-odds/simulate', data)),
}

export const walletApi = {
  transactions: (params) => safeRequest(() => api.get('/admin/wallet/transactions', { params, timeout: 10000 })),
  withdraws: (params) => safeRequest(() => api.get('/admin/wallet/withdraws', { params })),
  agentWithdrawDetails: (id) => safeRequest(() => api.get(`/admin/recharge-agents/withdraws/${id}`)),
  approveWithdraw: (id) => safeRequest(() => api.post(`/admin/wallet/withdraws/${id}/approve`)),
  rejectWithdraw: (id, data = {}) => safeRequest(() => api.post(`/admin/wallet/withdraws/${id}/reject`, data)),
  recharges: (params) => safeRequest(() => api.get('/admin/wallet/recharges', { params })),
  completeRecharge: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/wallet/recharges/${id}/complete`, data)),
  cancelRecharge: (id, data = {}) => safeRequest(() => api.post(`/admin/wallet/recharges/${id}/cancel`, data)),
  packages: () => safeRequest(() => api.get('/admin/wallet/packages')),
  savePackages: (data) => safeRequest(() => api.put('/admin/wallet/packages', data)),
  withdrawPackages: () => safeRequest(() => api.get('/admin/wallet/withdraw-packages')),
  saveWithdrawPackages: (data) => safeRequest(() => api.put('/admin/wallet/withdraw-packages', data)),
  adjust: (data) => safeRequest(() => api.post('/admin/wallet/adjust', data)),
  adjustUser: (userId, data) => safeRequest(() => api.post(`/admin/wallet/${userId}/adjust`, data)),
}

export const vipApi = {
  list: (params) => safeRequest(() => api.get('/admin/vip', { params })),
  plans: () => safeRequest(() => api.get('/admin/vip/plans')),
  createPlan: (data) => safeRequest(() => api.post('/admin/vip/plans', data)),
  updatePlan: (id, data) => safeRequest(() => api.patch(`/admin/vip/plans/${id}`, data)),
  deletePlan: (id) => safeRequest(() => api.delete(`/admin/vip/plans/${id}`)),
  assign: (data) => safeRequest(() => api.post('/admin/vip/assign', data)),
  revoke: (id) => safeRequest(() => api.post(`/admin/vip/${id}/revoke`)),
}

export const agenciesApi = {
  list: (params) => safeRequest(() => api.get('/admin/agencies', { params })),
  get: (id) => safeRequest(() => api.get(`/admin/agencies/${id}`)),
  create: (data) => safeRequest(() => api.post('/admin/agencies', data)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/agencies/${id}`, data)),
  approve: (id) => safeRequest(() => api.post(`/admin/agencies/${id}/approve`)),
  suspend: (id, data = {}) => safeRequest(() => api.post(`/admin/agencies/${id}/suspend`, data)),
  removeMember: (id, userId) => safeRequest(() => api.delete(`/admin/agencies/${id}/members/${userId}`)),
  delete: (id) => safeRequest(() => api.delete(`/admin/agencies/${id}`)),
  applications: (params) => safeRequest(() => api.get('/admin/agencies/applications', { params })),
  approveApplication: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/agencies/applications/${id}/approve`, data)),
  rejectApplication: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/agencies/applications/${id}/reject`, data)),
  regenerateActivationCode: (id) =>
    safeRequest(() => api.post(`/admin/agencies/${id}/activation-code`)),
  grantExclusives: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/agencies/${id}/grant-exclusives`, data)),
}

export const rechargeAgentsApi = {
  agents: () => safeRequest(() => api.get('/admin/recharge-agents')),
  resolveUser: (query) => safeRequest(() => api.get('/admin/recharge-agents/resolve-user', { params: { query } })),
  applications: () => safeRequest(() => api.get('/admin/recharge-agents/applications')),
  approveApplication: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/recharge-agents/applications/${id}/approve`, data)),
  rejectApplication: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/recharge-agents/applications/${id}/reject`, data)),
  assign: (data) => safeRequest(() => api.post('/admin/recharge-agents/assign', data)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/recharge-agents/${id}`, data)),
  adjustFloat: (id, data) => safeRequest(() => api.post(`/admin/recharge-agents/${id}/float`, data)),
  remove: (id) => safeRequest(() => api.delete(`/admin/recharge-agents/${id}`)),
  pricing: () => safeRequest(() => api.get('/admin/recharge-agent-pricing')),
  updatePricing: (data) => safeRequest(() => api.patch('/admin/recharge-agent-pricing', data)),
  withdraws: (params = {}) => safeRequest(() => api.get('/admin/recharge-agents/withdraws', { params })),
}

export const momentsAdminApi = {
  list: (params = {}) => safeRequest(() => api.get('/admin/moments', { params })),
  remove: (id) => safeRequest(() => api.delete(`/admin/moments/${id}`)),
  removeAll: () => safeRequest(() => api.delete('/admin/moments')),
}

export const reportsApi = {
  list: (params) => safeRequest(() => api.get('/admin/reports', { params })),
  get: (id) => safeRequest(() => api.get(`/admin/reports/${id}`)),
  resolve: (id, data = {}) => safeRequest(() => api.post(`/admin/reports/${id}/resolve`, data)),
  dismiss: (id, data = {}) => safeRequest(() => api.post(`/admin/reports/${id}/dismiss`, data)),
}

export const genderVerificationsApi = {
  list: (params) => safeRequest(() => api.get('/admin/gender-verifications', { params })),
  approve: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/gender-verifications/${id}/approve`, data)),
  reject: (id, data = {}) =>
    safeRequest(() => api.post(`/admin/gender-verifications/${id}/reject`, data)),
}

export const notificationsApi = {
  fcmStatus: () => safeRequest(() => api.get('/admin/notifications/fcm-status')),
  fcmTest: () => safeRequest(() => api.post('/admin/notifications/fcm-test')),
  list: (params) => safeRequest(() => api.get('/admin/notifications', { params })),
  send: (data) => safeRequest(() => api.post('/admin/notifications/send', data)),
}

export const staffIdentityApi = {
  get: () => safeRequest(() => api.get('/admin/staff-identity')),
  update: (payload) => safeRequest(() => api.patch('/admin/staff-identity', payload)),
}

export const mysteriousManApi = {
  get: () => safeRequest(() => api.get('/admin/mysterious-man/config')),
  update: (data) => safeRequest(() => api.patch('/admin/mysterious-man/config', data)),
}

export const toastManagerApi = {
  get: () => safeRequest(() => api.get('/admin/toast-manager')),
  save: (data) => safeRequest(() => api.patch('/admin/toast-manager', data)),
}

export const settingsApi = {
  get: () => safeRequest(() => api.get('/admin/settings')),
  update: (data) => safeRequest(() => api.patch('/admin/settings', data)),
}

export const storiesAdminApi = {
  config: () => safeRequest(() => api.get('/admin/stories/config', { headers: { 'Cache-Control': 'no-cache, no-store' } })),
  update: (data) => safeRequest(() => api.patch('/admin/stories/config', data, { timeout: 30000 })),
  list: () => safeRequest(() => api.get('/admin/stories', { params: { limit: 150 } })),
  remove: (id) => safeRequest(() => api.delete(`/admin/stories/${id}`)),
}

export const gameAdsApi = {
  settings: () => safeRequest(() => api.get('/admin/games/ads')),
  patchSettings: (data) => safeRequest(() => api.patch('/admin/games/ads', data)),
}

export const economyApi = {
  get: () => safeRequest(() => api.get('/admin/economy/settings')),
  update: (patch, opts = {}) =>
    safeRequest(() =>
      api.patch('/admin/economy/settings', patch, {
        params: opts.renormalize ? { renormalize: opts.renormalize } : undefined,
      }),
    ),
  reset: () => safeRequest(() => api.post('/admin/economy/settings/reset')),
  renormalizeGifts: (mode) =>
    safeRequest(() =>
      api.post('/admin/economy/renormalize-gifts', null, {
        params: mode ? { mode } : undefined,
      }),
    ),
}

/** House odds / RTP for all coin games (Mikoo + BaiShun + casual). */
export const gamesCatalogApi = {
  get: () => safeRequest(() => api.get('/admin/games/catalog')),
  save: (value) => safeRequest(() => api.patch('/admin/games/catalog', { value })),
}

export const gameOddsApi = {
  get: () => safeRequest(() => api.get('/admin/games/odds')),
  update: (patch) => safeRequest(() => api.patch('/admin/games/odds', patch)),
  applyPreset: (preset) =>
    safeRequest(() => api.patch('/admin/games/odds', { preset })),
}

export const paymentSettingsApi = {
  getBinancePay: () => safeRequest(() => api.get('/admin/payment-settings/binance-pay')),
  revealBinancePay: () => safeRequest(() => api.post('/admin/payment-settings/binance-pay/reveal')),
  updateBinancePay: (data) => safeRequest(() => api.patch('/admin/payment-settings/binance-pay', data)),
  testBinancePay: () => safeRequest(() => api.post('/admin/payment-settings/binance-pay/test')),
  reconcileBinanceWallet: () => safeRequest(() => api.post('/admin/payment-settings/binance-pay/reconcile')),
  getFourthwall: () => safeRequest(() => api.get('/admin/payment-settings/fourthwall')),
  revealFourthwall: () =>
    safeRequest(() => api.post('/admin/payment-settings/fourthwall/reveal')),
  updateFourthwall: (data) => safeRequest(() => api.patch('/admin/payment-settings/fourthwall', data)),
  testFourthwall: () => safeRequest(() => api.post('/admin/payment-settings/fourthwall/test')),
  syncFourthwallPackages: () =>
    safeRequest(() => api.post('/admin/payment-settings/fourthwall/sync-packages')),
  getShamCash: () => safeRequest(() => api.get('/admin/payment-settings/sham-cash')),
  updateShamCash: (data) => safeRequest(() => api.patch('/admin/payment-settings/sham-cash', data)),
}

export const luckyBoxesApi = {
  adminList: () => safeRequest(() => api.get('/lucky-boxes/admin/boxes')),
  adminUpsert: (data) => safeRequest(() => api.post('/lucky-boxes/admin/boxes', data)),
  adminDelete: (id) => safeRequest(() => api.delete(`/lucky-boxes/admin/boxes/${id}`)),
  adminOpens: (params) => safeRequest(() => api.get('/lucky-boxes/admin/opens', { params })),
}

export const roomCupApi = {
  leaderboard: () => safeRequest(() => api.get('/room-cup/leaderboard')),
  endSeason: () => safeRequest(() => api.post('/room-cup/admin/end-season')),
}

export const cosmeticsApi = {
  catalog: (params) => safeRequest(() => api.get('/cosmetics', { params })),
  adminList: (params) => safeRequest(() => api.get('/admin/cosmetics', { params })),
  create: (data) => safeRequest(() => api.post('/admin/cosmetics', data)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/cosmetics/${id}`, data)),
  remove: (id) => safeRequest(() => api.delete(`/admin/cosmetics/${id}`)),
}

// Compress static dashboard images before they leave the admin browser.
 // Animated GIF/WebP, SVG, SVGA, video, audio and documents are intentionally
 // passed through unchanged so their animation/vector/media behavior is preserved.
async function prepareDashboardImage(file) {
  if (!(file instanceof File)) return file
  const type = String(file.type || '').toLowerCase()
  if (!['image/jpeg', 'image/png'].includes(type) || typeof createImageBitmap !== 'function') return file
  try {
    const bitmap = await createImageBitmap(file)
    try {
      // Keep the original pixel dimensions. Only change the encoding so dashboard
      // banners, gift art and room images stay sharp on high-density screens.
      const width = Math.max(1, bitmap.width)
      const height = Math.max(1, bitmap.height)
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d', { alpha: true })
      if (!context) return file
      context.drawImage(bitmap, 0, 0, width, height)
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.86))
      if (!blob || blob.size >= file.size) return file
      const base = file.name.replace(/\\.[^.]+$/, '') || 'image'
      return new File([blob], `${base}.webp`, {
        type: 'image/webp',
        lastModified: file.lastModified || Date.now(),
      })
    } finally {
      bitmap.close?.()
    }
  } catch {
    // Optimization is best-effort; never block a valid dashboard upload.
    return file
  }
}

export const uploadsApi = {
  upload: (file) =>
    safeRequest(async () => {
      const optimized = await prepareDashboardImage(file)
      const fd = new FormData()
      fd.append('file', optimized)
      return api.post('/uploads', fd)
    }),
  remove: (filename) =>
    safeRequest(() => api.delete(`/uploads/${encodeURIComponent(filename)}`)),
}

export const zegoSettingsApi = {
  get: () => safeRequest(() => api.get('/admin/zego-settings')),
  reveal: () => safeRequest(() => api.post('/admin/zego-settings/reveal')),
  update: (data) => safeRequest(() => api.patch('/admin/zego-settings', data)),
  importFromUrl: (data) =>
    safeRequest(() => api.post('/admin/zego-settings/import-from-url', data)),
}

/** LiveKit self-hosted (free OSS) + active voice provider switch. */
export const voiceRtcSettingsApi = {
  get: () => safeRequest(() => api.get('/admin/voice-rtc-settings')),
  reveal: () => safeRequest(() => api.post('/admin/voice-rtc-settings/reveal')),
  update: (data) => safeRequest(() => api.patch('/admin/voice-rtc-settings', data)),
}

export const contestsApi = {
  list: () => safeRequest(() => api.get('/admin/contests')),
  get: (id) => safeRequest(() => api.get(`/admin/contests/${id}`)),
  create: (data) => safeRequest(() => api.post('/admin/contests', data)),
  update: (id, data) => safeRequest(() => api.patch(`/admin/contests/${id}`, data)),
  end: (id) => safeRequest(() => api.post(`/admin/contests/${id}/end`)),
  endAll: () => safeRequest(() => api.post('/admin/contests/end-all')),
  remove: (id) => safeRequest(() => api.delete(`/admin/contests/${id}`)),
}

export const gameStoreApi = {
  catalog: (params) => safeRequest(() => api.get('/admin/games-store/catalog', { params })),
  saveCatalog: (items) => safeRequest(() => api.put('/admin/games-store/catalog', { items })),
}

export const tasksApi = {
  list: () => safeRequest(() => api.get('/admin/tasks')),
  save: (items, enabled) =>
    safeRequest(() =>
      api.put('/admin/tasks', {
        items,
        ...(typeof enabled === 'boolean' ? { enabled } : {}),
      }),
    ),
  setEnabled: (enabled) =>
    safeRequest(() => api.put('/admin/tasks/enabled', { enabled: !!enabled })),
}

export const dailyLoginRewardsApi = {
  get: () => safeRequest(() => api.get('/admin/daily-login-rewards')),
  save: (payload) => safeRequest(() => api.put('/admin/daily-login-rewards', payload)),
}

export const rankingApi = {
  board: (period, category, params) =>
    safeRequest(() => api.get(`/admin/ranking/${period}/${category}`, { params })),
  rewards: () => safeRequest(() => api.get('/admin/ranking/rewards')),
  saveRewards: (payload) => safeRequest(() => api.patch('/admin/ranking/rewards', payload)),
}



export const supportChestApi = {
  getConfig: () => safeRequest(() => api.get('/admin/support-chest/config', { timeout: 12000 })),
  saveConfig: (payload) => safeRequest(() => api.patch('/admin/support-chest/config', payload, { timeout: 90000 })),
}

export const medalsApi = {
  list: () => safeRequest(() => api.get('/admin/badges')),
  create: (payload) => safeRequest(() => api.post('/admin/badges', payload)),
  update: (id, payload) => safeRequest(() => api.put(`/admin/badges/${id}`, payload)),
  remove: (id) => safeRequest(() => api.delete(`/admin/badges/${id}`)),
  grant: (id, payload) => safeRequest(() => api.post(`/admin/badges/${id}/grant`, payload)),
  grantAll: (id, payload) => safeRequest(() => api.post(`/admin/badges/${id}/grant-all`, payload)),
}


export const advertisementsApi = {
  config: () => safeRequest(() => api.get('/advertisements/config')),
  queue: (params) => safeRequest(() => api.get('/advertisements/admin/queue', { params })),
  stats: (params) => safeRequest(() => api.get('/advertisements/admin/stats', { params })),
  saveConfig: (data) => safeRequest(() => api.patch('/advertisements/admin/config', data)),
  userPolicy: (userRef) => safeRequest(() => api.get(`/advertisements/admin/user-policy/${encodeURIComponent(userRef)}`)),
  saveUserPolicy: (data) => safeRequest(() => api.patch('/advertisements/admin/user-policy', data)),
  saveVipPolicy: (data) => safeRequest(() => api.patch('/advertisements/admin/vip-policy', data)),
  bannedWords: () => safeRequest(() => api.get('/advertisements/admin/banned-words')),
  saveBannedWords: (words) => safeRequest(() => api.patch('/advertisements/admin/banned-words', { words })),
  queueAction: (id, data) => safeRequest(() => api.patch(`/advertisements/admin/queue/${id}`, data)),
}
