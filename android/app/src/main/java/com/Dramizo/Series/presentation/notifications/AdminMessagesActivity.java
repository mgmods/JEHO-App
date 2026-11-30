package com.Dramizo.Series.presentation.notifications;

import android.content.DialogInterface;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AlertDialog;
import androidx.recyclerview.widget.LinearLayoutManager;

import com.Dramizo.Series.R;
import com.Dramizo.Series.data.remote.dto.MiscDtos;
import com.Dramizo.Series.databinding.ActivityAdminMessagesBinding;
import com.Dramizo.Series.di.AppContainer;
import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.common.ContainerProvider;
import com.Dramizo.Series.presentation.common.ThemedActivity;
import com.Dramizo.Series.util.ApiCall;
import com.Dramizo.Series.util.AssetCatalog;
import com.bumptech.glide.Glide;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Super-admin inbox: official admin messages plus private Sham Cash receipt reviews. */
public class AdminMessagesActivity extends ThemedActivity {
    private ActivityAdminMessagesBinding binding;
    private OfficialNewsAdapter adapter;
    private NotificationAdapter rechargeAdapter;
    private AppContainer container;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        container = ContainerProvider.from(this);
        com.Dramizo.Series.data.remote.dto.AuthDtos.UserDto user =
                container.getSessionManager().getUser();
        if (user == null || !"super".equalsIgnoreCase(user.staffRole)) {
            Toast.makeText(this, "هذا القسم مخصص للسوبر أدمن فقط", Toast.LENGTH_LONG).show();
            finish();
            return;
        }

        binding = ActivityAdminMessagesBinding.inflate(getLayoutInflater());
        setContentView(binding.getRoot());
        binding.btnBack.setOnClickListener(v -> navigateUp());

        adapter = new OfficialNewsAdapter();
        LinearLayoutManager lm = new LinearLayoutManager(this);
        lm.setStackFromEnd(true);
        binding.recycler.setLayoutManager(lm);
        binding.recycler.setAdapter(adapter);
        binding.recycler.setItemAnimator(null);

        rechargeAdapter = new NotificationAdapter(this::onRechargeNotificationClick);
        binding.rechargeInboxRecycler.setLayoutManager(new LinearLayoutManager(this));
        binding.rechargeInboxRecycler.setAdapter(rechargeAdapter);
        binding.rechargeInboxRecycler.setNestedScrollingEnabled(false);
        load();
    }

    private void load() {
        container.getIoExecutor().execute(() -> {
            Result<MiscDtos.ListResult<MiscDtos.NotificationDto>> messages =
                    ApiCall.execute(container.getNotificationApi().adminMessagesList(1));
            Result<MiscDtos.ListResult<MiscDtos.NotificationDto>> notifications =
                    ApiCall.execute(container.getNotificationApi().list(1));
            if (isFinishing()) return;

            List<MiscDtos.NotificationDto> adminItems = new ArrayList<>();
            if (messages.success && messages.data != null && messages.data.items != null) {
                adminItems.addAll(messages.data.items);
            }
            List<MiscDtos.NotificationDto> receipts = new ArrayList<>();
            if (notifications.success && notifications.data != null
                    && notifications.data.items != null) {
                for (MiscDtos.NotificationDto item : notifications.data.items) {
                    if (isShamCashReceipt(item)) receipts.add(item);
                }
            }

            runOnUiThread(() -> {
                adapter.submit(adminItems);
                binding.tvEmpty.setVisibility(adminItems.isEmpty() ? View.VISIBLE : View.GONE);
                if (!adminItems.isEmpty()) binding.recycler.scrollToPosition(adminItems.size() - 1);

                rechargeAdapter.submit(receipts);
                binding.rechargeInboxSection.setVisibility(
                        receipts.isEmpty() ? View.GONE : View.VISIBLE);
            });

            ApiCall.execute(container.getNotificationApi().adminMessagesMarkAllRead());
        });
    }

    private static boolean isShamCashReceipt(MiscDtos.NotificationDto n) {
        return "sham_cash_receipt".equalsIgnoreCase(value(n, "kind"))
                && value(n, "orderId") != null;
    }

    private static String value(MiscDtos.NotificationDto n, String key) {
        if (n == null || n.data == null || n.data.get(key) == null) return null;
        String s = String.valueOf(n.data.get(key)).trim();
        return s.isEmpty() || "null".equalsIgnoreCase(s) ? null : s;
    }

    private void onRechargeNotificationClick(MiscDtos.NotificationDto n) {
        if (n == null || !isShamCashReceipt(n)) return;
        if (n.id != null && !n.isRead) {
            container.getIoExecutor().execute(() ->
                    ApiCall.execute(container.getNotificationApi().markRead(n.id)));
        }
        showShamCashReceiptReview(n);
    }

    private void showShamCashReceiptReview(MiscDtos.NotificationDto n) {
        final String orderId = value(n, "orderId");
        if (orderId == null) {
            Toast.makeText(this, "معرّف طلب الشحن غير موجود", Toast.LENGTH_LONG).show();
            return;
        }
        final String receiptUrl = value(n, "receiptUrl");
        final String mime = value(n, "receiptMimeType");

        LinearLayout details = new LinearLayout(this);
        details.setOrientation(LinearLayout.VERTICAL);
        details.setPadding(dp(20), dp(18), dp(20), dp(18));
        details.setBackgroundColor(Color.WHITE);
        addReviewLine(details, "اسم المستخدم", value(n, "userName"));
        String accountId = value(n, "userPublicId");
        if (accountId == null) accountId = value(n, "userId");
        addReviewLine(details, "ID الحساب", accountId);
        addReviewLine(details, "معرّف الطلب", orderId);
        addReviewLine(details, "الباقة", value(n, "sku"));
        String amount = value(n, "amountFiat");
        String currency = value(n, "currency");
        addReviewLine(details, "قيمة الباقة", amount == null ? null
                : amount + " " + (currency == null ? "" : currency));
        addReviewLine(details, "الكوينز المستحقة", value(n, "totalCoins"));
        addReviewLine(details, "اسم المرسل في الحوالة", value(n, "senderName"));
        addReviewLine(details, "المبلغ المحوّل", value(n, "amountSent"));
        addReviewLine(details, "رقم العملية", value(n, "transferReference"));
        addReviewLine(details, "ملاحظة المستخدم", value(n, "note"));

        if (receiptUrl != null && mime != null && mime.toLowerCase().startsWith("image/")) {
            ImageView preview = new ImageView(this);
            preview.setAdjustViewBounds(true);
            preview.setScaleType(ImageView.ScaleType.FIT_CENTER);
            preview.setBackground(new ColorDrawable(0xFFF4F6F9));
            LinearLayout.LayoutParams imageLp = new LinearLayout.LayoutParams(
                    -1, dp(240));
            imageLp.topMargin = dp(14);
            details.addView(preview, imageLp);
            Glide.with(this).load(AssetCatalog.absoluteUrl(receiptUrl))
                    .placeholder(R.drawable.ic_notification)
                    .error(R.drawable.ic_notification)
                    .fitCenter().into(preview);
            preview.setOnClickListener(v -> showReceiptImage(receiptUrl));
            TextView hint = new TextView(this);
            hint.setText("اضغط على صورة الإيصال لعرضها بالحجم الكامل");
            hint.setTextColor(0xFF64748B);
            hint.setTextSize(12);
            hint.setPadding(0, dp(6), 0, 0);
            details.addView(hint);
        } else if (receiptUrl != null) {
            TextView openFile = new TextView(this);
            openFile.setText("فتح ملف إيصال الحوالة (PDF)");
            openFile.setTextColor(0xFF087F83);
            openFile.setTextSize(15);
            openFile.setGravity(android.view.Gravity.CENTER);
            openFile.setPadding(0, dp(14), 0, dp(14));
            openFile.setOnClickListener(v -> {
                try {
                    startActivity(new android.content.Intent(
                            android.content.Intent.ACTION_VIEW,
                            android.net.Uri.parse(AssetCatalog.absoluteUrl(receiptUrl))));
                } catch (Exception error) {
                    Toast.makeText(this, "تعذّر فتح ملف الإيصال", Toast.LENGTH_LONG).show();
                }
            });
            details.addView(openFile);
        }

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.WHITE);
        scroll.addView(details);
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("مراجعة طلب شحن شام كاش")
                .setView(scroll)
                .setPositiveButton("موافقة وشحن", null)
                .setNegativeButton("رفض الإيصال", null)
                .setNeutralButton("إغلاق", null)
                .create();
        dialog.setOnShowListener(ignored -> {
            if (dialog.getWindow() != null) {
                dialog.getWindow().setBackgroundDrawable(new ColorDrawable(Color.WHITE));
            }
            dialog.getButton(DialogInterface.BUTTON_POSITIVE).setTextColor(0xFF087F55);
            dialog.getButton(DialogInterface.BUTTON_NEGATIVE).setTextColor(0xFFB42318);
            dialog.getButton(DialogInterface.BUTTON_NEUTRAL).setTextColor(0xFF475467);
            dialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(v ->
                    respondToShamCashReceipt(orderId, true, dialog));
            dialog.getButton(DialogInterface.BUTTON_NEGATIVE).setOnClickListener(v ->
                    respondToShamCashReceipt(orderId, false, dialog));
        });
        dialog.show();
    }

    private void showReceiptImage(String url) {
        ImageView image = new ImageView(this);
        image.setBackgroundColor(Color.WHITE);
        image.setAdjustViewBounds(true);
        image.setScaleType(ImageView.ScaleType.FIT_CENTER);
        AlertDialog preview = new AlertDialog.Builder(this).setView(image)
                .setPositiveButton("إغلاق", null).create();
        Glide.with(this).load(AssetCatalog.absoluteUrl(url))
                .placeholder(R.drawable.ic_notification)
                .error(R.drawable.ic_notification).fitCenter().into(image);
        preview.show();
        if (preview.getWindow() != null) {
            preview.getWindow().setBackgroundDrawable(new ColorDrawable(Color.WHITE));
            preview.getWindow().setLayout(
                    (int) (getResources().getDisplayMetrics().widthPixels * 0.94f),
                    -2);
        }
    }

    private void addReviewLine(LinearLayout parent, String label, String value) {
        if (value == null || value.trim().isEmpty()) return;
        TextView line = new TextView(this);
        line.setText(label + ": " + value);
        line.setTextColor(0xFF172033);
        line.setTextSize(14);
        line.setPadding(0, 0, 0, dp(9));
        parent.addView(line, new LinearLayout.LayoutParams(-1, -2));
    }

    private void respondToShamCashReceipt(String orderId, boolean approve, AlertDialog dialog) {
        java.util.Map<String, Object> body = new java.util.HashMap<>();
        body.put("note", approve ? "تمت الموافقة من تطبيق جيهو" : "رفض إيصال شام كاش من تطبيق جيهو");
        if (approve) body.put("providerPaymentId", "sham_cash_admin_" + orderId);
        dialog.getButton(approve ? DialogInterface.BUTTON_POSITIVE
                : DialogInterface.BUTTON_NEGATIVE).setEnabled(false);
        container.getIoExecutor().execute(() -> {
            Result<?> result = ApiCall.execute(approve
                    ? container.getAdminApi().completeRecharge(orderId, body)
                    : container.getAdminApi().cancelRechargeWithNote(orderId, body));
            runOnUiThread(() -> {
                if (isFinishing()) return;
                if (result.success) {
                    Toast.makeText(this, approve
                            ? "تمت الموافقة وشحن رصيد صاحب الطلب"
                            : "تم رفض الإيصال ولم يُضف أي رصيد", Toast.LENGTH_LONG).show();
                    dialog.dismiss();
                    load();
                } else {
                    dialog.getButton(approve ? DialogInterface.BUTTON_POSITIVE
                            : DialogInterface.BUTTON_NEGATIVE).setEnabled(true);
                    Toast.makeText(this, result.error != null ? result.error
                            : "تعذّرت معالجة طلب الشحن", Toast.LENGTH_LONG).show();
                }
            });
        });
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}