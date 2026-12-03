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
        String name = cleanMentionName(displayName);
        String id = userId == null ? "" : userId.trim();
        return name.isEmpty() ? "" : START + id + SEPARATOR + name + END + " ";
    }

    /** A mention is presented as a person's display name, never as an @handle or transport ID. */
    private static String cleanMentionName(String value) {
        if (value == null) return "";
        String name = value.trim().replaceAll("^[\\s@]+", "");
        return stripInvisibleControls(name).trim();
    }

    public static void setText(
            TextView view,
            String raw,
            Map<String, Map<String, Object>> stylesByName) {
        setText(view, raw, stylesByName, java.util.Collections.emptyMap());
    }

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

        String source = normalizeTransportMarkers(raw == null ? "" : raw);
        // Some room-chat transports serialize the invisible mention delimiters as
        // literal unicode escape text (\u2060 / \u2062 / \u2063). Decode those
        // before parsing so neither the escape code nor the account ID can appear
        // beside the mentioned display name in the chat line.
        // Legacy producers may have already flattened a mention into UUID text.
        // If the current room snapshot knows that UUID, replace it with the display
        // name before rendering. No @, UUID, delimiter, or protocol marker is shown.
        if (displayNamesById != null && !displayNamesById.isEmpty()) {
            for (Map.Entry<String, String> entry : displayNamesById.entrySet()) {
                String id = entry.getKey() == null ? "" : entry.getKey().trim();
                String name = entry.getValue() == null ? "" : entry.getValue().trim();
                if (id.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
                        && !name.isEmpty()) {
                    source = source.replace(id, name);
                }
            }
        }
        // A malformed/legacy message may contain a raw account UUID outside a complete
        // mention token. UUIDs are transport identifiers, not chat text: never display them.
        source = source.replaceAll(
                "(?i)\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b",
                "");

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
            if (end < 0) {
                // Never leak an incomplete internal token / UUID into the public chat.
                // Recover the display name but preserve any readable message suffix after it.
                if (separator >= nameStart) {
                    String userId = source.substring(nameStart, separator).trim();
                    String suffix = source.substring(separator + SEPARATOR.length());
                    String recoveredName = displayNamesById == null ? null : displayNamesById.get(userId);
                    if (recoveredName != null && !recoveredName.trim().isEmpty()) {
                        String safeName = cleanMentionName(recoveredName);
                        appendMention(rendered, animated, safeName,
                                stylesByName == null ? null : stylesByName.get("id:" + userId));
                        if (suffix.startsWith(safeName)) {
                            rendered.append(suffix.substring(safeName.length()));
                        } else {
                            rendered.append(suffix);
                        }
                    } else {
                        // The opaque ID is discarded, while the message text remains visible.
                        rendered.append(suffix);
                    }
                }
                break;
            }
            if (separator < nameStart || separator >= end) {
                // Malformed token: discard it rather than rendering its opaque ID.
                cursor = end + END.length();
                continue;
            }
            String userId = source.substring(nameStart, separator).trim();
            String name = cleanMentionName(
                    source.substring(separator + SEPARATOR.length(), end));
            if (name.isEmpty() && displayNamesById != null) {
                name = cleanMentionName(displayNamesById.get(userId));
            }
            if (!name.isEmpty()) {
                Map<String, Object> style = null;
                if (stylesByName != null && !userId.isEmpty()) style = stylesByName.get("id:" + userId);
                if (style == null && stylesByName != null) style = stylesByName.get(key(name));
                appendMention(rendered, animated, name.trim(), style);
            }
            cursor = end + END.length();
        }

        // Final public-chat safety pass: mention protocol characters and UUID-shaped
        // identifiers are transport metadata only. Never let them leak into the visible
        // room message when an older/malformed producer bypassed the normal token parser.
        stripTransportMetadata(rendered);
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

    private static void appendMention(
            SpannableStringBuilder rendered,
            List<MentionSpan> animated,
            String name,
            Map<String, Object> style) {
        int start = rendered.length();
        rendered.append(name);
        int end = rendered.length();
        MentionSpan span = new MentionSpan(style, name);
        rendered.setSpan(span, start, end, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        if (span.isAnimated()) animated.add(span);
    }

    private static String normalizeTransportMarkers(String value) {
        if (value == null || value.isEmpty()) return "";
        String normalized = value;
        // Handle ordinary and double-escaped JSON payloads, including uppercase U.
        normalized = normalized.replace("\\\\u2060", START)
                .replace("\\\\u2062", SEPARATOR)
                .replace("\\\\u2063", END)
                .replace("\\u2060", START)
                .replace("\\u2062", SEPARATOR)
                .replace("\\u2063", END)
                .replace("\\\\U2060", START)
                .replace("\\\\U2062", SEPARATOR)
                .replace("\\\\U2063", END)
                .replace("\\U2060", START)
                .replace("\\U2062", SEPARATOR)
                .replace("\\U2063", END);
        // A few older WebView/Zego paths HTML-escape format characters.
        normalized = normalized.replace("&#8288;", START)
                .replace("&#8290;", SEPARATOR)
                .replace("&#8291;", END)
                .replace("&#x2060;", START)
                .replace("&#x2062;", SEPARATOR)
                .replace("&#x2063;", END)
                .replace("&#X2060;", START)
                .replace("&#X2062;", SEPARATOR)
                .replace("&#X2063;", END);
        return normalized;
    }

    private static void stripTransportMetadata(SpannableStringBuilder rendered) {
        if (rendered == null || rendered.length() == 0) return;
        String cleaned = stripInvisibleControls(rendered.toString());
        if (!cleaned.contentEquals(rendered)) rendered.replace(0, rendered.length(), cleaned);
        // UUIDs and protocol delimiters are handled by the token parser above.
    }

    /** Remove invisible transport/bidi controls while preserving readable line breaks,
     * tabs and the zero-width joiner used by compound emoji. */
    private static String stripInvisibleControls(String value) {
        if (value == null || value.isEmpty()) return "";
        StringBuilder safe = new StringBuilder(value.length());
        for (int offset = 0; offset < value.length();) {
            int cp = value.codePointAt(offset);
            offset += Character.charCount(cp);
            int type = Character.getType(cp);
            boolean readableWhitespace = cp == '\n' || cp == '\r' || cp == '\t';
            boolean emojiJoiner = cp == 0x200D;
            if (readableWhitespace || emojiJoiner) {
                safe.appendCodePoint(cp);
            } else if (type != Character.CONTROL && type != Character.FORMAT
                    && cp != 0x2060 && cp != 0x2062 && cp != 0x2063) {
                safe.appendCodePoint(cp);
            }
        }
        return safe.toString();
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
            if (separator >= nameStart && (end < 0 || separator < end)) {
                String id = raw.substring(nameStart, separator).trim();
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
