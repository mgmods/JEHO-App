package com.Dramizo.Series.presentation.voiceroom;

import androidx.lifecycle.LiveData;
import androidx.lifecycle.MutableLiveData;
import androidx.lifecycle.ViewModel;

import com.Dramizo.Series.data.remote.dto.RoomDtos;
import com.Dramizo.Series.di.AppContainer;
import com.Dramizo.Series.domain.model.Result;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import com.Dramizo.Series.util.RoomJoinPrefetch;

public class VoiceRoomViewModel extends ViewModel {
    private final AppContainer c;
    private final MutableLiveData<RoomDtos.JoinRoomResult> session = new MutableLiveData<>();
    private final MutableLiveData<RoomDtos.RoomDto> room = new MutableLiveData<>();
    private final MutableLiveData<String> error = new MutableLiveData<>();
    private final MutableLiveData<Boolean> handRaised = new MutableLiveData<>(false);
    private final MutableLiveData<List<RoomDtos.SeatRequestDto>> seatRequests =
            new MutableLiveData<>(new ArrayList<>());
    private final MutableLiveData<Boolean> seatRequestsLoading = new MutableLiveData<>();
    private final MutableLiveData<RoomDtos.SupportersResult> supporters = new MutableLiveData<>();
    private final MutableLiveData<String> info = new MutableLiveData<>();
    private final AtomicInteger joinGeneration = new AtomicInteger();
    private final AtomicInteger refreshGeneration = new AtomicInteger();
    // A room snapshot started before a seat/mic mutation must never overwrite its result.
    private final AtomicInteger roomMutationGeneration = new AtomicInteger();
    // Separate fence for server-originated socket events; never invalidates local writes.
    private final AtomicInteger realtimeRoomEventGeneration = new AtomicInteger();
    private final AtomicInteger pendingRoomMutations = new AtomicInteger();
    // Pooled IO can reorder rapid seat taps; serialize seat mutations in tap order.
    private final ExecutorService seatMutationExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "jeho-seat-mutations");
        thread.setDaemon(true);
        return thread;
    });

    public VoiceRoomViewModel(AppContainer c) { this.c = c; }

    public LiveData<RoomDtos.JoinRoomResult> getSession() { return session; }
    public LiveData<RoomDtos.RoomDto> getRoom() { return room; }
    public LiveData<String> getError() { return error; }
    public LiveData<Boolean> getHandRaised() { return handRaised; }
    public LiveData<List<RoomDtos.SeatRequestDto>> getSeatRequests() { return seatRequests; }
    public LiveData<Boolean> getSeatRequestsLoading() { return seatRequestsLoading; }
    public LiveData<RoomDtos.SupportersResult> getSupporters() { return supporters; }
    public LiveData<String> getInfo() { return info; }

    /**
     * Invalidate room snapshots that began before an authoritative socket mutation.
     * The activity applies the event to the live seat roster immediately; this generation
     * fence prevents a slower HTTP response from repainting the older roster afterward.
     */
    public void noteRealtimeRoomMutation() {
        realtimeRoomEventGeneration.incrementAndGet();
        refreshGeneration.incrementAndGet();
    }

    public void join(String roomId) {
        join(roomId, null);
    }

    public void join(String roomId, String password) {
        final String requestedRoomId = roomId;
        final int generation = joinGeneration.incrementAndGet();
        // A join result supersedes any older room refresh; stale network responses
        // must never paint the previous room after a quick room switch.
        refreshGeneration.incrementAndGet();
        RoomJoinPrefetch.executeJoin(() -> {
            Result<RoomDtos.JoinRoomResult> r;
            try {
                r = c.joinRoomUseCase.execute(requestedRoomId, password);
            } catch (Exception e) {
                r = Result.err(e.getMessage() != null ? e.getMessage() : "join failed");
            }
            if (generation != joinGeneration.get()) return;
            if (r != null && r.success && r.data != null) {
                session.postValue(r.data);
                if (r.data.room != null
                        && (requestedRoomId == null || requestedRoomId.equals(r.data.room.id))) {
                    room.postValue(r.data.room);
                }
            } else {
                error.postValue(r != null && r.error != null ? r.error : "تعذر دخول الغرفة");
            }
        });
    }

    /** Restore UI from an in-process minimized session — no network join. */
    public void restoreLocalSession(RoomDtos.JoinRoomResult join, RoomDtos.RoomDto latest) {
        if (join == null) return;
        joinGeneration.incrementAndGet();
        refreshGeneration.incrementAndGet();
        session.setValue(join);
        if (latest != null) room.setValue(latest);
        else if (join.room != null) room.setValue(join.room);
    }

    public void refresh(String roomId) {
        // A refresh during a pending mutation can only return an obsolete seat map.
        if (pendingRoomMutations.get() > 0) return;
        final String requestedRoomId = roomId;
        final int generation = refreshGeneration.incrementAndGet();
        final int mutationGeneration = roomMutationGeneration.get();
        final int realtimeGeneration = realtimeRoomEventGeneration.get();
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r;
            try {
                r = c.getRoomUseCase.execute(requestedRoomId);
            } catch (Exception e) {
                r = Result.err(e.getMessage() != null ? e.getMessage() : "refresh failed");
            }
            if (generation != refreshGeneration.get()
                    || mutationGeneration != roomMutationGeneration.get()
                    || realtimeGeneration != realtimeRoomEventGeneration.get()
                    || pendingRoomMutations.get() > 0) return;
            if (r != null && r.success && r.data != null
                    && (requestedRoomId == null || requestedRoomId.equals(r.data.id))) {
                room.postValue(r.data);
            } else if (r != null && !r.success) {
                error.postValue(r.error);
            }
        });
    }

    public void loadSupporters(String roomId) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.SupportersResult> r = c.getRoomRepository().supporters(roomId);
            if (r.success) supporters.postValue(r.data);
        });
    }

    public void reportUser(String roomId, String userId, String reason, String description) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().reportUser(
                    roomId, userId, reason, description);
            if (r.success) info.postValue("تم إرسال البلاغ إلى الإدارة");
            else error.postValue(r.error != null ? r.error : "تعذر إرسال البلاغ");
        });
    }

    public void updateMusic(
            String roomId, String action, String url, String title, String artist, Long positionMs) {
        c.getIoExecutor().execute(() -> {
            Result<java.util.Map<String, Object>> r = c.getRoomRepository().updateMusic(
                    roomId, action, url, title, artist, positionMs);
            // Do not full-refresh here — realtime room:music + optimistic UI avoid play/pause freeze.
            if (!r.success) error.postValue(r.error != null ? r.error : "تعذر تحديث الموسيقى");
        });
    }

    public void requestSeat(String roomId, int seatIndex) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.raiseHandUseCase.execute(roomId, true, seatIndex);
            if (r.success) {
                handRaised.postValue(true);
                info.postValue("تم إرسال طلب الانضمام للمايك — انتظر موافقة المضيف");
            } else error.postValue(r.error != null ? r.error : "تعذر إرسال الطلب");
        });
    }

    public void cancelSeatRequest(String roomId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.raiseHandUseCase.execute(roomId, false, null);
            if (r.success) {
                handRaised.postValue(false);
                info.postValue("تم إلغاء طلب المايك");
            } else error.postValue(r.error);
        });
    }

    public void loadSeatRequests(String roomId) {
        seatRequestsLoading.postValue(true);
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.SeatRequestsResult> r = c.getRoomRepository().seatRequests(roomId);
            if (r.success && r.data != null && r.data.items != null) {
                seatRequests.postValue(r.data.items);
            } else if (r.success) {
                seatRequests.postValue(new ArrayList<>());
            }
            // Always release the dialog's loading state, including API failures.
            seatRequestsLoading.postValue(false);
        });
    }

    public void approveSeat(String roomId, String userId, Integer seatIndex) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        final int realtimeGeneration = realtimeRoomEventGeneration.get();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<RoomDtos.RoomDto> r = c.getRoomRepository().approveSeat(roomId, userId, seatIndex);
                if (r != null && r.success) {
                    if (mutation == roomMutationGeneration.get()
                            && realtimeGeneration == realtimeRoomEventGeneration.get()
                            && r.data != null) room.postValue(r.data);
                    loadSeatRequests(roomId);
                    info.postValue("تمت الموافقة على الطلب");
                } else if (mutation == roomMutationGeneration.get()) {
                    error.postValue(r != null && r.error != null ? r.error : "تعذر الموافقة على طلب المايك");
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    public void assignSeat(String roomId, String userId, Integer seatIndex) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        final int realtimeGeneration = realtimeRoomEventGeneration.get();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<RoomDtos.RoomDto> r = c.getRoomRepository().assignSeat(roomId, userId, seatIndex);
                if (r != null && r.success) {
                    if (mutation == roomMutationGeneration.get()
                            && realtimeGeneration == realtimeRoomEventGeneration.get()
                            && r.data != null) room.postValue(r.data);
                    loadSeatRequests(roomId);
                    info.postValue("تم رفع المستخدم إلى المايك مباشرة");
                } else if (mutation == roomMutationGeneration.get()) {
                    error.postValue(r != null && r.error != null
                            ? r.error : "تعذر رفع المستخدم إلى المايك");
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    public void rejectSeat(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().rejectSeat(roomId, userId);
            if (r.success) {
                loadSeatRequests(roomId);
                info.postValue("تم رفض الطلب");
            } else error.postValue(r.error);
        });
    }

    public void inviteSeat(String roomId, String userId) {
        inviteSeat(roomId, userId, null);
    }

    public void inviteSeat(String roomId, String userId, Integer seatIndex) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().inviteSeat(roomId, userId, seatIndex);
            if (r.success) info.postValue("تم إرسال دعوة المايك");
            else error.postValue(r.error != null ? r.error : "تعذر إرسال الدعوة");
        });
    }

    public void inviteTaskGuest(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<java.util.Map<String, Object>> r =
                    c.getRoomRepository().inviteTaskGuest(roomId, userId);
            if (r.success) {
                Object msg = r.data != null ? r.data.get("message") : null;
                info.postValue(msg != null ? String.valueOf(msg) : "تم إرسال دعوة المهمة (40 ماسة)");
            } else {
                error.postValue(r.error != null ? r.error : "تعذر إرسال دعوة المهمة");
            }
        });
    }

    public void respondSeatInvite(String roomId, boolean accept) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        final int realtimeGeneration = realtimeRoomEventGeneration.get();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<RoomDtos.RoomDto> r = c.getRoomRepository().respondSeatInvite(roomId, accept);
                if (r != null && r.success && accept) {
                    if (mutation == roomMutationGeneration.get()
                            && realtimeGeneration == realtimeRoomEventGeneration.get()
                            && r.data != null) room.postValue(r.data);
                } else if (r == null || !r.success) {
                    if (mutation == roomMutationGeneration.get()) {
                        error.postValue(r != null && r.error != null
                                ? r.error : "تعذر الرد على دعوة المايك");
                    }
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    public void setGiftSounds(String roomId, boolean enabled) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r = c.getRoomRepository().setGiftSounds(roomId, enabled);
            if (r.success) room.postValue(r.data);
            else error.postValue(r.error);
        });
    }

    public void setDisplaySettings(String roomId, java.util.Map<String, Boolean> patch) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r = c.getRoomRepository().setDisplaySettings(roomId, patch);
            if (r.success) room.postValue(r.data);
            else error.postValue(r.error);
        });
    }

    public void clearPublicChat(String roomId) {
        c.getIoExecutor().execute(() -> {
            Result<java.util.Map<String, Object>> r =
                    c.getRoomRepository().clearPublicChat(roomId);
            if (!r.success) error.postValue(r.error);
        });
    }

    public void setChatAutoClearMinutes(String roomId, int minutes) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r =
                    c.getRoomRepository().setChatAutoClearMinutes(roomId, minutes);
            if (r.success) room.postValue(r.data);
            else error.postValue(r.error);
        });
    }

    public void lockRoom(String roomId, boolean locked) {
        lockRoom(roomId, locked, null);
    }

    public void lockRoom(String roomId, boolean locked, String password) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r = c.getRoomRepository().lock(roomId, locked, password);
            if (r.success) room.postValue(r.data);
            else error.postValue(r.error);
        });
    }

    public void setMic(String roomId, boolean muted) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<Object> result = c.getRoomRepository().setMic(roomId, muted);
                if (result == null || !result.success) {
                    if (mutation == roomMutationGeneration.get()) {
                        error.postValue(result != null && result.error != null
                                ? result.error : "تعذر تغيير حالة المايك");
                    }
                    return;
                }
                // Mic mute is a flag-only mutation. The server broadcasts room:mic_changed
                // with the committed mute flags. This endpoint never changes seat occupancy,
                // so do not follow it with a full room GET:
                // that second request can race a newer seat_taken/seat_left/seat_map event
                // and post an obsolete roster over the live authoritative socket state.
            } catch (Exception e) {
                if (mutation == roomMutationGeneration.get()) {
                    error.postValue(e.getMessage() != null ? e.getMessage()
                            : "تعذر تغيير حالة المايك");
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    public void setMic(String roomId, boolean muted, String targetUserId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().setMic(roomId, muted, targetUserId);
            if (r.success) {
                info.postValue(muted ? "تم كتم المايك" : "تم فك كتم المايك");
                refresh(roomId);
            } else {
                error.postValue(r.error != null ? r.error : "تعذر تغيير حالة المايك");
            }
        });
    }

    public void takeSeat(String roomId, int seatIndex) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        final int realtimeGeneration = realtimeRoomEventGeneration.get();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<RoomDtos.RoomDto> r = c.getRoomRepository().takeSeat(roomId, seatIndex);
                if (mutation == roomMutationGeneration.get()) {
                    if (r != null && r.success && r.data != null) {
                        // A socket seat mutation received while this request was in flight
                        // is newer than its HTTP snapshot; never paint the older response.
                        if (realtimeGeneration == realtimeRoomEventGeneration.get()) {
                            room.postValue(r.data);
                        }
                    } else error.postValue(r != null && r.error != null
                            ? r.error : "تعذر الصعود على المايك");
                }
            } catch (Exception e) {
                if (mutation == roomMutationGeneration.get()) {
                    error.postValue(e.getMessage() != null ? e.getMessage()
                            : "تعذر الصعود على المايك");
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    public void leaveSeat(String roomId) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        final int realtimeGeneration = realtimeRoomEventGeneration.get();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<RoomDtos.RoomDto> r = c.getRoomRepository().leaveSeat(roomId);
                if (mutation == roomMutationGeneration.get()) {
                    if (r != null && r.success && r.data != null) {
                        if (realtimeGeneration == realtimeRoomEventGeneration.get()) {
                            room.postValue(r.data);
                        }
                    } else error.postValue(r != null && r.error != null
                            ? r.error : "تعذر مغادرة المقعد");
                }
            } catch (Exception e) {
                if (mutation == roomMutationGeneration.get()) {
                    error.postValue(e.getMessage() != null ? e.getMessage()
                            : "تعذر مغادرة المقعد");
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    @Override protected void onCleared() {
        seatMutationExecutor.shutdownNow();
        super.onCleared();
    }

    public void removeMemberFromMic(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> action = c.getRoomRepository().removeMemberFromMic(roomId, userId, "moderator_remove_mic");
            if (!action.success) {
                error.postValue(action.error != null ? action.error : "تعذر إنزال المستخدم من المايك");
                return;
            }

            // Verify the authoritative room snapshot before reporting success. This
            // avoids telling staff the user was removed while the seat still appears
            // occupied in the refreshed room state.
            Result<RoomDtos.RoomDto> snapshot = c.getRoomUseCase.execute(roomId);
            if (!snapshot.success || snapshot.data == null) {
                error.postValue(snapshot.error != null
                        ? snapshot.error : "تم إرسال الطلب لكن تعذر التحقق من المقعد");
                return;
            }
            room.postValue(snapshot.data);
            boolean stillSeated = false;
            if (snapshot.data.seats != null) {
                for (RoomDtos.SeatDto seat : snapshot.data.seats) {
                    if (seat != null && userId.equals(seat.userId)) {
                        stillSeated = true;
                        break;
                    }
                }
            }
            if (stillSeated) {
                error.postValue("الخادم لم يؤكد إنزال المستخدم من المايك؛ حاول مرة أخرى");
            } else {
                info.postValue("تم إنزال المستخدم من المايك");
            }
        });
    }

    public void lockSeat(String roomId, int seatIndex, boolean locked) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r = c.getRoomRepository().lockSeat(roomId, seatIndex, locked);
            if (r.success) room.postValue(r.data);
            else error.postValue(r.error);
        });
    }

    public void resizeSeats(String roomId, int seatCount) {
        final int mutation = roomMutationGeneration.incrementAndGet();
        pendingRoomMutations.incrementAndGet();
        refreshGeneration.incrementAndGet();
        seatMutationExecutor.execute(() -> {
            try {
                Result<RoomDtos.RoomDto> saved =
                        c.getRoomRepository().resizeSeats(roomId, seatCount);
                if (saved == null || !saved.success) {
                    if (mutation == roomMutationGeneration.get()) {
                        error.postValue(saved != null && saved.error != null
                                ? saved.error : "تعذر حفظ عدد المقاعد");
                    }
                    return;
                }

                // The picker sends guest-seat count (10/15/20/30), while the
                // database/API stores the fixed host seat as well (11/16/21/31).
                // Compare against the persisted total, not the picker value, or a
                // successful resize is discarded and the previous room snapshot stays visible.
                final int expectedTotalSeatCount = seatCount + 1;
                Result<RoomDtos.RoomDto> snapshot = c.getRoomUseCase.execute(roomId);
                if (mutation != roomMutationGeneration.get()) return;
                if (snapshot != null && snapshot.success && snapshot.data != null
                        && snapshot.data.seatCount == expectedTotalSeatCount) {
                    room.postValue(snapshot.data);
                    info.postValue("تم حفظ عدد المقاعد ومزامنته للجميع: "
                            + Math.max(1, seatCount) + " مقعدًا");
                } else {
                    error.postValue(snapshot != null && snapshot.error != null
                            ? snapshot.error
                            : "لم يؤكد الخادم العدد الجديد للمقاعد؛ لم يتم اعتباره محفوظًا");
                }
            } catch (Exception e) {
                if (mutation == roomMutationGeneration.get()) {
                    error.postValue(e.getMessage() != null ? e.getMessage()
                            : "تعذر حفظ عدد المقاعد");
                }
            } finally {
                pendingRoomMutations.decrementAndGet();
            }
        });
    }

    public void leaveRoom(String roomId) {
        c.getIoExecutor().execute(() -> c.getRoomRepository().leave(roomId));
    }

    public void closeRoom(String roomId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().close(roomId);
            if (!r.success) error.postValue(r.error != null ? r.error : "تعذر إيقاف البث");
        });
    }

    public void kickUser(String roomId, String userId, String reason) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().kick(roomId, userId, reason);
            if (r.success) {
                info.postValue("تم إخراج المستخدم من الغرفة");
                refresh(roomId);
            } else error.postValue(r.error != null ? r.error : "تعذر الإخراج");
        });
    }

    public void banUser(String roomId, String userId, String reason, Integer durationMinutes) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().ban(roomId, userId, reason, durationMinutes);
            if (r.success) {
                info.postValue(durationMinutes == null || durationMinutes <= 0
                        ? "تم حظر المستخدم من هذا الروم نهائياً"
                        : "تم تطبيق الحظر المؤقت ومنع الدخول");
                refresh(roomId);
            } else error.postValue(r.error != null ? r.error : "تعذر الحظر");
        });
    }

    public void unbanUser(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().unban(roomId, userId);
            if (r.success) info.postValue("تم رفع الحظر");
            else error.postValue(r.error != null ? r.error : "تعذر رفع الحظر");
        });
    }

    public void addModerator(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().addModerator(roomId, userId);
            if (r.success) {
                info.postValue("تم إضافة مشرف");
                refresh(roomId);
            } else error.postValue(r.error);
        });
    }

    public void removeModerator(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().removeModerator(roomId, userId);
            if (r.success) {
                info.postValue("تم إزالة المشرف");
                refresh(roomId);
            } else error.postValue(r.error);
        });
    }

    public void updateModeratorPermissions(
            String roomId, String userId, boolean music, boolean frames, boolean games,
            boolean mute, boolean kick, boolean ban, boolean seats, boolean invite,
            boolean manageRoom) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().updateModeratorPermissions(
                    roomId, userId, music, frames, games, mute, kick, ban,
                    seats, invite, manageRoom);
            if (r.success) {
                info.postValue("تم تحديث صلاحيات المشرف");
                refresh(roomId);
            } else error.postValue(r.error);
        });
    }

    public void setCohost(String roomId, String userId) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().setCohost(roomId, userId);
            if (r.success) {
                info.postValue("تم تعيين مساعد المضيف");
                refresh(roomId);
            } else error.postValue(r.error);
        });
    }

    public void updateCover(String roomId, String coverUrl) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r = c.getRoomRepository().update(roomId, null, coverUrl);
            if (r.success) {
                room.postValue(r.data);
                info.postValue("تم تحديث صورة الروم");
            } else error.postValue(r.error);
        });
    }

    public void updateTitle(String roomId, String title) {
        c.getIoExecutor().execute(() -> {
            Result<RoomDtos.RoomDto> r = c.getRoomRepository().update(roomId, title, null);
            if (r.success) {
                room.postValue(r.data);
                info.postValue("تم تحديث اسم الغرفة");
            } else error.postValue(r.error);
        });
    }

    public void setBackground(String roomId, String backgroundUrl) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().setBackground(roomId, backgroundUrl);
            if (r.success) {
                // The server has confirmed persistence; update the visible room immediately
                // instead of waiting for a second GET /rooms/:id to finish.
                RoomDtos.RoomDto current = room.getValue();
                if (current != null) {
                    current.backgroundUrl = backgroundUrl;
                    room.postValue(current);
                } else {
                    refresh(roomId);
                }
                info.postValue("تم تغيير خلفية الغرفة");
            } else {
                error.postValue(r.error != null ? r.error : "تعذر تطبيق خلفية الغرفة");
            }
        });
    }

    public void setRoomFrame(String roomId, String roomCardUrl) {
        c.getIoExecutor().execute(() -> {
            Result<Object> r = c.getRoomRepository().setFrame(roomId, roomCardUrl);
            if (r.success) {
                info.postValue("تم تغيير إطار الغرفة");
                refresh(roomId);
            } else error.postValue(r.error);
        });
    }
}
