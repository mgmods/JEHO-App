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
import androidx.core.content.FileProvider;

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
    public static final String EXTRA_AUTO_SHARE_PDF = "auto_share_pdf";
    private boolean autoSharePdfLaunched;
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
        int pad = dp(18);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, pad, pad, pad);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.setBackgroundColor(0xFF10131C);

        LinearLayout brandHeader = new LinearLayout(this);
        brandHeader.setOrientation(LinearLayout.VERTICAL);
        brandHeader.setGravity(Gravity.CENTER);
        brandHeader.setPadding(0, dp(4), 0, dp(14));
        android.widget.ImageView appIcon = new android.widget.ImageView(this);
        try { appIcon.setImageResource(getApplicationInfo().icon); } catch (Exception ignored) { }
        appIcon.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
        brandHeader.addView(appIcon, new LinearLayout.LayoutParams(dp(54), dp(54)));
        TextView brand = new TextView(this);
        brand.setText("JEHO CHAT");
        brand.setTextColor(0xFFD8B45A);
        brand.setTextSize(11);
        brand.setGravity(Gravity.CENTER);
        brand.setLetterSpacing(0.16f);
        brandHeader.addView(brand, new LinearLayout.LayoutParams(-1, dp(22)));
        TextView title = new TextView(this);
        title.setText("طلب سحب عبر وكيل");
        title.setTextColor(0xFFFFFFFF);
        title.setTextSize(23);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        brandHeader.addView(title, new LinearLayout.LayoutParams(-1, dp(42)));
        TextView subtitle = new TextView(this);
        subtitle.setText("تفاصيل العملية والإيصال الرسمي");
        subtitle.setTextColor(0xFF9FB8B4);
        subtitle.setTextSize(12);
        subtitle.setGravity(Gravity.CENTER);
        brandHeader.addView(subtitle, new LinearLayout.LayoutParams(-1, dp(24)));
        root.addView(brandHeader, new LinearLayout.LayoutParams(-1, -2));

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

        pdfButton = new Button(this);
        pdfButton.setText("حفظ إيصال العملية PDF");
        pdfButton.setEnabled(false);
        pdfButton.setVisibility(View.GONE);
        pdfButton.setText("تحميل إيصال PDF ومشاركته");
        pdfButton.setOnClickListener(v -> saveReceiptPdf());
        root.addView(pdfButton, new LinearLayout.LayoutParams(-1, dp(52)));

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
        addSection("رقم العملية", value("receiptNumber", withdrawId));
        addSection("الحالة", statusLabel(value("status", "pending")));
        addSection("مبلغ السحب", String.format(Locale.US, "$%.2f", number("amountFiat")));
        addSection("الألماسات", String.format(Locale.US, "%,d", (long) number("diamonds")));
        addSection("عمولة الوكيل", String.format(Locale.US, "$%.2f", number("commissionFiat")));
        addSection("صافي المبلغ المدفوع", String.format(Locale.US, "$%.2f", number("netPayoutFiat")));
        Map<String, Object> user = map("user");
        Map<String, Object> agent = map("agent");
        addSection("المستخدم", first(user, "displayName", "username", "id"));
        addSection("معرّف المستخدم", first(user, "publicId", "id"));
        addSection("وكيل الشحن", first(agent, "displayName", "username", "id"));
        addSection("معرّف الوكيل", first(agent, "publicId", "id"));
        addSection("تاريخ إنشاء الطلب", value("createdAt", "—"));
        addSection("موافقة الوكيل", value("agentAcceptedAt", "بانتظار رد الوكيل"));
        addSection("تاريخ تأكيد الدفع", value("paymentConfirmedAt", "لم يتم التأكيد بعد"));
        addSection("مراحل العملية", timelineSummary());
        addSection("آخر تحديث", value("updatedAt", "—"));
        addSection("ملاحظة العملية", value("adminNote", "—"));
        boolean agentView = getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false);
        String chatPeerId = agentView ? first(user, "id") : first(agent, "id");
        chatButton.setEnabled(!chatPeerId.isEmpty() && !"—".equals(chatPeerId));
        String status = normalizedStatus(value("status", "pending"));
        boolean isAgent = getIntent() != null && getIntent().getBooleanExtra(EXTRA_AGENT_VIEW, false);
        agentActions.removeAllViews();
        if (isAgent && "pending".equalsIgnoreCase(status)) {
            agentActions.setVisibility(View.VISIBLE);
            agentActions.addView(acceptButton, new LinearLayout.LayoutParams(0, dp(54), 1));
            agentActions.addView(rejectButton, new LinearLayout.LayoutParams(0, dp(54), 1));
            acceptButton.setEnabled(true);
            rejectButton.setEnabled(true);
            acceptButton.setOnClickListener(v -> reviewAgentRequest(true, false));
            rejectButton.setOnClickListener(v -> reviewAgentRequest(false, false));
        } else if (isAgent && "approved".equalsIgnoreCase(status)) {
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
        boolean paid = isPaidStatus(status);
        // Every operation in the agent's history gets a downloadable PDF.
        // Only paid operations are labelled as an official payment receipt;
        // pending/approved/rejected operations are clearly labelled as records.
        pdfButton.setVisibility(View.VISIBLE);
        pdfButton.setText(paid ? "تحميل إيصال PDF ومشاركته" : "تحميل سجل العملية PDF ومشاركته");
        pdfButton.setEnabled(true);
        // Direct PDF action from agent history: generate the status-aware PDF
        // and open Android's share sheet once after details have loaded.
        if (isAgent && getIntent() != null
                && getIntent().getBooleanExtra(EXTRA_AUTO_SHARE_PDF, false)
                && !autoSharePdfLaunched) {
            autoSharePdfLaunched = true;
            pdfButton.post(this::saveReceiptPdf);
        }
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
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(15), dp(10), dp(15), dp(11));
        android.graphics.drawable.GradientDrawable background = new android.graphics.drawable.GradientDrawable();
        background.setColor(0xFF1B2938);
        background.setCornerRadius(dp(12));
        background.setStroke(dp(1), 0xFF344A5A);
        card.setBackground(background);

        TextView caption = new TextView(this);
        caption.setText(label);
        caption.setTextColor(0xFF9FB8B4);
        caption.setTextSize(11);
        caption.setGravity(Gravity.RIGHT);
        card.addView(caption, new LinearLayout.LayoutParams(-1, -2));

        TextView valueView = new TextView(this);
        valueView.setText(value == null || value.trim().isEmpty() ? "—" : value);
        valueView.setTextColor(0xFFF6F8FA);
        valueView.setTextSize(15);
        valueView.setTypeface(null, android.graphics.Typeface.BOLD);
        valueView.setGravity(Gravity.RIGHT);
        valueView.setPadding(0, dp(4), 0, 0);
        card.addView(valueView, new LinearLayout.LayoutParams(-1, -2));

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
        if (details == null) {
            Toast.makeText(this, "تفاصيل العملية غير متاحة لإنشاء ملف PDF", Toast.LENGTH_LONG).show();
            return;
        }
        boolean paid = isPaidStatus(value("status", ""));

        PdfDocument pdf = new PdfDocument();
        PdfDocument.Page page = pdf.startPage(new PdfDocument.PageInfo.Builder(595, 842, 1).create());
        Canvas canvas = page.getCanvas();

        // Premium JEHO receipt palette: midnight navy, emerald and warm gold.
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        canvas.drawColor(0xFFF4F2EC);
        paint.setColor(0xFF101D2A);
        canvas.drawRoundRect(18, 18, 577, 824, 22, 22, paint);
        paint.setColor(0xFF153C3A);
        canvas.drawRoundRect(26, 26, 569, 194, 18, 18, paint);

        // Use the installed JEHO launcher icon in the PDF header.
        paint.setColor(0xFFD8B45A);
        canvas.drawRoundRect(263, 42, 332, 111, 18, 18, paint);
        try {
            android.graphics.drawable.Drawable appIcon = getDrawable(getApplicationInfo().icon);
            if (appIcon != null) {
                appIcon.setBounds(269, 48, 326, 105);
                appIcon.draw(canvas);
            }
        } catch (Exception ignored) {
            paint.setColor(0xFF102A2A);
            paint.setStrokeWidth(2.4f);
            canvas.drawLine(297, 55, 318, 76, paint);
            canvas.drawLine(318, 76, 297, 97, paint);
            canvas.drawLine(297, 97, 276, 76, paint);
            canvas.drawLine(276, 76, 297, 55, paint);
        }

        drawReceiptText(canvas, "JEHO CHAT", 70, 116, 455, 20, 0xFFE9D49A, Layout.Alignment.ALIGN_CENTER);
        drawReceiptText(canvas, "طلب سحب عبر وكيل", 45, 145, 505, 27, 0xFFFFFFFF, Layout.Alignment.ALIGN_CENTER);
        drawReceiptText(canvas, paid ? "إيصال دفع رسمي" : "سجل تفاصيل عملية السحب", 45, 177, 505, 12, 0xFFD8E5DF, Layout.Alignment.ALIGN_CENTER);

        Map<String, Object> snap = map("receiptSnapshot");
        Map<String, Object> user = map("user");
        Map<String, Object> agent = map("agent");
        String receiptNo = paid
                ? snapshotFirst(snap, "receiptNumber", value("receiptNumber", withdrawId))
                : "OP-" + withdrawId.replace("-", "").substring(0, Math.min(12, withdrawId.replace("-", "").length())).toUpperCase(Locale.ROOT);
        String userLabel = snapshotFirst(snap, "userName", first(user, "displayName", "username"))
                + "  ·  ID: " + snapshotFirst(snap, "userPublicId", first(user, "publicId", "id"));
        String agentLabel = snapshotFirst(snap, "agentName", first(agent, "displayName", "username"))
                + "  ·  ID: " + snapshotFirst(snap, "agentPublicId", first(agent, "publicId", "id"));
        String diamonds = String.format(Locale.US, "%,d ألماسة",
                (long) snapshotNumber(snap, "diamonds", number("diamonds")));
        String amount = String.format(Locale.US, "$%.2f",
                snapshotNumber(snap, "amountFiat", number("amountFiat")));
        String commission = String.format(Locale.US, "$%.2f",
                snapshotNumber(snap, "commissionFiat", number("commissionFiat")));
        String net = String.format(Locale.US, "$%.2f",
                snapshotNumber(snap, "netPayoutFiat", number("netPayoutFiat")));
        String date = snapshotFirst(snap, "createdAt", value("createdAt", "—"));
        String statusText = paid ? "مكتملة — تم تأكيد الدفع" : statusLabel(value("status", ""));
        String[][] rows = new String[][] {
                {"رقم عملية السحب", value("id", withdrawId)},
                {"اسم المستخدم و ID", userLabel},
                {"كمية الألماسات", diamonds},
                {"المبلغ / القيمة", amount},
                {"اسم وكيل الشحن و ID", agentLabel},
                {"تاريخ الطلب", date},
                {"حالة الطلب", statusText},
                {"عمولة الوكيل", commission},
                {paid ? "المبلغ المسلم صافي" : "صافي المبلغ المتوقع", net},
                {paid ? "رقم الإيصال" : "رقم سجل العملية", receiptNo}
        };

        float y = 207;
        for (int i = 0; i < rows.length; i++) {
            float bottom = y + 48;
            paint.setColor(i % 2 == 0 ? 0xFFF9F8F3 : 0xFFECEFEA);
            canvas.drawRoundRect(38, y, 557, bottom, 9, 9, paint);
            paint.setColor(0xFFD6C9A6);
            canvas.drawRoundRect(535, y + 8, 539, bottom - 8, 2, 2, paint);
            drawReceiptText(canvas, rows[i][0], 386, y + 8, 145, 12, 0xFF53615D, Layout.Alignment.ALIGN_OPPOSITE);
            drawReceiptText(canvas, rows[i][1], 52, y + 7, 326, 13, 0xFF172A2A, Layout.Alignment.ALIGN_OPPOSITE);
            y += 51;
        }

        paint.setColor(0xFF244844);
        canvas.drawRoundRect(38, 730, 557, 807, 12, 12, paint);
        String note = paid
                ? "هذا إيصال دفع نهائي بعد تأكيد وكيل الشحن استلام المبلغ وتنفيذ العملية."
                : "هذا سجل متابعة وليس إيصال دفع. لا يُعد المبلغ مدفوعاً ولا تُخصم الألماسات إلا بعد تأكيد الدفع.";
        drawReceiptText(canvas, note, 55, 740, 485, 13, 0xFFFFFFFF, Layout.Alignment.ALIGN_OPPOSITE);
        drawReceiptText(canvas, "يرجى الاحتفاظ برقم العملية للرجوع إليه عند الحاجة.",
                55, 773, 485, 11, 0xFFE7D6A9, Layout.Alignment.ALIGN_OPPOSITE);
        paint.setColor(0xFFD8B45A);
        paint.setStrokeWidth(1.2f);
        canvas.drawLine(65, 811, 250, 811, paint);
        canvas.drawLine(345, 811, 530, 811, paint);
        drawReceiptText(canvas, "اعتماد وكيل الشحن", 255, 798, 85, 12, 0xFFE7D6A9, Layout.Alignment.ALIGN_CENTER);

        pdf.finishPage(page);
        try {
            String safeReceipt = receiptNo.replaceAll("[^A-Za-z0-9_-]", "_");
            String filename = paid
                    ? "JEHO-Withdrawal-Receipt-" + safeReceipt + ".pdf"
                    : "JEHO-Withdrawal-Record-" + safeReceipt + ".pdf";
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
            Toast.makeText(this, paid
                    ? "تم حفظ إيصال الدفع داخل مجلد JEHO Receipts"
                    : "تم حفظ سجل العملية PDF داخل مجلد JEHO Receipts", Toast.LENGTH_LONG).show();
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType("application/pdf");
            share.putExtra(Intent.EXTRA_SUBJECT, "إيصال سحب JEHO CHAT");
            share.putExtra(Intent.EXTRA_TEXT, "إيصال عملية السحب رقم " + receiptNo);
            share.putExtra(Intent.EXTRA_STREAM, uri);
            share.setClipData(android.content.ClipData.newUri(getContentResolver(), "JEHO PDF Receipt", uri));
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(share, "مشاركة إيصال السحب"));
        } catch (Exception e) {
            Toast.makeText(this, e.getMessage() != null ? e.getMessage() : "تعذر حفظ الإيصال", Toast.LENGTH_LONG).show();
        } finally {
            pdf.close();
        }
    }

    private void drawReceiptText(Canvas canvas, String text, float x, float y, int width,
                                 float textSize, int color, Layout.Alignment alignment) {
        String safe = text == null ? "—" : text;
        TextPaint textPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        textPaint.setColor(color);
        textPaint.setTextSize(textSize);
        StaticLayout layout = StaticLayout.Builder.obtain(safe, 0, safe.length(), textPaint, width)
                .setAlignment(alignment)
                .setTextDirection(TextDirectionHeuristics.RTL)
                .setIncludePad(false)
                .build();
        canvas.save();
        canvas.translate(x, y);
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
