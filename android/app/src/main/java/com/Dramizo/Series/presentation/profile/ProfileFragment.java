package com.Dramizo.Series.presentation.profile;

import android.content.Intent;
import android.animation.AnimatorSet;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.os.Bundle;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.view.ViewGroup;
import android.widget.Toast;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.fragment.app.Fragment;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.lifecycle.ViewModelProvider;

import com.Dramizo.Series.R;
import com.Dramizo.Series.databinding.FragmentProfileBinding;
import com.Dramizo.Series.data.remote.dto.MiscDtos;
import com.Dramizo.Series.di.AppContainer;
import com.Dramizo.Series.domain.model.Result;
import com.Dramizo.Series.presentation.agency.AgencyActivity;
import com.Dramizo.Series.presentation.common.ContainerProvider;
import com.Dramizo.Series.presentation.common.ViewModelFactory;
import com.Dramizo.Series.presentation.cosmetics.CosmeticsActivity;
import com.Dramizo.Series.presentation.cosmetics.CosmeticsViewModel;
import com.Dramizo.Series.presentation.friends.FriendsActivity;
import com.Dramizo.Series.presentation.friends.RequestsActivity;
import com.Dramizo.Series.presentation.notifications.NotificationsActivity;
import com.Dramizo.Series.presentation.ranking.RankingActivity;
import com.Dramizo.Series.presentation.settings.SettingsActivity;
import com.Dramizo.Series.presentation.settings.CustomerSupportActivity;
import com.Dramizo.Series.util.RemoteNavIcons;
import com.Dramizo.Series.presentation.wallet.BagActivity;
import com.Dramizo.Series.presentation.wallet.RechargeAgentActivity;
import com.Dramizo.Series.util.AppLoadingOverlay;
import com.Dramizo.Series.util.AvatarCosmetics;
import com.Dramizo.Series.util.AssetCatalog;
import com.bumptech.glide.Glide;
import com.Dramizo.Series.util.CountryCatalog;
import com.Dramizo.Series.util.FlagImages;
import com.Dramizo.Series.util.HostSignalView;
import com.Dramizo.Series.util.RoomOpenChooser;
import com.Dramizo.Series.util.StaffRoleHelper;
import com.Dramizo.Series.util.VipStyle;
import com.Dramizo.Series.util.ServerAssets;

import java.util.Calendar;
import java.util.Locale;
import java.text.NumberFormat;

public class ProfileFragment extends Fragment {
    private FragmentProfileBinding binding;
    private ProfileViewModel viewModel;
    private String myId;
    private MiscDtos.AgencyMineDto agencyMine;
    private long lastWalletRefreshAtMs = 0L;
    private AnimatorSet myCpHeartAnimator;
    private static final long MIN_WALLET_REFRESH_MS = 15_000L;
    private String myAvatarUrl;

    @Nullable
    @Override
    public View onCreateView(@NonNull LayoutInflater inflater, @Nullable ViewGroup container, @Nullable Bundle savedInstanceState) {
        binding = FragmentProfileBinding.inflate(inflater, container, false);
        View root = binding.getRoot();
        // Keep the content flush to the top; offset only the floating edit/settings
        // controls below the system status bar so they never overlap battery/network icons.
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.statusBars());
            int top = bars.top + (int) (16 * getResources().getDisplayMetrics().density);
            if (binding != null) {
                android.view.ViewGroup.LayoutParams editLp = binding.btnEditProfileIcon.getLayoutParams();
                if (editLp instanceof android.view.ViewGroup.MarginLayoutParams) {
                    android.view.ViewGroup.MarginLayoutParams p = (android.view.ViewGroup.MarginLayoutParams) editLp;
                    if (p.topMargin != top) { p.topMargin = top; binding.btnEditProfileIcon.setLayoutParams(p); }
                }
            }
            return insets;
        });
        return root;
    }

    @Override
    public void onViewCreated(@NonNull View view, @Nullable Bundle savedInstanceState) {
        // The main "أنا" tab must use the dashboard's shared section wallpaper,
        // behind profile cards (not only as an activity/window background).
        String sectionWallpaper = com.Dramizo.Series.util.RemoteTheme.backgroundUrl(
                requireContext(), "profile");
        if (sectionWallpaper != null && !sectionWallpaper.trim().isEmpty()) {
            binding.imgThemeBg.setVisibility(View.VISIBLE);
            // Decode the dashboard wallpaper at the visible surface size and keep
            // GIF/WebP playback alive without reloading it on profile rebinds.
            com.Dramizo.Series.util.AvatarImageLoader.loadMedia(
                    binding.imgThemeBg, sectionWallpaper, R.drawable.bg_mikoo_page);
        } else {
            binding.imgThemeBg.setVisibility(View.GONE);
            binding.getRoot().setBackgroundResource(R.drawable.bg_home_full_gradient);
        }
        viewModel = new ViewModelProvider(this, new ViewModelFactory(ContainerProvider.from(requireActivity())))
                .get(ProfileViewModel.class);

        View.OnClickListener openProfile = v -> {
            Intent i = new Intent(requireContext(), ProfileActivity.class);
            if (myId != null) i.putExtra(ProfileActivity.EXTRA_USER_ID, myId);
            startActivity(i);
        };
        binding.headerProfile.setOnClickListener(openProfile);
        View.OnClickListener openOwnAvatar = v -> {
            String imageUrl = myAvatarUrl;
            if (imageUrl == null || imageUrl.trim().isEmpty()) {
                openProfile.onClick(v);
                return;
            }
            Intent image = new Intent(requireContext(), SecureProfileImageActivity.class);
            image.putExtra(SecureProfileImageActivity.EXTRA_IMAGE_URL, imageUrl.trim());
            startActivity(image);
        };
        // Make the complete avatar/frame hit area open the full-size profile photo.
        View avatarTapArea = binding.imgAvatar.getParent() instanceof View
                ? (View) binding.imgAvatar.getParent() : binding.imgAvatar;
        avatarTapArea.setOnClickListener(openOwnAvatar);
        binding.imgAvatar.setOnClickListener(openOwnAvatar);
        binding.imgFrame.setOnClickListener(openOwnAvatar);
        binding.webProfileHostSignal.setOnClickListener(openOwnAvatar);
        // Dashboard-managed custom icons for the Me page; empty URLs retain native defaults.
        bindDashboardProfileIcon(R.id.imgMeVipActionIcon, "vip", R.drawable.ic_me_vip_card);
        bindDashboardProfileIcon(R.id.imgMeLevelActionIcon, "level", R.drawable.ic_me_level_card);
        bindDashboardProfileIcon(R.id.imgMeStoreActionIcon, "store", R.drawable.me_mall);
        bindDashboardProfileIcon(R.id.imgMeRoomActionIcon, "room", R.drawable.me_room);
        bindDashboardProfileIcon(R.id.imgMeAgencyActionIcon, "agencyCenter", R.drawable.ic_me_agency);
        bindDashboardProfileIcon(R.id.imgMeEventsActionIcon, "events", R.drawable.ic_me_living_record);
        bindDashboardProfileIcon(R.id.imgMeOpenAgencyActionIcon, "agency", R.drawable.icon_agency);
        bindDashboardProfileIcon(R.id.imgMeTasksActionIcon, "tasks", R.drawable.ic_me_task);
        bindDashboardProfileIcon(R.id.imgMeRechargeActionIcon, "recharge", R.drawable.ic_recharge_agent);

        // Bind only views that exist in fragment_profile.xml. The former action*/icon* IDs
        // belonged to a removed shortcut grid and caused FragmentProfileBinding compilation errors.
        bindRow(binding.btnAppearance, v ->
                startActivity(new Intent(requireContext(), StoreHubActivity.class)));
        bindRow(binding.btnTaskCenter, v ->
                startActivity(new Intent(requireContext(), TaskCenterActivity.class)));
        applyTasksFeatureVisibility();
        if (binding.btnContests != null) binding.btnContests.setVisibility(View.GONE);
        bindRow(binding.btnMyRoom, v -> RoomOpenChooser.open(requireActivity()));
        loadAgencyAction();
        bindRow(binding.btnVisitors, v ->
                startActivity(new Intent(requireContext(), VisitorsActivity.class)));
        bindRow(binding.btnRelations, v -> {
            Intent i = new Intent(requireContext(), RequestsActivity.class);
            i.putExtra(RequestsActivity.EXTRA_TAB, 2);
            startActivity(i);
        });
        if (binding.btnInviteCode != null) {
            bindRow(binding.btnInviteCode, v ->
                    startActivity(new Intent(requireContext(),
                            com.Dramizo.Series.presentation.invite.InvitationActivity.class)));
        }
        View.OnClickListener openEditProfile = v ->
                startActivity(new Intent(requireContext(), EditProfileActivity.class));
        bindRow(binding.btnEditProfile, openEditProfile);
        if (binding.btnEditProfileIcon != null) {
            binding.btnEditProfileIcon.setOnClickListener(openEditProfile);
        }
        bindRow(binding.btnRanking, v ->
                startActivity(new Intent(requireContext(), RankingActivity.class)));
        bindRow(binding.btnAgency, v ->
                startActivity(new Intent(requireContext(), AgencyActivity.class)));
        if (binding.btnRechargeAgent != null) {
            bindRow(binding.btnRechargeAgent, v ->
                    startActivity(new Intent(requireContext(), RechargeAgentActivity.class)));
        }
        if (binding.btnVanityId != null) {
            bindRow(binding.btnVanityId, v ->
                    startActivity(new Intent(requireContext(), VanityIdsActivity.class)));
        }
        if (binding.btnQuickAgency != null) {
            bindRow(binding.btnQuickAgency, v -> openAgencyHub());
        }
        bindRow(binding.btnNotifications, v ->
                startActivity(new Intent(requireContext(), NotificationsActivity.class)));

        View.OnClickListener openWallet = v ->
                startActivity(new Intent(requireContext(), BagActivity.class));
        binding.walletBalancesRow.setOnClickListener(openWallet);
        binding.btnWalletRecharge.setOnClickListener(openWallet);
        binding.btnWallet.setOnClickListener(openWallet);
        if (binding.btnWalletDiamondsCard != null) {
            binding.btnWalletDiamondsCard.setOnClickListener(openWallet);
        }
        binding.rowGiftHistory.setOnClickListener(v ->
                startActivity(new Intent(requireContext(), GiftHistoryActivity.class)));
        if (binding.rowMyEvents != null) {
            binding.rowMyEvents.setOnClickListener(v ->
                    startActivity(new Intent(requireContext(), MyEventsActivity.class)));
        }
        binding.btnVip.setOnClickListener(v -> openVipHtmlPage());
        binding.btnSettingsQuick.setOnClickListener(v ->
                startActivity(new Intent(requireContext(), SettingsActivity.class)));
        bindMysteriousModeShortcut();
        if (binding.levelCard != null) {
            binding.levelCard.setOnClickListener(v ->
                    startActivity(new Intent(requireContext(), UserLevelActivity.class)));
        }
        if (binding.vipCard != null) {
            binding.vipCard.setOnClickListener(v -> openVipHtmlPage());
        }
        View.OnClickListener openFriends = v -> {
            Intent i = new Intent(requireContext(), FriendsActivity.class);
            Object tag = v.getTag();
            if (tag instanceof Integer) i.putExtra(FriendsActivity.EXTRA_TAB, (Integer) tag);
            startActivity(i);
        };
        binding.statFriends.setOnClickListener(openFriends);
        binding.statVisitors.setOnClickListener(v ->
                startActivity(new Intent(requireContext(), VisitorsActivity.class)));
        binding.statFollowing.setTag(1);
        binding.statFans.setTag(2);
        binding.statFollowing.setOnClickListener(openFriends);
        binding.statFans.setOnClickListener(openFriends);
        binding.tvWealthChip.setOnClickListener(v -> openProfileInsights(ProfileInsightsActivity.MODE_WEALTH));
        if (binding.rowMyProfileCp != null) binding.rowMyProfileCp.setOnClickListener(v -> openProfileInsights(ProfileInsightsActivity.MODE_CP));
        binding.tvCharmChip.setOnClickListener(v -> openRanking("popular"));

        viewModel.getUser().observe(getViewLifecycleOwner(), user -> {
            if (user == null) return;
            myId = user.id;
            myAvatarUrl = user.avatarUrl;
            bindMyCpRelationship(user.id, user.avatarUrl, user.vipBadgeUrl);
            binding.tvDisplayName.setText(user.displayName != null && !user.displayName.trim().isEmpty()
                    ? user.displayName : (user.username != null ? user.username : "مستخدم"));
            bindMyAgencyRoleBadge(user);
            bindMyMiniMedals(user);
            // Keep the purchased animated account-name style active on the Me/profile page.
            com.Dramizo.Series.util.VipNameStyle.bind(binding.tvDisplayName, user);
            com.Dramizo.Series.util.GenderVerifiedBadge.bind(binding.tvDisplayName, null, user);
            bindGenderIcon(user);
            loadProfileBanner();
            bindStaffUi(user);
            final String publicId = user.displayPublicId();
            binding.tvUsername.setText(publicId.isEmpty() ? "—" : publicId);
            AppContainer vanityContainer = ContainerProvider.from(requireActivity());
            com.Dramizo.Series.util.VanityIdStyle.bind(binding.tvUsername,
                    vanityContainer.getVanityApi(), publicId, user.vipLevel);
            if (binding.btnCopyId != null) {
                binding.btnCopyId.setOnClickListener(v -> {
                    if (publicId.isEmpty()) {
                        android.widget.Toast.makeText(requireContext(), R.string.error_generic, android.widget.Toast.LENGTH_SHORT).show();
                        return;
                    }
                    android.content.ClipboardManager cm = (android.content.ClipboardManager)
                            requireContext().getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(android.content.ClipData.newPlainText("user_id", publicId));
                        android.widget.Toast.makeText(requireContext(), R.string.user_id_copied, android.widget.Toast.LENGTH_SHORT).show();
                    }
                });
            }
            // The first statistic is Visitors: load its count from the visitors endpoint.
            binding.tvFollowers.setText("—");
            cLoadVisitorCount();
            binding.tvFollowing.setText(String.valueOf(Math.max(0, user.followingCount)));
            binding.tvFans.setText(String.valueOf(Math.max(0, user.followersCount)));
            if (binding.tvFriendsCount != null) {
                binding.tvFriendsCount.setText(String.valueOf(Math.max(0, user.friendsCount)));
            }
            // Profile: fixed VIP nobility frame (ud_vip_tou); mall SVGA stays on mics only.
            String nobilityFrame = VipStyle.profileNobilityFrameUrl(
                    Math.max(0, user.vipLevel), user.vipTouUrl);
            String profileFrame = user.vipBadgeUrl != null && !user.vipBadgeUrl.trim().isEmpty()
                    ? user.vipBadgeUrl : nobilityFrame;
            HostSignalView.prefetchWear(requireContext(), profileFrame);
            AvatarCosmetics.bindProfileWear(
                    binding.webProfileHostSignal,
                    binding.imgAvatar,
                    binding.imgFrame,
                    user.avatarUrl,
                    profileFrame,
                    user.hostBadgeUrl,
                    user.hostBadgeMeta,
                    1);
            // Frames / host signal live on the avatar only — never as a chip under the name.
            if (binding.imgHostBadge != null) {
                binding.imgHostBadge.setVisibility(View.GONE);
                binding.imgHostBadge.setImageDrawable(null);
            }
            if (binding.imgVipBadge != null) {
                binding.imgVipBadge.setVisibility(View.GONE);
                binding.imgVipBadge.setImageDrawable(null);
            }
            // Decorative Mikoo-style header — keep me_bg from XML.
            if (binding.imgCover.getDrawable() == null) {
                binding.imgCover.setImageResource(R.drawable.me_bg);
            }
            int level = Math.max(1, user.level);
            binding.tvLevelChip.setText("Lv." + level);
            com.Dramizo.Series.util.ServerAssets.loadCompoundStart(
                    binding.tvLevelChip, user.levelBadgeUrl, 14);
            binding.tvAgeChip.setText(String.valueOf(ageFrom(user.birthday)));

            // Profile shows the country flag only; do not render the country name.
            if (binding.imgCountryFlag != null) {
                boolean hasCountry = user.country != null && !user.country.trim().isEmpty();
                binding.imgCountryFlag.setVisibility(hasCountry ? View.VISIBLE : View.GONE);
                if (hasCountry) FlagImages.bind(binding.imgCountryFlag, user.country);
            }
            if (binding.tvCountryChip != null) binding.tvCountryChip.setVisibility(View.GONE);

            int vip = Math.max(0, user.vipLevel);
            // Keep the compact horizontal VIP tier badge on the owner's Me page.
            bindVipHorizontalBadge(vip);
            long wealth = user.wealthLevel > 0 ? user.wealthLevel
                    : Math.max(0, user.wealthScore);
            long charm = user.popularityLevel > 0 ? user.popularityLevel
                    : Math.max(0, Math.max(user.charmScore, user.popularityScore));

            binding.tvAgeChip.setBackgroundResource(R.drawable.bg_chip_age);
            binding.tvAgeChip.setTextColor(0xFFFFFFFF);
            binding.tvLevelChip.setBackgroundResource(R.drawable.bg_chip_level);
            binding.tvLevelChip.setTextColor(0xFFFFFFFF);
            binding.tvWealthChip.setBackgroundResource(R.drawable.bg_chip_wealth);
            binding.tvWealthChip.setTextColor(0xFFFFFFFF);
            binding.tvWealthChip.setText(formatScore(wealth));
            binding.tvCharmChip.setBackgroundResource(R.drawable.bg_chip_charm);
            binding.tvCharmChip.setTextColor(0xFFFFFFFF);
            binding.tvCharmChip.setText(formatScore(charm));
            if (binding.tvDiamondChip != null) {
                binding.tvDiamondChip.setVisibility(View.GONE);
            }
            // Use the real VIP head emblem asset, not a text-only "VIP" chip.
            if (binding.tvVipChip != null) binding.tvVipChip.setVisibility(View.GONE);
            // Legacy VIP emblem is removed everywhere; use the configured horizontal badge below ID.
            if (binding.imgVipBadge != null) {
                binding.imgVipBadge.setVisibility(View.GONE);
                binding.imgVipBadge.setImageDrawable(null);
            }
            AppLoadingOverlay.hide(requireActivity());
        });
        viewModel.getError().observe(getViewLifecycleOwner(), e -> {
            if (e != null) Toast.makeText(requireContext(), e, Toast.LENGTH_SHORT).show();
            if (isAdded()) AppLoadingOverlay.hide(requireActivity());
        });
        viewModel.loadMe();
    }

    /** Agency role stays beside the platform staff role on profile; dashboard artwork replaces its text. */
    private void applyDashboardRoleTextStyle(@Nullable TextView view, @Nullable String accentColor) {
        if (view == null) return;
        int color = android.graphics.Color.rgb(216, 179, 91);
        try {
            if (accentColor != null && !accentColor.trim().isEmpty()) {
                color = android.graphics.Color.parseColor(accentColor.trim());
            }
        } catch (Exception ignored) { }
        view.setTextColor(color);
        float d = view.getResources().getDisplayMetrics().density;
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
        bg.setColor(android.graphics.Color.TRANSPARENT);
        bg.setCornerRadius(10f * d);
        bg.setStroke(Math.max(1, Math.round(1f * d)), color);
        view.setBackground(bg);
    }

    private void bindMyAgencyRoleBadge(@Nullable com.Dramizo.Series.data.remote.dto.AuthDtos.UserDto user) {
        if (binding == null || binding.tvMyAgencyRoleBadge == null) return;
        TextView badge = binding.tvMyAgencyRoleBadge;
        ViewGroup parent = badge.getParent() instanceof ViewGroup ? (ViewGroup) badge.getParent() : null;
        ImageView existingImage = parent != null
                ? parent.findViewWithTag("jeho_profile_agency_role_badge_image") : null;
        final ImageView[] imageRef = new ImageView[]{existingImage};

        badge.setTag(null);
        badge.setText("");
        badge.setVisibility(View.GONE);
        if (imageRef[0] != null) {
            com.bumptech.glide.Glide.with(badge).clear(imageRef[0]);
            imageRef[0].setVisibility(View.GONE);
        }
        if (user == null) return;

        String role = "";
        if (user.agency != null && user.agency.role != null) role = user.agency.role.trim();
        if ((role.isEmpty() || "member".equalsIgnoreCase(role))
                && user.agencyClub != null && user.agencyClub.role != null) {
            role = user.agencyClub.role.trim();
        }
        role = role.toLowerCase(Locale.ROOT).replace('-', '_').replace("agency_", "");
        String label = null;
        String identityRole = null;
        if ("owner".equals(role) || "leader".equals(role)) {
            label = "قائد وكالة";
            identityRole = "agencyLeader";
        } else if ("host".equals(role)) {
            label = "مضيف";
            identityRole = "host";
        } else if ("manager".equals(role) || "admin".equals(role) || "staff".equals(role)) {
            label = "مشرف وكالة";
            identityRole = "host";
        }
        if (label == null) return;

        final String fallbackLabel = StaffRoleHelper.genderizeLabel(label, user.gender);
        final String roleKey = identityRole;
        badge.setTag(roleKey);
        badge.setText(fallbackLabel);
        badge.setVisibility(View.VISIBLE);

        com.Dramizo.Series.util.StaffIdentityConfigCache.load(requireContext(), () -> {
            if (binding == null || !isAdded() || !roleKey.equals(badge.getTag())) return;
            com.Dramizo.Series.util.StaffIdentityConfigCache.RoleIdentity latest =
                    com.Dramizo.Series.util.StaffIdentityConfigCache.get(roleKey);
            String latestLabel = latest.label == null || latest.label.trim().isEmpty()
                    ? fallbackLabel : latest.label.trim();
            String imageUrl = latest.badgeUrl == null ? "" : latest.badgeUrl.trim();

            if (!imageUrl.isEmpty() && parent != null) {
                badge.setText(latestLabel);
                badge.setIncludeFontPadding(false);
                badge.setTextSize(9);
                badge.setTypeface(android.graphics.Typeface.DEFAULT, android.graphics.Typeface.BOLD);
                badge.setPadding(dp(7), dp(2), dp(7), dp(2));
                int maxWidth = Math.max(1, Math.round(180 * getResources().getDisplayMetrics().density));
                badge.measure(
                        View.MeasureSpec.makeMeasureSpec(maxWidth, View.MeasureSpec.AT_MOST),
                        View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
                int width = Math.max(1, badge.getMeasuredWidth());
                int height = Math.max(1, badge.getMeasuredHeight());

                ImageView target = imageRef[0];
                if (target == null) {
                    target = new ImageView(requireContext());
                    target.setTag("jeho_profile_agency_role_badge_image");
                    target.setScaleType(ImageView.ScaleType.FIT_XY);
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(width, height);
                    lp.setMargins(0, 0, dp(4), 0);
                    parent.addView(target, Math.max(0, parent.indexOfChild(badge)), lp);
                    imageRef[0] = target;
                } else {
                    ViewGroup.LayoutParams lp = target.getLayoutParams();
                    lp.width = width;
                    lp.height = height;
                    target.setLayoutParams(lp);
                }
                target.setContentDescription(latestLabel);
                target.setVisibility(View.VISIBLE);
                badge.setVisibility(View.GONE);
                com.bumptech.glide.Glide.with(badge)
                        .load(com.Dramizo.Series.util.AssetCatalog.absoluteUrl(imageUrl))
                        .into(target);
            } else {
                if (imageRef[0] != null) {
                    com.bumptech.glide.Glide.with(badge).clear(imageRef[0]);
                    imageRef[0].setVisibility(View.GONE);
                }
                badge.setText(latestLabel);
                badge.setVisibility(View.VISIBLE);
            }
        });
    }

    private int dp(int value) {
        return Math.max(1, Math.round(value * getResources().getDisplayMetrics().density));
    }

    /** Loads up to five selected/earned medals as icon-only chips beside popularity. */
    private void bindMyMiniMedals(@Nullable com.Dramizo.Series.data.remote.dto.AuthDtos.UserDto user) {
        if (binding == null || binding.rowMyMiniMedals == null) return;
        android.widget.LinearLayout strip = binding.rowMyMiniMedals;
        strip.removeAllViews();
        strip.setVisibility(View.GONE);
        if (user == null || user.id == null || user.id.trim().isEmpty()) return;
        final String userId = user.id;
        final java.util.List<String> pinned = user.displayedMedalIds == null
                ? new java.util.ArrayList<>() : new java.util.ArrayList<>(user.displayedMedalIds);
        AppContainer c = ContainerProvider.from(requireActivity());
        c.getIoExecutor().execute(() -> {
            java.util.List<com.Dramizo.Series.data.remote.dto.BadgeDto> earned = java.util.Collections.emptyList();
            try {
                retrofit2.Response<com.Dramizo.Series.data.remote.dto.ApiResponse<java.util.List<com.Dramizo.Series.data.remote.dto.BadgeDto>>> response =
                        c.getUserApi().earnedBadges(userId).execute();
                if (response.isSuccessful() && response.body() != null && response.body().data != null) {
                    earned = response.body().data;
                }
            } catch (Exception ignored) { }
            final java.util.List<com.Dramizo.Series.data.remote.dto.BadgeDto> badges = earned;
            if (!isAdded()) return;
            requireActivity().runOnUiThread(() -> {
                if (binding == null || binding.rowMyMiniMedals == null || !isAdded()
                        || !userId.equals(myId)) return;
                java.util.List<String> selected = pinned;
                if (selected.isEmpty()) {
                    selected = new java.util.ArrayList<>();
                    for (com.Dramizo.Series.data.remote.dto.BadgeDto item : badges) {
                        if (item != null && item.earned && item.id != null) selected.add(item.id);
                    }
                }
                strip.removeAllViews();
                int count = 0;
                for (String key : selected) {
                    if (key == null || count >= 5) break;
                    String imageUrl = null;
                    String description = "ميدالية";
                    if (key.startsWith("vip:")) {
                        int level = Math.max(0, user.vipLevel);
                        if (level <= 0) {
                            try { level = Integer.parseInt(key.substring(4)); } catch (Exception ignored) { }
                        }
                        if (level > 0 && level <= 7) {
                            imageUrl = user.levelBadgeUrl != null && !user.levelBadgeUrl.trim().isEmpty()
                                    ? user.levelBadgeUrl : "/assets/visual-system/vip/vip_medal_mikoo_" + level + ".png";
                        }
                    } else {
                        for (com.Dramizo.Series.data.remote.dto.BadgeDto item : badges) {
                            if (item != null && item.earned && key.equals(item.id)
                                    && item.imageUrl != null && !item.imageUrl.trim().isEmpty()) {
                                imageUrl = item.imageUrl;
                                description = item.name == null ? "ميدالية" : item.name;
                                break;
                            }
                        }
                    }
                    if (imageUrl == null) continue;
                    ImageView icon = new ImageView(requireContext());
                    int size = Math.round(18 * getResources().getDisplayMetrics().density);
                    android.widget.LinearLayout.LayoutParams lp =
                            new android.widget.LinearLayout.LayoutParams(size, size);
                    lp.setMargins(0, 0, Math.round(3 * getResources().getDisplayMetrics().density), 0);
                    icon.setLayoutParams(lp);
                    icon.setScaleType(ImageView.ScaleType.FIT_CENTER);
                    icon.setContentDescription(description);
                    strip.addView(icon);
                    ServerAssets.load(icon, imageUrl);
                    count++;
                }
                strip.setVisibility(strip.getChildCount() > 0 ? View.VISIBLE : View.GONE);
            });
        });
    }

    /** Load the per-level horizontal VIP badge from the public VIP plans API. */
    private void bindVipHorizontalBadge(int level) {
        if (binding == null || !isAdded()) return;
        ImageView badge = binding.imgVipHorizontalBadge;
        if (badge == null) return;
        if (level <= 0) {
            badge.setVisibility(View.GONE);
            badge.setImageDrawable(null);
            return;
        }
        badge.setVisibility(View.VISIBLE);
        badge.setImageDrawable(null);
        AppContainer c = ContainerProvider.from(requireActivity());
        c.getIoExecutor().execute(() -> {
            Result<MiscDtos.VipPlanList> result = c.getVipRepository().getPlans();
            String url = null;
            if (result != null && result.success && result.data != null) {
                for (MiscDtos.VipPlanDto plan : result.data) {
                    if (plan != null && plan.level == Math.min(7, level)) {
                        url = plan.vipHorizontalBadgeUrl;
                        break;
                    }
                }
            }
            final String badgeUrl = url == null ? "" : url.trim();
            if (!isAdded()) return;
            requireActivity().runOnUiThread(() -> {
                if (binding == null || !isAdded()) return;
                if (badgeUrl.isEmpty()) {
                    binding.imgVipHorizontalBadge.setVisibility(View.GONE);
                    binding.imgVipHorizontalBadge.setImageDrawable(null);
                } else {
                    binding.imgVipHorizontalBadge.setVisibility(View.VISIBLE);
                    ServerAssets.load(binding.imgVipHorizontalBadge, badgeUrl);
                }
            });
        });
    }

    /** Loads the profile-only banner; home carousel banners are managed independently. */
    private void bindDashboardProfileIcon(int viewId, String key, int fallbackRes) {
        if (binding == null || getView() == null) return;
        android.view.View target = getView().findViewById(viewId);
        if (target instanceof android.widget.ImageView) {
            RemoteNavIcons.bindProfileAction((android.widget.ImageView) target, key, fallbackRes);
        }
    }

    private void loadProfileBanner() {
        if (binding == null || !isAdded()) return;
        AppContainer c = ContainerProvider.from(requireActivity());
        c.getIoExecutor().execute(() -> {
            try {
                Result<java.util.List<MiscDtos.BannerDto>> result =
                        com.Dramizo.Series.util.ApiCall.execute(c.getConfigApi().profileBanner());
                if (!result.success || result.data == null || result.data.isEmpty()) {
                    if (isAdded()) requireActivity().runOnUiThread(() -> {
                        if (binding != null) {
                            binding.profileBannerWrap.setVisibility(View.GONE);
                            binding.imgProfileBanner.setVisibility(View.GONE);
                        }
                    });
                    return;
                }
                MiscDtos.BannerDto selected = result.data.get(0);
                if (selected == null || selected.imageUrl == null || selected.imageUrl.trim().isEmpty()) {
                    if (isAdded()) requireActivity().runOnUiThread(() -> {
                        if (binding != null) binding.profileBannerWrap.setVisibility(View.GONE);
                    });
                    return;
                }
                final String imageUrl = AssetCatalog.absoluteUrl(selected.imageUrl.trim());
                if (imageUrl == null || imageUrl.isEmpty() || !isAdded()) return;
                requireActivity().runOnUiThread(() -> {
                    if (binding == null || !isAdded()) return;
                    binding.profileBannerWrap.setVisibility(View.VISIBLE);
                    binding.imgProfileBanner.setVisibility(View.VISIBLE);
                    Glide.with(ProfileFragment.this).load(imageUrl)
                            .placeholder(R.drawable.bg_mikoo_card)
                            .error(R.drawable.bg_mikoo_card)
                            .centerCrop().into(binding.imgProfileBanner);
                });
            } catch (Throwable ignored) {
                // A missing optional profile banner must never block the profile screen.
            }
        });
    }

    /** Blue male / pink female marker when gender metadata is available on the user DTO. */
    private void bindGenderIcon(Object user) {
        if (binding == null || binding.tvGenderIcon == null || user == null) return;
        String gender = "";
        for (String name : new String[]{"gender", "sex"}) {
            try {
                java.lang.reflect.Field field = user.getClass().getField(name);
                Object value = field.get(user);
                if (value != null) { gender = String.valueOf(value); break; }
            } catch (Throwable ignored) { }
            try {
                java.lang.reflect.Method getter = user.getClass().getMethod(
                        "get" + Character.toUpperCase(name.charAt(0)) + name.substring(1));
                Object value = getter.invoke(user);
                if (value != null) { gender = String.valueOf(value); break; }
            } catch (Throwable ignored) { }
        }
        String normalized = gender.trim().toLowerCase(java.util.Locale.ROOT);
        if (normalized.equals("male") || normalized.equals("m") || normalized.equals("1") || normalized.equals("ذكر")) {
            binding.tvGenderIcon.setText("♂");
            binding.tvGenderIcon.setTextColor(android.graphics.Color.rgb(52, 152, 219));
            binding.tvGenderIcon.setVisibility(View.VISIBLE);
        } else if (normalized.equals("female") || normalized.equals("f") || normalized.equals("2") || normalized.equals("أنثى") || normalized.equals("انثى")) {
            binding.tvGenderIcon.setText("♀");
            binding.tvGenderIcon.setTextColor(android.graphics.Color.rgb(232, 92, 157));
            binding.tvGenderIcon.setVisibility(View.VISIBLE);
        } else {
            binding.tvGenderIcon.setVisibility(View.GONE);
        }
    }

    private void cLoadVisitorCount() {
        if (!isAdded() || binding == null) return;
        com.Dramizo.Series.di.AppContainer c = ContainerProvider.from(requireActivity());
        c.getIoExecutor().execute(() -> {
            Result<MiscDtos.ListResult<com.Dramizo.Series.data.remote.dto.AuthDtos.UserDto>> result =
                    com.Dramizo.Series.util.ApiCall.execute(c.getUserApi().visitors(1));
            if (!isAdded()) return;
            requireActivity().runOnUiThread(() -> {
                if (binding == null) return;
                int total = result.success && result.data != null
                        ? Math.max(0, result.data.resolveTotal()) : 0;
                binding.tvFollowers.setText(String.valueOf(total));
            });
        });
    }

    private int ageFrom(String birthday) {
        if (birthday == null || birthday.length() < 4) return 18;
        try {
            int year = Integer.parseInt(birthday.substring(0, 4));
            return Math.max(1, Calendar.getInstance().get(Calendar.YEAR) - year);
        } catch (Exception e) {
            return 18;
        }
    }


    /** Visible self-service switch in the main profile tab; availability is VIP-controlled. */
    private boolean mysteriousFlag(Object value) {
        if (value instanceof Boolean) return (Boolean) value;
        if (value instanceof Number) return ((Number) value).intValue() != 0;
        return value != null && ("true".equalsIgnoreCase(String.valueOf(value))
                || "1".equals(String.valueOf(value))
                || "yes".equalsIgnoreCase(String.valueOf(value)));
    }

    private void applyMysteriousModeVisual(boolean enabled) {
        if (binding == null || binding.rowMysteriousModeShortcut == null
                || binding.switchMysteriousModeShortcut == null) return;
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
        bg.setCornerRadius(getResources().getDisplayMetrics().density * 14f);
        bg.setColor(enabled ? 0xFF123F35 : 0xFF282832);
        bg.setStroke(Math.round(getResources().getDisplayMetrics().density * 1.2f),
                enabled ? 0xFF39D6A2 : 0xFF555563);
        binding.rowMysteriousModeShortcut.setBackground(bg);
        binding.switchMysteriousModeShortcut.setThumbTintList(
                android.content.res.ColorStateList.valueOf(enabled ? 0xFF39D6A2 : 0xFFB8B8C4));
        binding.switchMysteriousModeShortcut.setTrackTintList(
                android.content.res.ColorStateList.valueOf(enabled ? 0xFF287C64 : 0xFF686875));
    }

    private void bindMysteriousModeShortcut() {
        if (binding == null || binding.rowMysteriousModeShortcut == null
                || binding.switchMysteriousModeShortcut == null) return;
        binding.rowMysteriousModeShortcut.setVisibility(View.GONE);
        binding.switchMysteriousModeShortcut.setEnabled(false);
        AppContainer c = ContainerProvider.from(requireActivity());
        c.getIoExecutor().execute(() -> {
            Result<java.util.Map<String, Object>> result =
                    c.getVipRepository().mysteriousModeStatus();
            if (!isAdded()) return;
            requireActivity().runOnUiThread(() -> {
                if (binding == null || !isAdded()) return;
                if (result == null || !result.success || result.data == null) {
                    binding.rowMysteriousModeShortcut.setVisibility(View.GONE);
                    return;
                }
                java.util.Map<String, Object> data = result.data;
                boolean eligible = mysteriousFlag(data.get("eligible"));
                boolean enabled = mysteriousFlag(data.get("enabled"));
                requireContext().getSharedPreferences("jeho_mysterious_mode", android.content.Context.MODE_PRIVATE).edit().putBoolean("enabled", enabled).apply();
                if (!eligible) {
                    binding.rowMysteriousModeShortcut.setVisibility(View.GONE);
                    return;
                }
                binding.rowMysteriousModeShortcut.setVisibility(View.VISIBLE);
                binding.switchMysteriousModeShortcut.setOnCheckedChangeListener(null);
                binding.switchMysteriousModeShortcut.setChecked(enabled);
                binding.switchMysteriousModeShortcut.setEnabled(true);
                applyMysteriousModeVisual(enabled);
                binding.tvMysteriousModeShortcutHint.setText(enabled
                        ? "مفعّل — هويتك مخفية داخل الغرف"
                        : "متاح لاشتراكك — اضغط للتفعيل");
                bindMysteriousModeShortcutListener(c);
            });
        });
    }

    private void bindMysteriousModeShortcutListener(AppContainer c) {
        if (binding == null || binding.switchMysteriousModeShortcut == null) return;
        binding.switchMysteriousModeShortcut.setOnCheckedChangeListener((button, requested) -> {
            button.setEnabled(false);
            c.getIoExecutor().execute(() -> {
                Result<java.util.Map<String, Object>> changed =
                        c.getVipRepository().setMysteriousMode(requested);
                if (!isAdded()) return;
                requireActivity().runOnUiThread(() -> {
                    if (binding == null || !isAdded()) return;
                    if (changed != null && changed.success && changed.data != null) {
                        boolean saved = mysteriousFlag(changed.data.get("enabled"));
                        requireContext().getSharedPreferences("jeho_mysterious_mode", android.content.Context.MODE_PRIVATE).edit().putBoolean("enabled", saved).apply();
                        button.setOnCheckedChangeListener(null);
                        button.setChecked(saved);
                        button.setEnabled(true);
                        applyMysteriousModeVisual(saved);
                        binding.tvMysteriousModeShortcutHint.setText(saved
                                ? "مفعّل — هويتك مخفية داخل الغرف"
                                : "غير مفعّل — اضغط لتفعيل الوضع الغامض");
                        bindMysteriousModeShortcutListener(c);
                    } else {
                        button.setOnCheckedChangeListener(null);
                        button.setChecked(!requested);
                        button.setEnabled(true);
                        applyMysteriousModeVisual(!requested);
                        bindMysteriousModeShortcutListener(c);
                        String error = changed != null && changed.error != null
                                ? changed.error : "تعذر حفظ الإعداد، تحقق من اشتراك VIP وحاول مرة أخرى";
                        Toast.makeText(requireContext(), error, Toast.LENGTH_LONG).show();
                    }
                });
            });
        });
    }

    private void loadAgencyAction() {
        if (!isAdded()) return;
        AppContainer c = ContainerProvider.from(requireActivity());
        c.getIoExecutor().execute(() -> {
            Result<MiscDtos.AgencyMineDto> agencyResult = c.getAgencyRepository().mine();
            Result<MiscDtos.FeaturesDto> featureResult = com.Dramizo.Series.util.ApiCall.execute(
                    c.getConfigApi().features());
            Result<java.util.Map<String, Object>> agentResult = com.Dramizo.Series.util.ApiCall.execute(
                    c.getWalletApi().rechargeAgentMe());

            MiscDtos.AgencyMineDto mine = agencyResult.success ? agencyResult.data : null;
            String membershipStatus = mine == null || mine.membershipStatus == null
                    ? "active" : mine.membershipStatus.trim().toLowerCase(java.util.Locale.ROOT);
            String agencyStatus = mine == null || mine.agencyStatus == null
                    ? (mine == null || mine.agency == null || mine.agency.status == null
                        ? "active" : mine.agency.status.trim().toLowerCase(java.util.Locale.ROOT))
                    : mine.agencyStatus.trim().toLowerCase(java.util.Locale.ROOT);
            boolean activeMembership = "active".equals(membershipStatus)
                    || "approved".equals(membershipStatus);
            boolean activeAgency = "active".equals(agencyStatus)
                    || "approved".equals(agencyStatus);
            boolean hasAgencyRole = mine != null && mine.agency != null
                    && mine.agency.id != null && !mine.agency.id.trim().isEmpty()
                    && activeMembership && activeAgency;

            boolean hasRechargeAgentRole = false;
            if (agentResult.success && agentResult.data != null) {
                Object rawAgent = agentResult.data.get("agent");
                if (rawAgent instanceof java.util.Map) {
                    Object status = ((java.util.Map<?, ?>) rawAgent).get("status");
                    hasRechargeAgentRole = status != null
                            && "active".equalsIgnoreCase(String.valueOf(status));
                }
            }

            // Default to visible if the config endpoint is temporarily unavailable;
            // this prevents a transient network failure from hiding existing user actions.
            boolean agencyEnabledForUsers = featureResult.success && featureResult.data != null
                    ? featureResult.data.profileAgencyButtonEnabled : true;
            boolean rechargeEnabledForUsers = featureResult.success && featureResult.data != null
                    ? featureResult.data.profileRechargeAgentButtonEnabled : true;

            final boolean showAgencyButton = agencyEnabledForUsers || hasAgencyRole;
            final boolean showRechargeButton = rechargeEnabledForUsers || hasRechargeAgentRole;
            final MiscDtos.AgencyMineDto finalMine = mine;
            if (!isAdded()) return;
            requireActivity().runOnUiThread(() -> {
                if (binding == null || !isAdded()) return;
                agencyMine = finalMine;
                binding.tvMyRoomQuickLabel.setText(R.string.room_short);
                binding.btnMyRoom.setVisibility(View.VISIBLE);
                if (binding.btnAgency != null) {
                    binding.btnAgency.setVisibility(showAgencyButton ? View.VISIBLE : View.GONE);
                }
                if (binding.btnRechargeAgent != null) {
                    binding.btnRechargeAgent.setVisibility(showRechargeButton ? View.VISIBLE : View.GONE);
                }
                if (binding.btnQuickAgency != null) {
                    String membership = finalMine == null || finalMine.membershipStatus == null
                            ? "active" : finalMine.membershipStatus.trim();
                    String agencyState = finalMine == null || finalMine.agencyStatus == null
                            ? (finalMine == null || finalMine.agency == null || finalMine.agency.status == null
                                ? "active" : finalMine.agency.status.trim())
                            : finalMine.agencyStatus.trim();
                    boolean hasAgency = finalMine != null && finalMine.agency != null
                            && finalMine.agency.id != null && !finalMine.agency.id.isEmpty()
                            && ("active".equalsIgnoreCase(membership) || "approved".equalsIgnoreCase(membership))
                            && ("active".equalsIgnoreCase(agencyState) || "approved".equalsIgnoreCase(agencyState));
                    binding.btnQuickAgency.setVisibility(hasAgency ? View.VISIBLE : View.GONE);
                }
            });
        });
    }

    private String formatScore(long value) {
        return NumberFormat.getIntegerInstance(getResources().getConfiguration().getLocales().get(0))
                .format(Math.max(0, value));
    }

    /** Open the same data-backed VIP catalog as HTML, from the profile VIP entry only. */
    private void openVipHtmlPage() {
        Intent intent = new Intent(requireContext(), CosmeticsActivity.class);
        intent.putExtra("store_section", "vip");
        startActivity(intent);
    }

    private void bindRow(View row, View.OnClickListener click) {
        if (row != null) row.setOnClickListener(click);
    }

    private void openMall(String type) {
        Intent i = new Intent(requireContext(), CosmeticsActivity.class);
        if (type != null) i.putExtra(CosmeticsViewModel.EXTRA_TYPE, type);
        startActivity(i);
    }

    private void openAgencyHub() {
        startActivity(new Intent(requireContext(), AgencyActivity.class));
    }

    private void openProfileInsights(String mode) {
        Intent intent = new Intent(requireContext(), ProfileInsightsActivity.class);
        intent.putExtra(ProfileInsightsActivity.EXTRA_MODE, mode);
        startActivity(intent);
    }

    private void openRanking(String category) {
        Intent i = new Intent(requireContext(), RankingActivity.class);
        if (category != null) i.putExtra(RankingActivity.EXTRA_CATEGORY, category);
        startActivity(i);
    }

    /** Rebind dashboard-managed profile icons and the independent profile banner. */
    public void refreshDashboardIcons() {
        bindDashboardProfileIcon(R.id.imgMeVipActionIcon, "vip", R.drawable.ic_me_vip_card);
        bindDashboardProfileIcon(R.id.imgMeLevelActionIcon, "level", R.drawable.ic_me_level_card);
        bindDashboardProfileIcon(R.id.imgMeStoreActionIcon, "store", R.drawable.me_mall);
        bindDashboardProfileIcon(R.id.imgMeRoomActionIcon, "room", R.drawable.me_room);
        bindDashboardProfileIcon(R.id.imgMeAgencyActionIcon, "agencyCenter", R.drawable.ic_me_agency);
        bindDashboardProfileIcon(R.id.imgMeEventsActionIcon, "events", R.drawable.ic_me_living_record);
        bindDashboardProfileIcon(R.id.imgMeOpenAgencyActionIcon, "agency", R.drawable.icon_agency);
        bindDashboardProfileIcon(R.id.imgMeTasksActionIcon, "tasks", R.drawable.ic_me_task);
        bindDashboardProfileIcon(R.id.imgMeRechargeActionIcon, "recharge", R.drawable.ic_recharge_agent);
        loadProfileBanner();
    }

    @Override
    public void onResume() {
        super.onResume();
        refreshDashboardIcons();
        // Re-fetch feature flags so master tasks switch takes effect without reinstall.
        try {
            AppContainer c = ContainerProvider.from(requireActivity());
            c.getIoExecutor().execute(() -> {
                com.Dramizo.Series.util.AppFeatures.refresh(c);
                if (!isAdded()) return;
                requireActivity().runOnUiThread(this::applyTasksFeatureVisibility);
            });
        } catch (Exception ignored) {
            applyTasksFeatureVisibility();
        }
        // Soft refresh only — reloading profile + wallet every entry was flashing avatar / balances.
        // Reconcile the latest equipped frame/medal/agency identity whenever returning to Me.
        if (viewModel != null) viewModel.loadMe(true);
        loadAgencyAction();
        refreshWalletBalances(false);
    }

    private void applyTasksFeatureVisibility() {
        if (binding == null) return;

        // Use a true vertical list for the five requested Me-page shortcuts.
        android.widget.LinearLayout list = binding.profileServicesGrid;
        if (list == null) return;
        list.setVisibility(View.VISIBLE);
        list.setOrientation(android.widget.LinearLayout.VERTICAL);

        View[] shortcuts = {
                binding.rowMyEvents,
                binding.btnAgency,
                binding.btnTaskCenter,
                binding.btnRechargeAgent,
                binding.btnSettingsQuick
        };

        // Keep this section focused on the five requested actions, rather than
        // allowing legacy grid items to take space or push these rows off-screen.
        java.util.Set<View> keep = new java.util.HashSet<>();
        java.util.Collections.addAll(keep, shortcuts);
        for (int i = 0; i < list.getChildCount(); i++) {
            View child = list.getChildAt(i);
            if (!keep.contains(child)) child.setVisibility(View.GONE);
        }

        int density = getResources().getDisplayMetrics().densityDpi;
        int rowHeight = Math.round(52f * density / 160f);
        int horizontalPadding = Math.round(16f * density / 160f);
        int iconSize = Math.round(30f * density / 160f);
        int textGap = Math.round(12f * density / 160f);
        for (View shortcut : shortcuts) {
            if (!(shortcut instanceof android.widget.LinearLayout)) continue;
            android.widget.LinearLayout row = (android.widget.LinearLayout) shortcut;
            if (row != binding.btnAgency && row != binding.btnRechargeAgent) row.setVisibility(View.VISIBLE);
            row.setEnabled(true);
            row.setOrientation(android.widget.LinearLayout.HORIZONTAL);
            row.setGravity(android.view.Gravity.CENTER_VERTICAL);
            row.setPadding(horizontalPadding, 0, horizontalPadding, 0);
            android.widget.LinearLayout.LayoutParams rowLp =
                    new android.widget.LinearLayout.LayoutParams(
                            android.view.ViewGroup.LayoutParams.MATCH_PARENT, rowHeight);
            rowLp.bottomMargin = Math.round(1f * density / 160f);
            row.setLayoutParams(rowLp);
            row.setBackgroundResource(R.drawable.bg_profile_reference_card);

            for (int j = 0; j < row.getChildCount(); j++) {
                View child = row.getChildAt(j);
                if (child instanceof android.widget.ImageView) {
                    android.widget.ImageView icon = (android.widget.ImageView) child;
                    if (j == 0) {
                        android.widget.LinearLayout.LayoutParams iconLp =
                                new android.widget.LinearLayout.LayoutParams(iconSize, iconSize);
                        icon.setLayoutParams(iconLp);
                    } else if (j == row.getChildCount() - 1) {
                        child.setVisibility(View.GONE);
                    }
                } else if (child instanceof android.widget.TextView) {
                    android.widget.LinearLayout.LayoutParams textLp =
                            new android.widget.LinearLayout.LayoutParams(
                                    0, android.view.ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
                    textLp.leftMargin = textGap;
                    textLp.rightMargin = textGap;
                    ((android.widget.TextView) child).setGravity(
                            android.view.Gravity.CENTER_VERTICAL | android.view.Gravity.START);
                    ((android.widget.TextView) child).setTextColor(
                            android.graphics.Color.parseColor("#FF332A40"));
                    ((android.widget.TextView) child).setTextSize(15);
                    child.setLayoutParams(textLp);
                }
            }
            row.requestLayout();
        }
        list.requestLayout();
    }

    private void bindStaffUi(com.Dramizo.Series.data.remote.dto.AuthDtos.UserDto user) {
        if (binding == null) return;
        String role = StaffRoleHelper.normalize(user);
        boolean isStaff = StaffRoleHelper.isStaff(user);
        boolean hasRoleIdentity = isStaff || StaffRoleHelper.isRechargeAgent(user);
        if (binding.tvStaffBadge != null) {
            String badgeRole = role;
            String fallbackLabel = StaffRoleHelper.badgeAr(user);
            com.Dramizo.Series.util.StaffIdentityConfigCache.RoleIdentity identity =
                    com.Dramizo.Series.util.StaffIdentityConfigCache.get(badgeRole);
            String label = identity.label == null || identity.label.trim().isEmpty()
                    ? fallbackLabel : identity.label.trim();
            ViewGroup parent = binding.tvStaffBadge.getParent() instanceof ViewGroup
                    ? (ViewGroup) binding.tvStaffBadge.getParent() : null;
            ImageView image = parent != null
                    ? parent.findViewWithTag("jeho_profile_staff_role_badge_image") : null;
            final ImageView[] imageRef = new ImageView[]{image};
            binding.tvStaffBadge.setTag(badgeRole);
            if (hasRoleIdentity) {
                binding.tvStaffBadge.setText(label);
                applyDashboardRoleTextStyle(binding.tvStaffBadge, identity.accentColor);
                binding.tvStaffBadge.setVisibility(View.VISIBLE);
            } else {
                binding.tvStaffBadge.setVisibility(View.GONE);
                binding.tvStaffBadge.setText("");
                if (imageRef[0] != null) {
                    com.bumptech.glide.Glide.with(binding.tvStaffBadge).clear(imageRef[0]);
                    imageRef[0].setVisibility(View.GONE);
                }
            }
            if (isStaff) {
                com.Dramizo.Series.util.StaffIdentityConfigCache.load(requireContext(), () -> {
                    if (binding == null || !isAdded()
                            || !badgeRole.equals(binding.tvStaffBadge.getTag())) return;
                    com.Dramizo.Series.util.StaffIdentityConfigCache.RoleIdentity latest =
                            com.Dramizo.Series.util.StaffIdentityConfigCache.get(badgeRole);
                    String latestLabel = latest.label == null || latest.label.trim().isEmpty()
                            ? fallbackLabel : latest.label.trim();
                    String imageUrl = latest.badgeUrl == null ? "" : latest.badgeUrl.trim();
                    if (!imageUrl.isEmpty() && parent != null) {
                        binding.tvStaffBadge.setText(latestLabel);
                        binding.tvStaffBadge.setIncludeFontPadding(false);
                        binding.tvStaffBadge.measure(
                                View.MeasureSpec.makeMeasureSpec(Math.round(180 * getResources().getDisplayMetrics().density), View.MeasureSpec.AT_MOST),
                                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
                        int width = Math.max(1, binding.tvStaffBadge.getMeasuredWidth());
                        int height = Math.max(1, binding.tvStaffBadge.getMeasuredHeight());
                        ImageView target = imageRef[0];
                        if (target == null) {
                            target = new ImageView(requireContext());
                            target.setTag("jeho_profile_staff_role_badge_image");
                            target.setScaleType(ImageView.ScaleType.FIT_XY);
                            ViewGroup.LayoutParams lp = new LinearLayout.LayoutParams(width, height);
                            parent.addView(target, Math.max(0, parent.indexOfChild(binding.tvStaffBadge)), lp);
                            imageRef[0] = target;
                        } else {
                            ViewGroup.LayoutParams lp = target.getLayoutParams();
                            if (lp != null) {
                                lp.width = width;
                                lp.height = height;
                                target.setLayoutParams(lp);
                            }
                        }
                        target.setContentDescription(latestLabel);
                        target.setVisibility(View.VISIBLE);
                        binding.tvStaffBadge.setVisibility(View.GONE);
                        com.bumptech.glide.Glide.with(binding.tvStaffBadge)
                                .load(com.Dramizo.Series.util.AssetCatalog.absoluteUrl(imageUrl))
                                .into(target);
                    } else {
                        if (imageRef[0] != null) {
                            com.bumptech.glide.Glide.with(binding.tvStaffBadge).clear(imageRef[0]);
                            imageRef[0].setVisibility(View.GONE);
                        }
                        binding.tvStaffBadge.setText(latestLabel);
                        binding.tvStaffBadge.setVisibility(View.VISIBLE);
                    }
                });
            }
        }
        if (binding.btnOpenSuperAdminDashboard != null) {
            // One native entry point, only inside the user's actual profile screen.
            // The same authenticated console adapts its available modules to the server role.
            android.widget.TextView adminEntry = binding.btnOpenSuperAdminDashboard;
            int density = getResources().getDisplayMetrics().densityDpi;
            int horizontalPadding = Math.round(18 * density / 160f);
            int verticalPadding = Math.round(14 * density / 160f);
            String roleLabel = StaffRoleHelper.SUPER.equals(role) ? "السوبر أدمن"
                    : StaffRoleHelper.ADMIN.equals(role) ? "الأدمن" : "المانجر";
            adminEntry.setText("✦  لوحة التحكم  ·  " + roleLabel);
            adminEntry.setTextColor(android.graphics.Color.WHITE);
            adminEntry.setTextSize(15f);
            adminEntry.setTypeface(android.graphics.Typeface.create("sans-serif-medium",
                    android.graphics.Typeface.BOLD));
            adminEntry.setGravity(android.view.Gravity.CENTER);
            adminEntry.setMinHeight(Math.round(52 * getResources().getDisplayMetrics().density));
            adminEntry.setPadding(horizontalPadding, verticalPadding, horizontalPadding, verticalPadding);
            android.graphics.drawable.GradientDrawable adminBackground =
                    new android.graphics.drawable.GradientDrawable(
                            android.graphics.drawable.GradientDrawable.Orientation.TL_BR,
                            new int[]{0xFF272A58, 0xFF6849C8});
            adminBackground.setCornerRadius(16 * getResources().getDisplayMetrics().density);
            adminBackground.setStroke(Math.round(getResources().getDisplayMetrics().density),
                    0x557B68D8);
            adminEntry.setBackground(new android.graphics.drawable.RippleDrawable(
                    android.content.res.ColorStateList.valueOf(0x33FFFFFF),
                    adminBackground, null));
            adminEntry.setElevation(3 * getResources().getDisplayMetrics().density);
            adminEntry.setVisibility(isStaff ? View.VISIBLE : View.GONE);
            adminEntry.setOnClickListener(v -> {
                if (!isAdded()) return;
                com.Dramizo.Series.data.remote.dto.AuthDtos.UserDto current =
                        ContainerProvider.from(requireActivity()).getSessionManager().getUser();
                if (!StaffRoleHelper.isStaff(current)) {
                    android.widget.Toast.makeText(requireContext(),
                            "صلاحية لوحة التحكم غير متاحة لهذا الحساب",
                            android.widget.Toast.LENGTH_SHORT).show();
                    return;
                }
                startActivity(new Intent(requireContext(),
                        com.Dramizo.Series.presentation.admin.AdminConsoleActivity.class));
            });
        }
        // Use one unified entry point; avoid showing a duplicate admin button on the profile.
        if (binding.btnAdminPreview != null) {
            binding.btnAdminPreview.setVisibility(View.GONE);
        }
        if (binding.panelStaffPowers != null) {
            if (isStaff) {
                binding.panelStaffPowers.setVisibility(View.VISIBLE);
                boolean isSuperAdmin = StaffRoleHelper.SUPER.equals(role);
                if (binding.tvStaffPanelTitle != null) {
                    binding.tvStaffPanelTitle.setVisibility(isSuperAdmin ? View.GONE : View.VISIBLE);
                    if (!isSuperAdmin) binding.tvStaffPanelTitle.setText("صلاحيات المانجر");
                }
                if (binding.tvStaffPowers != null) {
                    binding.tvStaffPowers.setVisibility(isSuperAdmin ? View.GONE : View.VISIBLE);
                    if (!isSuperAdmin) binding.tvStaffPowers.setText(StaffRoleHelper.powersAr(user));
                }
                if (binding.tvStaffPowersHint != null) {
                    binding.tvStaffPowersHint.setVisibility(isSuperAdmin ? View.GONE : View.VISIBLE);
                }
            } else {
                binding.panelStaffPowers.setVisibility(View.GONE);
            }
        }
    }

    private void refreshWalletBalances(boolean force) {
        if (binding == null || binding.tvWalletCoins == null) return;
        if (!isAdded()) return;
        long now = System.currentTimeMillis();
        if (!force && now - lastWalletRefreshAtMs < MIN_WALLET_REFRESH_MS
                && binding.tvWalletCoins.getText() != null
                && !"—".equals(binding.tvWalletCoins.getText().toString())) {
            return;
        }
        lastWalletRefreshAtMs = now;
        final androidx.fragment.app.FragmentActivity act = getActivity();
        if (act == null) return;
        final com.Dramizo.Series.di.AppContainer container = ContainerProvider.from(act);
        container.getIoExecutor().execute(() -> {
            Result<com.Dramizo.Series.data.remote.dto.WalletDtos.WalletDto> r =
                    com.Dramizo.Series.util.ApiCall.execute(container.getWalletApi().getWallet());
            if (!isAdded()) return;
            act.runOnUiThread(() -> {
                if (!isAdded() || binding == null) return;
                if (r.success && r.data != null) {
                    NumberFormat nf = NumberFormat.getIntegerInstance(Locale.US);
                    String coins = nf.format(Math.max(0, r.data.coins));
                    String diamonds = nf.format(Math.max(0, r.data.diamonds));
                    if (binding.tvWalletCoins != null
                            && !coins.contentEquals(binding.tvWalletCoins.getText())) {
                        binding.tvWalletCoins.setText(coins);
                    }
                    if (binding.tvWalletDiamonds != null
                            && !diamonds.contentEquals(binding.tvWalletDiamonds.getText())) {
                        binding.tvWalletDiamonds.setText(diamonds);
                    }
                }
            });
        });
    }

    private void bindMyCpRelationship(String userId, String selfAvatarUrl, String selfFrameUrl) {
        if (userId == null || userId.trim().isEmpty() || binding == null) {
            hideMyCpRelationship();
            return;
        }
        AppContainer cpContainer = ContainerProvider.from(requireActivity());
        cpContainer.getIoExecutor().execute(() -> {
            Result<java.util.List<java.util.Map<String, Object>>> result = com.Dramizo.Series.util.ApiCall.execute(
                    cpContainer.getUserApi().cpProfileRelationships(userId));
            if (!isAdded()) return;
            requireActivity().runOnUiThread(() -> {
                if (binding == null) return;
                if (!result.success || result.data == null || result.data.isEmpty()) {
                    hideMyCpRelationship();
                    return;
                }
                java.util.Map<String, Object> relation = result.data.get(0);
                Object partnerObject = relation.get("partner");
                java.util.Map<?, ?> partner = partnerObject instanceof java.util.Map
                        ? (java.util.Map<?, ?>) partnerObject : null;
                if (partner == null) {
                    hideMyCpRelationship();
                    return;
                }
                Object displayName = partner.get("displayName");
                Object username = partner.get("username");
                String partnerName = displayName != null && !String.valueOf(displayName).trim().isEmpty()
                        ? String.valueOf(displayName).trim()
                        : username != null ? String.valueOf(username).trim() : "";
                if (partnerName.isEmpty()) {
                    hideMyCpRelationship();
                    return;
                }
                String type = relation.get("type") == null ? "" : String.valueOf(relation.get("type"));
                Object avatarValue = partner.get("avatarUrl");
                String partnerAvatar = avatarValue == null ? "" : String.valueOf(avatarValue).trim();
                binding.tvMyProfileCpLabel.setText("مرتبط بـ " + partnerName);
                if (binding.tvMyProfileCpType != null) {
                    binding.tvMyProfileCpType.setText(myCpTypeLabel(type));
                }
                if (binding.imgMyProfileCpHeart != null) {
                    binding.imgMyProfileCpHeart.setText(myCpTypeSymbol(type));
                    binding.imgMyProfileCpHeart.setContentDescription(myCpTypeLabel(type));
                }
                bindMyCpAvatar(binding.imgMyProfileCpSelf, selfAvatarUrl);
                bindMyCpAvatar(binding.imgMyProfileCpPartner, partnerAvatar);

                String partnerFrameUrl = partner.get("vipBadgeUrl") == null
                        ? "" : String.valueOf(partner.get("vipBadgeUrl")).trim();
                com.Dramizo.Series.util.AvatarCosmetics.applyFrame(binding.imgMyProfileCpSelfFrame, selfFrameUrl);
                com.Dramizo.Series.util.AvatarCosmetics.applyFrame(binding.imgMyProfileCpPartnerFrame, partnerFrameUrl);
                // The "أنا" tab shows only the compact CP pair at the top.
                // Keep the ornate CV card for the full profile page to avoid a duplicate here.
                if (binding.rowMyProfileCpCv != null) binding.rowMyProfileCpCv.setVisibility(View.GONE);
                binding.rowMyProfileCp.setVisibility(View.VISIBLE);
                startMyCpHeartAnimation();
            });
        });
    }

    private int parsePositiveInt(Object value, int fallback) {
        try {
            int parsed = Integer.parseInt(String.valueOf(value));
            return parsed > 0 ? parsed : fallback;
        } catch (Exception ignored) {
            return fallback;
        }
    }

    private long cpDurationDays(Object startedAtValue) {
        if (startedAtValue == null) return 0L;
        java.util.Date startedAt = null;
        if (startedAtValue instanceof java.util.Date) {
            startedAt = (java.util.Date) startedAtValue;
        } else {
            String raw = String.valueOf(startedAtValue).trim();
            String[] patterns = {
                    "yyyy-MM-dd'T'HH:mm:ss.SSSX",
                    "yyyy-MM-dd'T'HH:mm:ssX",
                    "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
                    "yyyy-MM-dd'T'HH:mm:ss'Z'",
                    "yyyy-MM-dd"
            };
            for (String pattern : patterns) {
                try {
                    java.text.SimpleDateFormat format =
                            new java.text.SimpleDateFormat(pattern, java.util.Locale.US);
                    format.setLenient(false);
                    format.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
                    startedAt = format.parse(raw);
                    if (startedAt != null) break;
                } catch (Exception ignored) { }
            }
        }
        if (startedAt == null) return 0L;
        return Math.max(0L, (System.currentTimeMillis() - startedAt.getTime()) / 86400000L);
    }

    private void bindMyCpAvatar(android.widget.ImageView view, String avatarUrl) {
        if (view == null) return;
        if (avatarUrl == null || avatarUrl.trim().isEmpty()) {
            view.setImageDrawable(null);
            view.setVisibility(View.GONE);
            return;
        }
        view.setVisibility(View.VISIBLE);
        com.Dramizo.Series.util.AvatarImageLoader.load(view, avatarUrl.trim());
    }

    private String myCpTypeLabel(String type) {
        switch (type) {
            case "friendship": return "علاقة صداقة";
            case "brotherhood": return "علاقة أخوّة";
            case "love": return "علاقة حب";
            case "engagement": return "علاقة خطوبة";
            case "marriage": return "علاقة زواج";
            default: return "علاقة";
        }
    }

    private String myCpTypeSymbol(String type) {
        switch (type) {
            case "friendship": return "🤝";
            case "brotherhood": return "🤝";
            case "engagement": return "💍";
            case "marriage": return "💞";
            case "love":
            default: return "♥";
        }
    }

    private void startMyCpHeartAnimation() {
        if (binding == null || binding.imgMyProfileCpHeart == null) return;
        if (myCpHeartAnimator != null) myCpHeartAnimator.cancel();
        ObjectAnimator scaleX = ObjectAnimator.ofFloat(binding.imgMyProfileCpHeart, View.SCALE_X, 1f, 1.2f, 1f);
        ObjectAnimator scaleY = ObjectAnimator.ofFloat(binding.imgMyProfileCpHeart, View.SCALE_Y, 1f, 1.2f, 1f);
        ObjectAnimator alpha = ObjectAnimator.ofFloat(binding.imgMyProfileCpHeart, View.ALPHA, 0.72f, 1f, 0.72f);
        for (ObjectAnimator animator : new ObjectAnimator[]{scaleX, scaleY, alpha}) {
            animator.setDuration(900L);
            animator.setInterpolator(new android.view.animation.AccelerateDecelerateInterpolator());
            animator.setRepeatCount(ValueAnimator.INFINITE);
            animator.setRepeatMode(ValueAnimator.RESTART);
        }
        myCpHeartAnimator = new AnimatorSet();
        myCpHeartAnimator.playTogether(scaleX, scaleY, alpha);
        myCpHeartAnimator.start();
    }

    private void hideMyCpRelationship() {
        if (myCpHeartAnimator != null) {
            myCpHeartAnimator.cancel();
            myCpHeartAnimator = null;
        }
        if (binding != null && binding.rowMyProfileCp != null) {
            binding.rowMyProfileCp.setVisibility(View.GONE);
        }
        if (binding != null && binding.rowMyProfileCpCv != null) {
            binding.rowMyProfileCpCv.setVisibility(View.GONE);
        }
    }

    @Override
    public void onDestroyView() {
        if (myCpHeartAnimator != null) {
            myCpHeartAnimator.cancel();
            myCpHeartAnimator = null;
        }
        if (binding != null && binding.webProfileHostSignal != null) {
            binding.webProfileHostSignal.destroy();
        }
        super.onDestroyView();
        binding = null;
    }
}
