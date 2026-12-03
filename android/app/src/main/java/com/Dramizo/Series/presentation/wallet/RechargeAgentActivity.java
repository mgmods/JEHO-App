package com.Dramizo.Series.presentation.wallet;

import android.content.Intent;
import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.Nullable;

import com.Dramizo.Series.R;
import com.Dramizo.Series.di.AppContainer;
import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.common.ContainerProvider;
import com.Dramizo.Series.presentation.common.EdgeToEdgeHelper;
import com.Dramizo.Series.presentation.common.ThemedActivity;
import com.Dramizo.Series.util.ApiCall;
import com.Dramizo.Series.util.AuraDialogHelper;
import com.Dramizo.Series.util.AvatarCosmetics;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.textfield.TextInputEditText;

import java.text.DecimalFormat;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Internal sell-agent portal: active agents sell coins; others can apply for free.
 * Admin approves applications and grants floatCoins.
 */
public class RechargeAgentActivity extends ThemedActivity {
    public static final String EXTRA_OPEN_WITHDRAWS = "open_withdraws";
    public static final String EXTRA_WITHDRAW_ID = "withdraw_id";
    private static final DecimalFormat MONEY = new DecimalFormat("0.##");

    private AppContainer container;
    private ProgressBar progress;
    private LinearLayout cardStatus;
    private LinearLayout cardSell;

    private Map<String, Object> pricing = new HashMap<>();
    private String verifiedRecipient;
    private final List<Map<String, Object>> agentWithdrawItems = new ArrayList<>();
    private String activeWithdrawFilter = "all";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_recharge_agent);
        EdgeToEdgeHelper.apply(this);
        EdgeToEdgeHelper.padSystemBars(findViewById(R.id.header));
        container = ContainerProvider.from(this);

        progress = findViewById(R.id.progress);
        cardStatus = findViewById(R.id.cardStatus);
        cardSell = findViewById(R.id.cardSell);

        findViewById(R.id.btnBack).setOnClickListener(v -> navigateUp());
        loadStatus();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // Re-handle a withdrawal push even when the agent workspace is already
        // open. CLEAR_TOP|SINGLE_TOP reuses this Activity, so without this hook
        // the new tab/request extras would otherwise be silently ignored.
        if (intent != null && intent.getBooleanExtra(EXTRA_OPEN_WITHDRAWS, false)) {
            loadStatus();
        }
    }

    private boolean shouldOpenWithdraws() {
        return getIntent() != null
                && getIntent().getBooleanExtra(EXTRA_OPEN_WITHDRAWS, false);
    }

    private String requestedWithdrawId() {
        return getIntent() != null ? getIntent().getStringExtra(EXTRA_WITHDRAW_ID) : null;
    }

    private void loadStatus() {
        setLoading(true);
        hideAllPanels();
        container.getIoExecutor().execute(() -> {
            Result<Map<String, Object>> result =
                    ApiCall.execute(container.getWalletApi().rechargeAgentMe());
            runOnUiThread(() -> {
                setLoading(false);
                if (!result.success || result.data == null) {
                    Toast.makeText(this,
                            result.error != null ? result.error : getString(R.string.error_generic),
                            Toast.LENGTH_LONG).show();
                    showApplyForm(null);
                    return;
                }
                pricing = mutableMap(asMap(result.data.get("pricing")));
                Map<?, ?> agent = asMap(result.data.get("agent"));
                Map<?, ?> application = asMap(result.data.get("application"));
                if (agent != null && "active".equals(String.valueOf(agent.get("status")))) {
                    setScreenTitle(getString(R.string.recharge_agent));
                    showSellUi(agent);
                    return;
                }
                if (agent != null && "suspended".equals(String.valueOf(agent.get("status")))) {
                    setScreenTitle(getString(R.string.recharge_agent));
                    showStatusCard("حساب الوكيل معلّق",
                            "السبب: " + string(agent.get("notes")), false);
                    return;
                }
                setScreenTitle(getString(R.string.recharge_agent_apply_title));
                if (application != null
                        && "pending".equalsIgnoreCase(String.valueOf(application.get("status")))) {
                    showStatusCard(
                            getString(R.string.recharge_agent_pending),
                            "وسيلة التواصل: " + string(application.get("contact")),
                            true);
                    return;
                }
                if (application != null
                        && "rejected".equalsIgnoreCase(String.valueOf(application.get("status")))) {
                    showStatusCard(
                            getString(R.string.recharge_agent_rejected),
                            string(application.get("reviewNote")),
                            false);
                    // Still allow re-apply form below status
                    showApplyForm(application);
                    return;
                }
                showApplyForm(application);
            });
        });
    }

    private void setupAgentWithdrawFilters(View dash) {
        LinearLayout filters = dash.findViewById(R.id.withdrawFilters);
        if (filters == null || filters.getChildCount() > 0) return;
        String[][] options = {
                {"all", "الكل"}, {"pending", "معلقة"},
                {"approved", "بانتظار الدفع"}, {"paid", "مكتملة"},
                {"rejected", "مرفوضة"}, {"cancelled", "ملغاة"}
        };
        for (String[] option : options) {
            TextView chip = new TextView(this);
            chip.setText(option[1]);
            chip.setTag(option[0]);
            chip.setGravity(android.view.Gravity.CENTER);
            chip.setTextSize(11);
            chip.setTypeface(null, android.graphics.Typeface.BOLD);
            chip.setPadding(dp(12), 0, dp(12), 0);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, dp(34));
            lp.setMargins(0, 0, dp(6), 0);
            filters.addView(chip, lp);
            chip.setOnClickListener(v -> {
                activeWithdrawFilter = String.valueOf(v.getTag());
                paintWithdrawFilters(filters);
                View panel = dash.findViewById(R.id.panelWithdraws);
                LinearLayout list = panel != null ? panel.findViewById(R.id.listWithdraws) : null;
                if (list != null) renderAgentWithdraws(list);
            });
        }
        paintWithdrawFilters(filters);
    }

    private void paintWithdrawFilters(LinearLayout filters) {
        if (filters == null) return;
        for (int i = 0; i < filters.getChildCount(); i++) {
            View child = filters.getChildAt(i);
            boolean selected = activeWithdrawFilter.equals(String.valueOf(child.getTag()));
            child.setBackgroundResource(selected
                    ? R.drawable.bg_wallet_channel_on : R.drawable.bg_form_sheet_input);
            if (child instanceof TextView) {
                ((TextView) child).setTextColor(selected ? 0xFFFFFFFF : 0xFF344054);
            }
        }
    }

    private void loadAgentWithdrawsPanel(View dash) {
        LinearLayout list = dash.findViewById(R.id.listWithdraws);
        if (list == null) return;
        list.removeAllViews();
        TextView loading = new TextView(this);
        loading.setText("جارٍ تحميل سجل عمليات السحب…");
        loading.setTextColor(0xFF58677D);
        loading.setTextSize(13);
        loading.setPadding(dp(4), dp(10), dp(4), dp(10));
        list.addView(loading);
        container.getIoExecutor().execute(() -> {
            Result<Map<String, Object>> result =
                    ApiCall.execute(container.getWalletApi().agentWithdraws());
            runOnUiThread(() -> {
                if (isFinishing() || list.getTag() != null) return;
                if (result == null || !result.success || result.data == null) {
                    list.removeAllViews();
                    TextView error = new TextView(this);
                    error.setText(result != null && result.error != null
                            ? result.error : "تعذر تحميل عمليات السحب");
                    error.setTextColor(0xFFB42318);
                    error.setTextSize(13);
                    error.setPadding(dp(4), dp(12), dp(4), dp(12));
                    list.addView(error);
                    return;
                }
                agentWithdrawItems.clear();
                Object raw = result.data.get("items");
                if (raw instanceof List) {
                    for (Object item : (List<?>) raw) {
                        if (item instanceof Map) {
                            agentWithdrawItems.add(mapOf(item));
                        }
                    }
                }
                renderAgentWithdraws(list);
            });
        });
    }

    private void renderAgentWithdraws(LinearLayout list) {
        list.removeAllViews();
        int pending = 0, approved = 0, paid = 0, rejected = 0, cancelled = 0;
        for (Map<String, Object> item : agentWithdrawItems) {
            String status = string(item.get("status")).toLowerCase(Locale.US);
            if ("pending".equals(status)) pending++;
            else if ("approved".equals(status)) approved++;
            else if ("paid".equals(status)) paid++;
            else if ("rejected".equals(status)) rejected++;
            else if ("cancelled".equals(status)) cancelled++;
        }
        TextView summary = list.getRootView().findViewById(R.id.withdrawStatusSummary);
        if (summary != null) {
            summary.setText("الإجمالي: " + agentWithdrawItems.size()
                    + "  ·  معلقة: " + pending + "  ·  بانتظار الدفع: " + approved
                    + "  ·  مكتملة: " + paid + "  ·  مرفوضة: " + rejected
                    + "  ·  ملغاة: " + cancelled);
        }
        int shown = 0;
        for (Map<String, Object> item : agentWithdrawItems) {
            String status = string(item.get("status")).toLowerCase(Locale.US);
            if (!"all".equals(activeWithdrawFilter) && !activeWithdrawFilter.equals(status)) continue;
            addAgentWithdrawCard(list, item);
            shown++;
        }
        if (shown == 0) {
            TextView empty = new TextView(this);
            empty.setText(agentWithdrawItems.isEmpty()
                    ? "لا توجد عمليات سحب عبر وكيل حتى الآن"
                    : "لا توجد عمليات ضمن هذا التصنيف");
            empty.setTextColor(0xFF58677D);
            empty.setTextSize(13);
            empty.setGravity(android.view.Gravity.CENTER);
            empty.setPadding(dp(8), dp(18), dp(8), dp(18));
            list.addView(empty);
        }
    }

    private void addAgentWithdrawCard(LinearLayout list, Map<String, Object> w) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(13), dp(11), dp(13), dp(11));
        String withdrawId = string(w.get("id"));
        String requestedId = requestedWithdrawId();
        boolean isNotifiedRequest = requestedId != null && requestedId.equals(withdrawId);
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(isNotifiedRequest ? 0xFFFFF7E7 : 0xFFF8FAFC);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(isNotifiedRequest ? 2 : 1),
                isNotifiedRequest ? 0xFFD4A84D : 0xFFE2E8F0);
        card.setBackground(bg);
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(-1, -2);
        cp.setMargins(0, 0, 0, dp(8));
        list.addView(card, cp);
        if (isNotifiedRequest) {
            card.setFocusable(true);
            card.setFocusableInTouchMode(true);
            card.requestFocus();
        }

        Map<String, Object> user = mapOf(w.get("user"));
        String name = firstOf(user, "displayName", "username", "id");
        String publicId = firstOf(user, "publicId", "id");
        String status = string(w.get("status"));
        long diamonds = parseLong(String.valueOf(w.get("diamonds")));
        double amount = parseDouble(String.valueOf(w.get("amountFiat")));

        LinearLayout top = new LinearLayout(this);
        top.setGravity(android.view.Gravity.CENTER_VERTICAL);
        top.setOrientation(LinearLayout.HORIZONTAL);
        TextView title = new TextView(this);
        title.setText((isNotifiedRequest ? "طلب السحب الذي وصلك إشعاره\n" : "")
                + name + " · " + publicId);
        title.setTextColor(0xFF172033);
        title.setTextSize(14);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        top.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        TextView chip = new TextView(this);
        chip.setText(statusLabel(status));
        chip.setBackgroundResource(R.drawable.bg_withdraw_status_chip);
        chip.setTextColor(0xFF172033);
        chip.setTextSize(11);
        chip.setTypeface(null, android.graphics.Typeface.BOLD);
        chip.setPadding(dp(9), dp(5), dp(9), dp(5));
        top.addView(chip, new LinearLayout.LayoutParams(-2, -2));
        card.addView(top);

        TextView meta = new TextView(this);
        meta.setText("الألماسات: " + String.format(Locale.US, "%,d", diamonds)
                + " · المبلغ: " + MONEY.format(amount) + " USD");
        meta.setTextColor(0xFF58677D);
        meta.setTextSize(12);
        meta.setPadding(0, dp(7), 0, 0);
        card.addView(meta);

        TextView idLine = new TextView(this);
        idLine.setText("رقم العملية: " + firstOf(w, "receiptNumber", "id"));
        idLine.setTextColor(0xFF7A8798);
        idLine.setTextSize(11);
        idLine.setPadding(0, dp(3), 0, 0);
        card.addView(idLine);

        LinearLayout actions = new LinearLayout(this);
        actions.setGravity(android.view.Gravity.CENTER);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setPadding(0, dp(8), 0, 0);

        MaterialButton details = new MaterialButton(this);
        details.setText("تفاصيل");
        details.setAllCaps(false);
        details.setOnClickListener(v -> openAgentWithdrawDetails(string(w.get("id"))));
        actions.addView(details, compactActionParams(false));
details.setTextSize(11);
details.setMinHeight(0);
details.setInsetTop(0);
details.setInsetBottom(0);

        if ("pending".equalsIgnoreCase(status)) {
            MaterialButton reject = new MaterialButton(this);
            reject.setText("رفض");
            reject.setAllCaps(false);
            reject.setOnClickListener(v -> processAgentWithdraw(string(w.get("id")), false, false, list));
            LinearLayout.LayoutParams rp = compactActionParams(true);
            rp.setMargins(dp(6), 0, 0, 0);
            actions.addView(reject, rp);

            MaterialButton accept = new MaterialButton(this);
            accept.setText("موافقة");
            accept.setAllCaps(false);
            accept.setOnClickListener(v -> processAgentWithdraw(string(w.get("id")), true, false, list));
            LinearLayout.LayoutParams ap = compactActionParams(true);
            ap.setMargins(dp(6), 0, 0, 0);
            actions.addView(accept, ap);
        } else if ("approved".equalsIgnoreCase(status)) {
            MaterialButton reject = new MaterialButton(this);
            reject.setText("إلغاء");
            reject.setAllCaps(false);
            reject.setOnClickListener(v -> processAgentWithdraw(string(w.get("id")), false, false, list));
            LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(0, dp(44), 1);
            rp.setMargins(dp(6), 0, 0, 0);
            actions.addView(reject, rp);

            MaterialButton paid = new MaterialButton(this);
            paid.setText("تأكيد الدفع");
            paid.setAllCaps(false);
            paid.setOnClickListener(v -> processAgentWithdraw(string(w.get("id")), false, true, list));
            LinearLayout.LayoutParams pp = compactActionParams(true);
            pp.setMargins(dp(6), 0, 0, 0);
            actions.addView(paid, pp);
        } else if ("paid".equalsIgnoreCase(status) || "rejected".equalsIgnoreCase(status)) {
            MaterialButton pdf = new MaterialButton(this);
            pdf.setText("PDF");
            pdf.setAllCaps(false);
            pdf.setOnClickListener(v -> openAgentWithdrawDetails(string(w.get("id"))));
            LinearLayout.LayoutParams pp = new LinearLayout.LayoutParams(0, dp(44), 1);
            pp.setMargins(dp(6), 0, 0, 0);
            actions.addView(pdf, pp);
        }
        card.addView(actions);

        MaterialButton pdf = new MaterialButton(this, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle);
        pdf.setText("تحميل PDF");
        pdf.setTextSize(10);
        pdf.setAllCaps(false);
        pdf.setMinHeight(0);
        pdf.setInsetTop(0);
        pdf.setInsetBottom(0);
        pdf.setOnClickListener(v -> {
            Intent intent = new Intent(this, AgentWithdrawDetailsActivity.class);
            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_WITHDRAW_ID, withdrawId);
            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AGENT_VIEW, true);
            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AUTO_SHARE_PDF, true);
            startActivity(intent);
        });
        LinearLayout.LayoutParams pdfParams = new LinearLayout.LayoutParams(-2, dp(32));
        pdfParams.gravity = android.view.Gravity.END;
        pdfParams.topMargin = dp(4);
        card.addView(pdf, pdfParams);
    }

    private LinearLayout.LayoutParams compactActionParams(boolean withMargin) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(36), 1);
        if (withMargin) lp.setMargins(dp(5), 0, 0, 0);
        return lp;
    }

    private void openAgentWithdrawDetails(String id) {
        if (id == null || id.trim().isEmpty()) return;
        Intent intent = new Intent(this, AgentWithdrawDetailsActivity.class);
        intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_WITHDRAW_ID, id);
        intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AGENT_VIEW, true);
        startActivity(intent);
    }

    private void processAgentWithdraw(String id, boolean accept, boolean complete, LinearLayout list) {
        if (id == null || id.trim().isEmpty()) return;
        container.getIoExecutor().execute(() -> {
            Result<Map<String, Object>> result;
            if (accept) {
                result = ApiCall.execute(container.getWalletApi().agentAcceptWithdraw(id));
            } else if (complete) {
                result = ApiCall.execute(container.getWalletApi().agentCompleteWithdraw(id, new HashMap<>()));
            } else {
                result = ApiCall.execute(container.getWalletApi().agentRejectWithdraw(id, new HashMap<>()));
            }
            runOnUiThread(() -> {
                Toast.makeText(this, result != null && result.success
                        ? (accept ? "تمت الموافقة" : complete ? "تم تأكيد الدفع" : "تم رفض طلب السحب")
                        : (result != null && result.error != null ? result.error : "تعذر تنفيذ العملية"),
                        Toast.LENGTH_LONG).show();
                if (result != null && result.success) {
                    loadAgentWithdrawsPanel(list);
                }
            });
        });
    }

    private void hideAllPanels() {
        cardStatus.setVisibility(View.GONE);
        cardSell.setVisibility(View.GONE);
        cardSell.removeAllViews();
        cardStatus.removeAllViews();
    }

    private void showStatusCard(String title, String body, boolean ok) {
        cardStatus.setVisibility(View.VISIBLE);
        cardStatus.removeAllViews();
        TextView t = new TextView(this);
        t.setText(title);
        t.setTextSize(18);
        t.setTextColor(ok ? getColor(R.color.aurora_gold) : getColor(R.color.aurora_coral));
        t.setTypeface(null, android.graphics.Typeface.BOLD);
        TextView b = new TextView(this);
        b.setText(body != null ? body : "");
        b.setTextSize(14);
        b.setTextColor(0xFF1A1A1A);
        b.setPadding(0, dp(8), 0, 0);
        cardStatus.addView(t);
        cardStatus.addView(b);
    }

    private void showApplyForm(@Nullable Map<?, ?> previous) {
        cardSell.setVisibility(View.VISIBLE);
        cardSell.removeAllViews();

        if (previous == null || !"rejected".equalsIgnoreCase(String.valueOf(previous.get("status")))) {
            if (cardStatus.getChildCount() == 0) {
                showStatusCard(
                        getString(R.string.recharge_agent_apply_title),
                        getString(R.string.recharge_agent_apply_hint),
                        true);
            }
        }

        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(0, dp(12), 0, 0);

        TextInputEditText etContact = newField(getString(R.string.recharge_agent_contact_hint));
        TextInputEditText etRegion = newField(getString(R.string.recharge_agent_region_hint));
        TextInputEditText etReason = newField(getString(R.string.recharge_agent_reason_hint));
        etReason.setMinLines(3);
        etReason.setGravity(android.view.Gravity.TOP | android.view.Gravity.START);
        if (previous != null) {
            etContact.setText(string(previous.get("contact")));
            etRegion.setText(string(previous.get("region")));
            etReason.setText(string(previous.get("reason")));
        }
        form.addView(etContact, match());
        form.addView(gap(8));
        form.addView(etRegion, match());
        form.addView(gap(8));
        form.addView(etReason, match());
        form.addView(gap(16));

        MaterialButton submit = new MaterialButton(this);
        submit.setText(R.string.recharge_agent_submit);
        submit.setOnClickListener(v -> {
            String contact = value(etContact);
            String region = value(etRegion);
            String reason = value(etReason);
            if (contact.length() < 5) {
                Toast.makeText(this, R.string.recharge_agent_need_contact, Toast.LENGTH_SHORT).show();
                return;
            }
            submit.setEnabled(false);
            setLoading(true);
            container.getIoExecutor().execute(() -> {
                Map<String, Object> body = new HashMap<>();
                body.put("contact", contact);
                body.put("region", region);
                body.put("reason", reason);
                body.put("requestedCoins", 0);
                Result<Map<String, Object>> r =
                        ApiCall.execute(container.getWalletApi().applyRechargeAgent(body));
                runOnUiThread(() -> {
                    submit.setEnabled(true);
                    setLoading(false);
                    if (r.success) {
                        Toast.makeText(this, R.string.recharge_agent_apply_ok, Toast.LENGTH_LONG).show();
                        loadStatus();
                    } else {
                        Toast.makeText(this,
                                r.error != null ? r.error : getString(R.string.error_generic),
                                Toast.LENGTH_LONG).show();
                    }
                });
            });
        });
        form.addView(submit, match());
        cardSell.addView(form);
    }

    private TextInputEditText newField(String hint) {
        TextInputEditText et = new TextInputEditText(this);
        et.setHint(hint);
        et.setMinHeight(dp(48));
        et.setPadding(dp(12), dp(12), dp(12), dp(12));
        et.setBackgroundResource(R.drawable.bg_form_sheet_input);
        et.setTextColor(getColor(R.color.text_primary));
        et.setHintTextColor(getColor(R.color.text_hint));
        return et;
    }

    private View gap(int dpV) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(dpV)));
        return v;
    }

    private static LinearLayout.LayoutParams match() {
        return new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
    }

    private void showSellUi(Map<?, ?> agent) {
        cardSell.setVisibility(View.VISIBLE);
        cardSell.removeAllViews();
        View dash = getLayoutInflater().inflate(R.layout.include_recharge_agent_dashboard, cardSell, false);
        cardSell.addView(dash);

        TextView tvAgentFloat = dash.findViewById(R.id.tvAgentFloat);
        TextView tvAgentDaily = dash.findViewById(R.id.tvAgentDaily);
        TextView tabSell = dash.findViewById(R.id.tabSell);
        TextView tabWithdraws = dash.findViewById(R.id.tabWithdraws);
        TextView tabHistory = dash.findViewById(R.id.tabHistory);
        TextView tabLookup = dash.findViewById(R.id.tabLookup);
        View panelSell = dash.findViewById(R.id.panelSell);
        View panelLookup = dash.findViewById(R.id.panelLookup);
        View panelHistory = dash.findViewById(R.id.panelHistory);
        View panelWithdraws = dash.findViewById(R.id.panelWithdraws);

        if (tvAgentFloat != null) {
            tvAgentFloat.setText(formatLong(agent.get("floatCoins")) + " عملة");
        }
        if (tvAgentDaily != null) {
            tvAgentDaily.setText("مبيعات اليوم: " + formatLong(agent.get("dailySoldCoins"))
                    + " / " + formatLong(agent.get("dailyLimitCoins")));
        }

        View.OnClickListener onTab = v -> {
            int which = 0;
            if (v.getId() == R.id.tabWithdraws) which = 1;
            else if (v.getId() == R.id.tabHistory) which = 2;
            else if (v.getId() == R.id.tabLookup) which = 3;
            paintAgentTab(tabSell, which == 0);
            paintAgentTab(tabWithdraws, which == 1);
            paintAgentTab(tabHistory, which == 2);
            paintAgentTab(tabLookup, which == 3);
            if (panelSell != null) panelSell.setVisibility(which == 0 ? View.VISIBLE : View.GONE);
            if (panelWithdraws != null) panelWithdraws.setVisibility(which == 1 ? View.VISIBLE : View.GONE);
            if (panelHistory != null) panelHistory.setVisibility(which == 2 ? View.VISIBLE : View.GONE);
            if (panelLookup != null) panelLookup.setVisibility(which == 3 ? View.VISIBLE : View.GONE);
        };
        if (tabSell != null) tabSell.setOnClickListener(onTab);
        if (tabWithdraws != null) tabWithdraws.setOnClickListener(onTab);
        if (tabHistory != null) tabHistory.setOnClickListener(onTab);
        if (tabLookup != null) tabLookup.setOnClickListener(onTab);
        paintAgentTab(tabSell, true);

        setupAgentWithdrawFilters(dash);
        View refreshWithdraws = dash.findViewById(R.id.btnRefreshWithdraws);
        if (refreshWithdraws != null) refreshWithdraws.setOnClickListener(v -> loadAgentWithdrawsPanel(dash));
        loadAgentWithdrawsPanel(dash);

        // A push notification for a new withdrawal opens this workspace
        // directly on the withdrawal history instead of the generic sales tab.
        if (shouldOpenWithdraws()) {
            if (tabWithdraws != null) {
                tabWithdraws.performClick();
            }
        }

        TextInputEditText etRecipient = dash.findViewById(R.id.etRecipient);
        TextInputEditText etCoins = dash.findViewById(R.id.etCoins);
        TextInputEditText etRetail = dash.findViewById(R.id.etRetail);
        TextView tvVerified = dash.findViewById(R.id.tvVerified);
        TextView tvSellTotal = dash.findViewById(R.id.tvSellTotal);
        MaterialButton btnVerify = dash.findViewById(R.id.btnVerify);
        MaterialButton btnSell = dash.findViewById(R.id.btnSell);
        View cardRecipient = dash.findViewById(R.id.cardRecipient);
        if (etRetail != null) {
            etRetail.setText(String.valueOf(decimal(pricing.get("suggestedRetailPer100CoinsUsdt"))));
        }
        if (btnSell != null) btnSell.setEnabled(false);
        hideUserCard(cardRecipient);

        Runnable updateTotal = () -> {
            if (tvSellTotal == null) return;
            long coins = parseLong(value(etCoins));
            double retail = parseDouble(value(etRetail));
            tvSellTotal.setText("السعر النهائي للعميل: "
                    + MONEY.format((coins / 100.0) * retail) + " USDT");
        };
        if (etCoins != null) etCoins.addTextChangedListener(simpleWatcher(updateTotal));
        if (etRetail != null) etRetail.addTextChangedListener(simpleWatcher(updateTotal));
        updateTotal.run();

        if (btnVerify != null) {
            btnVerify.setOnClickListener(v -> {
                verifiedRecipient = null;
                if (btnSell != null) btnSell.setEnabled(false);
                hideUserCard(cardRecipient);
                btnVerify.setEnabled(false);
                container.getIoExecutor().execute(() -> {
                    Result<Map<String, Object>> result = ApiCall.execute(
                            container.getWalletApi().resolveRechargeRecipient(value(etRecipient)));
                    runOnUiThread(() -> {
                        btnVerify.setEnabled(true);
                        if (!result.success || result.data == null) {
                            hideUserCard(cardRecipient);
                            if (tvVerified != null) {
                                tvVerified.setText("لم يتم العثور على المستخدم");
                                tvVerified.setTextColor(getColor(R.color.aurora_coral));
                            }
                            return;
                        }
                        if (etRecipient != null) {
                            String pid = string(result.data.get("publicId"));
                            etRecipient.setText(pid != null && !pid.isEmpty()
                                    ? pid : string(result.data.get("username")));
                        }
                        verifiedRecipient = string(result.data.get("publicId"));
                        if (verifiedRecipient == null || verifiedRecipient.isEmpty()
                                || "—".equals(verifiedRecipient)) {
                            verifiedRecipient = string(result.data.get("id"));
                        }
                        bindUserCard(
                                cardRecipient,
                                string(result.data.get("displayName")),
                                string(result.data.get("publicId")),
                                string(result.data.get("username")),
                                string(result.data.get("avatarUrl")));
                        if (tvVerified != null) {
                            tvVerified.setText("تم التحقق — جاهز للشحن");
                            tvVerified.setTextColor(getColor(R.color.aurora_mint));
                        }
                        if (btnSell != null) btnSell.setEnabled(true);
                    });
                });
            });
        }
        if (etRecipient != null) {
            etRecipient.addTextChangedListener(simpleWatcher(() -> {
                verifiedRecipient = null;
                if (btnSell != null) btnSell.setEnabled(false);
                hideUserCard(cardRecipient);
                if (tvVerified != null) {
                    tvVerified.setText("اضغط تحقق من المستخدم");
                    tvVerified.setTextColor(0xFF595959);
                }
            }));
        }
        if (btnSell != null) {
            btnSell.setOnClickListener(v -> {
                int amount = (int) parseLong(value(etCoins));
                if (verifiedRecipient == null || amount <= 0) {
                    Toast.makeText(this, "تحقق من المستخدم وأدخل كمية صحيحة", Toast.LENGTH_SHORT)
                            .show();
                    return;
                }
                String summary = tvSellTotal != null ? String.valueOf(tvSellTotal.getText()) : "";
                String recipientName = "";
                if (cardRecipient != null) {
                    TextView n = cardRecipient.findViewById(R.id.tvUserDisplayName);
                    if (n != null && n.getText() != null) recipientName = n.getText().toString();
                }
                if (recipientName.isEmpty()) {
                    recipientName = verifiedRecipient;
                }
                AuraDialogHelper.confirm(this,
                        "تأكيد الشحن",
                        "سيتم تحويل " + amount + " عملة إلى " + recipientName + "\n" + summary,
                        "تأكيد",
                        () -> {
                            Map<String, Object> body = new HashMap<>();
                            body.put("recipientUsernameOrId", verifiedRecipient);
                            body.put("coins", amount);
                            body.put("idempotencyKey", UUID.randomUUID().toString());
                            btnSell.setEnabled(false);
                            container.getIoExecutor().execute(() -> {
                                Result<Map<String, Object>> result = ApiCall.execute(
                                        container.getWalletApi().sellAgentRecharge(body));
                                runOnUiThread(() -> {
                                    btnSell.setEnabled(true);
                                    Toast.makeText(this,
                                            result.success ? "تم شحن العملات بنجاح"
                                                    : (result.error != null ? result.error
                                                    : getString(R.string.error_generic)),
                                            Toast.LENGTH_LONG).show();
                                    if (result.success) loadStatus();
                                });
                            });
                        },
                        "إلغاء",
                        null);
            });
        }

        TextInputEditText etLookup = dash.findViewById(R.id.etLookup);
        MaterialButton btnLookup = dash.findViewById(R.id.btnLookup);
        TextView tvLookupResult = dash.findViewById(R.id.tvLookupResult);
        View cardLookupUser = dash.findViewById(R.id.cardLookupUser);
        View blockWalletStats = dash.findViewById(R.id.blockWalletStats);
        View blockGiftStats = dash.findViewById(R.id.blockGiftStats);
        TextView tvLookupCoins = dash.findViewById(R.id.tvLookupCoins);
        TextView tvLookupDiamonds = dash.findViewById(R.id.tvLookupDiamonds);
        TextView tvLookupGiftCount = dash.findViewById(R.id.tvLookupGiftCount);
        TextView tvLookupGiftDiamonds = dash.findViewById(R.id.tvLookupGiftDiamonds);
        TextView tvGiftsTitle = dash.findViewById(R.id.tvGiftsTitle);
        LinearLayout listRecentGifts = dash.findViewById(R.id.listRecentGifts);
        hideUserCard(cardLookupUser);
        setGone(blockWalletStats, blockGiftStats, tvGiftsTitle, listRecentGifts, tvLookupResult);

        if (btnLookup != null) {
            btnLookup.setOnClickListener(v -> {
                String q = value(etLookup);
                if (q.isEmpty()) {
                    Toast.makeText(this, "أدخل آي دي المستخدم", Toast.LENGTH_SHORT).show();
                    return;
                }
                btnLookup.setEnabled(false);
                hideUserCard(cardLookupUser);
                setGone(blockWalletStats, blockGiftStats, tvGiftsTitle, listRecentGifts);
                if (tvLookupResult != null) {
                    tvLookupResult.setVisibility(View.VISIBLE);
                    tvLookupResult.setText("جاري التحميل…");
                    tvLookupResult.setTextColor(getColor(R.color.text_secondary));
                }
                container.getIoExecutor().execute(() -> {
                    Result<Map<String, Object>> result = ApiCall.execute(
                            container.getWalletApi().agentUserOverview(q));
                    runOnUiThread(() -> {
                        btnLookup.setEnabled(true);
                        if (!result.success || result.data == null) {
                            hideUserCard(cardLookupUser);
                            setGone(blockWalletStats, blockGiftStats, tvGiftsTitle, listRecentGifts);
                            if (tvLookupResult != null) {
                                tvLookupResult.setVisibility(View.VISIBLE);
                                tvLookupResult.setText(result.error != null
                                        ? result.error : "تعذر التحميل");
                                tvLookupResult.setTextColor(getColor(R.color.aurora_coral));
                            }
                            return;
                        }
                        if (tvLookupResult != null) tvLookupResult.setVisibility(View.GONE);

                        Map<?, ?> user = mapOf(result.data.get("user"));
                        Map<?, ?> wallet = mapOf(result.data.get("wallet"));
                        Map<?, ?> gifts = mapOf(result.data.get("gifts"));

                        bindUserCard(
                                cardLookupUser,
                                string(user.get("displayName")),
                                string(user.get("publicId")),
                                string(user.get("username")),
                                string(user.get("avatarUrl")));

                        if (blockWalletStats != null) blockWalletStats.setVisibility(View.VISIBLE);
                        if (blockGiftStats != null) blockGiftStats.setVisibility(View.VISIBLE);
                        if (tvLookupCoins != null) {
                            tvLookupCoins.setText(formatLong(wallet.get("coins")));
                        }
                        if (tvLookupDiamonds != null) {
                            tvLookupDiamonds.setText(formatLong(wallet.get("diamonds")));
                        }
                        if (tvLookupGiftCount != null) {
                            tvLookupGiftCount.setText(formatLong(gifts.get("receivedCount")));
                        }
                        if (tvLookupGiftDiamonds != null) {
                            tvLookupGiftDiamonds.setText(formatLong(gifts.get("receivedDiamondsTotal")));
                        }

                        if (listRecentGifts != null) {
                            listRecentGifts.removeAllViews();
                            Object recentObj = gifts.get("recent");
                            if (recentObj instanceof java.util.List
                                    && !((java.util.List<?>) recentObj).isEmpty()) {
                                if (tvGiftsTitle != null) tvGiftsTitle.setVisibility(View.VISIBLE);
                                listRecentGifts.setVisibility(View.VISIBLE);
                                java.util.List<?> recent = (java.util.List<?>) recentObj;
                                int n = Math.min(10, recent.size());
                                for (int i = 0; i < n; i++) {
                                    Map<?, ?> g = mapOf(recent.get(i));
                                    String line = "• " + string(g.get("giftName"))
                                            + " من " + string(g.get("senderName"))
                                            + "  (+" + formatLong(g.get("diamondsAwarded")) + " 💎)";
                                    listRecentGifts.addView(label(line, 12, getColor(R.color.text_primary)));
                                }
                            } else {
                                if (tvGiftsTitle != null) tvGiftsTitle.setVisibility(View.VISIBLE);
                                listRecentGifts.setVisibility(View.VISIBLE);
                                listRecentGifts.addView(label("لا هدايا حديثة", 12, 0xFF595959));
                            }
                        }

                        String pid = string(user.get("publicId"));
                        if (!pid.isEmpty() && !"—".equals(pid) && etRecipient != null) {
                            etRecipient.setText(pid);
                            verifiedRecipient = null;
                            if (btnSell != null) btnSell.setEnabled(false);
                            hideUserCard(cardRecipient);
                        }
                    });
                });
            });
        }

        LinearLayout listHistory = dash.findViewById(R.id.listHistory);
        TextView btnRefreshHistory = dash.findViewById(R.id.btnRefreshHistory);
        final Runnable[] loadHistoryHolder = new Runnable[1];
        loadHistoryHolder[0] = () -> {
            if (btnRefreshHistory != null) btnRefreshHistory.setEnabled(false);
            container.getIoExecutor().execute(() -> {
                Result<Map<String, Object>> result = ApiCall.execute(
                        container.getWalletApi().agentRecharges());
                runOnUiThread(() -> {
                    if (btnRefreshHistory != null) btnRefreshHistory.setEnabled(true);
                    if (listHistory == null) return;
                    listHistory.removeAllViews();
                    if (!result.success || result.data == null) {
                        listHistory.addView(label(result.error != null ? result.error : "تعذر التحميل",
                                13, getColor(R.color.aurora_coral)));
                        return;
                    }
                    Object itemsObj = result.data.get("items");
                    if (!(itemsObj instanceof java.util.List) || ((java.util.List<?>) itemsObj).isEmpty()) {
                        listHistory.addView(label("لا توجد عمليات شحن بعد", 13, 0xFF595959));
                        return;
                    }
                    for (Object row : (java.util.List<?>) itemsObj) {
                        if (!(row instanceof Map)) continue;
                        Map<?, ?> item = (Map<?, ?>) row;
                        Map<?, ?> recipientMap = item.get("recipient") instanceof Map
                                ? (Map<?, ?>) item.get("recipient") : null;
                        String name = recipientMap != null
                                ? string(recipientMap.get("displayName")) : "مستخدم";
                        String line = formatLong(item.get("coins")) + " عملة → " + name
                                + " · " + string(item.get("createdAt"));
                        listHistory.addView(label(line, 12, 0xFF1A1A1A));
                    }
                });
            });
        };
        if (btnRefreshHistory != null) {
            btnRefreshHistory.setOnClickListener(v -> loadHistoryHolder[0].run());
        }
        loadHistoryHolder[0].run();

        LinearLayout listWithdraws = dash.findViewById(R.id.listWithdraws);
        TextView btnRefreshWithdraws = dash.findViewById(R.id.btnRefreshWithdraws);
        final Runnable[] loadWithdrawsHolder = new Runnable[1];
        loadWithdrawsHolder[0] = () -> {
            if (btnRefreshWithdraws != null) btnRefreshWithdraws.setEnabled(false);
            container.getIoExecutor().execute(() -> {
                Result<Map<String, Object>> result = ApiCall.execute(
                        container.getWalletApi().agentWithdraws());
                runOnUiThread(() -> {
                    if (btnRefreshWithdraws != null) btnRefreshWithdraws.setEnabled(true);
                    if (listWithdraws == null) return;
                    listWithdraws.removeAllViews();
                    if (!result.success || result.data == null) {
                        listWithdraws.addView(label(result.error != null ? result.error : "تعذر التحميل",
                                13, getColor(R.color.aurora_coral)));
                        return;
                    }
                    Object itemsObj = result.data.get("items");
                    if (!(itemsObj instanceof java.util.List) || ((java.util.List<?>) itemsObj).isEmpty()) {
                        listWithdraws.addView(label("لا توجد طلبات سحب حالياً", 13, 0xFF595959));
                        return;
                    }
                    for (Object rowObj : (java.util.List<?>) itemsObj) {
                        Map<?, ?> row = mapOf(rowObj);
                        Map<?, ?> u = mapOf(row.get("user"));
                        String status = string(row.get("status"));
                        String wid = string(row.get("id"));
                        String line = string(u.get("displayName"))
                                + " · ID " + string(u.get("publicId"))
                                + "\n" + formatLong(row.get("diamonds")) + " ألماس · "
                                + String.format(Locale.US, "$%.2f", decimal(row.get("amountFiat")))
                                + " · صافي " + String.format(Locale.US, "$%.2f", decimal(row.get("netPayoutFiat")))
                                + "\nالعمولة " + String.format(Locale.US, "$%.2f", decimal(row.get("commissionFiat")))
                                + " · " + status;
                        TextView rowLabel = label(line, 13, 0xFF1A1A1A);
                        String requestedId = requestedWithdrawId();
                        if (shouldOpenWithdraws() && requestedId != null && requestedId.equals(wid)) {
                            rowLabel.setText("طلب السحب الذي وصلك إشعاره\n" + line);
                            rowLabel.setBackgroundResource(R.drawable.bg_wallet_channel_on);
                            rowLabel.setPadding(dp(10), dp(10), dp(10), dp(10));
                            rowLabel.setFocusable(true);
                            rowLabel.setFocusableInTouchMode(true);
                            rowLabel.requestFocus();
                        }
                        listWithdraws.addView(rowLabel);
                        Button details = outlinedButton("تفاصيل العملية / الإيصال");
                        details.setOnClickListener(v2 -> {
                            Intent intent = new Intent(this, AgentWithdrawDetailsActivity.class);
                            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_WITHDRAW_ID, wid);
                            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AGENT_VIEW, true);
                            startActivity(intent);
                        });
                        listWithdraws.addView(details);

                        // Every row has a one-tap PDF download/share action. Paid
                        // files are receipts; other statuses are clearly records.
                        Button sharePdf = outlinedButton("تحميل PDF وإرساله");
                        sharePdf.setOnClickListener(v2 -> {
                            Intent intent = new Intent(this, AgentWithdrawDetailsActivity.class);
                            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_WITHDRAW_ID, wid);
                            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AGENT_VIEW, true);
                            intent.putExtra(AgentWithdrawDetailsActivity.EXTRA_AUTO_SHARE_PDF, true);
                            startActivity(intent);
                        });
                        listWithdraws.addView(sharePdf);

                        if ("pending".equalsIgnoreCase(status) || "approved".equalsIgnoreCase(status)) {
                            LinearLayout actions = new LinearLayout(this);
                            actions.setOrientation(LinearLayout.HORIZONTAL);
                            actions.setGravity(android.view.Gravity.CENTER_VERTICAL);
                            LinearLayout.LayoutParams actionButtonParams =
                                    new LinearLayout.LayoutParams(0, dp(48), 1f);
                            actionButtonParams.setMargins(0, 0, dp(6), 0);
                            LinearLayout.LayoutParams secondActionParams =
                                    new LinearLayout.LayoutParams(0, dp(48), 1f);
                            secondActionParams.setMargins(dp(6), 0, 0, 0);
                            if ("pending".equalsIgnoreCase(status)) {
                                Button accept = goldButton("قبول الطلب");
                                Button reject = outlinedButton("رفض الطلب");
                                accept.setOnClickListener(v2 -> {
                                    accept.setEnabled(false);
                                    agentAcceptWithdrawAction(wid, accept, loadWithdrawsHolder[0]);
                                });
                                reject.setOnClickListener(v2 ->
                                        agentReviewWithdraw(wid, false, loadWithdrawsHolder[0]));
                                actions.addView(accept, actionButtonParams);
                                actions.addView(reject, secondActionParams);
                            } else {
                                Button paid = goldButton("تأكيد الدفع");
                                Button reject = outlinedButton("رفض الطلب");
                                paid.setOnClickListener(v2 ->
                                        agentReviewWithdraw(wid, true, loadWithdrawsHolder[0]));
                                reject.setOnClickListener(v2 ->
                                        agentReviewWithdraw(wid, false, loadWithdrawsHolder[0]));
                                actions.addView(paid, actionButtonParams);
                                actions.addView(reject, secondActionParams);
                            }
                            listWithdraws.addView(actions);
                        }
                        View spacer = new View(this);
                        spacer.setLayoutParams(new LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT, dp(10)));
                        listWithdraws.addView(spacer);
                    }
                });
            });
        };
        if (btnRefreshWithdraws != null) {
            btnRefreshWithdraws.setOnClickListener(v -> loadWithdrawsHolder[0].run());
        }
        loadWithdrawsHolder[0].run();

        // The notified request is highlighted in the loaded history above.
    }

    private void paintAgentTab(@Nullable TextView tab, boolean on) {
        if (tab == null) return;
        tab.setBackgroundResource(on
                ? R.drawable.bg_wallet_channel_on
                : R.drawable.bg_form_sheet_input);
        tab.setTextColor(on ? 0xFF1A1200 : getColor(R.color.text_primary));
    }

    private void setScreenTitle(@Nullable String title) {
        TextView tv = findViewById(R.id.tvScreenTitle);
        if (tv != null && title != null) tv.setText(title);
    }

    private void bindUserCard(
            @Nullable View card,
            @Nullable String displayName,
            @Nullable String publicId,
            @Nullable String username,
            @Nullable String avatarUrl) {
        if (card == null) return;
        card.setVisibility(View.VISIBLE);
        TextView tvName = card.findViewById(R.id.tvUserDisplayName);
        TextView tvId = card.findViewById(R.id.tvUserPublicId);
        TextView tvUser = card.findViewById(R.id.tvUserUsername);
        ImageView img = card.findViewById(R.id.imgUserAvatar);
        String name = displayName != null ? displayName.trim() : "";
        if (name.isEmpty() && username != null) name = username.trim();
        if (name.isEmpty() || "—".equals(name)) name = "مستخدم";
        if (tvName != null) tvName.setText(name);
        if (tvId != null) {
            String pid = publicId != null ? publicId.trim() : "";
            if ("—".equals(pid)) pid = "";
            tvId.setText(pid.isEmpty() ? "ID: —" : ("ID: " + pid));
        }
        if (tvUser != null) {
            String un = username != null ? username.trim() : "";
            if (!un.isEmpty() && !"—".equals(un) && !un.equalsIgnoreCase(name)) {
                tvUser.setVisibility(View.VISIBLE);
                tvUser.setText("@" + un);
            } else {
                tvUser.setVisibility(View.GONE);
            }
        }
        if (img != null) {
            AvatarCosmetics.bindAvatar(img, avatarUrl);
        }
    }

    private void hideUserCard(@Nullable View card) {
        if (card != null) card.setVisibility(View.GONE);
    }

    private void setGone(View... views) {
        if (views == null) return;
        for (View v : views) {
            if (v != null) v.setVisibility(View.GONE);
        }
    }

    private static String value(@Nullable TextInputEditText et) {
        if (et == null || et.getText() == null) return "";
        return et.getText().toString().trim();
    }

    private void agentAcceptWithdrawAction(String id, Button actionButton, Runnable onDone) {
        container.getIoExecutor().execute(() -> {
            Result<Map<String, Object>> r = ApiCall.execute(
                    container.getWalletApi().agentAcceptWithdraw(id));
            runOnUiThread(() -> {
                boolean ok = r != null && r.success;
                if (actionButton != null) actionButton.setEnabled(!ok);
                String message = ok
                        ? "تم قبول الطلب، وبعد تسليم المبلغ اضغط تأكيد الدفع"
                        : (r != null && r.error != null ? r.error : getString(R.string.error_generic));
                Toast.makeText(this, message, Toast.LENGTH_LONG).show();
                if (ok && onDone != null) onDone.run();
            });
        });
    }

    private void agentReviewWithdraw(String id, boolean complete, Runnable onDone) {
        container.getIoExecutor().execute(() -> {
            Result<Map<String, Object>> r = ApiCall.execute(complete
                    ? container.getWalletApi().agentCompleteWithdraw(id, new HashMap<>())
                    : container.getWalletApi().agentRejectWithdraw(id, new HashMap<>()));
            runOnUiThread(() -> {
                boolean ok = r != null && r.success;
                Toast.makeText(this,
                        ok ? (complete ? "تم تأكيد الدفع" : "تم الرفض وإرجاع الألماس")
                                : (r != null && r.error != null ? r.error : getString(R.string.error_generic)),
                        Toast.LENGTH_LONG).show();
                if (ok && onDone != null) onDone.run();
            });
        });
    }

    @SuppressWarnings("unchecked")
    private static String firstOf(Map<?, ?> map, String... keys) {
        if (map == null || keys == null) return "";
        for (String key : keys) {
            Object value = map.get(key);
            if (value != null) {
                String s = String.valueOf(value).trim();
                if (!s.isEmpty() && !"—".equals(s)) return s;
            }
        }
        return "";
    }

    private static String statusLabel(String status) {
        if (status == null) return "غير معروف";
        switch (status.toLowerCase(Locale.US)) {
            case "pending": return "قيد الانتظار";
            case "approved": return "مقبول";
            case "paid": return "تم الدفع";
            case "rejected": return "مرفوض";
            case "cancelled": return "ملغى";
            case "processing": return "قيد المعالجة";
            default: return status;
        }
    }

    private static Map<String, Object> mapOf(Object o) {
        Map<String, Object> out = new HashMap<>();
        if (o instanceof Map) {
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) o).entrySet()) {
                out.put(String.valueOf(entry.getKey()), entry.getValue());
            }
        }
        return out;
    }

    private Button outlinedButton(String text) {
        MaterialButton b = new MaterialButton(this, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle);
        b.setText(text);
        b.setAllCaps(false);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        lp.setMarginEnd(dp(6));
        b.setLayoutParams(lp);
        return b;
    }

    private TextView label(String value, float size, int color) {
        TextView v = new TextView(this);
        v.setText(value);
        v.setTextSize(size);
        v.setTextColor(color);
        v.setPadding(0, dp(4), 0, dp(4));
        return v;
    }

    private Button goldButton(String title) {
        MaterialButton b = new MaterialButton(this);
        b.setText(title);
        b.setAllCaps(false);
        b.setBackgroundTintList(android.content.res.ColorStateList.valueOf(
                getColor(R.color.aurora_gold)));
        b.setTextColor(getColor(R.color.aurora_night));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(48));
        lp.topMargin = dp(10);
        b.setLayoutParams(lp);
        return b;
    }

    private void setLoading(boolean loading) {
        progress.setVisibility(loading ? View.VISIBLE : View.GONE);
    }

    private TextWatcher simpleWatcher(Runnable action) {
        return new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                action.run();
            }
            @Override public void afterTextChanged(Editable s) {}
        };
    }

    private static Map<?, ?> asMap(Object value) {
        return value instanceof Map ? (Map<?, ?>) value : null;
    }

    private static Map<String, Object> mutableMap(Map<?, ?> source) {
        Map<String, Object> out = new HashMap<>();
        if (source != null) {
            for (Map.Entry<?, ?> entry : source.entrySet()) {
                out.put(String.valueOf(entry.getKey()), entry.getValue());
            }
        }
        return out;
    }

    private static String string(Object value) {
        return value == null ? "—" : String.valueOf(value);
    }

    private static long number(Object value) {
        if (value instanceof Number) return ((Number) value).longValue();
        try { return Long.parseLong(String.valueOf(value)); } catch (Exception ignored) { return 0; }
    }

    private static long parseLong(String value) {
        try { return Long.parseLong(value); } catch (Exception ignored) { return 0; }
    }

    private static double decimal(Object value) {
        if (value instanceof Number) return ((Number) value).doubleValue();
        return parseDouble(String.valueOf(value));
    }

    private static double parseDouble(String value) {
        try { return Double.parseDouble(value); } catch (Exception ignored) { return 0; }
    }

    private static String formatLong(Object value) {
        return String.format(Locale.US, "%,d", number(value));
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
