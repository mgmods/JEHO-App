package com.Dramizo.Series.util;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.AnimatorSet;
import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.graphics.Color;
import android.graphics.PointF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.AccelerateDecelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.LinearInterpolator;
import android.view.animation.OvershootInterpolator;
import android.view.animation.PathInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.annotation.Nullable;

import com.bumptech.glide.Glide;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Room gift flight + professional all-mic clone scatter (Mikoo-style).
 * Center hero holds → simultaneous clones arc to every selected mic.
 */
public final class GiftFlyAnimator {
    private GiftFlyAnimator() {}

    public static void fly(FrameLayout overlay, @Nullable String iconUrl,
                           PointF from, PointF to, Runnable onEnd) {
        if (overlay == null || from == null || to == null) {
            if (onEnd != null) onEnd.run();
            return;
        }
        int size = (int) (72 * overlay.getResources().getDisplayMetrics().density);
        ImageView icon = newImage(overlay, iconUrl, size);
        icon.setX(from.x - size / 2f);
        icon.setY(from.y - size / 2f);
        icon.setScaleX(0.2f);
        icon.setScaleY(0.2f);
        icon.setAlpha(0f);
        overlay.addView(icon);
        overlay.bringToFront();

        ObjectAnimator tx = ObjectAnimator.ofFloat(icon, View.X, from.x - size / 2f, to.x - size / 2f);
        ObjectAnimator ty = ObjectAnimator.ofFloat(icon, View.Y, from.y - size / 2f, to.y - size / 2f);
        ObjectAnimator sx = ObjectAnimator.ofFloat(icon, View.SCALE_X, 0.2f, 1.3f, 0.85f);
        ObjectAnimator sy = ObjectAnimator.ofFloat(icon, View.SCALE_Y, 0.2f, 1.3f, 0.85f);
        ObjectAnimator alpha = ObjectAnimator.ofFloat(icon, View.ALPHA, 0f, 1f, 1f, 0f);
        AnimatorSet set = new AnimatorSet();
        set.playTogether(tx, ty, sx, sy, alpha);
        set.setDuration(1100);
        set.setInterpolator(new AccelerateDecelerateInterpolator());
        set.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                remove(icon);
                if (onEnd != null) onEnd.run();
            }
        });
        icon.animate().rotation(18f).setDuration(500).withEndAction(() ->
                icon.animate().rotation(-8f).setDuration(400).start()).start();
        set.start();
    }

    /**
     * Shows one large gift at the lower-center of the room, briefly pulsing in
     * step with each accepted group send, while lightweight copies fly together
     * from just below it to the occupied seats. The cannon control is not touched.
     */
    public static void flyTogether(
            @Nullable FrameLayout overlay,
            @Nullable String iconUrl,
            @Nullable PointF from,
            @Nullable List<PointF> destinations,
            long durationMs
    ) {
        flyTogether(overlay, iconUrl, from, destinations, durationMs, 1);
    }

    /**
     * Fast center-gather → quantity reveal → simultaneous launch to the exact
     * selected recipients. A capped number of particles keeps the room lightweight;
     * the X quantity displayed is the actual send quantity.
     */
    public static void flyTogether(
            @Nullable FrameLayout overlay,
            @Nullable String iconUrl,
            @Nullable PointF from,
            @Nullable List<PointF> destinations,
            long durationMs,
            int quantity
    ) {
        if (overlay == null || from == null || destinations == null || destinations.isEmpty()) return;
        final List<PointF> targets = new ArrayList<>();
        for (PointF point : destinations) {
            if (point != null) targets.add(new PointF(point.x, point.y));
            if (targets.size() >= 20) break;
        }
        if (targets.isEmpty()) return;

        final float density = overlay.getResources().getDisplayMetrics().density;
        final int heroSize = Math.round(82f * density);
        final int copySize = Math.round(36f * density);
        final int gatherCount = Math.max(3, Math.min(8, Math.max(1, quantity)));
        final long flightDuration = Math.max(420L, Math.min(850L, durationMs + 180L));

        final ImageView hero = newImage(overlay, iconUrl, heroSize);
        hero.setX(from.x - heroSize / 2f);
        hero.setY(from.y - heroSize / 2f);
        hero.setAlpha(0f);
        hero.setScaleX(0.45f);
        hero.setScaleY(0.45f);

        final TextView quantityBadge = new TextView(overlay.getContext());
        quantityBadge.setText("X" + Math.max(1, quantity));
        quantityBadge.setTextColor(Color.WHITE);
        quantityBadge.setTextSize(25f);
        quantityBadge.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        quantityBadge.setGravity(Gravity.CENTER);
        quantityBadge.setPadding(Math.round(13f * density), Math.round(5f * density),
                Math.round(13f * density), Math.round(5f * density));
        GradientDrawable badgeBg = new GradientDrawable();
        badgeBg.setShape(GradientDrawable.RECTANGLE);
        badgeBg.setCornerRadius(22f * density);
        badgeBg.setColor(0xE51A1025);
        badgeBg.setStroke(Math.max(1, Math.round(1.5f * density)), 0xFFFFD76A);
        quantityBadge.setBackground(badgeBg);
        quantityBadge.setElevation(12f * density);
        quantityBadge.measure(
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
        quantityBadge.setX(from.x - quantityBadge.getMeasuredWidth() / 2f);
        quantityBadge.setY(from.y - heroSize * 0.78f);
        quantityBadge.setAlpha(0f);
        quantityBadge.setScaleX(0.55f);
        quantityBadge.setScaleY(0.55f);

        final List<ImageView> gathered = new ArrayList<>(gatherCount);
        final List<ImageView> copies = new ArrayList<>(targets.size());
        try {
            overlay.setVisibility(View.VISIBLE);
            overlay.setClipChildren(false);
            overlay.setClipToPadding(false);
            overlay.addView(hero, new FrameLayout.LayoutParams(heroSize, heroSize));
            overlay.addView(quantityBadge, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            AnimatorSet gather = new AnimatorSet();
            List<Animator> gatherParts = new ArrayList<>();
            float radius = 105f * density;
            for (int i = 0; i < gatherCount; i++) {
                double angle = (Math.PI * 2d * i) / gatherCount;
                float sx = from.x + (float) Math.cos(angle) * radius - copySize / 2f;
                float sy = from.y + (float) Math.sin(angle) * radius - copySize / 2f;
                ImageView particle = newImage(overlay, iconUrl, copySize);
                particle.setX(sx);
                particle.setY(sy);
                particle.setAlpha(0f);
                particle.setScaleX(0.35f);
                particle.setScaleY(0.35f);
                overlay.addView(particle, new FrameLayout.LayoutParams(copySize, copySize));
                gathered.add(particle);

                ObjectAnimator x = ObjectAnimator.ofFloat(particle, View.X, sx,
                        from.x - copySize / 2f);
                ObjectAnimator y = ObjectAnimator.ofFloat(particle, View.Y, sy,
                        from.y - copySize / 2f);
                ObjectAnimator alpha = ObjectAnimator.ofFloat(particle, View.ALPHA, 0f, 1f, 1f, 0f);
                ObjectAnimator sxAnim = ObjectAnimator.ofFloat(particle, View.SCALE_X, 0.35f, 1f, 0.15f);
                ObjectAnimator syAnim = ObjectAnimator.ofFloat(particle, View.SCALE_Y, 0.35f, 1f, 0.15f);
                AnimatorSet one = new AnimatorSet();
                one.playTogether(x, y, alpha, sxAnim, syAnim);
                one.setStartDelay(i * 24L);
                one.setDuration(440L);
                one.setInterpolator(new DecelerateInterpolator(1.6f));
                gatherParts.add(one);
            }
            gather.playTogether(gatherParts);
            gather.setDuration(520L);
            gather.addListener(new AnimatorListenerAdapter() {
                private void cleanupGather() {
                    for (ImageView particle : gathered) remove(particle);
                }

                @Override public void onAnimationEnd(Animator animation) {
                    cleanupGather();
                    revealAndLaunch();
                }

                @Override public void onAnimationCancel(Animator animation) {
                    cleanupGather();
                    remove(hero);
                    remove(quantityBadge);
                }

                private void revealAndLaunch() {
                    ObjectAnimator heroAlpha = ObjectAnimator.ofFloat(hero, View.ALPHA, 0f, 1f);
                    ObjectAnimator heroX = ObjectAnimator.ofFloat(hero, View.SCALE_X, 0.45f, 1.18f, 1f);
                    ObjectAnimator heroY = ObjectAnimator.ofFloat(hero, View.SCALE_Y, 0.45f, 1.18f, 1f);
                    ObjectAnimator badgeAlpha = ObjectAnimator.ofFloat(quantityBadge, View.ALPHA, 0f, 1f);
                    ObjectAnimator badgeX = ObjectAnimator.ofFloat(quantityBadge, View.SCALE_X, 0.55f, 1.12f, 1f);
                    ObjectAnimator badgeY = ObjectAnimator.ofFloat(quantityBadge, View.SCALE_Y, 0.55f, 1.12f, 1f);
                    AnimatorSet reveal = new AnimatorSet();
                    reveal.playTogether(heroAlpha, heroX, heroY, badgeAlpha, badgeX, badgeY);
                    reveal.setDuration(260L);
                    reveal.setInterpolator(new OvershootInterpolator(1.15f));
                    reveal.addListener(new AnimatorListenerAdapter() {
                        @Override public void onAnimationEnd(Animator animation) {
                            overlay.postDelayed(() -> {
                                if (hero.getParent() == null) return;
                                List<Animator> flights = new ArrayList<>(targets.size() * 4);
                                for (PointF target : targets) {
                                    ImageView copy = newImage(overlay, iconUrl, copySize);
                                    copy.setX(from.x - copySize / 2f);
                                    copy.setY(from.y - copySize / 2f);
                                    copy.setAlpha(1f);
                                    copy.setScaleX(0.72f);
                                    copy.setScaleY(0.72f);
                                    overlay.addView(copy, new FrameLayout.LayoutParams(copySize, copySize));
                                    copies.add(copy);
                                    flights.add(ObjectAnimator.ofFloat(copy, View.X,
                                            from.x - copySize / 2f, target.x - copySize / 2f));
                                    flights.add(ObjectAnimator.ofFloat(copy, View.Y,
                                            from.y - copySize / 2f, target.y - copySize / 2f));
                                    flights.add(ObjectAnimator.ofFloat(copy, View.SCALE_X, 0.72f, 1.18f, 0.82f));
                                    flights.add(ObjectAnimator.ofFloat(copy, View.SCALE_Y, 0.72f, 1.18f, 0.82f));
                                }
                                AnimatorSet launch = new AnimatorSet();
                                launch.playTogether(flights);
                                launch.setDuration(flightDuration);
                                launch.setInterpolator(new AccelerateDecelerateInterpolator());
                                launch.addListener(new AnimatorListenerAdapter() {
                                    private void cleanup() {
                                        for (ImageView copy : copies) remove(copy);
                                        remove(hero);
                                        remove(quantityBadge);
                                    }
                                    @Override public void onAnimationEnd(Animator animation) { cleanup(); }
                                    @Override public void onAnimationCancel(Animator animation) { cleanup(); }
                                });
                                if (flights.isEmpty()) {
                                    remove(hero);
                                    remove(quantityBadge);
                                } else {
                                    launch.start();
                                }
                            }, 180L);
                        }
                    });
                    reveal.start();
                }
            });
            overlay.bringToFront();
            quantityBadge.bringToFront();
            gather.start();
        } catch (OutOfMemoryError | RuntimeException error) {
            for (ImageView particle : gathered) remove(particle);
            for (ImageView copy : copies) remove(copy);
            remove(hero);
            remove(quantityBadge);
            android.util.Log.w("GiftFlyAnimator", "Gift combo animation skipped safely", error);
        }
    }

    /**
     * @deprecated Prefer {@link #allMicClone} for full banner + simultaneous scatter.
     */
    @Deprecated
    public static void holdAndScatter(
            @Nullable FrameLayout overlay,
            @Nullable String iconUrl,
            @Nullable PointF center,
            @Nullable List<PointF> seats,
            long holdMs,
            @Nullable Runnable onScatterStart,
            @Nullable Runnable onEnd
    ) {
        allMicClone(overlay, iconUrl, center, seats, 1, 0, null, holdMs, onScatterStart, onEnd);
    }

    /**
     * Mikoo all-mic send:
     * large gift in center + "Nx" label + banner "X إرسال للكل على المايك"
     * then simultaneous clone arcs to every mic.
     *
     * @param qtyShown  value painted next to the hero (e.g. 10 → "10x")
     * @param totalScore optional big score strip (coins × people); 0 hides it
     */
    public static void allMicClone(
            @Nullable FrameLayout overlay,
            @Nullable String iconUrl,
            @Nullable PointF center,
            @Nullable List<PointF> seats,
            int qtyShown,
            long totalScore,
            @Nullable String senderName,
            long holdMs,
            @Nullable Runnable onScatterStart,
            @Nullable Runnable onEnd
    ) {
        if (overlay == null) {
            if (onEnd != null) onEnd.run();
            return;
        }
        float density = overlay.getResources().getDisplayMetrics().density;
        int w = Math.max(overlay.getWidth(),
                overlay.getResources().getDisplayMetrics().widthPixels);
        int h = Math.max(overlay.getHeight(),
                overlay.getResources().getDisplayMetrics().heightPixels);
        // The cannon/all-mic hero must be anchored to the actual overlay bounds.
        // A caller-provided point may be in screen, seat, or parent coordinates and
        // was shifting the rose + X badge toward the right-hand seats.
        // Use overlay-local center for the hero, glow, multiplier, banner and scatter origin.
        PointF mid = new PointF(
                overlay.getWidth() > 0 ? overlay.getWidth() * 0.5f : w * 0.5f,
                overlay.getHeight() > 0 ? overlay.getHeight() * 0.5f : h * 0.5f);
        List<PointF> targets = seats != null ? new ArrayList<>(seats) : new ArrayList<>();

        overlay.setVisibility(View.VISIBLE);
        overlay.bringToFront();
        try {
            overlay.setElevation(40f);
        } catch (Exception ignored) {
        }

        // ——— Stage root for hero + labels (easier fade) ———
        FrameLayout stage = new FrameLayout(overlay.getContext());
        FrameLayout.LayoutParams stageLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        stage.setLayoutParams(stageLp);
        stage.setClipChildren(false);
        stage.setClipToPadding(false);
        overlay.addView(stage);

        int heroSize = Math.round(118f * density);
        ImageView hero = newImage(overlay, iconUrl, heroSize);
        hero.setX(mid.x - heroSize / 2f);
        hero.setY(mid.y - heroSize / 2f - 10f * density);
        hero.setScaleX(0.12f);
        hero.setScaleY(0.12f);
        hero.setAlpha(0f);
        stage.addView(hero);

        // Soft glow behind gift
        View glow = new View(overlay.getContext());
        int glowSize = Math.round(160f * density);
        FrameLayout.LayoutParams glowLp = new FrameLayout.LayoutParams(glowSize, glowSize);
        glow.setLayoutParams(glowLp);
        GradientDrawable glowBg = new GradientDrawable();
        glowBg.setShape(GradientDrawable.OVAL);
        glowBg.setColors(new int[]{0x55FFC107, 0x00FF9800});
        glow.setBackground(glowBg);
        glow.setX(mid.x - glowSize / 2f);
        glow.setY(mid.y - glowSize / 2f - 10f * density);
        glow.setAlpha(0f);
        stage.addView(glow, 0);

        // Multiplier row: "10×" + mini gift (white, huge — as in screenshots)
        LinearLayout multRow = new LinearLayout(overlay.getContext());
        multRow.setOrientation(LinearLayout.HORIZONTAL);
        multRow.setGravity(Gravity.CENTER_VERTICAL);
        multRow.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        int showQty = Math.max(1, qtyShown);
        TextView multTv = new TextView(overlay.getContext());
        multTv.setText(String.format(Locale.US, "%dx", showQty));
        multTv.setTextColor(0xFFFFFFFF);
        multTv.setTextSize(34f);
        multTv.setTypeface(Typeface.create(Typeface.DEFAULT_BOLD, Typeface.BOLD));
        multTv.setShadowLayer(10f * density, 0f, 3f * density, 0xEE000000);
        multRow.addView(multTv);
        ImageView mini = newImage(overlay, iconUrl, Math.round(36f * density));
        LinearLayout.LayoutParams miniLp = new LinearLayout.LayoutParams(
                Math.round(36f * density), Math.round(36f * density));
        miniLp.setMarginStart(Math.round(6f * density));
        mini.setLayoutParams(miniLp);
        multRow.addView(mini);
        multRow.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
        multRow.setX(mid.x - multRow.getMeasuredWidth() / 2f);
        multRow.setY(mid.y - heroSize * 0.55f - 28f * density);
        multRow.setAlpha(0f);
        multRow.setScaleX(0.5f);
        multRow.setScaleY(0.5f);
        stage.addView(multRow);

        // Banner: «Name إرسال للكل على المايك»
        TextView banner = new TextView(overlay.getContext());
        String who = senderName != null && !senderName.trim().isEmpty()
                ? senderName.trim() : "مستخدم";
        banner.setText(who + "  إرسال للكل على المايك");
        banner.setTextColor(0xFFFFFFFF);
        banner.setTextSize(13.5f);
        banner.setTypeface(Typeface.DEFAULT_BOLD);
        banner.setMaxLines(1);
        banner.setGravity(Gravity.CENTER);
        int padH = Math.round(14f * density);
        int padV = Math.round(7f * density);
        banner.setPadding(padH, padV, padH, padV);
        GradientDrawable bannerBg = new GradientDrawable();
        bannerBg.setCornerRadius(20f * density);
        bannerBg.setColor(0xBB1A0A18);
        bannerBg.setStroke(Math.round(1.2f * density), 0x66FFD54F);
        banner.setBackground(bannerBg);
        banner.setShadowLayer(4f * density, 0f, 1f * density, 0x88000000);
        banner.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        banner.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
        float banW = banner.getMeasuredWidth();
        banner.setX(Math.max(10f * density, Math.min(mid.x - banW / 2f, w - banW - 10f * density)));
        banner.setY(mid.y + heroSize * 0.42f + 8f * density);
        banner.setAlpha(0f);
        banner.setTranslationY(12f * density);
        stage.addView(banner);

        // Optional total score chip (like “225000x”)
        TextView scoreChip = null;
        if (totalScore > showQty) {
            scoreChip = new TextView(overlay.getContext());
            scoreChip.setText(formatScore(totalScore) + "x");
            scoreChip.setTextColor(0xFFFFF59D);
            scoreChip.setTextSize(15f);
            scoreChip.setTypeface(Typeface.DEFAULT_BOLD);
            scoreChip.setPadding(padH, padV, padH, padV);
            GradientDrawable scBg = new GradientDrawable();
            scBg.setCornerRadius(16f * density);
            scBg.setColor(0xCC5D3A00);
            scBg.setStroke(Math.round(1f * density), 0xFFFFC107);
            scoreChip.setBackground(scBg);
            scoreChip.setLayoutParams(new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            scoreChip.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
            scoreChip.setX(Math.max(8f * density, mid.x - scoreChip.getMeasuredWidth() / 2f));
            scoreChip.setY(Math.max(48f * density, mid.y - heroSize - 52f * density));
            scoreChip.setAlpha(0f);
            stage.addView(scoreChip);
        }
        final TextView scoreChipFinal = scoreChip;

        // Deco spark icons around hero (coins / mini gifts)
        List<ImageView> sparks = spawnSparks(stage, iconUrl, mid, density);

        // Pop-in
        AnimatorSet pop = new AnimatorSet();
        List<Animator> parts = new ArrayList<>();
        parts.add(ObjectAnimator.ofFloat(hero, View.SCALE_X, 0.12f, 1.2f, 1f));
        parts.add(ObjectAnimator.ofFloat(hero, View.SCALE_Y, 0.12f, 1.2f, 1f));
        parts.add(ObjectAnimator.ofFloat(hero, View.ALPHA, 0f, 1f));
        parts.add(ObjectAnimator.ofFloat(hero, View.ROTATION, -14f, 10f, 0f));
        parts.add(ObjectAnimator.ofFloat(glow, View.ALPHA, 0f, 0.9f, 0.55f));
        parts.add(ObjectAnimator.ofFloat(glow, View.SCALE_X, 0.4f, 1.1f));
        parts.add(ObjectAnimator.ofFloat(glow, View.SCALE_Y, 0.4f, 1.1f));
        parts.add(ObjectAnimator.ofFloat(multRow, View.ALPHA, 0f, 1f));
        parts.add(ObjectAnimator.ofFloat(multRow, View.SCALE_X, 0.5f, 1.08f, 1f));
        parts.add(ObjectAnimator.ofFloat(multRow, View.SCALE_Y, 0.5f, 1.08f, 1f));
        parts.add(ObjectAnimator.ofFloat(banner, View.ALPHA, 0f, 1f));
        parts.add(ObjectAnimator.ofFloat(banner, View.TRANSLATION_Y, 12f * density, 0f));
        if (scoreChipFinal != null) {
            parts.add(ObjectAnimator.ofFloat(scoreChipFinal, View.ALPHA, 0f, 1f));
            parts.add(ObjectAnimator.ofFloat(scoreChipFinal, View.SCALE_X, 0.6f, 1f));
            parts.add(ObjectAnimator.ofFloat(scoreChipFinal, View.SCALE_Y, 0.6f, 1f));
        }
        pop.playTogether(parts);
        pop.setDuration(680);
        pop.setInterpolator(new OvershootInterpolator(1.35f));

        // Gentle breathing on hero while holding
        ObjectAnimator breatheX = ObjectAnimator.ofFloat(hero, View.SCALE_X, 1f, 1.06f, 1f);
        ObjectAnimator breatheY = ObjectAnimator.ofFloat(hero, View.SCALE_Y, 1f, 1.06f, 1f);
        breatheX.setDuration(900);
        breatheY.setDuration(900);
        breatheX.setRepeatCount(ValueAnimator.INFINITE);
        breatheY.setRepeatCount(ValueAnimator.INFINITE);
        breatheX.setInterpolator(new LinearInterpolator());
        breatheY.setInterpolator(new LinearInterpolator());

        pop.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                try {
                    breatheX.start();
                    breatheY.start();
                } catch (Exception ignored) {
                }
                long hold = Math.max(480L, holdMs);
                stage.postDelayed(() -> {
                    try {
                        breatheX.cancel();
                        breatheY.cancel();
                    } catch (Exception ignored) {
                    }
                    try {
                        if (onScatterStart != null) onScatterStart.run();
                    } catch (Exception ignored) {
                    }
                    if (targets.isEmpty()) {
                        fadeStage(stage, onEnd);
                        return;
                    }
                    // Keep hero visible during launch, then fade as clones fly.
                    scatterClonesRadial(
                            overlay, iconUrl, mid, targets, density, showQty, () -> {
                                fadeStage(stage, onEnd);
                            });
                    // Dim hero/banner while clones leave (not remove immediately).
                    stage.animate()
                            .alpha(0.15f)
                            .setDuration(420)
                            .setStartDelay(180)
                            .start();
                }, hold);
            }
        });

        try {
            pop.start();
            animateSparks(sparks, density);
        } catch (OutOfMemoryError | Exception e) {
            remove(stage);
            if (onEnd != null) onEnd.run();
        }
    }

    private static String formatScore(long n) {
        if (n >= 1_000_000) return String.format(Locale.US, "%.1fM", n / 1_000_000d);
        if (n >= 10_000) return String.format(Locale.US, "%.1fk", n / 1000d);
        return String.format(Locale.US, "%,d", n);
    }

    private static List<ImageView> spawnSparks(
            FrameLayout stage, @Nullable String iconUrl, PointF mid, float density) {
        List<ImageView> list = new ArrayList<>();
        int n = 8;
        int size = Math.round(18f * density);
        for (int i = 0; i < n; i++) {
            double ang = (Math.PI * 2 * i) / n;
            float r = 54f * density + (i % 3) * 8f * density;
            ImageView sp = newImage(stage, iconUrl, size);
            sp.setX(mid.x + (float) Math.cos(ang) * r - size / 2f);
            sp.setY(mid.y + (float) Math.sin(ang) * r - size / 2f);
            sp.setAlpha(0f);
            sp.setScaleX(0.3f);
            sp.setScaleY(0.3f);
            stage.addView(sp);
            list.add(sp);
        }
        return list;
    }

    private static void animateSparks(List<ImageView> sparks, float density) {
        if (sparks == null) return;
        for (int i = 0; i < sparks.size(); i++) {
            ImageView sp = sparks.get(i);
            long delay = 40L + i * 35L;
            sp.animate()
                    .alpha(0.85f)
                    .scaleX(1f).scaleY(1f)
                    .rotationBy((i % 2 == 0 ? 1 : -1) * 40f)
                    .setStartDelay(delay)
                    .setDuration(500)
                    .withEndAction(() -> sp.animate()
                            .translationYBy(-10f * density)
                            .alpha(0.35f)
                            .setDuration(900)
                            .setInterpolator(new LinearInterpolator())
                            .start())
                    .start();
        }
    }

    private static void fadeStage(View stage, @Nullable Runnable onEnd) {
        if (stage == null) {
            if (onEnd != null) onEnd.run();
            return;
        }
        stage.animate().cancel();
        stage.animate()
                .alpha(0f)
                .setDuration(280)
                .withEndAction(() -> {
                    remove(stage);
                    if (onEnd != null) {
                        try { onEnd.run(); } catch (Exception ignored) {}
                    }
                })
                .start();
    }

    /**
     * Simultaneous radial scatter — all clones launch almost together (not max 8 sequential).
     */
    private static void scatterClonesRadial(
            FrameLayout overlay,
            @Nullable String iconUrl,
            PointF from,
            List<PointF> seats,
            float density,
            int qtyLabel,
            @Nullable Runnable onEnd
    ) {
        int maxSeats = Math.min(seats != null ? seats.size() : 0, 24);
        if (maxSeats <= 0) {
            if (onEnd != null) onEnd.run();
            return;
        }
        final int[] left = {maxSeats};
        int size = Math.round(48f * density);
        PathInterpolator flight = new PathInterpolator(0.22f, 0.9f, 0.35f, 1f);

        for (int i = 0; i < maxSeats; i++) {
            PointF to = seats.get(i);
            if (to == null) {
                left[0]--;
                if (left[0] <= 0 && onEnd != null) onEnd.run();
                continue;
            }
            final int idx = i;
            ImageView clone = newImage(overlay, iconUrl, size);
            float fromX = from.x - size / 2f;
            float fromY = from.y - size / 2f;
            clone.setX(fromX);
            clone.setY(fromY);
            clone.setScaleX(0.85f);
            clone.setScaleY(0.85f);
            clone.setAlpha(0.15f);
            clone.setElevation(20f + idx);
            overlay.addView(clone);

            // Tiny qty badge on clone head for multi-qty feel
            if (qtyLabel > 1 && idx < 6) {
                // keep visual clean — skip per-clone text for density
            }

            // Arc mid control point (outward bulge)
            float dx = to.x - from.x;
            float dy = to.y - from.y;
            float dist = (float) Math.hypot(dx, dy);
            float nx = dist > 1 ? -dy / dist : 0f;
            float ny = dist > 1 ? dx / dist : 0f;
            float bulge = Math.min(90f * density, dist * 0.28f) * ((idx % 2 == 0) ? 1f : -0.75f);
            final float midX = (from.x + to.x) / 2f + nx * bulge - size / 2f;
            final float midY = (from.y + to.y) / 2f + ny * bulge - Math.min(40f * density, dist * 0.12f) - size / 2f;
            final float endX = to.x - size / 2f;
            final float endY = to.y - size / 2f;

            long delay = (idx % 3) * 18L; // near-simultaneous
            long duration = 720L + (idx % 5) * 28L;

            ValueAnimator pathAnim = ValueAnimator.ofFloat(0f, 1f);
            pathAnim.setStartDelay(delay);
            pathAnim.setDuration(duration);
            pathAnim.setInterpolator(flight);
            pathAnim.addUpdateListener(a -> {
                float t = (float) a.getAnimatedValue();
                // Quadratic bezier
                float u = 1f - t;
                float x = u * u * fromX + 2 * u * t * midX + t * t * endX;
                float y = u * u * fromY + 2 * u * t * midY + t * t * endY;
                clone.setX(x);
                clone.setY(y);
                float scale = 0.9f + 0.35f * (float) Math.sin(t * Math.PI);
                if (t > 0.75f) {
                    scale *= (1f - (t - 0.75f) / 0.25f) * 0.55f + 0.45f;
                }
                clone.setScaleX(scale);
                clone.setScaleY(scale);
                float alpha = t < 0.12f ? t / 0.12f : (t > 0.82f ? (1f - t) / 0.18f : 1f);
                clone.setAlpha(Math.max(0f, Math.min(1f, alpha)));
                clone.setRotation((idx % 2 == 0 ? 1f : -1f) * t * (28f + (idx % 4) * 6f));
            });
            pathAnim.addListener(new AnimatorListenerAdapter() {
                @Override
                public void onAnimationEnd(Animator animation) {
                    // Landing pop
                    clone.animate()
                            .scaleX(1.15f).scaleY(1.15f)
                            .setDuration(90)
                            .withEndAction(() -> clone.animate()
                                    .scaleX(0.2f).scaleY(0.2f).alpha(0f)
                                    .setDuration(160)
                                    .withEndAction(() -> {
                                        remove(clone);
                                        left[0]--;
                                        if (left[0] <= 0 && onEnd != null) {
                                            try { onEnd.run(); } catch (Exception ignored) {}
                                        }
                                    })
                                    .start())
                            .start();
                }
            });
            pathAnim.start();
        }
    }

    /**
     * Premium room gift flight: reveal one large gift at the true screen center,
     * then send it only to the supplied occupied-recipient mic coordinates.
     *
     * A single recipient receives the same hero view as it shrinks into their mic.
     * Multiple recipients receive one small clone each, all launched from the center.
     * No decorative/empty-seat destinations or random side scatter are generated.
     */
    public static void centerToRecipients(
            @Nullable FrameLayout overlay,
            @Nullable String iconUrl,
            @Nullable List<PointF> destinations,
            long centerHoldMs,
            @Nullable Runnable onEnd
    ) {
        if (overlay == null || iconUrl == null || iconUrl.trim().isEmpty()
                || destinations == null || destinations.isEmpty()
                || overlay.getWidth() <= 0 || overlay.getHeight() <= 0) {
            if (onEnd != null) onEnd.run();
            return;
        }

        final List<PointF> targets = new ArrayList<>();
        for (PointF p : destinations) {
            if (p == null || p.x < 0f || p.y < 0f
                    || p.x > overlay.getWidth() || p.y > overlay.getHeight()) continue;
            boolean duplicate = false;
            for (PointF existing : targets) {
                if (Math.abs(existing.x - p.x) < 2f && Math.abs(existing.y - p.y) < 2f) {
                    duplicate = true;
                    break;
                }
            }
            if (!duplicate) targets.add(new PointF(p.x, p.y));
        }
        if (targets.isEmpty()) {
            if (onEnd != null) onEnd.run();
            return;
        }

        final float density = overlay.getResources().getDisplayMetrics().density;
        final int heroSize = Math.round(116f * density);
        final int flightSize = Math.round(54f * density);
        final View root = overlay.getRootView();
        final int[] rootLoc = new int[2];
        final int[] overlayLoc = new int[2];
        root.getLocationOnScreen(rootLoc);
        overlay.getLocationOnScreen(overlayLoc);
        final float centerX = rootLoc[0] + root.getWidth() * 0.5f - overlayLoc[0];
        final float centerY = rootLoc[1] + root.getHeight() * 0.5f - overlayLoc[1];

        final FrameLayout stage = new FrameLayout(overlay.getContext());
        stage.setClipChildren(false);
        stage.setClipToPadding(false);
        stage.setClickable(false);
        stage.setLayoutDirection(View.LAYOUT_DIRECTION_LTR);
        stage.setElevation(overlay.getElevation() + 42f * density);
        overlay.addView(stage, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        final View glow = new View(overlay.getContext());
        int glowSize = Math.round(166f * density);
        GradientDrawable glowBg = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[]{0x66FFD76A, 0x22FF9D35, 0x00FF9D35});
        glowBg.setShape(GradientDrawable.OVAL);
        glow.setBackground(glowBg);
        stage.addView(glow, new FrameLayout.LayoutParams(glowSize, glowSize));
        glow.setX(centerX - glowSize / 2f);
        glow.setY(centerY - glowSize / 2f);
        glow.setAlpha(0f);
        glow.setScaleX(0.45f);
        glow.setScaleY(0.45f);

        final ImageView hero = newImage(overlay, iconUrl, heroSize);
        stage.addView(hero, new FrameLayout.LayoutParams(heroSize, heroSize));
        hero.setX(centerX - heroSize / 2f);
        hero.setY(centerY - heroSize / 2f);
        hero.setAlpha(0f);
        hero.setScaleX(0.24f);
        hero.setScaleY(0.24f);

        try {
            overlay.setVisibility(View.VISIBLE);
            overlay.setClipChildren(false);
            overlay.setClipToPadding(false);
            overlay.bringToFront();

            AnimatorSet reveal = new AnimatorSet();
            reveal.playTogether(
                    ObjectAnimator.ofFloat(hero, View.ALPHA, 0f, 1f),
                    ObjectAnimator.ofFloat(hero, View.SCALE_X, 0.24f, 1.14f, 1f),
                    ObjectAnimator.ofFloat(hero, View.SCALE_Y, 0.24f, 1.14f, 1f),
                    ObjectAnimator.ofFloat(hero, View.ROTATION, -10f, 5f, 0f),
                    ObjectAnimator.ofFloat(glow, View.ALPHA, 0f, 0.82f, 0.48f),
                    ObjectAnimator.ofFloat(glow, View.SCALE_X, 0.45f, 1.12f),
                    ObjectAnimator.ofFloat(glow, View.SCALE_Y, 0.45f, 1.12f));
            reveal.setDuration(520L);
            reveal.setInterpolator(new OvershootInterpolator(1.05f));
            reveal.addListener(new AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(Animator animation) {
                    stage.postDelayed(() -> {
                        if (stage.getParent() == null) return;
                        if (targets.size() == 1) {
                            PointF target = targets.get(0);
                            AnimatorSet flight = new AnimatorSet();
                            flight.playTogether(
                                    ObjectAnimator.ofFloat(hero, View.X,
                                            centerX - heroSize / 2f, target.x - heroSize / 2f),
                                    ObjectAnimator.ofFloat(hero, View.Y,
                                            centerY - heroSize / 2f, target.y - heroSize / 2f),
                                    ObjectAnimator.ofFloat(hero, View.SCALE_X, 1f, 0.78f, 0.46f),
                                    ObjectAnimator.ofFloat(hero, View.SCALE_Y, 1f, 0.78f, 0.46f),
                                    ObjectAnimator.ofFloat(hero, View.ROTATION, 0f, 7f, 0f),
                                    ObjectAnimator.ofFloat(hero, View.ALPHA, 1f, 1f, 0.18f),
                                    ObjectAnimator.ofFloat(glow, View.ALPHA, 0.48f, 0f));
                            flight.setDuration(760L);
                            flight.setInterpolator(new PathInterpolator(0.22f, 0.72f, 0.28f, 1f));
                            flight.addListener(new AnimatorListenerAdapter() {
                                @Override public void onAnimationEnd(Animator a) {
                                    remove(stage);
                                    if (onEnd != null) onEnd.run();
                                }
                                @Override public void onAnimationCancel(Animator a) {
                                    remove(stage);
                                    if (onEnd != null) onEnd.run();
                                }
                            });
                            flight.start();
                            return;
                        }

                        hero.animate().alpha(0f).scaleX(0.72f).scaleY(0.72f)
                                .setDuration(150L).start();
                        glow.animate().alpha(0f).setDuration(180L).start();
                        final int[] remaining = {targets.size()};
                        for (int i = 0; i < targets.size(); i++) {
                            final int targetIndex = i;
                            final PointF target = targets.get(targetIndex);
                            final ImageView copy = newImage(overlay, iconUrl, flightSize);
                            stage.addView(copy, new FrameLayout.LayoutParams(flightSize, flightSize));
                            copy.setX(centerX - flightSize / 2f);
                            copy.setY(centerY - flightSize / 2f);
                            copy.setAlpha(1f);
                            copy.setScaleX(0.96f);
                            copy.setScaleY(0.96f);
                            copy.setElevation(55f * density);
                            ValueAnimator path = ValueAnimator.ofFloat(0f, 1f);
                            path.setStartDelay(targetIndex * 28L);
                            path.setDuration(700L);
                            path.setInterpolator(new PathInterpolator(0.22f, 0.72f, 0.28f, 1f));
                            path.addUpdateListener(a -> {
                                float t = (float) a.getAnimatedValue();
                                copy.setX(centerX + (target.x - centerX) * t - flightSize / 2f);
                                copy.setY(centerY + (target.y - centerY) * t - flightSize / 2f);
                                float scale = 0.96f - 0.48f * t;
                                copy.setScaleX(scale);
                                copy.setScaleY(scale);
                                copy.setAlpha(t < 0.82f ? 1f : Math.max(0.12f, 1f - (t - 0.82f) * 4.2f));
                                copy.setRotation((targetIndex % 2 == 0 ? 1f : -1f) * 8f * t);
                            });
                            path.addListener(new AnimatorListenerAdapter() {
                                @Override public void onAnimationEnd(Animator a) {
                                    remove(copy);
                                    remaining[0]--;
                                    if (remaining[0] == 0) {
                                        remove(stage);
                                        if (onEnd != null) onEnd.run();
                                    }
                                }
                                @Override public void onAnimationCancel(Animator a) {
                                    remove(copy);
                                    remaining[0]--;
                                    if (remaining[0] == 0) {
                                        remove(stage);
                                        if (onEnd != null) onEnd.run();
                                    }
                                }
                            });
                            path.start();
                        }
                    }, Math.max(260L, Math.min(900L, centerHoldMs)));
                }
                @Override public void onAnimationCancel(Animator animation) {
                    remove(stage);
                    if (onEnd != null) onEnd.run();
                }
            });
            reveal.start();
        } catch (OutOfMemoryError | RuntimeException error) {
            remove(stage);
            android.util.Log.w("GiftFlyAnimator", "Center-to-recipient gift effect skipped safely", error);
            if (onEnd != null) onEnd.run();
        }
    }

    /** Floating gold "37x" near combos (matches Mikoo left multiplier). */
    public static void showComboBurst(
            @Nullable FrameLayout overlay,
            int combo,
            @Nullable PointF at,
            @Nullable Runnable onEnd
    ) {
        if (overlay == null || combo < 1) {
            if (onEnd != null) onEnd.run();
            return;
        }
        float density = overlay.getResources().getDisplayMetrics().density;
        int w = Math.max(overlay.getWidth(),
                overlay.getResources().getDisplayMetrics().widthPixels);
        int h = Math.max(overlay.getHeight(),
                overlay.getResources().getDisplayMetrics().heightPixels);
        PointF p = at != null ? at : new PointF(w * 0.14f, h * 0.62f);

        TextView tv = new TextView(overlay.getContext());
        tv.setText(combo + "x");
        tv.setTextColor(0xFFFFE082);
        tv.setTextSize(28f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setShadowLayer(6f, 0f, 2f, 0xE0000000);
        tv.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT));
        tv.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
        tv.setX(Math.max(8f * density, p.x - tv.getMeasuredWidth() / 2f));
        tv.setY(p.y - tv.getMeasuredHeight() / 2f);
        tv.setAlpha(0f);
        tv.setScaleX(0.4f);
        tv.setScaleY(0.4f);
        overlay.addView(tv);
        overlay.setVisibility(View.VISIBLE);
        overlay.bringToFront();

        tv.animate()
                .alpha(1f)
                .scaleX(1.15f)
                .scaleY(1.15f)
                .setDuration(220)
                .setInterpolator(new OvershootInterpolator())
                .withEndAction(() -> tv.animate()
                        .scaleX(1f).scaleY(1f)
                        .setDuration(120)
                        .withEndAction(() -> tv.postDelayed(() -> tv.animate()
                                .alpha(0f)
                                .translationYBy(-28f * density)
                                .setDuration(480)
                                .setInterpolator(new DecelerateInterpolator())
                                .withEndAction(() -> {
                                    remove(tv);
                                    if (onEnd != null) onEnd.run();
                                })
                                .start(), 900))
                        .start())
                .start();
    }

    public static PointF centerOf(View view) {
        if (view == null) return new PointF(0f, 0f);
        int[] loc = new int[2];
        view.getLocationOnScreen(loc);
        return new PointF(loc[0] + view.getWidth() / 2f, loc[1] + view.getHeight() / 2f);
    }

    public static PointF centerInOverlay(FrameLayout overlay, View target) {
        PointF screen = centerOf(target);
        int[] overlayLoc = new int[2];
        overlay.getLocationOnScreen(overlayLoc);
        return new PointF(screen.x - overlayLoc[0], screen.y - overlayLoc[1]);
    }

    public static void pulseTarget(@Nullable View target) {
        if (target == null) return;
        target.animate().cancel();
        target.setScaleX(1f);
        target.setScaleY(1f);
        target.animate()
                .scaleX(1.14f).scaleY(1.14f)
                .setDuration(160)
                .setInterpolator(new OvershootInterpolator())
                .withEndAction(() -> target.animate().scaleX(1f).scaleY(1f).setDuration(150).start())
                .start();
    }

    private static ImageView newImage(ViewGroup overlay, @Nullable String iconUrl, int size) {
        ImageView icon = new ImageView(overlay.getContext());
        icon.setLayoutParams(new FrameLayout.LayoutParams(size, size));
        icon.setScaleType(ImageView.ScaleType.FIT_CENTER);
        if (iconUrl != null && !iconUrl.isEmpty()) {
            try {
                Glide.with(overlay.getContext().getApplicationContext())
                        .load(AssetCatalog.absoluteUrl(iconUrl))
                        .placeholder(ImagePlaceholder.gift())
                        .error(ImagePlaceholder.gift())
                        .into(icon);
            } catch (Throwable e) {
                icon.setImageResource(ImagePlaceholder.gift());
            }
        } else {
            icon.setImageResource(ImagePlaceholder.gift());
        }
        return icon;
    }

    private static void remove(@Nullable View v) {
        if (v == null) return;
        if (v.getParent() instanceof ViewGroup parent) {
            parent.removeView(v);
        }
    }
}
