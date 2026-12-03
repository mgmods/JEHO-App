package com.Dramizo.Series.service;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.widget.Toast;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.app.ServiceCompat;
import androidx.core.content.LocusIdCompat;
import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.drawable.IconCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.annotation.OptIn;

import com.Dramizo.Series.AuraLiveApp;
import com.Dramizo.Series.R;
import com.Dramizo.Series.data.remote.dto.RoomDtos;
import com.Dramizo.Series.di.AppContainer;
import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.voiceroom.VoiceRoomActivity;
import com.Dramizo.Series.realtime.RealtimeClient;
import com.Dramizo.Series.util.ApiCall;
import com.Dramizo.Series.util.AssetCatalog;
import com.Dramizo.Series.rtc.RoomAudioSession;
import com.Dramizo.Series.rtc.RoomRtcEngine;
import com.Dramizo.Series.zego.ZegoEngineManager;
import com.google.gson.JsonObject;

@OptIn(markerClass = UnstableApi.class)
public class VoiceRoomForegroundService extends Service {
    public static final String CHANNEL_ID = "auralive_active_room_pro";
    public static final String BUBBLE_CHANNEL_ID = "auralive_room_bubble";
    private static final int NOTIFICATION_ID = 7301;
    private static final int BUBBLE_NOTIFICATION_ID = 7302;
    private static final int SUMMON_NOTIFICATION_ID = 7303;
    private static final int SEAT_INVITE_NOTIFICATION_ID = 7304;
    private static final String ACTION_START = "room.service.START";
    private static final String ACTION_LEAVE = "room.service.LEAVE";
    private static final String ACTION_TOGGLE_MIC = "room.service.TOGGLE_MIC";
    private static final String ACTION_TOGGLE_SPEAKER = "room.service.TOGGLE_SPEAKER";
    private static final String ACTION_UI_ATTACHED = "room.service.UI_ATTACHED";
    private static final String ACTION_UI_EXIT = "room.service.UI_EXIT";
    private static final String EXTRA_ROOM_ID = "roomId";
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_COVER = "cover";
    private static final String EXTRA_MUSIC_URL = "musicUrl";
    private static final String EXTRA_MUSIC_STATUS = "musicStatus";
    private static final String EXTRA_MUSIC_POSITION = "musicPosition";
    private static final String EXTRA_MUSIC_STARTED_AT = "musicStartedAt";
    private static final String PREFS = "active_voice_room";
    private final Handler main = new Handler(Looper.getMainLooper());
    private String roomId;
    private String roomTitle;
    private String roomCoverUrl;
    private ExoPlayer musicPlayer;
    // Last room music gain from the room controls; speaker mute is a local output override.
    private float roomMusicVolume = 1f;
    private static volatile VoiceRoomForegroundService activeInstance;
    private static volatile boolean externalCaptureMusicSuspended;
    private static volatile ExoPlayer offeredMusicPlayer;
    private static volatile String offeredRoomId;
    private static volatile String offeredMusicUrl;
    private static volatile String offeredPlayableUrl;
    private static volatile String offeredMusicStatus;
    private static volatile String returnedMusicSourceUrl;
    private static volatile String returnedMusicPlayableUrl;
    private static volatile String returnedMusicStatus;
    private int musicNetworkRetryAttempts;

    /**
     * Keeps the foreground decoder alive through transient audio-route/focus interruptions.
     * This is intentionally media-only: it never changes the RTC microphone or seat state.
     */
    private final Runnable musicPlaybackWatchdog = new Runnable() {
        @Override public void run() {
            if (stopping || roomId == null || roomId.isEmpty()) return;
            if ("playing".equalsIgnoreCase(activeMusicStatus)
                    && !externalCaptureMusicPaused && !externalCaptureMusicSuspended) {
                try {
                    if (musicPlayer != null
                            && musicPlayer.getPlaybackState() == Player.STATE_READY
                            && !musicPlayer.isPlaying()) {
                        musicPlayer.play();
                    } else if (activeMusicUrl != null
                            && activeMusicUrl.regionMatches(true, 0, "local://", 0, 8)) {
                        RoomRtcEngine rtc = RoomRtcEngine.getInstance();
                        if (rtc.hasLocalMusicPlayer() && !rtc.isLocalMusicPlaying()) {
                            rtc.resumeLocalMusic();
                        }
                    }
                } catch (Throwable t) {
                    android.util.Log.w("VoiceRoomMusic", "FGS playback watchdog failed", t);
                }
            }
            // Keep the watchdog alive for the lifetime of the service so it can
            // also catch a playback interruption that happens after a pause/reconnect.
            if (!stopping) {
                main.postDelayed(this, 1_500L);
            }
        }
    };

    private final Player.Listener musicStateListener = new Player.Listener() {
        @Override public void onPlaybackStateChanged(int playbackState) {
            if (playbackState == Player.STATE_READY) {
                musicNetworkRetryAttempts = 0;
                if ("playing".equalsIgnoreCase(activeMusicStatus)
                        && musicPlayer != null && musicPlayer.getPlayWhenReady()) {
                    handoffMusicReady = true;
                }
            }
        }
        @Override public void onIsPlayingChanged(boolean isPlaying) {
            handoffMusicPlaying = isPlaying;
            if (isPlaying) handoffMusicReady = true;
        }
        @Override public void onPlayerError(androidx.media3.common.PlaybackException error) {
            handoffMusicReady = false;
            handoffMusicPlaying = false;
            scheduleTransientMusicRetry(error);
        }
    };
    private String activeMusicUrl;
    private String activeMusicPlayableUrl;
    private String activeMusicStatus;
    private boolean musicResolveInProgress;
    // External voice-note capture temporarily pauses only this device's room music.
    private boolean externalCaptureMusicPaused;
    private int localMixRecoveryAttempts;
    private final Runnable localMixRecovery = new Runnable() {
        @Override public void run() {
            if (stopping || roomId == null
                    || activeMusicUrl == null
                    || !activeMusicUrl.regionMatches(true, 0, "local://", 0, 8)
                    || !"playing".equalsIgnoreCase(activeMusicStatus)
                    || externalCaptureMusicPaused || externalCaptureMusicSuspended) {
                localMixRecoveryAttempts = 0;
                return;
            }
            try {
                RoomRtcEngine rtc = RoomRtcEngine.getInstance();
                if (rtc.hasLocalMusicPlayer() && !rtc.isLocalMusicPlaying()) {
                    rtc.resumeLocalMusic();
                }
            } catch (Throwable ignored) {
            }
            localMixRecoveryAttempts++;
            if (localMixRecoveryAttempts < 8) {
                main.postDelayed(this, 750L);
            } else {
                localMixRecoveryAttempts = 0;
            }
        }
    };
    private static volatile String handoffRoomId;
    private static volatile String handoffMusicUrl;
    private static volatile boolean handoffMusicReady;
    private static volatile boolean handoffMusicPlaying;
    private boolean stopping;
    private android.graphics.Bitmap coverBitmap;

    private final ZegoEngineManager.RoomListener rtcListener =
            new ZegoEngineManager.RoomListener() {
                @Override public void onRoomStateChanged(String id, int state) {}
                @Override public void onStreamAdded(String streamId) {
                    String mine = RoomRtcEngine.audioStreamId(
                            RoomRtcEngine.getInstance().getCurrentUserId());
                    // Play every remote stream including host (_host) — needed while minimized.
                    if (streamId != null && !streamId.equals(mine)) {
                        // Preserve the user's speaker-mute choice while the room is minimized.
                        // Zego will skip pulling while muted; LiveKit remains auto-subscribed
                        // but its output route stays muted.
                        RoomRtcEngine.getInstance().startPlayingAudio(streamId);
                    }
                }
                @Override public void onStreamRemoved(String streamId) {
                    RoomRtcEngine.getInstance().stopPlaying(streamId);
                }
            };

    private final RealtimeClient.RoomListener realtimeListener =
            new RealtimeClient.RoomListener() {
                @Override
                public void onRoomEvent(String id, String event, JsonObject payload,
                                        String fromUserId, String fromUsername) {
                    if (roomId == null || !roomId.equals(id) || event == null) return;
                    if ("chat:message".equals(event) || "room:chat".equals(event)) {
                        bufferChatWhileMinimized(payload, fromUserId, fromUsername);
                        return;
                    }
                    if ("room:chat_cleared".equals(event)) {
                        // Even while UI is closed: wipe on-device cache so reopen is empty.
                        long stamp = 0L;
                        if (payload != null && payload.has("chatClearedAt")
                                && !payload.get("chatClearedAt").isJsonNull()) {
                            try {
                                stamp = java.time.Instant.parse(
                                        payload.get("chatClearedAt").getAsString()).toEpochMilli();
                            } catch (Exception ignored) {
                            }
                        }
                        if (stamp > 0) {
                            com.Dramizo.Series.util.RoomChatMemory.clear(roomId, stamp);
                        } else {
                            com.Dramizo.Series.util.RoomChatMemory.clear(roomId);
                        }
                        return;
                    }
                    if ("room:music".equals(event)) {
                        String url = string(payload, "url");
                        String status = string(payload, "status");
                        long position = number(payload, "positionMs");
                        String startedAt = string(payload, "startedAt");
                        main.post(() -> applyMusic(url, status, position, startedAt));
                        return;
                    }
                    if ("room:music_volume".equals(event)) {
                        float volume = 1f;
                        try {
                            if (payload != null && payload.has("volume") && !payload.get("volume").isJsonNull()) {
                                volume = payload.get("volume").getAsFloat();
                            }
                        } catch (Exception ignored) { }
                        final float nextVolume = Math.max(0f, Math.min(1f, volume));
                        main.post(() -> {
                            roomMusicVolume = nextVolume;
                            applyRoomMusicOutputVolume();
                        });
                        return;
                    }
                    if ("room:summon".equals(event)) {
                        // Host is calling everyone back — including minimized guests.
                        String msg = string(payload, "message");
                        if (msg == null || msg.isEmpty()) {
                            msg = "صاحب الغرفة يستدعيك — ارجع للغرفة";
                        }
                        final String text = msg;
                        main.post(() -> postSummonAlert(text));
                        return;
                    }
                    if ("room:kicked".equals(event) || "room:banned".equals(event)) {
                        String target = string(payload, "userId");
                        String me = com.Dramizo.Series.presentation.common.ContainerProvider
                                .from(VoiceRoomForegroundService.this)
                                .getSessionManager()
                                .getUserId();
                        if (me != null && target != null
                                && me.trim().equalsIgnoreCase(target.trim())) {
                            final String toast =
                                    "room:banned".equals(event)
                                            ? "تم حظرك من الغرفة"
                                            : "تم طردك من الغرفة";
                            main.post(() -> {
                                Toast.makeText(
                                                VoiceRoomForegroundService.this,
                                                toast,
                                                Toast.LENGTH_LONG)
                                        .show();
                                leaveRoom(roomId);
                            });
                        }
                        return;
                    }
                    if ("room:seat_invited".equals(event)) {
                        String target = string(payload, "userId");
                        // Targeted invite — only alert when this device's room is in background.
                        main.post(() -> postSeatInviteAlert(target));
                    }
                }
                @Override public void onUserJoined(String id, String userId, String username) {}
                @Override public void onUserLeft(String id, String userId) {}
                @Override public void onConnected() {}
                @Override public void onDisconnected() {}
            };

    /** Keep chat while UI is destroyed/minimized so re-open doesn't look emptied. */
    private void bufferChatWhileMinimized(JsonObject payload, String fromUserId, String fromUsername) {
        if (roomId == null || payload == null) return;
        String text = string(payload, "text");
        if (text == null || text.isEmpty()) return;
        String name = string(payload, "name");
        if (name == null) name = string(payload, "displayName");
        if (name == null) name = fromUsername != null ? fromUsername : "مستخدم";
        String uid = string(payload, "userId");
        if (uid == null) uid = fromUserId;
        com.Dramizo.Series.util.RoomChatMemory.append(roomId,
                new com.Dramizo.Series.util.RoomChatMemory.Line(
                        name,
                        text,
                        (int) number(payload, "vipLevel"),
                        (int) number(payload, "userLevel"),
                        string(payload, "frameUrl"),
                        uid,
                        string(payload, "avatarUrl"),
                        null,
                        number(payload, "wealthScore"),
                        number(payload, "charmScore")));
    }

    /** High-priority alert + reopen when host summons while room is minimized. */
    private void postSummonAlert(String message) {
        PendingIntent openIntent = openRoomIntent();
        Notification notification = new NotificationCompat.Builder(this, BUBBLE_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_jeho)
                .setContentTitle(roomTitle != null ? roomTitle : "الغرفة الصوتية")
                .setContentText(message)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(message))
                .setContentIntent(openIntent)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .build();
        try {
            NotificationManagerCompat.from(this).notify(SUMMON_NOTIFICATION_ID, notification);
        } catch (RuntimeException ignored) {
        }
        try {
            Intent open = new Intent(this, VoiceRoomActivity.class)
                    .putExtra(VoiceRoomActivity.EXTRA_ROOM_ID, roomId)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                            | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                            | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(open);
        } catch (RuntimeException ignored) {
            // Notification still lets the user return manually.
        }
    }

    /** Mic invite while minimized — open room and surface the accept dialog. */
    private void postSeatInviteAlert(String targetUserId) {
        String myId = null;
        try {
            myId = ((AuraLiveApp) getApplication()).getContainer()
                    .getSessionManager().getUserId();
        } catch (Exception ignored) {
        }
        if (myId == null || targetUserId == null || !myId.equals(targetUserId)) return;
        if (VoiceRoomActivity.isRoomUiVisible()) return;
        String message = "دعوة إلى المايك — اضغط للقبول أو الرفض";
        Intent open = new Intent(this, VoiceRoomActivity.class)
                .putExtra(VoiceRoomActivity.EXTRA_ROOM_ID, roomId)
                .putExtra(VoiceRoomActivity.EXTRA_PENDING_SEAT_INVITE, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openIntent = PendingIntent.getActivity(
                this, 7304, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, BUBBLE_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_jeho)
                .setContentTitle(roomTitle != null ? roomTitle : "الغرفة الصوتية")
                .setContentText(message)
                .setContentIntent(openIntent)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .build();
        try {
            NotificationManagerCompat.from(this).notify(SEAT_INVITE_NOTIFICATION_ID, notification);
        } catch (RuntimeException ignored) {
        }
        try {
            startActivity(open);
        } catch (RuntimeException ignored) {
        }
    }

    private final Runnable renewToken = new Runnable() {
        @Override public void run() {
            if (roomId == null) return;
            AppContainer container = ((AuraLiveApp) getApplication()).getContainer();
            container.getIoExecutor().execute(() -> {
                Result<RoomDtos.JoinRoomResult> result =
                        ApiCall.execute(container.getRoomApi().zegoToken(roomId));
                if (result.success && result.data != null && result.data.token != null) {
                    String rtcRoom = result.data.zegoRoomId != null
                            ? result.data.zegoRoomId
                            : RoomRtcEngine.getInstance().getCurrentRoomId();
                    RoomRtcEngine.getInstance().renewRoomToken(rtcRoom, result.data.token);
                }
            });
            main.postDelayed(this, 35_000L);
        }
    };

    public static Intent startIntent(Context context, String roomId, String title, String coverUrl,
                                     String musicUrl, String musicStatus,
                                     long musicPosition, String musicStartedAt) {
        context.getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putString(EXTRA_ROOM_ID, roomId)
                .putString(EXTRA_TITLE, title)
                .putString(EXTRA_COVER, coverUrl)
                .apply();
        return new Intent(context, VoiceRoomForegroundService.class)
                .setAction(ACTION_START)
                .putExtra(EXTRA_ROOM_ID, roomId)
                .putExtra(EXTRA_TITLE, title)
                .putExtra(EXTRA_COVER, coverUrl)
                .putExtra(EXTRA_MUSIC_URL, musicUrl)
                .putExtra(EXTRA_MUSIC_STATUS, musicStatus)
                .putExtra(EXTRA_MUSIC_POSITION, musicPosition)
                .putExtra(EXTRA_MUSIC_STARTED_AT, musicStartedAt);
    }

    public static void attachUi(Context context) {
        // UI is visible again — drop FGS notification/listeners, but KEEP active-room prefs
        // so Splash / mini-player can restore after process death.
        try {
            context.startService(new Intent(context, VoiceRoomForegroundService.class)
                    .setAction(ACTION_UI_ATTACHED));
        } catch (IllegalStateException ignored) {
        }
    }

    public static boolean hasActiveRoom(Context context, String roomId) {
        String active = context.getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(EXTRA_ROOM_ID, null);
        return roomId != null && roomId.equals(active);
    }

    /** Update the Android FGS type when local microphone capture is suspended/restored. */
    /** Pause both the active service player and a player currently being handed off. */
    public static void suspendMusicForExternalCapture() {
        // Process-wide gate is synchronous: a delayed music/realtime callback must
        // not restart the decoder before the main-thread pause task is delivered.
        externalCaptureMusicSuspended = true;
        VoiceRoomForegroundService service = activeInstance;
        if (service != null) service.main.post(() -> {
            service.externalCaptureMusicPaused = true;
            if (service.musicPlayer != null) {
                service.musicPlayer.pause();
                try { service.musicPlayer.setVolume(0f); } catch (Exception ignored) {}
            }
        });
        ExoPlayer offered = offeredMusicPlayer;
        if (offered != null) {
            new Handler(Looper.getMainLooper()).post(() -> {
                try { offered.pause(); } catch (Exception ignored) {}
            });
        }
    }

    /** Resume the exact existing decoder only after the external recorder releases capture. */
    public static void restoreMusicAfterExternalCapture() {
        externalCaptureMusicSuspended = false;
        VoiceRoomForegroundService service = activeInstance;
        if (service != null) service.main.post(() -> {
            service.externalCaptureMusicPaused = false;
            service.applyRoomMusicOutputVolume();
            RoomRtcEngine rtc = RoomRtcEngine.getInstance();
            if ("playing".equalsIgnoreCase(service.activeMusicStatus)
                    && service.activeMusicUrl != null
                    && service.activeMusicUrl.regionMatches(true, 0, "local://", 0, 8)
                    && !rtc.isSpeakerMuted()
                    && rtc.hasLocalMusicPlayer()
                    && !rtc.isLocalMusicPlaying()) {
                rtc.resumeLocalMusic();
                service.main.removeCallbacks(service.localMixRecovery);
                service.localMixRecoveryAttempts = 0;
                service.main.postDelayed(service.localMixRecovery, 750L);
            }
            if (service.musicPlayer != null
                    && "playing".equalsIgnoreCase(service.activeMusicStatus)
                    && !rtc.isSpeakerMuted()) {
                service.musicPlayer.play();
            }
        });
        ExoPlayer offered = offeredMusicPlayer;
        if (offered != null && "playing".equalsIgnoreCase(offeredMusicStatus)) {
            new Handler(Looper.getMainLooper()).post(() -> {
                try {
                    if (!RoomRtcEngine.getInstance().isSpeakerMuted()) offered.play();
                } catch (Exception ignored) {}
            });
        }
    }

    public static void refreshAudioForegroundType() {
        VoiceRoomForegroundService service = activeInstance;
        if (service == null) return;
        service.main.post(() -> {
            if (service.stopping || service.roomId == null || service.roomId.isEmpty()) return;
            service.enterForegroundSafe(service.resolveForegroundTypes());
            service.refreshNotificationUi();
        });
    }

    public static String activeRoomId(Context context) {
        return context.getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(EXTRA_ROOM_ID, null);
    }

    public static String activeRoomTitle(Context context) {
        return context.getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(EXTRA_TITLE, "الغرفة الصوتية");
    }

    public static String activeRoomCover(Context context) {
        return context.getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(EXTRA_COVER, null);
    }

    /** Remove every room-session notification synchronously when the user explicitly leaves. */
    private static void clearRoomNotifications(Context context) {
        try {
            NotificationManagerCompat manager =
                    NotificationManagerCompat.from(context.getApplicationContext());
            manager.cancel(NOTIFICATION_ID);
            manager.cancel(BUBBLE_NOTIFICATION_ID);
            manager.cancel(SUMMON_NOTIFICATION_ID);
            manager.cancel(SEAT_INVITE_NOTIFICATION_ID);
        } catch (RuntimeException ignored) {
        }
    }

    public static void leaveActiveRoom(Context context) {
        String activeRoom = activeRoomId(context);
        context.getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply();
        clearRoomNotifications(context);
        try {
            context.startService(new Intent(context, VoiceRoomForegroundService.class)
                    .setAction(ACTION_LEAVE)
                    .putExtra(EXTRA_ROOM_ID, activeRoom));
        } catch (IllegalStateException ignored) {
            context.stopService(new Intent(context, VoiceRoomForegroundService.class));
        }
    }

    /** Stop only the background owner; the attached activity performs the actual room leave. */
    public static void stopForUiExit(Context context) {
        context.getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply();
        clearRoomNotifications(context);
        try {
            context.startService(new Intent(context, VoiceRoomForegroundService.class)
                    .setAction(ACTION_UI_EXIT));
        } catch (IllegalStateException ignored) {
            context.stopService(new Intent(context, VoiceRoomForegroundService.class));
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        activeInstance = this;
        musicPlayer = new ExoPlayer.Builder(this)
                // This player is the durable room-music owner while JEHO is minimized.
                // VoIP focus is released in the background so apps such as WhatsApp can
                // record; therefore ExoPlayer must not independently pause the room music
                // when that focus changes. External recording is paused/restored explicitly.
                .setAudioAttributes(
                        new androidx.media3.common.AudioAttributes.Builder()
                                .setUsage(androidx.media3.common.C.USAGE_MEDIA)
                                .setContentType(androidx.media3.common.C.AUDIO_CONTENT_TYPE_MUSIC)
                                .build(),
                        false)
                .build();
        musicPlayer.addListener(musicStateListener);
        main.post(musicPlaybackWatchdog);
    }

    /** Offer the room's existing decoder to the foreground service without preparing a second player. */
    public static void offerMusicPlayer(@Nullable ExoPlayer player, @Nullable String targetRoomId,
            @Nullable String sourceMusicUrl, @Nullable String playableMusicUrl, @Nullable String targetStatus) {
        if (player == null) return;
        offeredMusicPlayer = player;
        offeredRoomId = targetRoomId;
        offeredMusicUrl = sourceMusicUrl;
        offeredPlayableUrl = playableMusicUrl;
        offeredMusicStatus = targetStatus;
    }

    public static void cancelOfferedMusicPlayer(@Nullable ExoPlayer player) {
        if (player != null && offeredMusicPlayer == player) {
            offeredMusicPlayer = null;
            offeredRoomId = null;
            offeredMusicUrl = null;
            offeredPlayableUrl = null;
            offeredMusicStatus = null;
        }
    }

    private boolean adoptOfferedMusicPlayer() {
        ExoPlayer offered = offeredMusicPlayer;
        if (offered == null) return false;
        String targetRoom = offeredRoomId;
        String targetUrl = offeredMusicUrl;
        String playableUrl = offeredPlayableUrl;
        String targetStatus = offeredMusicStatus;
        offeredMusicPlayer = null;
        offeredRoomId = null;
        offeredMusicUrl = null;
        offeredPlayableUrl = null;
        offeredMusicStatus = null;
        if (musicPlayer != null && musicPlayer != offered) {
            try { musicPlayer.removeListener(musicStateListener); } catch (Exception ignored) {}
            try { musicPlayer.release(); } catch (Exception ignored) {}
        }
        musicPlayer = offered;
        musicPlayer.addListener(musicStateListener);
        externalCaptureMusicPaused = externalCaptureMusicSuspended;
        if (externalCaptureMusicPaused) musicPlayer.pause();
        activeMusicUrl = targetUrl;
        activeMusicPlayableUrl = playableUrl;
        activeMusicStatus = targetStatus;
        handoffRoomId = targetRoom;
        handoffMusicUrl = playableUrl;
        handoffMusicReady = musicPlayer.getPlaybackState() == Player.STATE_READY;
        handoffMusicPlaying = musicPlayer.isPlaying();
        return true;
    }

    /** Return the exact same decoder to the room Activity when the user reopens the room. */
    @Nullable
    public static ExoPlayer takeMusicPlayerForUi() {
        VoiceRoomForegroundService service = activeInstance;
        if (service == null || service.musicPlayer == null) return null;
        ExoPlayer player = service.musicPlayer;
        returnedMusicSourceUrl = service.activeMusicUrl;
        returnedMusicPlayableUrl = service.activeMusicPlayableUrl;
        returnedMusicStatus = service.activeMusicStatus;
        try { player.removeListener(service.musicStateListener); } catch (Exception ignored) {}
        service.musicPlayer = null;
        handoffMusicReady = false;
        handoffMusicPlaying = false;
        service.stopSelf();
        return player;
    }

    @Nullable public static String consumeReturnedMusicSourceUrl() {
        String value = returnedMusicSourceUrl;
        returnedMusicSourceUrl = null;
        return value;
    }

    @Nullable public static String consumeReturnedMusicPlayableUrl() {
        String value = returnedMusicPlayableUrl;
        returnedMusicPlayableUrl = null;
        return value;
    }

    @Nullable public static String consumeReturnedMusicStatus() {
        String value = returnedMusicStatus;
        returnedMusicStatus = null;
        return value;
    }
    /** True only after the background ExoPlayer has prepared the exact requested track. */
    public static boolean isMusicHandoffReady(String requestedRoomId, String requestedMusicUrl) {
        return requestedRoomId != null && requestedRoomId.equals(handoffRoomId)
                && requestedMusicUrl != null && requestedMusicUrl.equals(handoffMusicUrl)
                // READY alone is not enough: do not fade the Activity player until
                // the foreground decoder is actually producing audio.
                && handoffMusicReady && handoffMusicPlaying;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Process restart after kill — rebuild from prefs if possible.
        if (intent == null) {
            String savedRoom = getSharedPreferences(PREFS, MODE_PRIVATE)
                    .getString(EXTRA_ROOM_ID, null);
            if (savedRoom == null || savedRoom.isEmpty()) {
                stopSelf();
                return START_NOT_STICKY;
            }
            intent = startIntent(
                    this,
                    savedRoom,
                    getSharedPreferences(PREFS, MODE_PRIVATE).getString(EXTRA_TITLE, "الغرفة الصوتية"),
                    getSharedPreferences(PREFS, MODE_PRIVATE).getString(EXTRA_COVER, null),
                    null, "stopped", 0L, null);
        }
        String action = intent.getAction();
        if (ACTION_LEAVE.equals(action)) {
            leaveRoom(intent.getStringExtra(EXTRA_ROOM_ID));
            return START_NOT_STICKY;
        }
        if (ACTION_TOGGLE_MIC.equals(action)) {
            toggleMicFromNotification();
            return START_STICKY;
        }
        if (ACTION_TOGGLE_SPEAKER.equals(action)) {
            toggleSpeakerFromNotification();
            return START_STICKY;
        }
        if (ACTION_UI_EXIT.equals(action)) {
            stopBackgroundOwner(true);
            return START_NOT_STICKY;
        }
        if (ACTION_UI_ATTACHED.equals(action)) {
            // Activity visible — hide notification, keep prefs for cold-start resume.
            stopBackgroundOwner(false);
            return START_NOT_STICKY;
        }
        if (!ACTION_START.equals(action)) return START_STICKY;

        roomId = intent.getStringExtra(EXTRA_ROOM_ID);
        roomTitle = intent.getStringExtra(EXTRA_TITLE);
        roomCoverUrl = intent.getStringExtra(EXTRA_COVER);
        if (roomId == null || roomId.isEmpty()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        stopping = false;
        externalCaptureMusicPaused = externalCaptureMusicSuspended;
        boolean adoptedMusicPlayer = adoptOfferedMusicPlayer();
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putString(EXTRA_ROOM_ID, roomId)
                .putString(EXTRA_TITLE, roomTitle)
                .putString(EXTRA_COVER, roomCoverUrl)
                .apply();
        enterForegroundSafe(resolveForegroundTypes());
        loadCoverAsync();
        postRoomBubble();
        RoomRtcEngine.getInstance().addRoomListener(rtcListener);
        RealtimeClient.getInstance().addRoomListener(realtimeListener);
        main.removeCallbacks(renewToken);
        main.post(renewToken);
        String requestedMusicUrl = intent.getStringExtra(EXTRA_MUSIC_URL);
        String requestedMusicStatus = intent.getStringExtra(EXTRA_MUSIC_STATUS);
        boolean sameTrackAlreadyOwned = musicPlayer != null
                && musicPlayer.getMediaItemCount() > 0
                && requestedMusicUrl != null
                && requestedMusicUrl.equals(activeMusicUrl)
                && requestedMusicStatus != null
                && requestedMusicStatus.equalsIgnoreCase(activeMusicStatus)
                && musicPlayer.getPlaybackState() != Player.STATE_ENDED;
        // onUserLeaveHint and onStop both request the same background owner.
        // The second request has no Activity player/position anymore; replaying
        // applyMusic with position=0 used to seek the adopted decoder to the start,
        // causing an audible cut/jump during minimize. Keep the exact live decoder.
        if (!adoptedMusicPlayer && !sameTrackAlreadyOwned) {
            applyMusic(
                    requestedMusicUrl,
                    requestedMusicStatus,
                    intent.getLongExtra(EXTRA_MUSIC_POSITION, 0L),
                    intent.getStringExtra(EXTRA_MUSIC_STARTED_AT));
        }
        return START_STICKY;
    }

    /**
     * targetSdk 34+/36: microphone FGS is only allowed while the app is in an eligible
     * state (visible / while-in-use). Prefer mediaPlayback+microphone when publishing,
     * but never crash the room if the OS rejects the microphone type.
     */
    private int resolveForegroundTypes() {
        int types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        boolean micOk = ContextCompat.checkSelfPermission(
                this, android.Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
        boolean rtcMicActive = RoomRtcEngine.getInstance().isPublishing()
                && RoomRtcEngine.getInstance().isMicEnabled();
        boolean micWasTemporarilyYielded =
                ((AuraLiveApp) getApplication()).shouldKeepRoomMicrophoneForegroundType();
        if (micOk && (rtcMicActive || micWasTemporarilyYielded)) {
            // Retain the microphone FGS type across a WhatsApp handoff. Removing it
            // while backgrounded would make Android 14+ reject re-adding the type
            // when the external recording ends, preventing automatic mic restoration.
            types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        }
        return types;
    }

    private void enterForegroundSafe(int preferredTypes) {
        Notification notification = buildForegroundNotification();
        try {
            ServiceCompat.startForeground(
                    this, NOTIFICATION_ID, notification, preferredTypes);
            return;
        } catch (Exception ignored) {
            // fall through — common on API 34+ when starting mic FGS from onStop
        }
        try {
            ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } catch (Exception ignored) {
            try {
                startForeground(NOTIFICATION_ID, notification);
            } catch (Exception ignored2) {
            }
        }
    }

    private void toggleMicFromNotification() {
        // Do not reopen the microphone from a background notification: Android must
        // leave the recorder available to the foreground app chosen by the user.
        boolean nextOn = !RoomRtcEngine.getInstance().isMicEnabled();
        if (nextOn && (externalCaptureMusicSuspended
                || RoomAudioSession.isExternalCaptureSuspended()
                || !com.Dramizo.Series.AuraLiveApp.isAppInForeground())) {
            refreshNotificationUi();
            return;
        }
        RoomRtcEngine.getInstance().setMicEnabled(nextOn);
        final String rid = roomId;
        if (rid != null && !rid.isEmpty()) {
            try {
                AppContainer container = ((AuraLiveApp) getApplication()).getContainer();
                final boolean muted = !nextOn;
                container.getIoExecutor().execute(() ->
                        container.getRoomRepository().setMic(rid, muted));
            } catch (Exception ignored) {
            }
        }
        refreshNotificationUi();
        enterForegroundSafe(resolveForegroundTypes());
    }

    private void toggleSpeakerFromNotification() {
        // External capture owns the output handoff too. Do not let a notification
        // tap unmute voices/music until WhatsApp has released the microphone.
        if (externalCaptureMusicSuspended || RoomAudioSession.isExternalCaptureSuspended()) {
            RoomRtcEngine.getInstance().setSpeakerMuted(true);
            applyRoomMusicOutputVolume();
            refreshNotificationUi();
            return;
        }
        boolean nextMuted = !RoomRtcEngine.getInstance().isSpeakerMuted();
        RoomRtcEngine.getInstance().setSpeakerMuted(nextMuted);
        // The notification speaker switch controls every incoming room sound on this
        // device, including the independent ExoPlayer music path. It never touches mic.
        applyRoomMusicOutputVolume();
        refreshNotificationUi();
    }

    private void applyRoomMusicOutputVolume() {
        if (musicPlayer == null) return;
        try {
            musicPlayer.setVolume(RoomRtcEngine.getInstance().isSpeakerMuted()
                    ? 0f : Math.max(0f, Math.min(1f, roomMusicVolume)));
        } catch (Exception ignored) {
        }
    }

    private void refreshNotificationUi() {
        try {
            NotificationManagerCompat.from(this)
                    .notify(NOTIFICATION_ID, buildForegroundNotification());
        } catch (Exception ignored) {
        }
    }

    private void loadCoverAsync() {
        final String url = AssetCatalog.absoluteUrl(roomCoverUrl);
        if (url == null || url.isEmpty()) return;
        new Thread(() -> {
            try {
                android.graphics.Bitmap raw = com.bumptech.glide.Glide.with(getApplicationContext())
                        .asBitmap()
                        .load(url)
                        .submit(128, 128)
                        .get();
                if (raw == null) return;
                coverBitmap = roundBitmap(raw);
                main.post(() -> {
                    if (stopping || roomId == null) return;
                    try {
                        NotificationManagerCompat.from(this)
                                .notify(NOTIFICATION_ID, buildForegroundNotification());
                        enterForegroundSafe(resolveForegroundTypes());
                    } catch (Exception ignored) {
                    }
                });
            } catch (Exception ignored) {
            }
        }, "room-notif-cover").start();
    }

    private static android.graphics.Bitmap roundBitmap(android.graphics.Bitmap src) {
        int size = Math.min(src.getWidth(), src.getHeight());
        android.graphics.Bitmap out = android.graphics.Bitmap.createBitmap(
                size, size, android.graphics.Bitmap.Config.ARGB_8888);
        android.graphics.Canvas canvas = new android.graphics.Canvas(out);
        android.graphics.Paint paint = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
        android.graphics.Rect rect = new android.graphics.Rect(0, 0, size, size);
        canvas.drawOval(new android.graphics.RectF(rect), paint);
        paint.setXfermode(new android.graphics.PorterDuffXfermode(android.graphics.PorterDuff.Mode.SRC_IN));
        canvas.drawBitmap(src, null, rect, paint);
        return out;
    }

    private PendingIntent openRoomIntent() {
        Intent open = new Intent(this, VoiceRoomActivity.class)
                .putExtra(VoiceRoomActivity.EXTRA_ROOM_ID, roomId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
                this, 7301, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private PendingIntent serviceAction(String action, int req) {
        return PendingIntent.getService(
                this, req,
                new Intent(this, VoiceRoomForegroundService.class).setAction(action),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification buildForegroundNotification() {
        PendingIntent openIntent = openRoomIntent();
        PendingIntent leaveIntent = serviceAction(ACTION_LEAVE, 7302);
        PendingIntent micIntent = serviceAction(ACTION_TOGGLE_MIC, 7305);
        PendingIntent speakerIntent = serviceAction(ACTION_TOGGLE_SPEAKER, 7306);

        boolean micOn = RoomRtcEngine.getInstance().isMicEnabled();
        boolean speakerOn = !RoomRtcEngine.getInstance().isSpeakerMuted();
        String title = roomTitle != null && !roomTitle.isEmpty()
                ? roomTitle : getString(R.string.voice_room);

        android.widget.RemoteViews compact = new android.widget.RemoteViews(
                getPackageName(), R.layout.notification_voice_room_compact);
        android.widget.RemoteViews expanded = new android.widget.RemoteViews(
                getPackageName(), R.layout.notification_voice_room_expanded);

        bindRoomRemoteViews(compact, title, micOn, speakerOn,
                openIntent, micIntent, speakerIntent, leaveIntent);
        bindRoomRemoteViews(expanded, title, micOn, speakerOn,
                openIntent, micIntent, speakerIntent, leaveIntent);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_jeho)
                .setContentTitle(title)
                .setContentText(getString(R.string.notif_room_in_room))
                .setContentIntent(openIntent)
                .setCustomContentView(compact)
                .setCustomBigContentView(expanded)
                .setCustomHeadsUpContentView(expanded)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setColor(0xFF6C5CE7)
                .addAction(0, getString(R.string.notif_room_mic), micIntent)
                .addAction(0, speakerOn
                        ? getString(R.string.notif_room_speaker_on)
                        : getString(R.string.notif_room_speaker_off), speakerIntent)
                .addAction(0, getString(R.string.notif_room_leave), leaveIntent)
                .build();
    }

    private void bindRoomRemoteViews(
            android.widget.RemoteViews views,
            String title,
            boolean micOn,
            boolean speakerOn,
            PendingIntent openIntent,
            PendingIntent micIntent,
            PendingIntent speakerIntent,
            PendingIntent leaveIntent
    ) {
        views.setTextViewText(R.id.tvRoomTitle, title);
        views.setTextViewText(R.id.tvRoomSubtitle, getString(R.string.notif_room_in_room_hint));
        if (coverBitmap != null) {
            views.setImageViewBitmap(R.id.imgRoomCover, coverBitmap);
        } else {
            android.graphics.Bitmap logo =
                    com.Dramizo.Series.util.AuraNotificationHelper.circularLauncherIcon(this);
            if (logo != null) {
                views.setImageViewBitmap(R.id.imgRoomCover, logo);
            } else {
                views.setImageViewResource(R.id.imgRoomCover, R.mipmap.ic_launcher);
            }
        }
        views.setOnClickPendingIntent(R.id.btnNotifReturn, openIntent);
        views.setOnClickPendingIntent(R.id.btnNotifLeave, leaveIntent);
        views.setOnClickPendingIntent(R.id.btnNotifMic, micIntent);
        try {
            views.setOnClickPendingIntent(R.id.btnNotifSpeaker, speakerIntent);
        } catch (Exception ignored) {
        }
        try {
            views.setImageViewResource(R.id.imgNotifMic,
                    micOn ? R.drawable.ic_pro_mic : R.drawable.ic_room_mic_muted);
            views.setTextViewText(R.id.tvNotifMic,
                    micOn ? getString(R.string.notif_room_mic) : getString(R.string.notif_room_mic_off));
        } catch (Exception ignored) {
        }
        try {
            views.setImageViewResource(R.id.imgNotifSpeaker,
                    speakerOn ? R.drawable.ic_room_speaker : R.drawable.ic_room_speaker_mute);
            views.setTextViewText(R.id.tvNotifSpeaker,
                    speakerOn
                            ? getString(R.string.notif_room_speaker_on)
                            : getString(R.string.notif_room_speaker_off));
        } catch (Exception ignored) {
        }
    }

    private void postRoomBubble() {
        PendingIntent openIntent = openRoomIntent();
        Intent bubbleActivity = new Intent(this, VoiceRoomActivity.class)
                .setAction(Intent.ACTION_VIEW)
                .putExtra(VoiceRoomActivity.EXTRA_ROOM_ID, roomId);
        Person roomPerson = new Person.Builder()
                .setName(roomTitle != null ? roomTitle : "الغرفة الصوتية")
                .setIcon(IconCompat.createWithResource(this, R.mipmap.ic_launcher))
                .build();
        String shortcutId = "voice_room_" + roomId;
        ShortcutManagerCompat.pushDynamicShortcut(
                this,
                new ShortcutInfoCompat.Builder(this, shortcutId)
                        .setShortLabel(roomTitle != null ? roomTitle : "الغرفة الصوتية")
                        .setIcon(IconCompat.createWithResource(this, R.mipmap.ic_launcher))
                        .setIntent(bubbleActivity)
                        .setPerson(roomPerson)
                        .setLongLived(true)
                        .setLocusId(new LocusIdCompat(shortcutId))
                        .build());
        NotificationCompat.BubbleMetadata bubble =
                new NotificationCompat.BubbleMetadata.Builder(
                        openIntent,
                        IconCompat.createWithResource(this, R.mipmap.ic_launcher))
                        .setDesiredHeight(640)
                        .setSuppressNotification(false)
                        .build();
        Notification notification = new NotificationCompat.Builder(this, BUBBLE_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_jeho)
                .setContentTitle(roomTitle != null ? roomTitle : "الغرفة الصوتية")
                .setContentText("اضغط للرجوع إلى الغرفة")
                .setContentIntent(openIntent)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setShortcutId(shortcutId)
                .setLocusId(new LocusIdCompat(shortcutId))
                .setBubbleMetadata(bubble)
                .addPerson(roomPerson)
                .build();
        try {
            NotificationManagerCompat.from(this)
                    .notify(BUBBLE_NOTIFICATION_ID, notification);
        } catch (RuntimeException ignored) {
            // The room stays alive even when this device rejects optional bubbles.
        }
    }

    private void applyMusic(String url, String status, long positionMs, String startedAt) {
        final String playStatus = status != null ? status : "stopped";
        final boolean localMix = url != null
                && url.regionMatches(true, 0, "local://", 0, 8);
        if (musicPlayer == null && !localMix) return;
        if (url == null || url.isEmpty() || "stopped".equalsIgnoreCase(playStatus) || localMix) {
            activeMusicUrl = url;
            activeMusicPlayableUrl = null;
            activeMusicStatus = playStatus;
            musicResolveInProgress = false;
            handoffRoomId = roomId;
            handoffMusicUrl = url;
            handoffMusicReady = true;
            handoffMusicPlaying = false;
            // Local phone music is mixed by the host into Zego — keep Zego, stop Exo.
            try {
                musicPlayer.stop();
            } catch (Exception ignored) {
            }
            // Hosts: keep the Zego local mix alive across Activity/service handoff.
            // SDK playback can settle asynchronously after Android changes audio mode,
            // so retry briefly instead of relying on a single immediate resume call.
            main.removeCallbacks(localMixRecovery);
            localMixRecoveryAttempts = 0;
            if ("playing".equalsIgnoreCase(playStatus)
                    && !externalCaptureMusicPaused && !externalCaptureMusicSuspended) {
                try {
                    RoomRtcEngine rtc = RoomRtcEngine.getInstance();
                    if (rtc.hasLocalMusicPlayer() && !rtc.isLocalMusicPlaying()) {
                        rtc.resumeLocalMusic();
                    }
                } catch (Throwable ignored) {
                }
                main.postDelayed(localMixRecovery, 750L);
            }
            return;
        }

        // Same source track: apply pause/resume/seek to the existing decoder instead
        // of replacing its MediaItem (which would restart audio during minimize).
        boolean sameSourceTrack = url.equals(activeMusicUrl) && musicPlayer.getMediaItemCount() > 0;
        if (sameSourceTrack) {
            activeMusicStatus = playStatus;
            if ("paused".equalsIgnoreCase(playStatus)) {
                musicPlayer.pause();
                handoffMusicPlaying = false;
                return;
            }
            if ("playing".equalsIgnoreCase(playStatus)) {
                long target = Math.max(0L, positionMs);
                if (startedAt != null) {
                    try {
                        target += Math.max(0L, System.currentTimeMillis()
                                - java.time.Instant.parse(startedAt).toEpochMilli());
                    } catch (Exception ignored) { }
                }
                if (target > 0L && Math.abs(musicPlayer.getCurrentPosition() - target) > 2500L) {
                    musicPlayer.seekTo(target);
                }
                if (!externalCaptureMusicPaused && !externalCaptureMusicSuspended) musicPlayer.play();
                return;
            }
        }

        // onUserLeaveHint, the minimize click and onStop can all request the same
        // foreground owner in quick succession. Do not reset a player already preparing
        // or playing this exact track: doing so restarts the decoder and creates silence.
        boolean sameRequest = url.equals(activeMusicUrl)
                && playStatus.equalsIgnoreCase(activeMusicStatus);
        int playerState = musicPlayer.getPlaybackState();
        if (sameRequest && (musicResolveInProgress
                || (musicPlayer.getMediaItemCount() > 0
                && (playerState == Player.STATE_BUFFERING || playerState == Player.STATE_READY)))) {
            return;
        }

        if (!java.util.Objects.equals(url, activeMusicUrl)) {
            musicNetworkRetryAttempts = 0;
        }
        activeMusicUrl = url;
        activeMusicStatus = playStatus;
        musicResolveInProgress = false;
        handoffRoomId = roomId;
        handoffMusicUrl = url;
        handoffMusicReady = false;
        handoffMusicPlaying = false;
        final long targetBase = Math.max(0L, positionMs);
        final String started = startedAt;

        // Resolve YouTube only once per handoff request; duplicate service starts must
        // not launch parallel resolvers that replace one another's prepared stream.
        if (isYoutubeUrl(url)) {
            final String videoId = youtubeId(url);
            if (videoId == null || videoId.isEmpty()) return;
            musicResolveInProgress = true;
            new Thread(() -> {
                try {
                    com.Dramizo.Series.util.YoutubeAudioResolver.Resolved resolved =
                            com.Dramizo.Series.util.YoutubeAudioResolver.resolve(videoId);
                    String stream = resolved != null
                            ? (resolved.mixUrl != null && !resolved.mixUrl.isEmpty()
                            ? resolved.mixUrl : resolved.audioUrl)
                            : null;
                    main.post(() -> {
                        if (!url.equals(activeMusicUrl)) return;
                        musicResolveInProgress = false;
                        if (stream == null || stream.isEmpty()) return;
                        playMusicUrl(stream, playStatus, targetBase, started);
                    });
                } catch (Exception ignored) {
                    main.post(() -> {
                        if (url.equals(activeMusicUrl)) musicResolveInProgress = false;
                    });
                }
            }, "fgs-yt-music").start();
            return;
        }
        String absolute = AssetCatalog.absoluteUrl(url);
        if (absolute == null || absolute.isEmpty()) absolute = url;
        playMusicUrl(absolute, playStatus, targetBase, started);
    }

    /**
     * Recover briefly from transient network drops without changing the selected track,
     * restarting from zero, or overriding an intentional pause / WhatsApp recording handoff.
     */
    private void scheduleTransientMusicRetry(
            @Nullable androidx.media3.common.PlaybackException error) {
        if (error == null || musicPlayer == null || stopping || roomId == null
                || !"playing".equalsIgnoreCase(activeMusicStatus)
                || activeMusicPlayableUrl == null
                || externalCaptureMusicPaused || externalCaptureMusicSuspended) return;
        int code = error.errorCode;
        boolean transientNetworkError =
                code == androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
                || code == androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT;
        if (!transientNetworkError || musicNetworkRetryAttempts >= 2) return;

        final String expectedRoom = roomId;
        final String expectedSource = activeMusicUrl;
        final String expectedPlayable = activeMusicPlayableUrl;
        final long resumeAt = Math.max(0L, musicPlayer.getCurrentPosition());
        final int attempt = ++musicNetworkRetryAttempts;
        final long delayMs = attempt == 1 ? 1200L : 3200L;
        main.postDelayed(() -> {
            if (stopping || musicPlayer == null
                    || !expectedRoom.equals(roomId)
                    || !java.util.Objects.equals(expectedSource, activeMusicUrl)
                    || !java.util.Objects.equals(expectedPlayable, activeMusicPlayableUrl)
                    || !"playing".equalsIgnoreCase(activeMusicStatus)
                    || externalCaptureMusicPaused || externalCaptureMusicSuspended) return;
            try {
                musicPlayer.setMediaItem(MediaItem.fromUri(expectedPlayable));
                musicPlayer.prepare();
                musicPlayer.seekTo(resumeAt);
                musicPlayer.setPlayWhenReady(true);
            } catch (RuntimeException retryError) {
                handoffMusicReady = false;
                handoffMusicPlaying = false;
            }
        }, delayMs);
    }

    private void playMusicUrl(String absolute, String status, long positionMs, String startedAt) {
        if (musicPlayer == null || absolute == null || absolute.isEmpty()) return;
        try {
            handoffMusicReady = false;
            handoffMusicPlaying = false;
            activeMusicPlayableUrl = absolute;
            musicPlayer.setMediaItem(MediaItem.fromUri(absolute));
            musicPlayer.prepare();
            long target = Math.max(0L, positionMs);
            if ("playing".equalsIgnoreCase(status) && startedAt != null) {
                try {
                    target += Math.max(0L,
                            System.currentTimeMillis()
                                    - java.time.Instant.parse(startedAt).toEpochMilli());
                } catch (Exception ignored) {
                }
            }
            musicPlayer.seekTo(target);
            musicPlayer.setPlayWhenReady(
                    "playing".equalsIgnoreCase(status)
                            && !externalCaptureMusicPaused && !externalCaptureMusicSuspended);
            applyRoomMusicOutputVolume();
        } catch (Exception ignored) {
            handoffMusicReady = false;
        }
    }

    private static boolean isYoutubeUrl(@Nullable String url) {
        if (url == null) return false;
        String u = url.toLowerCase(java.util.Locale.US);
        return u.contains("youtube.com") || u.contains("youtu.be") || u.startsWith("yt://");
    }

    @Nullable
    private static String youtubeId(@Nullable String url) {
        if (url == null || url.isEmpty()) return null;
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("(?:v=|/embed/|/shorts/|youtu\\.be/)([A-Za-z0-9_-]{6,})")
                    .matcher(url);
            if (m.find()) return m.group(1);
            if (url.regionMatches(true, 0, "yt://", 0, 5)) {
                return url.substring(5).trim();
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private void leaveRoom(String requestedRoomId) {
        if (stopping) {
            clearRoomNotifications(this);
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (Exception ignored) {
            }
            stopSelf();
            return;
        }
        stopping = true;
        String leavingRoom = requestedRoomId != null ? requestedRoomId : roomId != null ? roomId
                : getSharedPreferences(PREFS, MODE_PRIVATE).getString(EXTRA_ROOM_ID, null);
        if (leavingRoom != null) {
            RealtimeClient.getInstance().leaveRoom(leavingRoom);
            AppContainer container = ((AuraLiveApp) getApplication()).getContainer();
            container.getIoExecutor().execute(() ->
                    container.getRoomRepository().leave(leavingRoom));
        }
        RoomRtcEngine.getInstance().logoutRoom();
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply();
        detachBackgroundOwner();
        clearRoomNotifications(this);
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    /** @param clearPrefs true on leave/exit; false when UI re-attaches (keep mini + Splash resume). */
    private void stopBackgroundOwner(boolean clearPrefs) {
        if (clearPrefs) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply();
            detachBackgroundOwner();
            stopSelf();
        } else {
            // The room UI is visible again. Keep the current decoder running until
            // setupMusicUi() claims this exact player; do not stop/recreate the song.
            main.removeCallbacks(renewToken);
            RealtimeClient.getInstance().removeRoomListener(realtimeListener);
            RoomRtcEngine.getInstance().removeRoomListener(rtcListener);
        }
        NotificationManagerCompat.from(this).cancel(BUBBLE_NOTIFICATION_ID);
        NotificationManagerCompat.from(this).cancel(SUMMON_NOTIFICATION_ID);
        NotificationManagerCompat.from(this).cancel(SEAT_INVITE_NOTIFICATION_ID);
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
    }

    private void detachBackgroundOwner() {
        handoffMusicReady = false;
        handoffMusicPlaying = false;
        main.removeCallbacks(renewToken);
        RealtimeClient.getInstance().removeRoomListener(realtimeListener);
        RoomRtcEngine.getInstance().removeRoomListener(rtcListener);
        if (musicPlayer != null) {
            try {
                musicPlayer.stop();
            } catch (Exception ignored) {
            }
            // Keep player instance for reuse if service restarts quickly; release on destroy.
        }
    }

    /**
     * Removing JEHO from Recents is not the same as leaving the voice room.
     * Keep the foreground room service, RTC streams and music alive; the user
     * can explicitly leave from the room UI or the persistent notification.
     */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        main.removeCallbacks(musicPlaybackWatchdog);
        if (activeInstance == this) activeInstance = null;
        detachBackgroundOwner();
        if (musicPlayer != null) {
            try {
                musicPlayer.release();
            } catch (Exception ignored) {
            }
            musicPlayer = null;
        }
        super.onDestroy();
    }

    private static String string(JsonObject object, String key) {
        try {
            return object != null && object.has(key) && !object.get(key).isJsonNull()
                    ? object.get(key).getAsString() : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static long number(JsonObject object, String key) {
        try {
            return object != null && object.has(key) && !object.get(key).isJsonNull()
                    ? object.get(key).getAsLong() : 0L;
        } catch (Exception ignored) {
            return 0L;
        }
    }

    @Nullable @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
