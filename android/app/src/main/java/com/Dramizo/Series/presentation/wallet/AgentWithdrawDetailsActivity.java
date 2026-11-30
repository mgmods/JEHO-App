package com.Dramizo.Series.presentation.wallet;

import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Canvas;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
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
import android.app.AlertDialog;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ImageView;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.Nullable;
import androidx.core.content.FileProvider;

import com.Dramizo.Series.R;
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

    private void buildScreen() {
        int pad = dp(16);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, 0, pad, pad);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.setBackgroundColor(0xFFF3F5FA);

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(4), dp(12), dp(4), dp(12));
        header.setBackgroundColor(0xFFF3F5FA);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.jeho_logo);
        logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        header.addView(logo, new LinearLayout.LayoutParams(dp(46), dp(46)));
        LinearLayout headerText = new LinearLayout(this);
        headerText.setOrientation(LinearLayout.VERTICAL);
        headerText.setPadding(dp(10), 0, 0, 0);
        TextView brand = styledText("JEHO CHAT", 17, 0xFF18243A, true);
        TextView subtitle = styledText("مركز عمليات وكيل الشحن", 12, 0xFF778196, false);
        headerText.addView(brand);
        headerText.addView(subtitle);
        header.addView(headerText, new LinearLayout.LayoutParams(0, -2, 1));
        root.addView(header, new LinearLayout.LayoutParams(-1, -2));

        ScrollView scroll = new ScrollView(this);
        scroll.setClipToPadding(false);
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(0, dp(4), 0, dp(14));
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));

        chatButton = new Button(this);
        chatButton.setText(getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false)
                ? "مراسلة المستخدم" : "مراسلة وكيل الشحن");
        chatButton.setAllCaps(false);
        chatButton.setTextSize(15);
        chatButton.setTextColor(0xFFFFFFFF);
        chatButton.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFF243653));
        chatButton.setEnabled(false);
        chatButton.setOnClickListener(v -> openAgentChat());
        LinearLayout.LayoutParams chatLp = new LinearLayout.LayoutParams(-1, dp(52));
        chatLp.topMargin = dp(8);
        root.addView(chatButton, chatLp);

        pdfButton = new Button(this);
        pdfButton.setText("تحميل إيصال PDF ومشاركته");
        pdfButton.setAllCaps(false);
        pdfButton.setTextSize(14);
        pdfButton.setTextColor(0xFF17243B);
        pdfButton.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFFE7C56D));
        pdfButton.setEnabled(false);
        pdfButton.setVisibility(View.GONE);
        pdfButton.setOnClickListener(v -> saveReceiptPdf());
        LinearLayout.LayoutParams pdfLp = new LinearLayout.LayoutParams(-1, dp(50));
        pdfLp.topMargin = dp(7);
        root.addView(pdfButton, pdfLp);

        agentActions = new LinearLayout(this);
        agentActions.setOrientation(LinearLayout.HORIZONTAL);
        agentActions.setGravity(Gravity.CENTER);
        agentActions.setVisibility(View.GONE);
        acceptButton = new Button(this);
        acceptButton.setText("موافقة على الطلب");
        rejectButton = new Button(this);
        rejectButton.setText("رفض الطلب");
        completeButton = new Button(this);
        completeButton.setText("تأكيد الدفع");
        for (Button b : new Button[]{acceptButton, rejectButton, completeButton}) {
            b.setAllCaps(false);
            b.setTextSize(13);
        }
        acceptButton.setTextColor(0xFF10251D);
        acceptButton.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFF65C99A));
        completeButton.setTextColor(0xFF10251D);
        completeButton.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFF65C99A));
        rejectButton.setTextColor(0xFFFFFFFF);
        rejectButton.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xFFB94B58));
        agentActions.addView(acceptButton, new LinearLayout.LayoutParams(0, dp(52), 1));
        agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(52), 1));
        LinearLayout.LayoutParams actionsLp = new LinearLayout.LayoutParams(-1, dp(58));
        actionsLp.topMargin = dp(6);
        root.addView(agentActions, actionsLp);
        setContentView(root);
    }

    private TextView styledText(String text, float size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        return view;
    }

    private GradientDrawable rounded(int color, int stroke) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(16));
        if (stroke != 0) bg.setStroke(dp(1), stroke);
        return bg;
    }

    private void addHeroCard(String receiptNo, String status) {
        LinearLayout hero = new LinearLayout(this);
        hero.setOrientation(LinearLayout.VERTICAL);
        hero.setPadding(dp(18), dp(18), dp(18), dp(18));
        GradientDrawable bg = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[]{0xFF1C2C49, 0xFF30476B});
        bg.setCornerRadius(dp(20));
        hero.setBackground(bg);
        TextView overline = styledText("JEHO  /  WITHDRAWAL", 10, 0xFFCFD8E8, true);
        TextView title = styledText("طلب سحب", 25, 0xFFFFFFFF, true);
        title.setPadding(0, dp(5), 0, dp(8));
        TextView number = styledText("رقم العملية  ·  " + receiptNo, 13, 0xFFE9D59B, true);
        TextView state = styledText(statusLabel(status), 13, 0xFFFFFFFF, true);
        state.setPadding(0, dp(12), 0, 0);
        hero.addView(overline);
        hero.addView(title);
        hero.addView(number);
        hero.addView(state);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = dp(12);
        content.addView(hero, lp);
    }

    private void addMetricRow(String label1, String value1, String label2, String value2) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        addMetricCell(row, label1, value1);
        View gap = new View(this);
        row.addView(gap, new LinearLayout.LayoutParams(dp(8), 1));
        addMetricCell(row, label2, value2);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = dp(9);
        content.addView(row, lp);
    }

    private void addMetricCell(LinearLayout row, String label, String value) {
        LinearLayout cell = new LinearLayout(this);
        cell.setOrientation(LinearLayout.VERTICAL);
        cell.setPadding(dp(13), dp(13), dp(13), dp(13));
        cell.setBackground(rounded(0xFFFFFFFF, 0xFFE6EAF1));
        cell.addView(styledText(label, 11, 0xFF788398, false));
        TextView amount = styledText(value, 17, 0xFF1D2B43, true);
        amount.setPadding(0, dp(5), 0, 0);
        cell.addView(amount);
        row.addView(cell, new LinearLayout.LayoutParams(0, -2, 1));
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
        String receiptNo = value("receiptNumber", withdrawId);
        String status = normalizedStatus(value("status", "pending"));
        addHeroCard(receiptNo, status);

        addMetricRow("مبلغ السحب", String.format(Locale.US, "$%.2f", number("amountFiat")),
                "الألماسات", String.format(Locale.US, "%,.0f", number("diamonds")));
        addMetricRow("عمولة الوكيل", String.format(Locale.US, "$%.2f", number("commissionFiat")),
                "صافي المبلغ", String.format(Locale.US, "$%.2f", number("netPayoutFiat")));

        addSection("بيانات صاحب الطلب",
                "الاسم: " + first(map("user"), "displayName", "username") +
                "\nالمعرّف: " + first(map("user"), "publicId", "id"));
        addSection("بيانات وكيل الشحن",
                "الاسم: " + first(map("agent"), "displayName", "username") +
                "\nالمعرّف: " + first(map("agent"), "publicId", "id"));
        addSection("التواريخ",
                "إنشاء الطلب: " + value("createdAt", "—") +
                "\nموافقة الوكيل: " + value("agentAcceptedAt", "بانتظار الرد") +
                "\nتأكيد الدفع: " + value("paymentConfirmedAt", "لم يتم بعد") +
                "\nآخر تحديث: " + value("updatedAt", "—"));
        addSection("سجل مراحل العملية", timelineSummary());
        String note = value("adminNote", "—");
        if (!"—".equals(note)) addSection("ملاحظات العملية", note);

        boolean agentView = getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false);
        String chatPeerId = agentView ? first(map("user"), "id") : first(map("agent"), "id");
        chatButton.setEnabled(!chatPeerId.isEmpty() && !"—".equals(chatPeerId));
        agentActions.removeAllViews();
        if (agentView && "pending".equals(status)) {
            agentActions.setVisibility(View.VISIBLE);
            agentActions.addView(acceptButton, new LinearLayout.LayoutParams(0, dp(52), 1));
            agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(52), 1));
            acceptButton.setEnabled(true);
            rejectButton.setEnabled(true);
            acceptButton.setOnClickListener(v -> confirmAgentAction("موافقة على طلب السحب",
                    "سيتم قبول الطلب دون خصم الألماس الآن. هل تريد المتابعة؟", true, false));
            rejectButton.setOnClickListener(v -> confirmAgentAction("رفض طلب السحب",
                    "سيتم رفض الطلب وتحرير الألماس المحجوز. هل أنت متأكد؟", false, false));
        } else if (agentView && "approved".equals(status)) {
            agentActions.setVisibility(View.VISIBLE);
            agentActions.addView(completeButton, new LinearLayout.LayoutParams(0, dp(52), 1));
            agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(52), 1));
            completeButton.setEnabled(true);
            rejectButton.setEnabled(true);
            completeButton.setOnClickListener(v -> confirmAgentAction("تأكيد تسليم المبلغ",
                    "أكد فقط بعد تسليم المبلغ فعلياً للمستخدم. سيتم عندها خصم الألماس وإغلاق العملية.", false, true));
            rejectButton.setOnClickListener(v -> confirmAgentAction("رفض طلب السحب",
                    "سيتم رفض الطلب وتحرير الألماس المحجوز. هل أنت متأكد؟", false, false));
        } else {
            agentActions.setVisibility(View.GONE);
        }
        boolean paid = isPaidStatus(status);
        pdfButton.setVisibility(paid ? View.VISIBLE : View.GONE);
        pdfButton.setEnabled(paid);
    }

    private void confirmAgentAction(String title, String message, boolean accept, boolean complete) {
        new AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(message)
                .setNegativeButton("رجوع", (dialog, which) -> dialog.dismiss())
                .setPositiveButton("تأكيد", (dialog, which) -> reviewAgentRequest(accept, complete))
                .show();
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
                if (ok) loadDetails();
                else {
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
            if ("admin_logged".equals(key)) continue;
            String at = step.get("at") != null ? displayDate(String.valueOf(step.get("at"))) : "بانتظار";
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
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        card.setBackground(rounded(0xFFFFFFFF, 0xFFE6EAF1));
        TextView heading = styledText(label, 13, 0xFF7C879A, true);
        TextView body = styledText(value == null || value.isEmpty() ? "—" : value,
                14, 0xFF202C40, false);
        body.setPadding(0, dp(8), 0, 0);
        body.setLineSpacing(dp(4), 1f);
        card.addView(heading);
        card.addView(body);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = dp(9);
        content.addView(card, lp);
    }

    private void showError(String message) {
        addSection("تنبيه", message);
        if (pdfButton != null) pdfButton.setEnabled(false);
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
        if (details == null || !isPaidStatus(value("status", ""))) {
            Toast.makeText(this, "يصدر الإيصال النهائي بعد تأكيد الدفع فقط", Toast.LENGTH_LONG).show();
            return;
        }
        PdfDocument pdf = new PdfDocument();
        PdfDocument.Page page = pdf.startPage(new PdfDocument.PageInfo.Builder(595, 842, 1).create());
        Canvas canvas = page.getCanvas();
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setColor(0xFFF7F8FB);
        canvas.drawColor(0xFFF7F8FB);

        paint.setColor(0xFF1D2D49);
        canvas.drawRoundRect(0, 0, 595, 176, 0, 0, paint);
        Bitmap logo = BitmapFactory.decodeResource(getResources(), R.drawable.jeho_logo);
        if (logo != null) {
            android.graphics.Rect dst = new android.graphics.Rect(488, 28, 558, 98);
            canvas.drawBitmap(logo, null, dst, new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG));
            logo.recycle();
        }
        drawPdfText(canvas, "JEHO CHAT", 60, 38, 410, 28, 0xFFFFFFFF,
                Layout.Alignment.ALIGN_CENTER, false);
        drawPdfText(canvas, "OFFICIAL TRANSACTION RECEIPT", 60, 77, 410, 12, 0xFFE6D5A5,
                Layout.Alignment.ALIGN_CENTER, false);
        drawPdfText(canvas, "طلب سحب", 45, 112, 505, 27, 0xFFFFFFFF,
                Layout.Alignment.ALIGN_CENTER, true);

        Map<String, Object> snap = map("receiptSnapshot");
        String receiptNo = snapshotFirst(snap, "receiptNumber", value("receiptNumber", withdrawId));
        drawPdfText(canvas, "حالة العملية: مكتملة ومدفوعة", 35, 194, 525, 15, 0xFF237A55,
                Layout.Alignment.ALIGN_CENTER, true);
        drawPdfText(canvas, "رقم الإيصال  ·  " + receiptNo, 35, 222, 525, 15, 0xFF263650,
                Layout.Alignment.ALIGN_CENTER, true);

        String[][] rows = new String[][]{
                {"رقم العملية", withdrawId},
                {"اسم المستخدم", snapshotFirst(snap, "userName", first(map("user"), "displayName", "username"))},
                {"معرّف المستخدم", snapshotFirst(snap, "userPublicId", first(map("user"), "publicId", "id"))},
                {"وكيل الشحن", snapshotFirst(snap, "agentName", first(map("agent"), "displayName", "username"))},
                {"معرّف الوكيل", snapshotFirst(snap, "agentPublicId", first(map("agent"), "publicId", "id"))},
                {"مبلغ السحب", String.format(Locale.US, "$%.2f", snapshotNumber(snap, "amountFiat", number("amountFiat")))},
                {"الألماسات المخصومة", String.format(Locale.US, "%,.0f", snapshotNumber(snap, "diamonds", number("diamonds")))},
                {"عمولة الوكيل", String.format(Locale.US, "$%.2f", snapshotNumber(snap, "commissionFiat", number("commissionFiat")))},
                {"صافي المبلغ المدفوع", String.format(Locale.US, "$%.2f", snapshotNumber(snap, "netPayoutFiat", number("netPayoutFiat")))},
                {"تاريخ إنشاء الطلب", displayDate(snapshotFirst(snap, "createdAt", value("createdAt", "—")))},
                {"تاريخ تأكيد الدفع", displayDate(snapshotFirst(snap, "paymentConfirmedAt", value("paymentConfirmedAt", "—")))},
                {"مرجع الدفع", snapshotFirst(snap, "paymentReference", "—")}
        };
        int y = 252;
        for (int i = 0; i < rows.length; i++) {
            paint.setColor(i % 2 == 0 ? 0xFFFFFFFF : 0xFFF0F2F6);
            canvas.drawRoundRect(34, y, 561, y + 39, 7, 7, paint);
            drawPdfText(canvas, rows[i][0], 330, y + 8, 215, 12, 0xFF68758A,
                    Layout.Alignment.ALIGN_NORMAL, true);
            drawPdfText(canvas, rows[i][1], 48, y + 8, 265, 12, 0xFF202D43,
                    Layout.Alignment.ALIGN_NORMAL, false);
            y += 43;
        }
        paint.setColor(0xFFE3E8F0);
        canvas.drawRoundRect(34, 778, 561, 824, 9, 9, paint);
        drawPdfText(canvas, "إيصال صادر إلكترونياً من JEHO CHAT", 42, 785, 511, 12, 0xFF43516A,
                Layout.Alignment.ALIGN_CENTER, true);
        drawPdfText(canvas, "يمكن مطابقة رقم العملية ورقم الإيصال مع سجل JEHO داخل التطبيق", 42, 802, 511, 10, 0xFF6D788A,
                Layout.Alignment.ALIGN_CENTER, true);

        pdf.finishPage(page);
        try {
            String safeReceipt = receiptNo.replaceAll("[^A-Za-z0-9_-]", "_");
            String filename = "JEHO-Withdrawal-" + safeReceipt + ".pdf";
            Uri uri;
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
                uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
            }
            Toast.makeText(this, "تم حفظ الإيصال — جارٍ فتح المشاركة", Toast.LENGTH_LONG).show();
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType("application/pdf");
            share.putExtra(Intent.EXTRA_SUBJECT, "إيصال سحب JEHO CHAT");
            share.putExtra(Intent.EXTRA_TEXT, "إيصال عملية السحب رقم " + receiptNo);
            share.putExtra(Intent.EXTRA_STREAM, uri);
            share.setClipData(android.content.ClipData.newUri(getContentResolver(), "JEHO PDF Receipt", uri));
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(share, "إرسال إيصال السحب"));
        } catch (Exception e) {
            Toast.makeText(this, e.getMessage() != null ? e.getMessage() : "تعذر حفظ الإيصال", Toast.LENGTH_LONG).show();
        } finally {
            pdf.close();
        }
    }

    private void drawPdfText(Canvas canvas, String text, int left, int top, int width,
                             int textSize, int color, Layout.Alignment alignment, boolean rtl) {
        TextPaint p = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(color);
        p.setTextSize(textSize);
        p.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
        StaticLayout layout = StaticLayout.Builder.obtain(text == null ? "—" : text, 0,
                        (text == null ? "—" : text).length(), p, width)
                .setAlignment(alignment)
                .setTextDirection(rtl ? TextDirectionHeuristics.RTL : TextDirectionHeuristics.LTR)
                .setIncludePad(false)
                .build();
        canvas.save();
        canvas.translate(left, top);
        layout.draw(canvas);
        canvas.restore();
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
    private static String displayDate(String raw) {
        if (raw == null || raw.trim().isEmpty() || "—".equals(raw)) return "—";
        String value = raw.trim().replace('T', ' ');
        if (value.endsWith("Z")) value = value.substring(0, value.length() - 1);
        int dot = value.indexOf('.');
        if (dot > 0) value = value.substring(0, dot);
        if (value.length() > 19) value = value.substring(0, 19);
        return value;
    }

    private static String normalizedStatus(String status) {
        return status == null ? "" : status.trim().toLowerCase(Locale.ROOT);
    }
    private static boolean isPaidStatus(String status) {
        return "paid".equals(normalizedStatus(status));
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
