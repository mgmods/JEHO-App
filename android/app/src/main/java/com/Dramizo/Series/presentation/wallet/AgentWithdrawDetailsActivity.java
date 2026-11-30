package com.Dramizo.Series.presentation.wallet;

import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.pdf.PdfDocument;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextDirectionHeuristics;
import android.text.TextPaint;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.Nullable;

import com.Dramizo.Series.data.remote.dto.ChatDtos;
import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.chat.ChatConversationActivity;
import com.Dramizo.Series.presentation.common.ContainerProvider;
import com.Dramizo.Series.presentation.common.ThemedActivity;
import com.Dramizo.Series.util.ApiCall;

import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

public class AgentWithdrawDetailsActivity extends ThemedActivity {
    public static final String EXTRA_WITHDRAW_ID = "withdraw_id";
    public static final String EXTRA_AGENT_VIEW = "agent_view";
    private String withdrawId;
    private Map<String, Object> details;
    private LinearLayout content;
    private Button chatButton;
    private Button pdfButton;
    private LinearLayout agentActions;
    private Button acceptButton;
    private Button rejectButton;
    private Button completeButton;

    @Override protected void onCreate(@Nullable Bundle state) {
        super.onCreate(state);
        withdrawId = getIntent() != null ? getIntent().getStringExtra(EXTRA_WITHDRAW_ID) : null;
        buildScreen();
        if (withdrawId == null || withdrawId.trim().isEmpty()) {
            showError("رقم العملية غير صالح");
            return;
        }
        loadDetails();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String nextId = intent != null ? intent.getStringExtra(EXTRA_WITHDRAW_ID) : null;
        if (nextId == null || nextId.trim().isEmpty()) return;
        if (!nextId.equals(withdrawId)) {
            withdrawId = nextId;
            details = null;
            content.removeAllViews();
            pdfButton.setVisibility(View.GONE);
            pdfButton.setEnabled(false);
            agentActions.setVisibility(View.GONE);
        }
        loadDetails();
    }

    private void buildScreen() {
        int pad = dp(18);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, pad, pad, pad);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.setBackgroundColor(0xFF10131C);

        TextView title = new TextView(this);
        title.setText("تفاصيل عملية السحب");
        title.setTextColor(0xFFFFD978);
        title.setTextSize(22);
        title.setGravity(Gravity.CENTER);
        root.addView(title, new LinearLayout.LayoutParams(-1, dp(52)));

        pdfButton = new Button(this);
        pdfButton.setText("تحميل ومشاركة إيصال PDF");
        pdfButton.setEnabled(false);
        pdfButton.setVisibility(View.GONE);
        pdfButton.setOnClickListener(v -> saveReceiptPdf());
        root.addView(pdfButton, new LinearLayout.LayoutParams(-1, dp(52)));

        ScrollView scroll = new ScrollView(this);
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(0, dp(12), 0, dp(12));
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));

        chatButton = new Button(this);
        chatButton.setText(getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false)
                ? "مراسلة المستخدم" : "مراسلة وكيل الشحن");
        chatButton.setEnabled(false);
        chatButton.setOnClickListener(v -> openAgentChat());
        root.addView(chatButton, new LinearLayout.LayoutParams(-1, dp(52)));

        agentActions = new LinearLayout(this);
        agentActions.setOrientation(LinearLayout.HORIZONTAL);
        agentActions.setGravity(Gravity.CENTER);
        agentActions.setVisibility(View.GONE);
        acceptButton = new Button(this);
        acceptButton.setText("موافقة على طلب السحب");
        rejectButton = new Button(this);
        rejectButton.setText("رفض طلب السحب");
        completeButton = new Button(this);
        completeButton.setText("تأكيد الدفع");
        agentActions.addView(acceptButton, new LinearLayout.LayoutParams(0, dp(54), 1));
        agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(54), 1));
        root.addView(agentActions, new LinearLayout.LayoutParams(-1, dp(62)));

        setContentView(root);
    }

    private void loadDetails() {
        ContainerProvider.from(this).getIoExecutor().execute(() -> {
            Result<Map<String, Object>> result = ApiCall.execute(
                    ContainerProvider.from(this).getWalletApi().agentWithdrawDetails(withdrawId));
            runOnUiThread(() -> {
                if (isFinishing()) return;
                if (result == null || !result.success || result.data == null) {
                    showError(result != null && result.error != null ? result.error : "تعذر تحميل تفاصيل العملية");
                    return;
                }
                details = result.data;
                renderDetails();
            });
        });
    }

    private void renderDetails() {
        content.removeAllViews();
        String status = value("status", "pending");
        addSection("رقم العملية", value("receiptNumber", withdrawId));
        addSection("الحالة", statusLabel(status));
        addSection("اسم صاحب الطلب", first(map("user"), "displayName", "username"));
        addSection("مبلغ السحب", String.format(Locale.US, "$%.2f", number("amountFiat")));
        addSection("الألماسات المحجوزة / المخصومة", String.format(Locale.US, "%,d", (long) number("diamonds")));
        addSection("عمولة الوكيل", String.format(Locale.US, "$%.2f", number("commissionFiat")));
        addSection("صافي المبلغ للمستخدم", String.format(Locale.US, "$%.2f", number("netPayoutFiat")));
        addSection("تاريخ الطلب", value("createdAt", "—"));

        boolean agentView = getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false);
        Map<String, Object> user = map("user");
        Map<String, Object> agent = map("agent");
        String chatPeerId = agentView ? first(user, "id") : first(agent, "id");
        chatButton.setEnabled(!chatPeerId.isEmpty() && !"—".equals(chatPeerId));

        agentActions.removeAllViews();
        if (agentView && "pending".equalsIgnoreCase(status)) {
            agentActions.setVisibility(View.VISIBLE);
            agentActions.addView(acceptButton, new LinearLayout.LayoutParams(0, dp(54), 1));
            agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(54), 1));
            acceptButton.setEnabled(true);
            rejectButton.setEnabled(true);
            acceptButton.setOnClickListener(v -> reviewAgentRequest(true, false));
            rejectButton.setOnClickListener(v -> reviewAgentRequest(false, false));
        } else if (agentView && "approved".equalsIgnoreCase(status)) {
            agentActions.setVisibility(View.VISIBLE);
            completeButton.setEnabled(true);
            rejectButton.setEnabled(true);
            agentActions.addView(completeButton, new LinearLayout.LayoutParams(0, dp(54), 1));
            agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(54), 1));
            completeButton.setOnClickListener(v -> reviewAgentRequest(false, true));
            rejectButton.setOnClickListener(v -> reviewAgentRequest(false, false));
        } else {
            agentActions.setVisibility(View.GONE);
        }

        Map<String, Object> snapshot = map("receiptSnapshot");
        boolean paid = "paid".equalsIgnoreCase(status)
                || !value("paymentConfirmedAt", "").trim().isEmpty()
                || !snapshot.isEmpty();
        pdfButton.setVisibility(paid ? View.VISIBLE : View.GONE);
        pdfButton.setEnabled(paid);
        pdfButton.setText("تحميل ومشاركة إيصال PDF");
    }

    private void reviewAgentRequest(boolean accept, boolean complete) {
        Button primary = accept ? acceptButton : (complete ? completeButton : rejectButton);
        if (primary != null) primary.setEnabled(false);
        if (rejectButton != null) rejectButton.setEnabled(false);
        ContainerProvider.from(this).getIoExecutor().execute(() -> {
            Result<Map<String, Object>> result;
            if (accept) {
                result = ApiCall.execute(ContainerProvider.from(this).getWalletApi().agentAcceptWithdraw(withdrawId));
            } else if (complete) {
                result = ApiCall.execute(ContainerProvider.from(this).getWalletApi().agentCompleteWithdraw(withdrawId, new HashMap<>()));
            } else {
                result = ApiCall.execute(ContainerProvider.from(this).getWalletApi().agentRejectWithdraw(withdrawId, new HashMap<>()));
            }
            runOnUiThread(() -> {
                if (isFinishing()) return;
                boolean ok = result != null && result.success;
                Toast.makeText(this, ok
                        ? (accept ? "تمت الموافقة على الطلب، بانتظار تسليم المبلغ"
                        : complete ? "تم تأكيد الدفع وخصم الألماسات وإكمال العملية"
                        : "تم رفض الطلب وتحرير الألماسات")
                        : (result != null && result.error != null ? result.error : "تعذرت معالجة الطلب"),
                        Toast.LENGTH_LONG).show();
                if (ok) {
                    if (complete && details != null) {
                        details.put("status", "paid");
                        details.put("paymentConfirmedAt", new java.util.Date().toString());
                        pdfButton.setVisibility(View.VISIBLE);
                        pdfButton.setEnabled(true);
                    }
                    loadDetails();
                } else {
                    if (acceptButton != null) acceptButton.setEnabled(true);
                    if (rejectButton != null) rejectButton.setEnabled(true);
                    if (completeButton != null) completeButton.setEnabled(true);
                }
            });
        });
    }

    private String timelineSummary() {
        Object raw = details != null ? details.get("timeline") : null;
        if (!(raw instanceof java.util.List)) return "تم إنشاء الطلب";
        StringBuilder text = new StringBuilder();
        for (Object item : (java.util.List<?>) raw) {
            if (!(item instanceof Map)) continue;
            @SuppressWarnings("unchecked") Map<String, Object> step = (Map<String, Object>) item;
            String key = String.valueOf(step.get("key"));
            String at = step.get("at") != null ? String.valueOf(step.get("at")) : "بانتظار";
            String label = "created".equals(key) ? "إنشاء الطلب"
                    : "admin_logged".equals(key) ? "إرسال سجل متابعة للإدارة"
                    : "agent_accepted".equals(key) ? "قبول الوكيل"
                    : "payment_confirmed".equals(key) ? "تأكيد الدفع" : key;
            if (text.length() > 0) text.append("\n");
            text.append("• ").append(label).append(" — ").append(at);
        }
        return text.length() == 0 ? "تم إنشاء الطلب" : text.toString();
    }

    private void addSection(String label, String value) {
        TextView row = new TextView(this);
        row.setText(label + "\n" + (value == null || value.isEmpty() ? "—" : value));
        row.setTextColor(0xFFF4F4F7);
        row.setTextSize(15);
        row.setPadding(dp(15), dp(12), dp(15), dp(12));
        row.setBackgroundColor(0xFF202633);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = dp(8);
        content.addView(row, lp);
    }

    private void showError(String message) {
        addSection("تنبيه", message);
        if (pdfButton != null) {
            boolean paid = details != null && ("paid".equalsIgnoreCase(value("status", ""))
                    || !value("paymentConfirmedAt", "").trim().isEmpty()
                    || !map("receiptSnapshot").isEmpty());
            pdfButton.setVisibility(paid ? View.VISIBLE : View.GONE);
            pdfButton.setEnabled(paid);
        }
    }

    private void openAgentChat() {
        boolean agentView = getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false);
        Map<String, Object> agent = map("agent");
        Map<String, Object> user = map("user");
        Map<String, Object> peer = agentView ? user : agent;
        String peerId = first(peer, "id");
        if (peerId.isEmpty() || "—".equals(peerId)) {
            Toast.makeText(this, "بيانات وكيل الشحن غير متاحة", Toast.LENGTH_LONG).show();
            return;
        }
        chatButton.setEnabled(false);
        ContainerProvider.from(this).getIoExecutor().execute(() -> {
            Map<String, String> body = new HashMap<>();
            body.put("peerId", peerId);
            Result<ChatDtos.ConversationDto> result = ApiCall.execute(
                    ContainerProvider.from(this).getChatApi().create(body));
            runOnUiThread(() -> {
                chatButton.setEnabled(true);
                if (result == null || !result.success || result.data == null
                        || result.data.id == null || result.data.id.isEmpty()) {
                    Toast.makeText(this, result != null && result.error != null
                            ? result.error : "تعذر فتح المحادثة", Toast.LENGTH_LONG).show();
                    return;
                }
                Intent intent = new Intent(this, ChatConversationActivity.class);
                intent.putExtra(ChatConversationActivity.EXTRA_CONVERSATION_ID, result.data.id);
                intent.putExtra(ChatConversationActivity.EXTRA_PEER_ID, peerId);
                intent.putExtra(ChatConversationActivity.EXTRA_TITLE, first(peer, "displayName", "username"));
                intent.putExtra(ChatConversationActivity.EXTRA_AVATAR, first(peer, "avatarUrl"));
                startActivity(intent);
            });
        });
    }

    private void saveReceiptPdf() {
        if (details == null || !("paid".equalsIgnoreCase(value("status", ""))
                || !value("paymentConfirmedAt", "").trim().isEmpty()
                || !map("receiptSnapshot").isEmpty())) {
            Toast.makeText(this, "يصدر الإيصال النهائي بعد تأكيد الدفع فقط", Toast.LENGTH_LONG).show();
            return;
        }
        PdfDocument pdf = new PdfDocument();
        Uri uri = null;
        try {
            PdfDocument.Page page = pdf.startPage(new PdfDocument.PageInfo.Builder(595, 842, 1).create());
            Canvas canvas = page.getCanvas();
            Paint heading = new Paint(Paint.ANTI_ALIAS_FLAG);
            heading.setColor(0xFF8A6818);
            heading.setTextSize(25);
            heading.setTextAlign(Paint.Align.CENTER);
            canvas.drawText("JEHO CHAT", 297, 58, heading);

            Map<String, Object> snap = map("receiptSnapshot");
            String receiptNo = snapshotFirst(snap, "receiptNumber", value("receiptNumber", withdrawId));
            String receipt = "إيصال سحب عبر وكيل الشحن\n"
                    + "رقم الإيصال: " + receiptNo + "\n"
                    + "الحالة: مدفوع ومكتمل\n"
                    + "المستخدم: " + snapshotFirst(snap, "userName", first(map("user"), "displayName", "username")) + "\n"
                    + "معرّف المستخدم: " + snapshotFirst(snap, "userPublicId", first(map("user"), "publicId", "id")) + "\n"
                    + "الوكيل: " + snapshotFirst(snap, "agentName", first(map("agent"), "displayName", "username")) + "\n"
                    + "مبلغ السحب: " + String.format(Locale.US, "$%.2f", snapshotNumber(snap, "amountFiat", number("amountFiat"))) + "\n"
                    + "الألماسات: " + String.format(Locale.US, "%,d", (long) snapshotNumber(snap, "diamonds", number("diamonds"))) + "\n"
                    + "العمولة: " + String.format(Locale.US, "$%.2f", snapshotNumber(snap, "commissionFiat", number("commissionFiat"))) + "\n"
                    + "صافي المدفوع للمستخدم: " + String.format(Locale.US, "$%.2f", snapshotNumber(snap, "netPayoutFiat", number("netPayoutFiat"))) + "\n"
                    + "تاريخ الدفع: " + snapshotFirst(snap, "paymentConfirmedAt", value("paymentConfirmedAt", "—")) + "\n"
                    + "مرجع العملية: " + withdrawId + "\n"
                    + "تم إصدار هذا الإيصال من JEHO CHAT.";
            TextPaint textPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
            textPaint.setColor(0xFF202020);
            textPaint.setTextSize(17);
            StaticLayout layout = StaticLayout.Builder.obtain(receipt, 0, receipt.length(), textPaint, 535)
                    .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                    .setTextDirection(TextDirectionHeuristics.RTL)
                    .setIncludePad(true)
                    .build();
            canvas.save();
            canvas.translate(30, 105);
            layout.draw(canvas);
            canvas.restore();
            pdf.finishPage(page);

            String filename = "JEHO-" + receiptNo.replaceAll("[^A-Za-z0-9_-]", "_") + ".pdf";
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                values.put(MediaStore.Downloads.MIME_TYPE, "application/pdf");
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/JEHO Receipts");
                uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IllegalStateException("تعذر إنشاء ملف الإيصال");
                OutputStream out = getContentResolver().openOutputStream(uri);
                if (out == null) throw new IllegalStateException("تعذر فتح ملف الإيصال");
                pdf.writeTo(out);
                out.close();
            } else {
                java.io.File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) throw new IllegalStateException("مساحة التخزين غير متاحة");
                java.io.File file = new java.io.File(dir, filename);
                OutputStream out = new java.io.FileOutputStream(file);
                pdf.writeTo(out);
                out.close();
                uri = androidx.core.content.FileProvider.getUriForFile(
                        this, getPackageName() + ".fileprovider", file);
            }

            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType("application/pdf");
            share.putExtra(Intent.EXTRA_STREAM, uri);
            share.putExtra(Intent.EXTRA_SUBJECT, "إيصال عملية السحب - JEHO CHAT");
            share.putExtra(Intent.EXTRA_TEXT, "إيصال عملية السحب رقم " + receiptNo);
            share.setClipData(android.content.ClipData.newUri(getContentResolver(), "إيصال السحب", uri));
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(share, "إرسال إيصال السحب"));
            Toast.makeText(this, "تم حفظ الإيصال — اختر المحادثة أو التطبيق لإرساله", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, e.getMessage() != null ? e.getMessage() : "تعذر إنشاء أو مشاركة الإيصال", Toast.LENGTH_LONG).show();
        } finally {
            pdf.close();
        }
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> map(String key) {
        Object v = details != null ? details.get(key) : null;
        return v instanceof Map ? (Map<String, Object>) v : new HashMap<>();
    }
    private String value(String key, String fallback) {
        Object v = details != null ? details.get(key) : null;
        return v == null || String.valueOf(v).trim().isEmpty() ? fallback : String.valueOf(v);
    }
    private double number(String key) {
        try { return Double.parseDouble(value(key, "0")); } catch (Exception ignored) { return 0; }
    }
    private static String first(Map<String, Object> data, String... keys) {
        for (String key : keys) {
            Object v = data != null ? data.get(key) : null;
            if (v != null && !String.valueOf(v).trim().isEmpty()) return String.valueOf(v);
        }
        return "—";
    }
    private static String snapshotFirst(Map<String, Object> snap, String key, String fallback) {
        String value = first(snap, key);
        return "—".equals(value) ? fallback : value;
    }
    private static double snapshotNumber(Map<String, Object> snap, String key, double fallback) {
        try {
            Object value = snap != null ? snap.get(key) : null;
            return value == null ? fallback : Double.parseDouble(String.valueOf(value));
        } catch (Exception ignored) { return fallback; }
    }
    private static String statusLabel(String status) {
        if ("paid".equalsIgnoreCase(status)) return "مكتملة - تم الدفع";
        if ("approved".equalsIgnoreCase(status)) return "وافق الوكيل - بانتظار الدفع";
        if ("rejected".equalsIgnoreCase(status)) return "مرفوضة من الوكيل";
        if ("cancelled".equalsIgnoreCase(status)) return "ملغاة";
        return "بانتظار رد وكيل الشحن";
    }
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
}
