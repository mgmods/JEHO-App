package com.Dramizo.Series.util;

import androidx.annotation.Nullable;

import com.Dramizo.Series.data.remote.dto.AuthDtos;

import java.util.Locale;

/** Platform staff helpers (not agency manager). */
public final class StaffRoleHelper {
    private StaffRoleHelper() {}

    public static final String SUPER = "super";
    public static final String ADMIN = "admin";
    public static final String MANAGER = "manager";
    /** Active recharge-agent assignment; independent from platform staff roles. */
    public static final String RECHARGE_AGENT = "rechargeAgent";
    public static final String NONE = "none";

    public static String normalize(@Nullable AuthDtos.UserDto user) {
        if (user == null) return NONE;
        // Recharge-agent status is a separate capability from platform staffRole.
        // It must survive normal user staffRole values and legacy staff flags.
        if (user.isRechargeAgent) return RECHARGE_AGENT;
        String role = normalize(user.staffRole);
        if (!NONE.equals(role)) return role;
        // An explicit role from the server is authoritative; do not revive a
        // removed staff role from a stale legacy isAdmin flag.
        if (user.staffRole != null && !user.staffRole.trim().isEmpty()) return NONE;
        return user.isAdmin ? SUPER : NONE;
    }

    public static String normalize(@Nullable String raw) {
        if (raw == null) return NONE;
        String r = raw.trim().toLowerCase(Locale.US);
        if (r.isEmpty() || "none".equals(r) || "null".equals(r)) return NONE;
        if ("rechargeagent".equals(r) || "recharge_agent".equals(r)
                || "recharge-agent".equals(r) || "shipping_agent".equals(r)) {
            return RECHARGE_AGENT;
        }
        if ("super".equals(r) || "super_admin".equals(r) || "superadmin".equals(r)) {
            return SUPER;
        }
        if ("admin".equals(r) || "administrator".equals(r) || "platform_admin".equals(r)) return ADMIN;
        if ("manager".equals(r) || "platform_manager".equals(r)
                || "moderator".equals(r) || "mod".equals(r)) {
            return MANAGER;
        }
        return NONE;
    }

    public static boolean isStaff(@Nullable AuthDtos.UserDto user) {
        String r = normalize(user);
        return SUPER.equals(r) || ADMIN.equals(r) || MANAGER.equals(r);
    }

    /** Same staff-role check for an already-normalized role key used by UI badge renderers. */
    public static boolean isStaffRole(@Nullable String role) {
        String r = normalize(role);
        return SUPER.equals(r) || ADMIN.equals(r) || MANAGER.equals(r);
    }

    public static boolean isRechargeAgent(@Nullable AuthDtos.UserDto user) {
        return RECHARGE_AGENT.equals(normalize(user));
    }

    public static boolean isSuper(@Nullable AuthDtos.UserDto user) {
        return SUPER.equals(normalize(user));
    }

    public static boolean isAdmin(@Nullable AuthDtos.UserDto user) {
        return ADMIN.equals(normalize(user));
    }

    public static boolean isManager(@Nullable AuthDtos.UserDto user) {
        return MANAGER.equals(normalize(user));
    }

    /** Short label under the display name. */
    public static String badgeAr(@Nullable AuthDtos.UserDto user) {
        String r = normalize(user);
        if (SUPER.equals(r)) return "Super Admin";
        if (ADMIN.equals(r)) return "Admin";
        if (MANAGER.equals(r)) return "Manager";
        if (RECHARGE_AGENT.equals(r)) return "وكيل شحن";
        return "";
    }

    /** Apply Arabic gender agreement to role labels returned by dashboard configuration. */
    public static String genderizeLabel(@Nullable String label, @Nullable String gender) {
        if (label == null || label.trim().isEmpty()) return label == null ? "" : label;
        String value = label;
        boolean female = gender != null && ("female".equalsIgnoreCase(gender.trim())
                || "f".equalsIgnoreCase(gender.trim()) || "أنثى".equals(gender.trim()) || "انثى".equals(gender.trim()));
        boolean male = gender != null && ("male".equalsIgnoreCase(gender.trim())
                || "m".equalsIgnoreCase(gender.trim()) || "ذكر".equals(gender.trim()));
        if (male) {
            return value.replace("مضيفة", "مضيف").replace("مضيفـة", "مضيف")
                    .replace("قائدة", "قائد").replace("مديرة", "مدير").replace("مشرفة", "مشرف");
        }
        if (female) {
            // Avoid re-processing the ة added by an earlier replacement.
            return value.replaceAll("مضيف(?!ة)", "مضيفة")
                    .replaceAll("قائد(?!ة)", "قائدة")
                    .replaceAll("مدير(?!ة)", "مديرة")
                    .replaceAll("مشرف(?!ة)", "مشرفة");
        }
        return value;
    }

    /** One-line powers summary for profile. */
    public static String powersAr(@Nullable AuthDtos.UserDto user) {
        String r = normalize(user);
        if (SUPER.equals(r)) {
            return "صلاحيات سوبر أدمن كاملة: إدارة الغرف كلها (كتم · طرد · حظر · إعدادات · موسيقى · ألعاب) + مركز الإدارة داخل التطبيق (لك وحدك — لا يُمنح لأي شخص عادي أو مانجر).";
        }
        if (ADMIN.equals(r)) {
            return "صلاحيات الأدمن: إدارة المستخدمين والرومات والوكالات والرسائل والهدايا ضمن حدود النظام؛ لا يستطيع تعديل السوبر أدمن أو صلاحياته.";
        }
        if (MANAGER.equals(r)) {
            return "صلاحيات مانجر داخل الرومات والبث المباشر فقط؛ لا يستطيع إدارة رتب الإدارة أو الوكالات أو الاقتصاد.";
        }
        return "";
    }
}
