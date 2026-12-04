/**
 * Dashboard multi-admin ACL.
 * Super = full access. Operator = only modules granted as read|write.
 */

export const DASHBOARD_MODULES = [
  'dashboard',
  'conversations',
  'paidMessages',
  'profileActionIcons',
  'users',
  'agencies',
  'rooms',
  'supportChest',
  'gifts',
  'customGifts',
  'coins',
  'wallet',
  'withdrawals',
  'rechargeAgents',
  'vip',
  'vanityIds',
  'cosmetics',
  'offers',
  'promos',
  'luckyBoxes',
  'tasks',
  'hostTarget',
  'contests',
  'ranking',
  'roomCup',
  'games',
  'gameAds',
  'drama',
  'banners',
  'navIcons',
  'seatStickers',
  'reports',
  'notifications',
  'cpSettings',
  'settings',
  'logs',
  'policyBrochure',
  'genderVerifications',
] as const;

export type DashboardModule = (typeof DASHBOARD_MODULES)[number];
export type PermLevel = 'none' | 'read' | 'write';

export type PermissionsMap = Partial<Record<DashboardModule, PermLevel>>;

const MODULE_SET = new Set<string>(DASHBOARD_MODULES);

/** Map first URL segment under /admin/* → module key (or super-only). */
const SEGMENT_MODULE: Record<string, DashboardModule | 'super-only' | 'self'> = {
  auth: 'self',
  operators: 'super-only',
  dashboard: 'dashboard',
  conversations: 'conversations',
  'paid-messages': 'paidMessages',
  'profile-action-icons': 'profileActionIcons',
  'policy-brochure': 'policyBrochure',
  users: 'users',
  badges: 'users',
  agencies: 'agencies',
  rooms: 'rooms',
  'support-chest': 'supportChest',
  gifts: 'gifts',
  'custom-gifts': 'customGifts',
  'toast-manager': 'settings',
  coins: 'coins',
  'coin-packages': 'coins',
  wallet: 'wallet',
  withdrawals: 'withdrawals',
  withdraws: 'withdrawals',
  'recharge-agents': 'rechargeAgents',
  'recharge-agent-pricing': 'rechargeAgents',
  'recharge-agent-contacts': 'rechargeAgents',
  vip: 'vip',
  'mysterious-man': 'settings',
  'vanity-ids': 'vanityIds',
  cosmetics: 'cosmetics',
  offers: 'offers',
  promos: 'promos',
  'lucky-boxes': 'luckyBoxes',
  'daily-login-rewards': 'tasks',
  tasks: 'tasks',
  'host-target': 'hostTarget',
  'host-targets': 'hostTarget',
  contests: 'contests',
  ranking: 'ranking',
  'room-cup': 'roomCup',
  games: 'games',
  'game-ads': 'gameAds',
  stories: 'drama',
  banners: 'banners',
  'nav-icons': 'navIcons',
  'seat-stickers': 'seatStickers',
  reports: 'reports',
  moments: 'reports',
  notifications: 'notifications',
  'cp-settings': 'cpSettings',
  settings: 'settings',
  'payment-settings': 'settings',
  payments: 'settings',
  'binance-pay': 'settings',
  fourthwall: 'settings',
  'sham-cash': 'settings',
  zego: 'settings',
  livekit: 'settings',
  logs: 'logs',
  'database-maintenance': 'settings',
  system: 'dashboard',
  'gender-verifications': 'genderVerifications',
  bulk: 'super-only',
  'plaza-events': 'banners',
};

/** Route name (vue-router) → module */
export const ROUTE_MODULE: Record<string, DashboardModule | 'super-only'> = {
  dashboard: 'dashboard',
  conversations: 'conversations',
  'paid-messages': 'paidMessages',
  'profile-action-icons': 'profileActionIcons',
  users: 'users',
  'user-detail': 'users',
  agencies: 'agencies',
  rooms: 'rooms',
  streams: 'rooms',
  'support-chest': 'supportChest',
  gifts: 'gifts',
  'toast-manager': 'settings',
  coins: 'coins',
  wallet: 'wallet',
  withdrawals: 'withdrawals',
  'recharge-agents': 'rechargeAgents',
  vip: 'vip',
  'mysterious-man': 'settings',
  'vanity-ids': 'vanityIds',
  cosmetics: 'cosmetics',
  offers: 'offers',
  promos: 'promos',
  'lucky-boxes': 'luckyBoxes',
  'daily-login-rewards': 'tasks',
  tasks: 'tasks',
  'host-target': 'hostTarget',
  contests: 'contests',
  ranking: 'ranking',
  'room-cup': 'roomCup',
  games: 'games',
  'game-ads': 'gameAds',
  drama: 'drama',
  banners: 'banners',
  splash: 'banners',
  'nav-icons': 'navIcons',
  'seat-stickers': 'seatStickers',
  reports: 'reports',
  moments: 'reports',
  notifications: 'notifications',
  'cp-settings': 'cpSettings',
  'staff-identity': 'settings',
  settings: 'settings',
  logs: 'logs',
  'policy-brochure': 'policyBrochure',
  'gender-verifications': 'genderVerifications',
};

export function emptyPermissions(): PermissionsMap {
  const out: PermissionsMap = {};
  for (const m of DASHBOARD_MODULES) out[m] = 'none';
  return out;
}

export function fullPermissions(): PermissionsMap {
  const out: PermissionsMap = {};
  for (const m of DASHBOARD_MODULES) out[m] = 'write';
  return out;
}

export function normalizePermissions(raw: unknown): PermissionsMap {
  const out = emptyPermissions();
  if (!raw || typeof raw !== 'object') return out;
  const src = raw as Record<string, unknown>;
  for (const key of Object.keys(src)) {
    if (!MODULE_SET.has(key)) continue;
    const level = String(src[key] || 'none').toLowerCase();
    if (level === 'write' || level === 'edit' || level === 'full') {
      out[key as DashboardModule] = 'write';
    } else if (level === 'read' || level === 'view') {
      out[key as DashboardModule] = 'read';
    } else {
      out[key as DashboardModule] = 'none';
    }
  }
  return out;
}

export function hasAnyPermission(perms: PermissionsMap | null | undefined): boolean {
  if (!perms) return false;
  return DASHBOARD_MODULES.some((m) => {
    const l = perms[m];
    return l === 'read' || l === 'write';
  });
}

export function canAccessModule(
  user: {
    isSuperAdmin?: boolean;
    staffRole?: string | null;
    permissions?: PermissionsMap | null;
  } | null | undefined,
  module: string,
  need: 'read' | 'write' = 'read',
): boolean {
  if (!user) return false;
  const role = String(user.staffRole || '').trim().toLowerCase();
  // Explicit limited staff roles must override stale cached super-admin flags.
  const limitedRoles = new Set([
    'admin', 'manager', 'moderator', 'operator', 'dashboard_operator',
    'admin_op', 'staff', 'user', 'none',
  ]);
  if (limitedRoles.has(role)) {
    // Continue to the assigned module permissions below.
  } else if (
    user.isSuperAdmin
    || role === 'super'
    || role === 'super_admin'
    || role === 'superadmin'
  ) {
    return true;
  }

  const perms = user.permissions || {};
  const level = (perms as PermissionsMap)[module as DashboardModule] || 'none';
  if (need === 'write') return level === 'write';
  return level === 'read' || level === 'write';
}

function stripPath(url: string): string {
  const bare = String(url || '').split('?')[0];
  return bare
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/api\/v\d+\//i, '')
    .replace(/^\//, '');
}

/**
 * Resolve required module for an admin API call.
 * Returns { kind: 'ok' } | { kind: 'deny', message } | { kind: 'super' } | { kind: 'self' }
 */
export function resolveAdminRequest(
  method: string,
  url: string,
):
  | { kind: 'self' }
  | { kind: 'super' }
  | { kind: 'module'; module: DashboardModule; need: 'read' | 'write' }
  | { kind: 'deny'; message: string } {
  const path = stripPath(url);
  // path: admin/users/xxx
  const parts = path.split('/').filter(Boolean);
  // Vanity-ID admin routes live in the dedicated controller at
  // /vanity-ids/admin/* rather than /admin/*; apply the same ACL module.
  if (parts[0] === 'vanity-ids' && parts[1] === 'admin') {
    parts.splice(0, 2, 'admin', 'vanity-ids');
  }
  if (parts[0] !== 'admin') {
    return { kind: 'deny', message: 'Invalid admin route' };
  }
  const segment = (parts[1] || '').toLowerCase();
  if (!segment) return { kind: 'module', module: 'dashboard', need: 'read' };

  const mapped = SEGMENT_MODULE[segment];
  if (mapped === 'self') return { kind: 'self' };
  if (mapped === 'super-only' || !mapped) {
    return { kind: 'super' };
  }
  const m = String(method || 'GET').toUpperCase();
  const need: 'read' | 'write' =
    m === 'GET' || m === 'HEAD' || m === 'OPTIONS' ? 'read' : 'write';
  return { kind: 'module', module: mapped, need };
}
