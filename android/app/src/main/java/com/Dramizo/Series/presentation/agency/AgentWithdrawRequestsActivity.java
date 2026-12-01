package com.Dramizo.Series.presentation.agency;

import android.content.Intent;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.Nullable;

import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.common.ContainerProvider;
import com.Dramizo.Series.presentation.common.ThemedActivity;
import com.Dramizo.Series.presentation.wallet.AgentWithdrawDetailsActivity;
import com.Dramizo.Series.util.ApiCall;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Recharge-agent inbox and permanent history for agent-channel withdrawals. */
public class AgentWithdrawRequestsActivity extends ThemedActivity {
    public static final String EXTRA_SELECTED_WITHDRAW_ID = "selected_withdraw_id";

    private final List<Map<String, Object>> allItems = new ArrayList<>();
    private LinearLayout list;
    private LinearLayout tabs;
    private ProgressBar progress;
    private TextView empty;
    private TextView selectedNotice;
    private String selectedId;
    private String activeFilter = "all";

    @Override protected void onCreate(@Nullable Bundle state) {
        super.onCreate(state);
        selectedId = getIntent() != null
                ? getIntent().getStringExtra(EXTRA_SELECTED_WITHDRAW_ID) : null;
        buildScreen();
    }

    @Override protected void onResume() {
        super.onResume();
        if (list != null) load();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        selectedId = intent != null ? intent.getStringExtra(EXTRA_SELECTED_WITHDRAW_ID) : null;
        activeFilter = "all";
        renderTabs();
        load();
    }

    private void buildScreen() {
        int pad = dp(16);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, dp(8), pad, pad);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.setBackgroundColor(0xFFF6F7FA);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView back = new TextView(this);
        back.setText("‹");
        back.setTextSize(34);
        back.setTextColor(0xFF202A3A);
        back.setGravity(Gravity.CENTER);
        header.addView(back, new LinearLayout.LayoutParams(dp(42), dp(48)));
        back.setOnClickListener(v -> finish());
        TextView title = new TextView(this);
        title.setText("طلبات سحب وكيل الشحن");
        title.setTextColor(0xFF172235);
        title.setTextSize(19);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setGravity(Gravity.CENTER_VERTICAL | Gravity.RIGHT);
        header.addView(title, new LinearLayout.LayoutParams(0, dp(48), 1));
        Button refresh = new Button(this);
        refresh.setText("تحديث");
        refresh.setOnClickListener(v -> load());
        header.addView(refresh, new LinearLayout.LayoutParams(-2, dp(44)));
        root.addView(header);

        TextView subtitle = new TextView(this);
        subtitle.setText("كل طلباتك الجديدة والسابقة، مع تفاصيل العملية وإيصال PDF بعد تأكيد الدفع.");
        subtitle.setTextColor(0xFF657187);
        subtitle.setTextSize(12);
        subtitle.setPadding(dp(4), dp(2), dp(4), dp(12));
        root.addView(subtitle);

        selectedNotice = new TextView(this);
        selectedNotice.setVisibility(View.GONE);
        selectedNotice.setTextColor(0xFF704B10);
        selectedNotice.setTextSize(13);
        selectedNotice.setTypeface(null, android.graphics.Typeface.BOLD);
        selectedNotice.setPadding(dp(13), dp(12), dp(13), dp(12));
        GradientDrawable noticeBg = new GradientDrawable();
        noticeBg.setColor(0xFFFFF3D8);
        noticeBg.setCornerRadius(dp(12));
        selectedNotice.setBackground(noticeBg);
        root.addView(selectedNotice, new LinearLayout.LayoutParams(-1, -2));

        HorizontalScrollView tabScroll = new HorizontalScrollView(this);
        tabScroll.setHorizontalScrollBarEnabled(false);
        tabs = new LinearLayout(this);
        tabs.setOrientation(LinearLayout.HORIZONTAL);
        tabs.setPadding(0, dp(8), 0, dp(10));
        tabScroll.addView(tabs);
        root.addView(tabScroll, new LinearLayout.LayoutParams(-1, -2));
        addTab("الكل", "all");
        addTab("جديدة", "pending");
        addTab("مقبولة", "approved");
        addTab("مرفوضة", "rejected");
        addTab("مكتملة", "paid");

        progress = new ProgressBar(this);
        progress.setVisibility(View.GONE);
        root.addView(progress, new LinearLayout.LayoutParams(-2, dp(36)));
        empty = new TextView(this);
        empty.setText("لا توجد طلبات سحب حتى الآن.");
        empty.setTextColor(0xFF788397);
        empty.setTextSize(14);
        empty.setGravity(Gravity.CENTER);
        empty.setPadding(dp(12), dp(28), dp(12), dp(28));
        empty.setVisibility(View.GONE);
        root.addView(empty, new LinearLayout.LayoutParams(-1, -2));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(false);
        list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(0, dp(4), 0, dp(24));
        scroll.addView(list);
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        renderTabs();
    }

    private void addTab(String label, String filter) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setOnClickListener(v -> {
            activeFilter = filter;
            renderTabs();
            renderItems();
        });
        tabs.addView(button, new LinearLayout.LayoutParams(-2, dp(42)));
        button.setTag(filter);
    }

    private void renderTabs() {
        if (tabs == null) return;
        for (int i = 0; i < tabs.getChildCount(); i++) {
            View v = tabs.getChildAt(i);
            String key = String.valueOf(v.getTag());
            v.setAlpha(key.equals(activeFilter) ? 1f : 0.62f);
            if (v instanceof Button) {
                ((Button) v).setTextColor(key.equals(activeFilter) ? 0xFF775014 : 0xFF475569);
            }
        }
    }

    private void load() {
        if (progress != null) progress.setVisibility(View.VISIBLE);
        if (empty != null) empty.setVisibility(View.GONE);
        ContainerProvider.from(this).getIoExecutor().execute(() -> {
            Result<Map<String, Object>> result = ApiCall.execute(
                    ContainerProvider.from(this).getWalletApi().agentWithdraws());
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (progress != null) progress.setVisibility(View.GONE);
                if (result == null || !result.success || result.data == null) {
                    if (empty != null) {
                        empty.setVisibility(View.VISIBLE);
                        empty.setText(result != null && result.error != null
                                ? result.error : "تعذر تحميل طلبات السحب. اسحب للتحديث أو أعد المحاولة.");
                    }
                    Toast.makeText(this, result != null && result.error != null
                            ? result.error : "تعذر تحميل طلبات السحب", Toast.LENGTH_LONG).show();
                    return;
                }
                allItems.clear();
                Object raw = result.data.get("items");
                if (raw instanceof List) {
                    for (Object item : (List<?>) raw) {
                        if (item instanceof Map) {
                            @SuppressWarnings("unchecked")
                            Map<String, Object> row = (Map<String, Object>) item;
                            allItems.add(row);
                        }
                    }
                }
                renderItems();
            });
        });
    }

    private void renderItems() {
        if (list == null) return;
        list.removeAllViews();
        int shown = 0;
        Map<String, Object> selected = null;
        for (Map<String, Object> item : allItems) {
            String status = string(item, "status", "pending").toLowerCase(Locale.ROOT);
            if (!matches(status)) continue;
            shown++;
            boolean isSelected = selectedId != null && selectedId.equals(string(item, "id", ""));
            addRequestCard(item, isSelected);
            if (isSelected) selected = item;
        }
        if (selectedNotice != null) {
            if (selected != null) {
                selectedNotice.setText("وصلك إشعار بخصوص هذا الطلب — تم تمييزه في القائمة. اضغط عليه لفتح تفاصيله.");
                selectedNotice.setVisibility(View.VISIBLE);
            } else if (selectedId != null) {
                selectedNotice.setText("تم فتح سجل طلبات السحب. قد لا يظهر الطلب المحدد ضمن هذا الوكيل أو هذا التبويب.");
                selectedNotice.setVisibility(View.VISIBLE);
            } else {
                selectedNotice.setVisibility(View.GONE);
            }
        }
        if (empty != null) {
            empty.setVisibility(shown == 0 ? View.VISIBLE : View.GONE);
            empty.setText(allItems.isEmpty() ? "لا توجد طلبات سحب حتى الآن."
                    : "لا توجد طلبات ضمن هذا التصنيف.");
        }
    }

    private boolean matches(String status) {
        if ("all".equals(activeFilter)) return true;
        if ("rejected".equals(activeFilter)) return "rejected".equals(status) || "cancelled".equals(status);
        if ("paid".equals(activeFilter)) return "paid".equals(status);
        return activeFilter.equals(status);
    }

    private void addRequestCard(Map<String, Object> item, boolean selected) {
        String status = string(item, "status", "pending");
        Map<String, Object> user = map(item.get("user"));
        String userName = first(user, "displayName", "username", "publicId");
        String publicId = first(user, "publicId", "id");
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(15), dp(13), dp(15), dp(13));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(selected ? 0xFFFFF7E7 : 0xFFFFFFFF);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(selected ? 2 : 1), selected ? 0xFFD4A84D : 0xFFE2E7EF);
        card.setBackground(bg);
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-1, -2);
        cp.bottomMargin = dp(10);
        list.addView(card, cp);

        TextView name = new TextView(this);
        name.setText("المستخدم: " + userName + (publicId.isEmpty() ? "" : "  ·  ID " + publicId));
        name.setTextColor(0xFF1E293B);
        name.setTextSize(14);
        name.setTypeface(null, android.graphics.Typeface.BOLD);
        card.addView(name);

        TextView amount = new TextView(this);
        amount.setText(String.format(Locale.US, "%,d ألماسة  ·  $%.2f",
                longNumber(item.get("diamonds")), decimal(item.get("amountFiat"))));
        amount.setTextColor(0xFF7A581E);
        amount.setTextSize(15);
        amount.setTypeface(null, android.graphics.Typeface.BOLD);
        amount.setPadding(0, dp(7), 0, dp(4));
        card.addView(amount);

        TextView meta = new TextView(this);
        String time = string(item, "createdAt", "").replace('T', ' ');
        if (time.length() > 16) time = time.substring(0, 16);
        meta.setText(statusLabel(status) + (time.isEmpty() ? "" : "  ·  " + time)
                + "  ·  " + string(item, "receiptNumber", "—"));
        meta.setTextColor(0xFF68758A);
        meta.setTextSize(12);
        card.addView(meta);

        TextView action = new TextView(this);
        action.setText("عرض التفاصيل" + ("paid".equalsIgnoreCase(status) ? "  ·  تحميل PDF من التفاصيل" : ""));
        action.setTextColor(0xFF2563A6);
        action.setTextSize(12);
        action.setTypeface(null, android.graphics.Typeface.BOLD);
        action.setPadding(0, dp(9), 0, 0);
        card.addView(action);
        card.setOnClickListener(v -> {
            String id = string(item, "id", "");
            if (id.isEmpty()) return;
            Intent intent = new Intent(this, AgentWithdrawDetailsActivity.class);
            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_WITHDRAW_ID, id);
            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AGENT_VIEW, true);
            startActivity(intent);
        });
    }

    private String statusLabel(String status) {
        switch (status.toLowerCase(Locale.ROOT)) {
            case "pending": return "طلب جديد";
            case "approved": return "وافق الوكيل — بانتظار الدفع";
            case "paid": return "مكتمل ومدفوع";
            case "rejected": return "مرفوض";
            case "cancelled": return "ملغي";
            default: return status;
        }
    }

    private static String string(Map<String, Object> map, String key, String fallback) {
        Object value = map != null ? map.get(key) : null;
        return value == null ? fallback : String.valueOf(value);
    }

    private static String first(Map<String, Object> map, String... keys) {
        if (map == null) return "—";
        for (String key : keys) {
            Object value = map.get(key);
            if (value != null && !String.valueOf(value).trim().isEmpty()) return String.valueOf(value);
        }
        return "—";
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object raw) {
        return raw instanceof Map ? (Map<String, Object>) raw : null;
    }

    private static long longNumber(Object value) {
        if (value instanceof Number) return ((Number) value).longValue();
        try { return Long.parseLong(String.valueOf(value)); }
        catch (Exception ignored) { return 0L; }
    }

    private static double decimal(Object value) {
        if (value instanceof Number) return ((Number) value).doubleValue();
        try { return Double.parseDouble(String.valueOf(value)); }
        catch (Exception ignored) { return 0d; }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
