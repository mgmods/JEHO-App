package com.Dramizo.Series.presentation.common;

import com.Dramizo.Series.util.StaffRoleHelper;
import com.Dramizo.Series.util.StaffIdentityConfigCache;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.Drawable;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.app.AlertDialog;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.fragment.app.FragmentActivity;

import com.Dramizo.Series.R;
import com.Dramizo.Series.data.remote.dto.AuthDtos;
import com.Dramizo.Series.data.remote.dto.ChatDtos;
import com.Dramizo.Series.di.AppContainer;
import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.chat.ChatConversationActivity;
import com.Dramizo.Series.presentation.gifts.GiftBottomSheet;
import com.Dramizo.Series.presentation.profile.ProfileActivity;
import com.Dramizo.Series.util.ApiCall;
import com.Dramizo.Series.util.AgencyUi;
import com.Dramizo.Series.util.AssetCatalog;
import com.Dramizo.Series.util.AuraDialogHelper;
import com.Dramizo.Series.util.AvatarCosmetics;
import com.Dramizo.Series.util.FlagImages;
import com.Dramizo.Series.util.GenderVerifiedBadge;
import com.Dramizo.Series.util.HostSignalView;
import com.Dramizo.Series.util.VipStyle;
import com.Dramizo.Series.util.VipNameStyle;
import com.bumptech.glide.Glide;
import com.bumptech.glide.request.target.CustomTarget;
import com.bumptech.glide.request.transition.Transition;
import com.google.android.material.bottomsheet.BottomSheetDialog;

import java.util.HashMap;
import java.util.Map;
import java.util.List;
import java.util.UUID;

/**
 * Same Mikoo-style user card as the in-room profile sheet, for use anywhere
 * outside VoiceRoom (chat, friends, ranking, search, …).
 * Room admin actions stay in {@code VoiceRoomActivity#showUserCard}.
 */
public final class UserProfileCardSheet {
    private UserProfileCardSheet() {}

    public static void show(@NonNull FragmentActivity activity, @Nullable String userId) {
        show(activity, userId, null, null, 0, 1);
    }

    public static void show(
            @NonNull FragmentActivity activity,
            @Nullable String userId,
            @Nullable String name,
            @Nullable String avatarUrl) {
        show(activity, userId, name, avatarUrl, 0, 1);
    }

    public static void show(
            @NonNull FragmentActivity activity,
            @Nullable String userId,
            @Nullable String name,
            @Nullable String avatarUrl,
            int vipLevel,
            int userLevel) {
        if (userId == null || userId.trim().isEmpty()) {
            Toast.makeText(activity, R.string.error_generic, Toast.LENGTH_SHORT).show();
            return;
        }
        final String uid = userId.trim();
        final AppContainer container = ContainerProvider.from(activity);
        final String myId = resolveMyUserId(container);

        BottomSheetDialog dialog = AuraDialogHelper.bottomSheet(activity);
        View sheet = activity.getLayoutInflater().inflate(R.layout.dialog_room_user_card, null);
        AuraDialogHelper.applyContent(sheet);
        dialog.setContentView(sheet);
        dialog.setOnShowListener(d -> {
            AuraDialogHelper.configureShown(dialog);
            View bs = dialog.findViewById(com.google.android.material.R.id.design_bottom_sheet);
            if (bs != null) bs.setBackgroundResource(android.R.color.transparent);
        });

        TextView tvName = sheet.findViewById(R.id.tvUserName);
        TextView tvUserId = sheet.findViewById(R.id.tvUserId);
        ImageView btnCopyId = sheet.findViewById(R.id.btnCopyId);
        ImageView imgCountryFlag = sheet.findViewById(R.id.imgCountryFlag);
        ImageView imgGender = sheet.findViewById(R.id.imgGender);
        TextView tvOnlineStatus = sheet.findViewById(R.id.tvOnlineStatus);
        TextView tvStatFollowing = sheet.findViewById(R.id.tvStatFollowing);
        TextView tvStatFans = sheet.findViewById(R.id.tvStatFans);
        TextView tvStatVisitors = sheet.findViewById(R.id.tvStatVisitors);
        TextView tvPropFamily = sheet.findViewById(R.id.tvPropFamily);
        TextView tvPropSupporters = sheet.findViewById(R.id.tvPropSupportersCount);
        TextView tvPropFriends = sheet.findViewById(R.id.tvPropFriendsCount);
        View propFamily = sheet.findViewById(R.id.propFamily);
        View propSupporters = sheet.findViewById(R.id.propSupporters);
        ImageView imgVipMedal = sheet.findViewById(R.id.imgVipMedal);
        ImageView imgEntryRide = sheet.findViewById(R.id.imgEntryRide);
        ImageView img = sheet.findViewById(R.id.imgUserAvatar);
        View superAdminFrame = sheet.findViewById(R.id.superAdminAvatarFrame);
        ImageView frame = sheet.findViewById(R.id.imgUserFrame);
        ImageView vipHead = sheet.findViewById(R.id.imgVipHead);
        ImageView vipMainIcon = sheet.findViewById(R.id.imgVipMainIcon);
        ImageView vipHorizontalBadge = sheet.findViewById(R.id.imgVipHorizontalBadge);
        ImageView hostBadge = sheet.findViewById(R.id.imgUserHostBadge);
        View rowAgency = sheet.findViewById(R.id.rowAgency);
        ImageView imgAgencyLogo = sheet.findViewById(R.id.imgAgencyLogo);
        TextView tvAgencyName = sheet.findViewById(R.id.tvAgencyName);
        TextView tvAgencyGid = sheet.findViewById(R.id.tvAgencyGid);
        View userCardBg = sheet.findViewById(R.id.userCardBg);
        View moreActionsBlock = sheet.findViewById(R.id.moreActionsBlock);
        TextView chipVip = sheet.findViewById(R.id.chipVip);
        TextView chipMember = sheet.findViewById(R.id.chipMember);
        TextView chipCharm = sheet.findViewById(R.id.chipCharm);
        TextView chipWealth = sheet.findViewById(R.id.chipWealth);
        LinearLayout earnedMedalsRow = sheet.findViewById(R.id.userCardEarnedMedals);
        View earnedMedalsScroll = sheet.findViewById(R.id.userCardEarnedMedalsScroll);
        TextView chipFirstDay = sheet.findViewById(R.id.chipFirstDay);
        TextView btnHi = sheet.findViewById(R.id.btnHi);
        View rowHostTasks = sheet.findViewById(R.id.rowHostTasks);
        View actCpRequest = sheet.findViewById(R.id.actCpRequest);
        View rowCpRelationship = sheet.findViewById(R.id.rowCpRelationship);
        ImageView imgCpPartnerAvatar = sheet.findViewById(R.id.imgCpPartnerAvatar);
        TextView tvCpRelationship = sheet.findViewById(R.id.tvCpRelationship);
        View cpTopPartnerWrap = sheet.findViewById(R.id.cpTopPartnerWrap);
        ImageView imgCpPartnerTop = sheet.findViewById(R.id.imgCpPartnerTop);
        ImageView imgCpPartnerTopFrame = sheet.findViewById(R.id.imgCpPartnerTopFrame);
        TextView tvCpTopHeart = sheet.findViewById(R.id.tvCpTopHeart);

        final String[] publicIdHold = {""};
        final String[] displayNameHold = {name != null ? name : ""};
        final String[] avatarHold = {avatarUrl != null ? avatarUrl : ""};
        final String[] vipFrameHold = {VipStyle.profileNobilityFrameUrl(vipLevel, null)};
        HostSignalView userCardHostSignal = sheet.findViewById(R.id.userCardHostSignal);

        if (tvName != null) {
            tvName.setText(displayNameHold[0].isEmpty() ? "مستخدم" : displayNameHold[0]);
        }
        if (chipVip != null) chipVip.setVisibility(View.GONE);
        if (imgVipMedal != null) imgVipMedal.setVisibility(View.GONE);
        if (vipMainIcon != null) vipMainIcon.setVisibility(View.GONE);
        if (vipHorizontalBadge != null) vipHorizontalBadge.setVisibility(View.GONE);
        AvatarCosmetics.styleUserCardBadges(
                chipVip, chipMember, chipCharm, chipWealth, 0, userLevel, 0L, 0L);
        if (chipMember != null) chipMember.setText(String.valueOf(Math.max(1, userLevel)));
        styleStatChips(chipCharm, chipWealth);
        AgencyUi.applyUserCardSheet(userCardBg, moreActionsBlock, vipLevel);
        bindVipMedal(imgVipMedal, vipLevel, null);
        if (vipHead != null) { vipHead.setImageDrawable(null); vipHead.setVisibility(View.GONE); }
        AvatarCosmetics.bindProfileWear(
                userCardHostSignal, img, frame, avatarHold[0], vipFrameHold[0],
                null, null, Math.max(1, vipLevel));
        if (rowAgency != null) rowAgency.setVisibility(View.GONE);
        if (rowHostTasks != null) rowHostTasks.setVisibility(View.GONE);
        if (btnHi != null) btnHi.setVisibility(View.GONE);
        if (chipFirstDay != null) chipFirstDay.setVisibility(View.GONE);

        // Public CP badge: fetched from the public profile endpoint, so every viewer sees the same active bond.
        if (rowCpRelationship != null) rowCpRelationship.setVisibility(View.GONE);
        if (cpTopPartnerWrap != null) cpTopPartnerWrap.setVisibility(View.GONE);
        if (tvCpTopHeart != null) tvCpTopHeart.setVisibility(View.GONE);
        // CP relationships are started only by sending a configured CP gift.
        // Hide the legacy profile action for every profile (including older layouts).
        if (actCpRequest != null) {
            actCpRequest.setVisibility(View.GONE);
            actCpRequest.setOnClickListener(null);
            actCpRequest.setClickable(false);
        }
        if (uid != null && !uid.trim().isEmpty()) {
            container.getIoExecutor().execute(() -> {
                Result<List<Map<String, Object>>> cp = ApiCall.execute(container.getUserApi().cpProfileRelationships(uid));
                if (!cp.success || cp.data == null || cp.data.isEmpty()) return;
                Map<String, Object> relation = cp.data.get(0);
                String relationStatus = relation.get("status") == null ? ""
                        : String.valueOf(relation.get("status")).trim().toLowerCase(java.util.Locale.ROOT);
                if (Boolean.FALSE.equals(relation.get("isActive")) || Boolean.FALSE.equals(relation.get("active"))
                        || relation.get("endedAt") != null || relationStatus.contains("ended")
                        || relationStatus.contains("reject") || relationStatus.contains("expired")
                        || relationStatus.contains("pending") || relationStatus.contains("inactive")) return;
                Object partnerObj = relation.get("partner");
                if (!(partnerObj instanceof Map)) partnerObj = relation.get("partnerUser");
                if (!(partnerObj instanceof Map)) partnerObj = relation.get("linkedUser");
                if (!(partnerObj instanceof Map)) partnerObj = relation.get("relatedUser");
                if (!(partnerObj instanceof Map)) partnerObj = relation.get("otherUser");
                if (!(partnerObj instanceof Map)) partnerObj = relation.get("counterpart");
                Map<?, ?> cpPartner = partnerObj instanceof Map ? (Map<?, ?>) partnerObj : null;
                String type = String.valueOf(relation.get("type") == null ? "" : relation.get("type"));
                String partnerNameValue = cpPartner == null ? "" : firstNonEmpty(
                        cpPartner.get("displayName") == null ? null : String.valueOf(cpPartner.get("displayName")),
                        cpPartner.get("username") == null ? null : String.valueOf(cpPartner.get("username")));
                final String partnerName = partnerNameValue == null ? "" : partnerNameValue;
                String partnerAvatar = cpPartner == null ? "" : firstNonEmpty(
                        cpPartner.get("avatarUrl") == null ? null : String.valueOf(cpPartner.get("avatarUrl")),
                        cpPartner.get("avatar") == null ? null : String.valueOf(cpPartner.get("avatar")),
                        cpPartner.get("profileImageUrl") == null ? null : String.valueOf(cpPartner.get("profileImageUrl")),
                        cpPartner.get("photoUrl") == null ? null : String.valueOf(cpPartner.get("photoUrl")),
                        cpPartner.get("picture") == null ? null : String.valueOf(cpPartner.get("picture")),
                        cpPartner.get("imageUrl") == null ? null : String.valueOf(cpPartner.get("imageUrl")),
                        cpPartner.get("profilePicture") == null ? null : String.valueOf(cpPartner.get("profilePicture")),
                        cpPartner.get("photo") == null ? null : String.valueOf(cpPartner.get("photo")),
                        cpPartner.get("avatar_url") == null ? null : String.valueOf(cpPartner.get("avatar_url")), "");
                String partnerFrame = cpPartner == null ? "" : firstNonEmpty(
                        cpPartner.get("vipBadgeUrl") == null ? null : String.valueOf(cpPartner.get("vipBadgeUrl")),
                        cpPartner.get("profileFrameUrl") == null ? null : String.valueOf(cpPartner.get("profileFrameUrl")),
                        cpPartner.get("frameUrl") == null ? null : String.valueOf(cpPartner.get("frameUrl")),
                        cpPartner.get("avatarFrameUrl") == null ? null : String.valueOf(cpPartner.get("avatarFrameUrl")),
                        cpPartner.get("vipTouUrl") == null ? null : String.valueOf(cpPartner.get("vipTouUrl")), "");
                int partnerVipLevel = 0;
                String partnerVipTou = cpPartner == null || cpPartner.get("vipTouUrl") == null
                        ? "" : String.valueOf(cpPartner.get("vipTouUrl"));
                try {
                    Object level = cpPartner == null ? null : cpPartner.get("vipLevel");
                    partnerVipLevel = level == null ? 0 : Integer.parseInt(String.valueOf(level));
                } catch (Exception ignored) { }
                if (partnerFrame == null || partnerFrame.trim().isEmpty()) {
                    String fallbackFrame = VipStyle.profileNobilityFrameUrl(partnerVipLevel, partnerVipTou);
                    partnerFrame = fallbackFrame == null ? "" : fallbackFrame;
                }
                final String partnerFrameUrl = partnerFrame == null ? "" : partnerFrame.trim();
                activity.runOnUiThread(() -> {
                    if (activity.isFinishing() || rowCpRelationship == null) return;
                    rowCpRelationship.setVisibility(View.VISIBLE);
                    if (tvCpRelationship != null) tvCpRelationship.setText(cpTypeLabel(type) + (partnerName.isEmpty() ? "" : " · " + partnerName));
                    String resolvedPartnerAvatar = partnerAvatar == null || partnerAvatar.trim().isEmpty()
                            ? null : AssetCatalog.absoluteUrl(partnerAvatar.trim());
                    if (imgCpPartnerAvatar != null) {
                        com.Dramizo.Series.util.AvatarImageLoader.load(imgCpPartnerAvatar, partnerAvatar);
                    }
                    // Same paired-avatar header used in the room card: large account photo,
                    // smaller real linked partner photo, and the relationship symbol between them.
                    if (cpTopPartnerWrap != null && cpPartner != null) {
                        cpTopPartnerWrap.setVisibility(View.VISIBLE);
                        if (imgCpPartnerTop != null) {
                            com.Dramizo.Series.util.AvatarImageLoader.load(imgCpPartnerTop, partnerAvatar);
                        }
                        if (imgCpPartnerTopFrame != null) {
                            if (partnerFrameUrl.isEmpty()) {
                                imgCpPartnerTopFrame.setImageDrawable(null);
                                imgCpPartnerTopFrame.setVisibility(View.GONE);
                            } else {
                                imgCpPartnerTopFrame.setVisibility(View.VISIBLE);
                                Glide.with(activity).load(AssetCatalog.absoluteUrl(partnerFrameUrl))
                                        .into(imgCpPartnerTopFrame);
                            }
                        }
                        if (tvCpTopHeart != null) {
                            tvCpTopHeart.setText(cpTypeSymbol(type));
                            tvCpTopHeart.setVisibility(View.VISIBLE);
                            tvCpTopHeart.setTextColor(android.graphics.Color.parseColor("#FFFF6FA9"));
                            tvCpTopHeart.setShadowLayer(8f, 0f, 0f, android.graphics.Color.parseColor("#FFFF8DB9"));
                            android.animation.ObjectAnimator sx = android.animation.ObjectAnimator.ofFloat(tvCpTopHeart, View.SCALE_X, 1f, 1.18f, 1f);
                            android.animation.ObjectAnimator sy = android.animation.ObjectAnimator.ofFloat(tvCpTopHeart, View.SCALE_Y, 1f, 1.18f, 1f);
                            android.animation.ObjectAnimator alpha = android.animation.ObjectAnimator.ofFloat(tvCpTopHeart, View.ALPHA, 0.78f, 1f, 0.78f);
                            android.animation.AnimatorSet motion = new android.animation.AnimatorSet();
                            motion.playTogether(sx, sy, alpha); motion.setDuration(900L);
                            motion.setInterpolator(new android.view.animation.AccelerateDecelerateInterpolator());
                            sx.setRepeatCount(android.animation.ValueAnimator.INFINITE);
                            sy.setRepeatCount(android.animation.ValueAnimator.INFINITE);
                            alpha.setRepeatCount(android.animation.ValueAnimator.INFINITE);
                            motion.start();
                            dialog.setOnDismissListener(d -> motion.cancel());
                        }
                    }
                    if (actCpRequest != null) actCpRequest.setVisibility(View.GONE);
                });
            });
        }

        UserSocialNav.wireUserCard(activity, sheet, uid, myId, dialog::dismiss);

        // Hide in-room admin / mic controls outside VoiceRoom.
        hide(sheet, R.id.actMute);
        hide(sheet, R.id.actModerator);
        hide(sheet, R.id.actInviteGuest);
        hide(sheet, R.id.actTaskInvite);
        hide(sheet, R.id.actXo);
        hide(sheet, R.id.actKick);
        hide(sheet, R.id.actBan);
        hide(sheet, R.id.rowMicControls);
        hide(sheet, R.id.actOpenMic);
        hide(sheet, R.id.actCloseMic);
        hide(sheet, R.id.actUnmute);
        // @-mention is room-only.
        hide(sheet, R.id.actAt);

        TextView actionsTitle = sheet.findViewById(R.id.tvUserActionsTitle);
        if (actionsTitle != null) {
            actionsTitle.setText("خيارات المستخدم والتفاعل");
            actionsTitle.setTextColor(0xFF374151);
        }

        if (btnCopyId != null) {
            btnCopyId.setOnClickListener(v -> {
                String pid = publicIdHold[0];
                if (pid == null || pid.isEmpty()) return;
                ClipboardManager cm =
                        (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("ID", pid));
                    Toast.makeText(activity, "تم نسخ المعرف", Toast.LENGTH_SHORT).show();
                }
            });
        }

        container.getIoExecutor().execute(() -> {
            // Count as a profile visit (Mikoo visitor counter).
            if (myId != null && !myId.equals(uid)) {
                try {
                    container.getUserApi().visit(uid).execute();
                } catch (Exception ignored) {
                }
            }
            Result<AuthDtos.UserDto> r =
                    ApiCall.execute(container.getUserApi().getUser(uid));
            if (!r.success || r.data == null) return;
            AuthDtos.UserDto u = r.data;
            List<com.Dramizo.Series.data.remote.dto.BadgeDto> earnedMedals = java.util.Collections.emptyList();
            try {
                retrofit2.Response<com.Dramizo.Series.data.remote.dto.ApiResponse<List<com.Dramizo.Series.data.remote.dto.BadgeDto>>> badgeResponse = container.getUserApi().earnedBadges(uid).execute();
                if (badgeResponse.isSuccessful() && badgeResponse.body() != null && badgeResponse.body().data != null) earnedMedals = badgeResponse.body().data;
            } catch (Exception ignored) { }
            final List<com.Dramizo.Series.data.remote.dto.BadgeDto> profileMedals = earnedMedals;
            activity.runOnUiThread(() -> {
                if (!dialog.isShowing()) return;
                int liveVip = Math.max(0, u.vipLevel);
                // Use the same single equipped/VIP-tier frame as seats, profile and chat.
                vipFrameHold[0] = AvatarCosmetics.avatarFrameUrl(u);
                if (u.avatarUrl != null && !u.avatarUrl.isEmpty()) avatarHold[0] = u.avatarUrl;
                if (u.displayName != null && !u.displayName.isEmpty()) {
                    displayNameHold[0] = u.displayName;
                }
                AvatarCosmetics.bindProfileWear(
                        userCardHostSignal, img, frame, avatarHold[0], vipFrameHold[0],
                        null, null, Math.max(1, liveVip));
                // Remove the old VIP head banner as well; only the dashboard main icon and horizontal badge remain.
                if (vipHead != null) { vipHead.setImageDrawable(null); vipHead.setVisibility(View.GONE); }
                // Head owns: ride entry + VIP medal (Mikoo property head).
                bindEntryRide(imgEntryRide, firstNonEmpty(u.entryAnimationUrl, u.entryEffectUrl));
                // The legacy VIP badge/medal is intentionally absent from the popup.
                if (imgVipMedal != null) { imgVipMedal.setImageDrawable(null); imgVipMedal.setVisibility(View.GONE); }
                if (chipVip != null) { chipVip.setText(null); chipVip.setVisibility(View.GONE); }
                if (vipMainIcon != null) {
                    String mainIconUrl = liveVip > 0 ? firstNonEmpty(u.vipMainIconUrl, "") : "";
                    if (mainIconUrl == null || mainIconUrl.trim().isEmpty()) { vipMainIcon.setImageDrawable(null); vipMainIcon.setVisibility(View.GONE); }
                    else { vipMainIcon.setVisibility(View.VISIBLE); Glide.with(activity).load(AssetCatalog.absoluteUrl(mainIconUrl.trim())).into(vipMainIcon); }
                }
                if (vipHorizontalBadge != null) {
                    String horizontalUrl = liveVip > 0 ? firstNonEmpty(u.vipHorizontalBadgeUrl, "") : "";
                    if (horizontalUrl == null || horizontalUrl.trim().isEmpty()) { vipHorizontalBadge.setImageDrawable(null); vipHorizontalBadge.setVisibility(View.GONE); }
                    else { vipHorizontalBadge.setVisibility(View.VISIBLE); Glide.with(activity).load(AssetCatalog.absoluteUrl(horizontalUrl.trim())).into(vipHorizontalBadge); }
                }
                bindAgency(activity, rowAgency, imgAgencyLogo, tvAgencyName, tvAgencyGid, u.agency);
                boolean isAgencyOwner = u.agency != null && ("owner".equalsIgnoreCase(u.agency.role)
                        || "leader".equalsIgnoreCase(u.agency.role));
                if (isAgencyOwner) {
                    if (rowAgency != null) rowAgency.setVisibility(View.VISIBLE);
                    if (tvAgencyName != null) {
                        tvAgencyName.setText(StaffRoleHelper.genderizeLabel("♛  قائد وكالة", u.gender));
                    }
                    if (tvAgencyGid != null) tvAgencyGid.setVisibility(View.GONE);
                    if (imgAgencyLogo != null) {
                        String ownerAgencyLogo = u.agency.logoUrl;
                        if (ownerAgencyLogo != null && !ownerAgencyLogo.trim().isEmpty()) {
                            Glide.with(activity).load(AssetCatalog.absoluteUrl(ownerAgencyLogo))
                                    .placeholder(R.drawable.icon_agency)
                                    .error(R.drawable.icon_agency)
                                    .centerCrop().into(imgAgencyLogo);
                        } else {
                            imgAgencyLogo.setImageResource(R.drawable.icon_agency);
                        }
                    }
                    if (rowAgency != null) rowAgency.setOnClickListener(v -> {
                        if (u.agency.id != null) AgencyFamilyInfoSheet.show(activity, u.agency.id);
                    });
                } else if (u.agency != null && "host".equalsIgnoreCase(u.agency.role)) {
                    if (rowAgency != null) rowAgency.setVisibility(View.VISIBLE);
                    if (tvAgencyName != null) {
                        tvAgencyName.setText(StaffRoleHelper.genderizeLabel("مضيف", u.gender));
                    }
                    if (tvAgencyGid != null) tvAgencyGid.setVisibility(View.GONE);
                    if (imgAgencyLogo != null) {
                        String hostAgencyLogo = u.agency.logoUrl;
                        if (hostAgencyLogo != null && !hostAgencyLogo.trim().isEmpty()) {
                            Glide.with(activity).load(AssetCatalog.absoluteUrl(hostAgencyLogo))
                                    .placeholder(R.drawable.icon_agency)
                                    .error(R.drawable.icon_agency)
                                    .centerCrop().into(imgAgencyLogo);
                        } else {
                            imgAgencyLogo.setImageResource(R.drawable.icon_agency);
                        }
                    }
                    if (rowAgency != null) rowAgency.setOnClickListener(v -> {
                        if (u.agency.id != null) AgencyFamilyInfoSheet.show(activity, u.agency.id);
                    });
                } else if (u.agencyClub != null && u.agencyClub.role != null && !u.agencyClub.role.trim().isEmpty()) {
                    String clubRole = u.agencyClub.role.trim().toLowerCase(java.util.Locale.ROOT);
                    String clubRoleLabel = "owner".equals(clubRole) || "leader".equals(clubRole)
                            ? "♛  قائد وكالة"
                            : ("host".equals(clubRole) ? "مضيف"
                                : (("manager".equals(clubRole) || "admin".equals(clubRole)
                                    || "agency_admin".equals(clubRole)) ? "أدمن وكالة" : ""));
                    if (clubRoleLabel.isEmpty()) {
                        if (rowAgency != null) rowAgency.setVisibility(View.GONE);
                    } else {
                        if (rowAgency != null) rowAgency.setVisibility(View.VISIBLE);
                        if (tvAgencyName != null) tvAgencyName.setText(StaffRoleHelper.genderizeLabel(clubRoleLabel, u.gender));
                        if (tvAgencyGid != null) tvAgencyGid.setVisibility(View.GONE);
                        if (imgAgencyLogo != null) {
                            String clubLogo = u.agencyClub.agencyLogoUrl;
                            if (clubLogo != null && !clubLogo.trim().isEmpty()) {
                                Glide.with(activity).load(AssetCatalog.absoluteUrl(clubLogo))
                                        .placeholder(R.drawable.icon_agency)
                                        .error(R.drawable.icon_agency)
                                        .centerCrop().into(imgAgencyLogo);
                            } else {
                                imgAgencyLogo.setImageResource(R.drawable.icon_agency);
                            }
                        }
                        if (rowAgency != null) rowAgency.setOnClickListener(v -> {
                            if (u.agencyClub.agencyId != null) AgencyFamilyInfoSheet.show(activity, u.agencyClub.agencyId);
                        });
                    }
                }
                AgencyUi.applyUserCardSheet(userCardBg, moreActionsBlock, liveVip);
                // Dashboard-uploaded profile-card art and nameplate are applied from equipped cosmetics.
                String vipProfileCard = firstNonEmpty(u.profileCardUrl, u.vipCardUrl);
                if (vipProfileCard != null && !vipProfileCard.trim().isEmpty() && userCardBg != null) {
                    try {
                        Glide.with(activity).load(AssetCatalog.absoluteUrl(vipProfileCard)).into(new CustomTarget<Drawable>() {
                            @Override public void onResourceReady(@NonNull Drawable resource, @Nullable Transition<? super Drawable> transition) {
                                if (dialog.isShowing()) userCardBg.setBackground(resource);
                            }
                            @Override public void onLoadCleared(@Nullable Drawable placeholder) { }
                        });
                    } catch (Exception ignored) { }
                }
                if (tvName != null && u.nameplateUrl != null && !u.nameplateUrl.trim().isEmpty()) {
                    try {
                        Glide.with(activity).load(AssetCatalog.absoluteUrl(u.nameplateUrl)).into(new CustomTarget<Drawable>() {
                            @Override public void onResourceReady(@NonNull Drawable resource, @Nullable Transition<? super Drawable> transition) {
                                if (dialog.isShowing()) tvName.setBackground(resource);
                            }
                            @Override public void onLoadCleared(@Nullable Drawable placeholder) { }
                        });
                    } catch (Exception ignored) { }
                }
                if (tvName != null) {
                    String displayName = displayNameHold[0].isEmpty() ? "مستخدم" : displayNameHold[0];
                    if (superAdminFrame != null) {
                        boolean isSuperAdmin = StaffRoleHelper.isSuper(u);
                        superAdminFrame.setVisibility(isSuperAdmin ? View.VISIBLE : View.GONE);
                        if (isSuperAdmin) {
                            GradientDrawable ring = new GradientDrawable();
                            ring.setShape(GradientDrawable.OVAL);
                            ring.setColor(Color.TRANSPARENT);
                            ring.setStroke(Math.max(2, Math.round(activity.getResources().getDisplayMetrics().density * 3)),
                                    Color.rgb(255, 194, 64));
                            superAdminFrame.setBackground(ring);
                        }
                    }
                    String staffBadge = StaffRoleHelper.badgeAr(u);
                    String staffRole = StaffRoleHelper.normalize(u);
                    if (!staffBadge.isEmpty()) {
                        StaffIdentityConfigCache.RoleIdentity identity = StaffIdentityConfigCache.get(staffRole);
                        String roleLabel = StaffRoleHelper.genderizeLabel(
                                identity.label.isEmpty() ? staffBadge : identity.label, u.gender);
                        tvName.setTag("staff:" + staffRole);

                        // Role identity is rendered in its own slot so a dashboard image
                        // replaces the text completely instead of being appended to the name.
                        ViewGroup nameRow = tvName.getParent() instanceof ViewGroup
                                ? (ViewGroup) tvName.getParent() : null;
                        TextView roleText = nameRow == null ? null
                                : (TextView) nameRow.findViewWithTag("jeho_role_identity_text");
                        ImageView roleImage = nameRow == null ? null
                                : nameRow.findViewWithTag("jeho_role_identity_image");

                        if (roleText == null && nameRow != null) {
                            roleText = new TextView(activity);
                            roleText.setTag("jeho_role_identity_text");
                            roleText.setSingleLine(true);
                            roleText.setMaxLines(1);
                            roleText.setIncludeFontPadding(false);
                            roleText.setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 11f);
                            int padH = Math.round(7 * activity.getResources().getDisplayMetrics().density);
                            int padV = Math.round(2 * activity.getResources().getDisplayMetrics().density);
                            roleText.setPadding(padH, padV, padH, padV);
                            int index = Math.min(nameRow.indexOfChild(tvName) + 1, nameRow.getChildCount());
                            nameRow.addView(roleText, index);
                        }

                        if (roleText != null) {
                            roleText.setText(roleLabel);
                            applyDashboardRoleTextStyle(roleText, identity.accentColor);
                            roleText.setVisibility(View.VISIBLE);
                        }
                        tvName.setText(displayName);

                        final TextView roleTextFinal = roleText;
                        final ViewGroup nameRowFinal = nameRow;
                        final ImageView[] roleImageRef = new ImageView[]{roleImage};
                        StaffIdentityConfigCache.load(activity, () -> {
                            if (!dialog.isShowing() || !("staff:" + staffRole).equals(tvName.getTag())) return;
                            StaffIdentityConfigCache.RoleIdentity latest = StaffIdentityConfigCache.get(staffRole);
                            String latestLabel = StaffRoleHelper.genderizeLabel(
                                    latest.label.isEmpty() ? staffBadge : latest.label, u.gender);

                            tvName.setText(displayName);
                            if (roleTextFinal != null) {
                                roleTextFinal.setText(latestLabel);
                                applyDashboardRoleTextStyle(roleTextFinal, latest.accentColor);
                                roleTextFinal.setVisibility(View.VISIBLE);
                            }

                            if (!latest.frameUrl.isEmpty() && frame != null) {
                                try {
                                    frame.setVisibility(View.VISIBLE);
                                    Glide.with(activity).load(AssetCatalog.absoluteUrl(latest.frameUrl)).into(frame);
                                } catch (Exception ignored) { }
                            }

                            if (!latest.nameplateUrl.isEmpty()) {
                                try {
                                    Glide.with(activity).load(AssetCatalog.absoluteUrl(latest.nameplateUrl)).into(new CustomTarget<Drawable>() {
                                        @Override public void onResourceReady(@NonNull Drawable resource, @Nullable Transition<? super Drawable> transition) {
                                            if (dialog.isShowing() && ("staff:" + staffRole).equals(tvName.getTag())) tvName.setBackground(resource);
                                        }
                                        @Override public void onLoadCleared(@Nullable Drawable placeholder) { }
                                    });
                                } catch (Exception ignored) { }
                            }

                            String badgeUrl = latest.badgeUrl == null ? "" : latest.badgeUrl.trim();
                            if (!badgeUrl.isEmpty() && nameRowFinal != null && roleTextFinal != null) {
                                if (roleImageRef[0] == null) {
                                    ImageView target = new ImageView(activity);
                                    target.setTag("jeho_role_identity_image");
                                    target.setScaleType(ImageView.ScaleType.FIT_XY);
                                    roleImageRef[0] = target;
                                    int index = Math.min(nameRowFinal.indexOfChild(roleTextFinal) + 1, nameRowFinal.getChildCount());
                                    nameRowFinal.addView(target, index);
                                }

                                // Match the exact measured text-chip footprint.
                                roleTextFinal.measure(
                                        View.MeasureSpec.makeMeasureSpec(
                                                Math.round(180 * activity.getResources().getDisplayMetrics().density),
                                                View.MeasureSpec.AT_MOST),
                                        View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
                                int width = Math.max(1, roleTextFinal.getMeasuredWidth());
                                int height = Math.max(1, roleTextFinal.getMeasuredHeight());
                                ViewGroup.LayoutParams lp = roleImageRef[0].getLayoutParams();
                                if (lp == null) {
                                    lp = new LinearLayout.LayoutParams(width, height);
                                } else {
                                    lp.width = width;
                                    lp.height = height;
                                }
                                roleImageRef[0].setLayoutParams(lp);
                                roleImageRef[0].setContentDescription(latestLabel);
                                roleImageRef[0].setVisibility(View.VISIBLE);
                                roleTextFinal.setVisibility(View.GONE);

                                // Glide keeps animated GIF/WebP drawables animated; do not
                                // call dontAnimate() or convert the dashboard asset to a bitmap.
                                Glide.with(activity)
                                        .load(AssetCatalog.absoluteUrl(badgeUrl))
                                        .fitCenter()
                                        .into(roleImageRef[0]);
                            } else if (roleImageRef[0] != null) {
                                Glide.with(activity).clear(roleImageRef[0]);
                                roleImageRef[0].setVisibility(View.GONE);
                                if (roleTextFinal != null) roleTextFinal.setVisibility(View.VISIBLE);
                            }
                        });
                    } else {
                        tvName.setTag(null);
                        tvName.setText(displayName);
                        ViewGroup nameRow = tvName.getParent() instanceof ViewGroup
                                ? (ViewGroup) tvName.getParent() : null;
                        if (nameRow != null) {
                            View roleText = nameRow.findViewWithTag("jeho_role_identity_text");
                            View roleImage = nameRow.findViewWithTag("jeho_role_identity_image");
                            if (roleText != null) roleText.setVisibility(View.GONE);
                            if (roleImage instanceof ImageView) {
                                try { Glide.with(activity).clear((ImageView) roleImage); } catch (Exception ignored) {}
                                roleImage.setVisibility(View.GONE);
                            }
                        }
                    }
                    VipNameStyle.bind(tvName, u);
                    GenderVerifiedBadge.bind(tvName, null, u.genderVerified);
                }
                bindGenderIcon(imgGender, u.gender);
                bindOnlineStatus(tvOnlineStatus, u);
                // تحت الـ ID: متابعون · مشجع · زائر
                if (tvStatFollowing != null) {
                    tvStatFollowing.setText(String.valueOf(Math.max(0, u.followersCount)));
                }
                if (tvStatFans != null) {
                    tvStatFans.setText(String.valueOf(Math.max(0, u.followingCount)));
                }
                if (tvStatVisitors != null) {
                    tvStatVisitors.setText(String.valueOf(Math.max(0, u.visitorsCount)));
                }
                if (tvPropFriends != null) {
                    tvPropFriends.setText(String.valueOf(Math.max(0, u.friendsCount)));
                }
                if (tvPropSupporters != null) {
                    tvPropSupporters.setText("…");
                    container.getIoExecutor().execute(() -> {
                        Result<List<com.Dramizo.Series.data.remote.dto.GiftDtos.GiftSupporterDto>> supportersResult =
                                ApiCall.execute(container.getGiftApi().supporters(u.id));
                        activity.runOnUiThread(() -> {
                            if (tvPropSupporters != null && supportersResult.success && supportersResult.data != null)
                                tvPropSupporters.setText(String.valueOf(supportersResult.data.size()));
                        });
                    });
                }
                if (tvPropFamily != null) {
                    if (u.agency != null && u.agency.name != null && !u.agency.name.isEmpty()) {
                        tvPropFamily.setText(u.agency.name.trim());
                    } else {
                        tvPropFamily.setText(R.string.user_card_prop_family);
                    }
                }
                UserSocialNav.bindFamilyClick(
                        activity,
                        propFamily,
                        u.agency != null ? u.agency.id : null,
                        dialog::dismiss);
                if (tvUserId != null) {
                    String pid = u.publicId != null ? u.publicId.trim() : "";
                    publicIdHold[0] = pid;
                    if (!pid.isEmpty()) {
                        tvUserId.setVisibility(View.VISIBLE);
                        tvUserId.setText(pid);
                        com.Dramizo.Series.util.VanityIdStyle.bind(tvUserId,
                                container.getVanityApi(), pid, u.vipLevel);
                        if (btnCopyId != null) btnCopyId.setVisibility(View.VISIBLE);
                    } else {
                        tvUserId.setVisibility(View.GONE);
                        if (btnCopyId != null) btnCopyId.setVisibility(View.GONE);
                    }
                }
                if (imgCountryFlag != null) {
                    FlagImages.bind(imgCountryFlag, u.country);
                }
                long popularity = Math.max(
                        Math.max(0, u.popularityLevel),
                        Math.max(0, Math.max(u.charmScore, u.popularityScore)));
                if (chipVip != null) { chipVip.setText(null); chipVip.setVisibility(View.GONE); }
                AvatarCosmetics.styleUserCardBadges(
                        chipVip, chipMember, chipCharm, chipWealth,
                        0, Math.max(1, u.level),
                        popularity, Math.max(0, u.wealthScore));
                if (chipMember != null) {
                    chipMember.setText(String.valueOf(Math.max(1, u.level)));
                }
                if (chipCharm != null) {
                    long popLv = u.popularityLevel > 0 ? u.popularityLevel : popularity;
                    chipCharm.setText(String.valueOf(Math.max(0, popLv)));
                }
                if (chipWealth != null) {
                    long wl = u.wealthLevel > 0 ? u.wealthLevel : u.wealthScore;
                    chipWealth.setText(String.valueOf(Math.max(0, wl)));
                }
                styleStatChips(chipCharm, chipWealth);
                if (earnedMedalsRow != null) {
                    earnedMedalsRow.removeAllViews();
                    int medalCount = 0;
                    for (com.Dramizo.Series.data.remote.dto.BadgeDto badge : profileMedals) {
                        if (badge == null || !badge.earned || badge.imageUrl == null || badge.imageUrl.trim().isEmpty()) continue;
                        if (medalCount++ >= 8) break;
                        ImageView medal = new ImageView(activity);
                        int medalSize = Math.round(34 * activity.getResources().getDisplayMetrics().density);
                        LinearLayout.LayoutParams medalLp = new LinearLayout.LayoutParams(medalSize, medalSize);
                        medalLp.setMargins(0, 0, Math.round(6 * activity.getResources().getDisplayMetrics().density), 0);
                        medal.setLayoutParams(medalLp);
                        medal.setScaleType(ImageView.ScaleType.FIT_CENTER);
                        medal.setContentDescription(badge.name == null ? "شارة" : badge.name);
                        earnedMedalsRow.addView(medal);
                        Glide.with(activity).load(AssetCatalog.absoluteUrl(badge.imageUrl)).placeholder(R.drawable.ic_medal_default).error(R.drawable.ic_medal_default).into(medal);
                    }
                    boolean hasEarnedMedals = earnedMedalsRow.getChildCount() > 0;
                    earnedMedalsRow.setVisibility(hasEarnedMedals ? View.VISIBLE : View.GONE);
                    // The inner row was populated but its parent HorizontalScrollView stayed GONE,
                    // which made medals disappear in room/chat profile popups.
                    if (earnedMedalsScroll != null) {
                        earnedMedalsScroll.setVisibility(hasEarnedMedals ? View.VISIBLE : View.GONE);
                        if (hasEarnedMedals) earnedMedalsScroll.bringToFront();
                    }
                }
                boolean showHi = u.showHiBadge || u.isFirstDay;
                if (chipFirstDay != null) {
                    chipFirstDay.setVisibility(showHi ? View.VISIBLE : View.GONE);
                }
                if (btnHi != null) {
                    btnHi.setVisibility(showHi ? View.VISIBLE : View.GONE);
                    btnHi.setOnClickListener(v -> {
                        View chat = sheet.findViewById(R.id.actChat);
                        if (chat != null) chat.performClick();
                    });
                }
            });
        });

        if (propSupporters != null) {
            propSupporters.setOnClickListener(v -> {
                dialog.dismiss();
                Intent intent = new Intent(activity, com.Dramizo.Series.presentation.profile.SupportersActivity.class);
                intent.putExtra(ProfileActivity.EXTRA_USER_ID, uid);
                activity.startActivity(intent);
            });
        }

        View actProfile = sheet.findViewById(R.id.actProfile);
        if (actProfile != null) {
            actProfile.setOnClickListener(v -> {
                dialog.dismiss();
                UserSocialNav.openFullProfile(activity, uid);
            });
        }

        View actGift = sheet.findViewById(R.id.actGift);
        if (actGift != null) {
            actGift.setOnClickListener(v -> {
                if (uid.equals(myId)) {
                    Toast.makeText(activity, R.string.cannot_gift_yourself, Toast.LENGTH_SHORT)
                            .show();
                    return;
                }
                dialog.dismiss();
                sheet.post(() ->
                        GiftBottomSheet.showForChat(activity.getSupportFragmentManager(), uid));
            });
        }

        View actChat = sheet.findViewById(R.id.actChat);
        if (actChat != null) {
            boolean alreadyChatting = activity instanceof ChatConversationActivity;
            actChat.setOnClickListener(v -> {
                if (uid.equals(myId)) {
                    Toast.makeText(activity, R.string.cannot_message_yourself, Toast.LENGTH_SHORT)
                            .show();
                    return;
                }
                if (alreadyChatting) {
                    dialog.dismiss();
                    return;
                }
                dialog.dismiss();
                container.getIoExecutor().execute(() -> {
                    Map<String, String> body = new HashMap<>();
                    body.put("peerId", uid);
                    Result<ChatDtos.ConversationDto> r =
                            ApiCall.execute(container.getChatApi().create(body));
                    activity.runOnUiThread(() -> {
                        if (!r.success || r.data == null || r.data.id == null) {
                            Toast.makeText(
                                            activity,
                                            r.error != null
                                                    ? r.error
                                                    : activity.getString(R.string.error_generic),
                                            Toast.LENGTH_SHORT)
                                    .show();
                            return;
                        }
                        Intent i = new Intent(activity, ChatConversationActivity.class);
                        i.putExtra(ChatConversationActivity.EXTRA_CONVERSATION_ID, r.data.id);
                        i.putExtra(ChatConversationActivity.EXTRA_PEER_ID, uid);
                        i.putExtra(
                                ChatConversationActivity.EXTRA_TITLE,
                                !displayNameHold[0].isEmpty()
                                        ? displayNameHold[0]
                                        : "محادثة");
                        if (!avatarHold[0].isEmpty()) {
                            i.putExtra(ChatConversationActivity.EXTRA_AVATAR, avatarHold[0]);
                        }
                        if (vipFrameHold[0] != null && !vipFrameHold[0].isEmpty()) {
                            i.putExtra(
                                    ChatConversationActivity.EXTRA_HOST_BADGE, vipFrameHold[0]);
                        }
                        activity.startActivity(i);
                    });
                });
            });
        }

        ImageView actFollow = sheet.findViewById(R.id.actFollow);
        if (actFollow != null) {
            final boolean[] following = {false};
            final boolean[] followBusy = {false};
            applyFollowHeart(actFollow, false);
            if (!uid.equals(myId)) {
                container.getIoExecutor().execute(() -> {
                    Result<AuthDtos.UserDto> profile =
                            ApiCall.execute(container.getUserApi().getUser(uid));
                    if (profile.success
                            && profile.data != null
                            && Boolean.TRUE.equals(profile.data.isFollowing)) {
                        following[0] = true;
                        activity.runOnUiThread(() -> {
                            if (actFollow.getWindowToken() != null) {
                                applyFollowHeart(actFollow, true);
                            }
                        });
                    }
                });
            }
            actFollow.setOnClickListener(v -> {
                if (uid.equals(myId)) {
                    Toast.makeText(activity, R.string.cannot_follow_yourself, Toast.LENGTH_SHORT)
                            .show();
                    return;
                }
                if (followBusy[0]) return;
                followBusy[0] = true;
                actFollow.setEnabled(false);
                final boolean unfollow = following[0];
                // Optimistic UI: following = solid, not following = faded.
                applyFollowHeart(actFollow, !unfollow);
                container.getIoExecutor().execute(() -> {
                    try {
                        retrofit2.Response<?> resp =
                                (unfollow
                                                ? container.getUserApi().unfollow(uid)
                                                : container.getUserApi().follow(uid))
                                        .execute();
                        activity.runOnUiThread(() -> {
                            followBusy[0] = false;
                            actFollow.setEnabled(true);
                            if (resp.isSuccessful()) {
                                following[0] = !unfollow;
                                applyFollowHeart(actFollow, following[0]);
                                Toast.makeText(
                                                activity,
                                                unfollow
                                                        ? "تم إلغاء المتابعة ✓"
                                                        : "تمت المتابعة ✓",
                                                Toast.LENGTH_SHORT)
                                        .show();
                            } else {
                                applyFollowHeart(actFollow, following[0]);
                                Toast.makeText(
                                                activity,
                                                activity.getString(R.string.error_generic),
                                                Toast.LENGTH_SHORT)
                                        .show();
                            }
                        });
                    } catch (Exception e) {
                        activity.runOnUiThread(() -> {
                            followBusy[0] = false;
                            actFollow.setEnabled(true);
                            applyFollowHeart(actFollow, following[0]);
                            Toast.makeText(
                                            activity,
                                            activity.getString(R.string.error_generic),
                                            Toast.LENGTH_SHORT)
                                    .show();
                        });
                    }
                });
            });
        }

        View actFriend = sheet.findViewById(R.id.actFriend);
        if (actFriend != null) {
            actFriend.setOnClickListener(v -> {
                if (uid.equals(myId)) {
                    Toast.makeText(activity, R.string.cannot_friend_yourself, Toast.LENGTH_SHORT)
                            .show();
                    return;
                }
                dialog.dismiss();
                container.getIoExecutor().execute(() -> {
                    try {
                        Map<String, String> body = new HashMap<>();
                        body.put("type", "friend");
                        retrofit2.Response<?> resp =
                                container.getUserApi().sendRequest(uid, body).execute();
                        activity.runOnUiThread(() ->
                                Toast.makeText(
                                                activity,
                                                resp.isSuccessful()
                                                        ? "تم إرسال طلب الصداقة ✓"
                                                        : activity.getString(
                                                                R.string.error_generic),
                                                Toast.LENGTH_SHORT)
                                        .show());
                    } catch (Exception e) {
                        activity.runOnUiThread(() ->
                                Toast.makeText(
                                                activity,
                                                activity.getString(R.string.error_generic),
                                                Toast.LENGTH_SHORT)
                                        .show());
                    }
                });
            });
        }

        View actReport = sheet.findViewById(R.id.actReport);
        if (actReport != null) {
            actReport.setOnClickListener(v -> {
                dialog.dismiss();
                Toast.makeText(
                                activity,
                                "للإبلاغ: افتح الملف ← المزيد",
                                Toast.LENGTH_SHORT)
                        .show();
                Intent i = new Intent(activity, ProfileActivity.class);
                i.putExtra(ProfileActivity.EXTRA_USER_ID, uid);
                activity.startActivity(i);
            });
        }

        dialog.show();
    }

    private static void showCpRequestDialog(@NonNull FragmentActivity activity, @NonNull AppContainer container,
                                             @NonNull String recipientId, @NonNull BottomSheetDialog parent) {
        final String[] types = {"friendship", "brotherhood", "love", "engagement", "marriage"};
        final String[] labels = {"الصداقة", "الأخوّة", "الحب", "الخطوبة", "الزواج"};
        new AlertDialog.Builder(activity)
                .setTitle("إرسال طلب علاقة")
                .setItems(labels, (dialog, which) -> {
                    Map<String, String> body = new HashMap<>();
                    body.put("recipientId", recipientId);
                    body.put("type", types[which]);
                    body.put("idempotencyKey", UUID.randomUUID().toString());
                    container.getIoExecutor().execute(() -> {
                        Result<Map<String, Object>> result = ApiCall.execute(container.getUserApi().createProfileCpRequest(body));
                        activity.runOnUiThread(() -> Toast.makeText(activity,
                                result.success ? "تم إرسال طلب " + labels[which] + " ✓"
                                        : (result.error != null ? result.error : "تعذر إرسال الطلب"),
                                Toast.LENGTH_LONG).show());
                    });
                })
                .setNegativeButton("إلغاء", null)
                .show();
    }

    private static String cpTypeSymbol(String type) {
        String value = type == null ? "" : type.trim().toLowerCase(java.util.Locale.ROOT);
        switch (value) {
            case "marriage": return "💞";
            case "engagement": return "💍";
            case "brotherhood": return "✦";
            case "friendship": return "♡";
            default: return "♥";
        }
    }

    private static String cpTypeLabel(String type) {
        switch (type) {
            case "friendship": return "✦ علاقة صداقة";
            case "brotherhood": return "♛ علاقة أخوّة";
            case "love": return "♥ علاقة حب";
            case "engagement": return "💍 علاقة خطوبة";
            case "marriage": return "💞 علاقة زواج";
            default: return "علاقة CP";
        }
    }

    @Nullable
    private static String resolveMyUserId(@NonNull AppContainer container) {
        String id = container.getSessionManager().getUserId();
        if (id != null && !id.isEmpty()) return id;
        AuthDtos.UserDto me = container.getSessionManager().getUser();
        return me != null ? me.id : null;
    }

    private static void hide(@NonNull View root, int id) {
        View v = root.findViewById(id);
        if (v != null) v.setVisibility(View.GONE);
    }

    /**
     * Mikoo attention heart: followed = solid green icon, not following = faded.
     * Stays on the card so the user can toggle and see the state.
     */
    private static void applyFollowHeart(@Nullable ImageView heart, boolean following) {
        if (heart == null) return;
        if (following) {
            heart.setImageResource(R.drawable.icon_attentioned);
            heart.setAlpha(1f);
        } else {
            heart.setImageResource(R.drawable.icon_attention);
            heart.setAlpha(0.42f);
        }
    }

    private static void styleStatChips(@Nullable TextView charm, @Nullable TextView wealth) {
        if (charm != null) charm.setTextColor(0xFFFFFFFF);
        if (wealth != null) wealth.setTextColor(0xFFFFFFFF);
    }

    private static void bindEntryRide(
            @Nullable ImageView rideView, @Nullable String entryUrl) {
        if (rideView == null) return;
        String url = entryUrl != null ? entryUrl.trim() : "";
        if (url.isEmpty()) {
            rideView.setVisibility(View.GONE);
            rideView.setImageDrawable(null);
            return;
        }
        // Prefer static preview: strip video to PNG sibling if possible.
        String preview = url;
        if (preview.endsWith(".mp4") || preview.endsWith(".svga")) {
            int dot = preview.lastIndexOf('.');
            if (dot > 0) preview = preview.substring(0, dot) + ".png";
        }
        rideView.setVisibility(View.VISIBLE);
        try {
            Glide.with(rideView.getContext())
                    .load(AssetCatalog.absoluteUrl(preview))
                    .error(R.drawable.ic_medal_default)
                    .into(rideView);
        } catch (Exception e) {
            rideView.setImageResource(R.drawable.ic_medal_default);
        }
    }

    private static void bindVipHead(
            @Nullable ImageView vipHead, int vipLevel, @Nullable String headUrl) {
        if (vipHead == null) return;
        if (vipLevel <= 0) {
            vipHead.setVisibility(View.GONE);
            vipHead.setImageDrawable(null);
            return;
        }
        String path = headUrl != null && !headUrl.isEmpty()
                ? headUrl
                : VipStyle.fixedHeadPath(vipLevel);
        if (path == null || path.isEmpty()) {
            vipHead.setVisibility(View.GONE);
            return;
        }
        vipHead.setVisibility(View.VISIBLE);
        com.Dramizo.Series.util.ServerAssets.load(vipHead, path);
    }

    private static void applyDashboardRoleTextStyle(@Nullable TextView view, @Nullable String accentColor) {
        if (view == null) return;
        int color = Color.rgb(216, 179, 91);
        try {
            if (accentColor != null && !accentColor.trim().isEmpty()) {
                color = Color.parseColor(accentColor.trim());
            }
        } catch (Exception ignored) { }
        view.setTextColor(color);
        float d = view.getResources().getDisplayMetrics().density;
        GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.RECTANGLE);
        bg.setColor(Color.TRANSPARENT);
        bg.setCornerRadius(10f * d);
        bg.setStroke(Math.max(1, Math.round(1f * d)), color);
        view.setBackground(bg);
    }

    private static void bindVipMedal(
            @Nullable ImageView medal, int vipLevel, @Nullable String levelBadgeUrl) {
        if (medal == null) return;
        if (vipLevel <= 0) {
            medal.setVisibility(View.GONE);
            medal.setImageDrawable(null);
            return;
        }
        String path = levelBadgeUrl;
        if (path == null || path.isEmpty() || !path.contains("vip_medal")) {
            int t = Math.min(7, Math.max(1, vipLevel));
            path = "/assets/cosmetics/vip/vip_medal_mikoo_" + t + ".png";
        }
        medal.setVisibility(View.VISIBLE);
        com.Dramizo.Series.util.ServerAssets.load(medal, path);
    }

    private static void bindAgency(
            @NonNull FragmentActivity activity,
            @Nullable View rowAgency,
            @Nullable ImageView logoView,
            @Nullable TextView nameView,
            @Nullable TextView gidView,
            @Nullable AuthDtos.UserDto.AgencySnip agency) {
        if (rowAgency == null) return;
        if (agency == null || agency.name == null || agency.name.trim().isEmpty()) {
            rowAgency.setVisibility(View.GONE);
            return;
        }
        rowAgency.setVisibility(View.VISIBLE);
        if (nameView != null) nameView.setText(agency.name.trim());
        if (gidView != null) {
            String gid = agency.publicId != null ? agency.publicId.trim() : "";
            // Agency GID only — never owner user publicId.
            gidView.setVisibility(View.VISIBLE);
            gidView.setText(gid.isEmpty() ? "GID: —" : ("GID:" + gid));
        }
        int tier = agency.level > 0
                ? agency.level
                : AgencyUi.bannerTierFromDiamonds(agency.totalDiamonds);
        ImageView banner = rowAgency.findViewById(R.id.imgAgencyBannerBg);
        TextView levelView = rowAgency.findViewById(R.id.tvAgencyLevel);
        AgencyUi.bindBanner(banner, levelView, tier);
        if (logoView != null) {
            AgencyUi.bindLogo(logoView, agency.logoUrl, agency.coverUrl);
        }
        rowAgency.setOnClickListener(v -> {
            if (agency.id == null || agency.id.isEmpty()) return;
            try {
                AgencyFamilyInfoSheet.show(
                        activity, agency.id, agency.logoUrl, agency.coverUrl);
            } catch (Exception ignored) {
            }
        });
    }

    private static void bindGenderIcon(@Nullable ImageView view, @Nullable String gender) {
        if (view == null) return;
        if (gender == null || gender.isEmpty()) {
            view.setVisibility(View.GONE);
            return;
        }
        String g = gender.trim().toLowerCase();
        if ("male".equals(g) || "m".equals(g) || "ذكر".equals(gender)) {
            view.setVisibility(View.VISIBLE);
            view.setImageResource(R.drawable.ic_gender_male);
        } else if ("female".equals(g) || "f".equals(g)
                || "أنثى".equals(gender) || "انثى".equals(gender)) {
            view.setVisibility(View.VISIBLE);
            view.setImageResource(R.drawable.ic_gender_female);
        } else {
            view.setVisibility(View.GONE);
        }
    }

    private static void bindOnlineStatus(
            @Nullable TextView view, @NonNull AuthDtos.UserDto u) {
        if (view == null) return;
        if (Boolean.TRUE.equals(u.isOnline)) {
            view.setVisibility(View.VISIBLE);
            view.setText(R.string.online_now);
            view.setTextColor(0xFF7CFFB2);
        } else {
            view.setVisibility(View.GONE);
        }
    }

    @Nullable
    private static String firstNonEmpty(String... values) {
        if (values == null) return null;
        for (String v : values) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return null;
    }
}
