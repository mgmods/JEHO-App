package com.Dramizo.Series.util;

import android.animation.ValueAnimator;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.text.SpannableStringBuilder;
import android.text.TextPaint;
import android.text.style.CharacterStyle;
import android.text.style.UpdateAppearance;
import android.view.View;
import android.widget.TextView;

import com.Dramizo.Series.R;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Renders room-chat mention tokens as the mentioned account's own display name.
 * The invisible token delimiters are removed before drawing; no @ prefix is shown.
 */
public final class RoomMentionText {
    public static final String START = "\u2060";
    public static final String END = "\u2063";
    public static final String SEPARATOR = "\u2062";

    private RoomMentionText() {}

    public static String token(String userId, String displayName) {
        String name = displayName == null ? "" : displayName.trim();
        String id = userId == null ? "" : userId.trim();
        return name.isEmpty() ? "" : START + id + SEPARATOR + name + END + " ";
    }

    public static void setText(
            TextView view,
            String raw,
            Map<String, Map<String, Object>> stylesByName) {
        setText(view, raw, stylesByName, null);
    }

    /**
     * Renders complete and legacy/truncated mention tokens. A damaged token must
     * never leak the internal account UUID into the public room chat.
     */
    public static void setText(
            TextView view,
            String raw,
            Map<String, Map<String, Object>> stylesByName,
            Map<String, String> displayNamesById) {
        if (view == null) return;
        Object previous = view.getTag(R.id.tag_vip_name_animator);
        if (previous instanceof ValueAnimator) {
            ((ValueAnimator) previous).cancel();
            view.setTag(R.id.tag_vip_name_animator, null);
        }

        String source = raw == null ? "" : raw;
        SpannableStringBuilder rendered = new SpannableStringBuilder();
        List<MentionSpan> animated = new ArrayList<>();
        long animationDuration = 3200L;
        int cursor = 0;
        while (cursor < source.length()) {
            int start = source.indexOf(START, cursor);
            if (start < 0) {
                rendered.append(source.substring(cursor));
                break;
            }
            rendered.append(source, cursor, start);
            int nameStart = start + START.length();
            int end = source.indexOf(END, nameStart);
            int separator = source.indexOf(SEPARATOR, nameStart);
            String userId = separator >= 0 && (end < 0 || separator < end)
                    ? source.substring(nameStart, separator).trim() : "";

            String name;
            if (end >= 0) {
                name = source.substring(
                        separator >= 0 && separator < end
                                ? separator + SEPARATOR.length() : nameStart,
                        end).trim();
                cursor = end + END.length();
            } else {
                // Old RTC payloads may lose the closing marker. Resolve the ID
                // against room/profile cache, and consume only the matched name.
                String resolved = userId.isEmpty() || displayNamesById == null
                        ? null : displayNamesById.get(userId);
                int nameStartAfterSeparator = separator >= 0
                        ? separator + SEPARATOR.length() : nameStart;
                if (resolved != null && !resolved.trim().isEmpty()) {
                    name = resolved.trim();
                    String remainder = source.substring(nameStartAfterSeparator);
                    cursor = remainder.startsWith(name)
                            ? nameStartAfterSeparator + name.length()
                            : source.length();
                } else if (separator >= 0) {
                    String remainder = source.substring(nameStartAfterSeparator);
                    int split = firstWhitespace(remainder);
                    if (split > 0) {
                        name = remainder.substring(0, split);
                        cursor = nameStartAfterSeparator + split;
                    } else {
                        name = "مستخدم";
                        cursor = source.length();
                    }
                } else {
                    name = resolved == null || resolved.trim().isEmpty()
                            ? "مستخدم" : resolved.trim();
                    cursor = source.length();
                }
            }
            if (name.isEmpty()) name = "مستخدم";
            int spanStart = rendered.length();
            rendered.append(name);
            int spanEnd = rendered.length();
            Map<String, Object> style = null;
            if (stylesByName != null && !userId.isEmpty()) style = stylesByName.get("id:" + userId);
            if (style == null && stylesByName != null) style = stylesByName.get(key(name));
            MentionSpan span = new MentionSpan(style, name);
            rendered.setSpan(span, spanStart, spanEnd, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (span.isAnimated()) {
                animated.add(span);
                animationDuration = Math.max(animationDuration, span.duration());
            }
        }

        view.setText(rendered);
        if (!animated.isEmpty()) {
            final List<MentionSpan> spans = animated;
            ValueAnimator animator = ValueAnimator.ofFloat(0f, 1f);
            animator.setDuration(animationDuration);
            animator.setRepeatCount(ValueAnimator.INFINITE);
            animator.addUpdateListener(value -> {
                float phase = (Float) value.getAnimatedValue();
                for (MentionSpan span : spans) span.setPhase(phase);
                view.invalidate();
            });
            view.setTag(R.id.tag_vip_name_animator, animator);
            view.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                @Override public void onViewAttachedToWindow(View attached) { }

                @Override public void onViewDetachedFromWindow(View detached) {
                    Object current = view.getTag(R.id.tag_vip_name_animator);
                    if (current == animator) {
                        animator.cancel();
                        view.setTag(R.id.tag_vip_name_animator, null);
                    }
                    view.removeOnAttachStateChangeListener(this);
                }
            });
            animator.start();
        }
    }

    private static int firstWhitespace(String value) {
        if (value == null) return -1;
        for (int i = 0; i < value.length(); i++) {
            if (Character.isWhitespace(value.charAt(i))) return i;
        }
        return -1;
    }

    public static List<String> mentionedUserIds(String raw) {
        List<String> ids = new ArrayList<>();
        if (raw == null || raw.isEmpty()) return ids;
        int cursor = 0;
        while (cursor < raw.length()) {
            int start = raw.indexOf(START, cursor);
            if (start < 0) break;
            int nameStart = start + START.length();
            int end = raw.indexOf(END, nameStart);
            int separator = raw.indexOf(SEPARATOR, nameStart);
            if (separator >= 0 && (end < 0 || separator < end)) {
                String id = raw.substring(nameStart, separator).trim();
                if (!id.isEmpty() && !ids.contains(id)) ids.add(id);
            } else if (end < 0) {
                String tail = raw.substring(nameStart);
                int split = firstWhitespace(tail);
                String id = (split >= 0 ? tail.substring(0, split) : tail).trim();
                if (!id.isEmpty() && !ids.contains(id)) ids.add(id);
            }
            if (end < 0) break;
            cursor = end + END.length();
        }
        return ids;
    }

    public static String key(String name) {
        return name == null ? "" : name.trim().toLowerCase(Locale.ROOT);
    }

    private static final class MentionSpan extends CharacterStyle implements UpdateAppearance {
        private final Map<String, Object> style;
        private final String text;
        private float phase;

        MentionSpan(Map<String, Object> style, String text) {
            this.style = style;
            this.text = text == null ? "" : text;
        }

        boolean isAnimated() {
            return enabled() && "animated".equalsIgnoreCase(string("mode", "solid"));
        }

        private boolean enabled() {
            return Boolean.TRUE.equals(style == null ? null : style.get("enabled"))
                    || "true".equalsIgnoreCase(string("enabled", "false"));
        }

        long duration() {
            double speed = 1d;
            try { speed = Double.parseDouble(String.valueOf(style.get("speed"))); }
            catch (Exception ignored) { }
            speed = Math.max(0.6d, Math.min(1.8d, speed));
            return Math.max(1200L, Math.round(3200d * speed));
        }

        void setPhase(float phase) {
            this.phase = phase;
        }

        @Override
        public void updateDrawState(TextPaint paint) {
            paint.setShader(null);
            paint.clearShadowLayer();
            paint.setAlpha(255);
            paint.setFakeBoldText(true);
            paint.setTextSize(paint.getTextSize() * 1.045f);
            if (!enabled()) return;
            int c1 = color("color1", 0xFFD946EF);
            int c2 = color("color2", 0xFF8B5CF6);
            int c3 = color("color3", 0xFF22D3EE);
            boolean glow = Boolean.TRUE.equals(style == null ? null : style.get("glow"))
                    || "true".equalsIgnoreCase(string("glow", "false"));
            if (glow) paint.setShadowLayer(2.5f, 0f, 0f, c2);

            String mode = string("mode", "solid");
            String animation = string("animation", "rainbow");
            if ("solid".equalsIgnoreCase(mode)) {
                paint.setColor(c1);
                return;
            }
            if ("animated".equalsIgnoreCase(mode) && "pulse".equalsIgnoreCase(animation)) {
                paint.setColor(c1);
                paint.setAlpha(Math.round(180f + 75f * (0.5f + 0.5f * (float) Math.sin(phase * Math.PI * 2f))));
                return;
            }

            float width = Math.max(paint.getTextSize(), paint.measureText(text));
            LinearGradient gradient = new LinearGradient(
                    0f, 0f, width, 0f,
                    new int[]{c1, c2, c3}, null, Shader.TileMode.CLAMP);
            if ("animated".equalsIgnoreCase(mode)) {
                Matrix matrix = new Matrix();
                matrix.setTranslate(-width + phase * width * 2f, 0f);
                gradient.setLocalMatrix(matrix);
            }
            paint.setShader(gradient);
        }

        private int color(String key, int fallback) {
            try { return Color.parseColor(string(key, "")); }
            catch (Exception ignored) { return fallback; }
        }

        private String string(String key, String fallback) {
            Object value = style == null ? null : style.get(key);
            String text = value == null ? "" : String.valueOf(value).trim();
            return text.isEmpty() ? fallback : text;
        }
    }
}
