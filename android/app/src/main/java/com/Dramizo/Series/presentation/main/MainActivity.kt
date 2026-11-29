package com.Dramizo.Series.presentation.main

import android.Manifest
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.graphics.Outline
import android.graphics.Typeface
import android.graphics.Color
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.LinearGradient
import android.graphics.Shader
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.LayerDrawable
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewOutlineProvider
import android.view.animation.Animation
import android.view.animation.LinearInterpolator
import android.view.animation.RotateAnimation
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.animation.ScaleAnimation
import android.widget.ImageView
import android.widget.HorizontalScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.viewpager2.adapter.FragmentStateAdapter
import androidx.viewpager2.widget.ViewPager2
import com.Dramizo.Series.R
import com.Dramizo.Series.data.remote.dto.StoriesDtos
import com.Dramizo.Series.data.remote.dto.MiscDtos
import com.Dramizo.Series.databinding.ActivityMainBinding
import com.Dramizo.Series.di.AppContainer
import com.Dramizo.Series.domain.model.Result
import com.Dramizo.Series.presentation.common.ContainerProvider
import com.Dramizo.Series.presentation.common.EdgeToEdgeHelper
import com.Dramizo.Series.presentation.common.ThemedActivity
import com.Dramizo.Series.presentation.stories.StoriesFragment
import com.Dramizo.Series.presentation.games.GamesFragment
import com.Dramizo.Series.presentation.home.HomeFragment
import com.Dramizo.Series.presentation.messages.MessagesFragment
import com.Dramizo.Series.presentation.profile.ProfileFragment
import com.Dramizo.Series.realtime.RealtimeClient
import com.Dramizo.Series.rtc.RoomRtcEngine
import com.Dramizo.Series.service.VoiceRoomForegroundService
import com.Dramizo.Series.util.ApiOrigin
import com.Dramizo.Series.util.ApiCall
import com.Dramizo.Series.util.AppFeatures
import com.Dramizo.Series.util.AppLoadingOverlay
import com.Dramizo.Series.util.AssetCatalog
import com.Dramizo.Series.util.AssetIcons
import com.Dramizo.Series.util.AuraDialogHelper
import com.Dramizo.Series.util.GenderVerificationGate
import com.Dramizo.Series.util.InviteReferralHelper
import com.Dramizo.Series.util.LocalEngagementScheduler
import com.Dramizo.Series.util.PlayInAppUpdateHelper
import com.Dramizo.Series.util.RemoteNavIcons
import com.Dramizo.Series.util.RemoteTheme
import com.Dramizo.Series.util.RoomJoinPrefetch
import com.Dramizo.Series.util.RoomOpenChooser
import com.bumptech.glide.Glide
import com.google.firebase.messaging.FirebaseMessaging
import com.google.gson.JsonObject
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/**
 * Main shell (bottom tabs + ViewPager2). Ported to Kotlin for cleaner navigation
 * and incremental Java/Kotlin interop — same behavior as the previous Java version.
 *
 * Tabs: 0 Home · 1 Drama · 2 Games · 3 Messages · 4 Profile
 */
class MainActivity : ThemedActivity() {

    companion object {
        const val EXTRA_OPEN_CREATE_ROOM = "open_create_room"
        const val EXTRA_OPEN_HOME = "open_home"
        const val EXTRA_OPEN_MESSAGES = "open_messages"
        const val EXTRA_OPEN_DRAMA = "open_drama"
        private const val FLOATING_PREFS = "home_floating_widgets"
    }

    private var binding: ActivityMainBinding? = null
    private val unreadBadgeReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: android.content.Context?, intent: android.content.Intent?) {
            updateUnreadMessagesDot(intent?.getIntExtra(
                com.Dramizo.Series.util.UnreadMessageBadge.EXTRA_COUNT, 0) ?: 0)
        }
    }

    private fun createVoiceRoomIntent(): Intent = Intent().setClassName(
        this, "com.Dramizo.Series.presentation.voiceroom.VoiceRoomActivity"
    )

    private fun isVoiceRoomUiVisible(): Boolean = try {
        Class.forName("com.Dramizo.Series.presentation.voiceroom.VoiceRoomActivity")
            .getMethod("isRoomUiVisible").invoke(null) as? Boolean ?: false
    } catch (_: Exception) {
        false
    }

    private fun updateUnreadMessagesDot(count: Int) {
        binding?.tabChatUnreadDot?.visibility =
            if (count > 0) android.view.View.VISIBLE else android.view.View.GONE
    }
    private var mainPager: ViewPager2? = null
    private var currentPage: Int = 0
        private var agencyMine: MiscDtos.AgencyMineDto? = null
    private var agencyStateLoaded: Boolean = false
    private var activeRoomDragConfigured: Boolean = false
    private var taskInviteListener: RealtimeClient.RoomListener? = null
    private var playInAppUpdateHelper: PlayInAppUpdateHelper? = null
    private var hasResumedOnce: Boolean = false
    private val dashboardIconRefreshHandler = Handler(Looper.getMainLooper())
    private val dashboardIconRefreshRunnable = object : Runnable {
        override fun run() {
            if (isFinishing || isDestroyed || binding == null) return
            val container = ContainerProvider.from(this@MainActivity)
            container.ioExecutor.execute {
                RemoteNavIcons.refreshBlocking(container)
                runOnUiThread {
                    if (isFinishing || isDestroyed || binding == null) return@runOnUiThread
                    applyNavIcons()
                    (supportFragmentManager.findFragmentByTag("f0") as? HomeFragment)
                        ?.refreshDashboardVisuals()
                    (supportFragmentManager.findFragmentByTag("f3") as? ProfileFragment)
                        ?.refreshDashboardIcons()
                    (supportFragmentManager.findFragmentByTag("f2") as? MessagesFragment)
                        ?.refreshDashboardIcons()
                }
            }
            dashboardIconRefreshHandler.postDelayed(this, 60_000L)
        }
    }

    /** First open of each tab may show a short loader; revisits stay stable. */
    private val pageWarmed = BooleanArray(4)

    private val notifPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            syncFcmToken()
            if (granted) {
                LocalEngagementScheduler.rescheduleNow(this)
            } else {
                Toast.makeText(
                    this,
                    "فعّل الإشعارات من الإعدادات لاستلام تنبيهات المهام والرومات",
                    Toast.LENGTH_LONG,
                ).show()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        EdgeToEdgeHelper.apply(this)

        val b = ActivityMainBinding.inflate(layoutInflater)
        binding = b
        setContentView(b.root)
        androidx.core.content.ContextCompat.registerReceiver(
            this, unreadBadgeReceiver,
            android.content.IntentFilter(com.Dramizo.Series.util.UnreadMessageBadge.ACTION_CHANGED),
            androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        updateUnreadMessagesDot(com.Dramizo.Series.util.UnreadMessageBadge.current(this))

        playInAppUpdateHelper = PlayInAppUpdateHelper(this)
        RemoteTheme.applyActivityBackground(this, "home")
        EdgeToEdgeHelper.padBottom(b.customBottomBar)

        val container = ContainerProvider.from(this)
        // Never block first paint on feature flags — fetch off the main thread.
        container.ioExecutor.execute { AppFeatures.refresh(container) }
        if (GenderVerificationGate.needsVerification(
                container.sessionManager.user,
                container.sessionManager,
            )
        ) {
            startActivity(GenderVerificationGate.blockingIntent(this))
            finish()
            return
        }

        applyNavIcons()
        RemoteNavIcons.hydrateFromCache(container)
        applyNavIcons()
        container.ioExecutor.execute {
            RemoteNavIcons.refreshBlocking(container)
            runOnUiThread {
                if (binding == null) return@runOnUiThread
                highlightPage(currentPage)
                // The home fragment is kept warm in the pager; refresh its existing
                // header shortcuts after the latest dashboard icon config is cached.
                (supportFragmentManager.findFragmentByTag("f0") as? HomeFragment)
                    ?.refreshHeaderShortcutIcons()
            }
        }
        RemoteTheme.applyActivityBackground(this, "home")
        b.labelCreateRoom.setText(R.string.my_room)

        container.sessionManager.accessToken?.let { RealtimeClient.getInstance().connect(it) }
        attachTaskInviteListener(container)

        requestNotificationsPermission()
        syncFcmToken()
        setupMainPager()

        b.tabPartyWrap.setOnClickListener { go(R.id.nav_home) }
        b.tabGamesWrap.setOnClickListener { go(R.id.nav_games) }
        b.tabChatWrap.setOnClickListener { go(R.id.nav_messages) }
        b.tabMeWrap.setOnClickListener { go(R.id.nav_profile) }
        b.tabParty.setOnClickListener { go(R.id.nav_home) }
        b.tabGames.setOnClickListener { go(R.id.nav_games) }
        b.tabChat.setOnClickListener { go(R.id.nav_messages) }
        b.tabMe.setOnClickListener { go(R.id.nav_profile) }
        b.tabCreateRoomWrap.setOnClickListener { handleAgencyAction() }
        b.tabCreateRoom.setOnClickListener { b.tabCreateRoomWrap.performClick() }

        loadAgencyAction(container)
        highlightPage(0)
        maybeShowDailyLoginReward(container)

        intent?.let { openFromIntentExtras(it) }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (mainPager != null && mainPager!!.currentItem != 0) {
                        go(R.id.nav_home)
                        return
                    }
                    finish()
                }
            },
        )

        b.root.postDelayed({
            if (isFinishing || playInAppUpdateHelper == null) return@postDelayed
            playInAppUpdateHelper?.checkForUpdate()
        }, 1500L)

        maybeOpenPendingInvite(intent)
        maybeOpenPendingRoom(intent)
        b.root.postDelayed({
            if (isFinishing) return@postDelayed
            if (InviteReferralHelper.shouldAutoOpenInvite(this)) {
                val synthetic = Intent().putExtra(InviteReferralHelper.EXTRA_OPEN_INVITE, true)
                maybeOpenPendingInvite(synthetic)
            }
            maybeOpenPendingRoom(null)
        }, 2200L)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openFromIntentExtras(intent)
        maybeOpenPendingInvite(intent)
        maybeOpenPendingRoom(intent)
    }

    private fun openFromIntentExtras(intent: Intent) {
        if (intent.getBooleanExtra(EXTRA_OPEN_CREATE_ROOM, false)) {
            intent.removeExtra(EXTRA_OPEN_CREATE_ROOM)
            RoomOpenChooser.open(this)
        }
        if (intent.getBooleanExtra(EXTRA_OPEN_HOME, false)) {
            intent.removeExtra(EXTRA_OPEN_HOME)
            go(R.id.nav_home)
        }
        if (intent.getBooleanExtra(EXTRA_OPEN_MESSAGES, false)) {
            intent.removeExtra(EXTRA_OPEN_MESSAGES)
            go(R.id.nav_messages)
        }
        if (intent.getBooleanExtra(EXTRA_OPEN_DRAMA, false)) {
            intent.removeExtra(EXTRA_OPEN_DRAMA)
            go(R.id.nav_drama)
        }
    }

    private fun maybeOpenPendingRoom(intent: Intent?) {
        var roomId = intent?.getStringExtra("pending_room_id")
        if (roomId.isNullOrEmpty()) {
            roomId = InviteReferralHelper.takePendingRoom(this)
        } else {
            intent?.removeExtra("pending_room_id")
            InviteReferralHelper.takePendingRoom(this)
        }
        if (roomId.isNullOrEmpty()) return
        RoomJoinPrefetch.begin(this, roomId, null)
        startActivity(
            createVoiceRoomIntent()
                .putExtra("room_id", roomId)
                .putExtra("is_host", false),
        )
    }

    private fun maybeOpenPendingInvite(intent: Intent?) {
        val openFlag = intent?.getBooleanExtra(InviteReferralHelper.EXTRA_OPEN_INVITE, false) == true
        val auto = InviteReferralHelper.shouldAutoOpenInvite(this)
        if (!openFlag && !auto) return

        var code = intent?.getStringExtra(InviteReferralHelper.EXTRA_PENDING_INVITE)
        if (code.isNullOrEmpty()) {
            code = InviteReferralHelper.peekPendingCode(this)
        }
        intent?.removeExtra(InviteReferralHelper.EXTRA_OPEN_INVITE)
        intent?.removeExtra(InviteReferralHelper.EXTRA_PENDING_INVITE)
        InviteReferralHelper.markInvitePrompted(this)
        val bindCode = code
        val b = binding ?: return
        b.root.postDelayed({
            if (isFinishing) return@postDelayed
            val i = Intent(this, com.Dramizo.Series.presentation.invite.InvitationActivity::class.java)
            if (!bindCode.isNullOrEmpty()) {
                i.putExtra(com.Dramizo.Series.presentation.invite.InvitationActivity.EXTRA_CODE, bindCode)
            }
            i.putExtra(com.Dramizo.Series.presentation.invite.InvitationActivity.EXTRA_AUTO_BIND, true)
            startActivity(i)
        }, 700L)
    }

    private fun requestNotificationsPermission() {
        LocalEngagementScheduler.ensureScheduled(this)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
                Toast.makeText(
                    this,
                    "فعّل الإشعارات من الإعدادات لاستلام تنبيهات المهام والرومات",
                    Toast.LENGTH_LONG,
                ).show()
            }
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun syncFcmToken() {
        val c = ContainerProvider.from(this)
        if (c.sessionManager.accessToken == null) return
        try {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { fcm ->
                c.ioExecutor.execute {
                    c.notificationRepository.registerDevice(fcm, "android")
                }
            }
        } catch (_: Throwable) {
        }
    }

    fun go(destId: Int) {
        val page = destToPage(destId)
        val pager = mainPager
        if (page < 0 || pager == null) return
        if (pager.currentItem == page) return
        if (destId != R.id.nav_create_room && page < pageWarmed.size && !pageWarmed[page]) {
            AppLoadingOverlay.showUntilReady(this)
        } else {
            AppLoadingOverlay.hide(this)
        }
        pager.setCurrentItem(page, true)
    }

    private fun setupMainPager() {
        val b = binding ?: return
        val pager = b.mainPager
        mainPager = pager
        // Bottom tabs are tap-only. Home sub-tabs (حار / دولة / نشاطات) are also tap-only
        // — see HomeFragment.pagerFeed.setUserInputEnabled(false).
        pager.isUserInputEnabled = false
        // Keep all primary sections warm so tab switches do not recreate heavy fragments,
        // rebind lists, or restart image loading.
        pager.offscreenPageLimit = 4
        pager.adapter = object : FragmentStateAdapter(this) {
            override fun createFragment(position: Int): Fragment = when (position) {
                1 -> GamesFragment()
                2 -> MessagesFragment()
                3 -> ProfileFragment()
                else -> HomeFragment()
            }

            override fun getItemCount(): Int = 4
        }
        pager.registerOnPageChangeCallback(
            object : ViewPager2.OnPageChangeCallback() {
                override fun onPageSelected(position: Int) {
                    currentPage = position
                    if (position in pageWarmed.indices) pageWarmed[position] = true
                    highlightPage(position)
                    RemoteTheme.applyActivityBackground(this@MainActivity, pageScreenKey(position))
                    AppLoadingOverlay.hide(this@MainActivity)
                }
            },
        )
    }

    private fun destToPage(destId: Int): Int = when (destId) {
        R.id.nav_home -> 0
        R.id.nav_games -> 1
        R.id.nav_messages -> 2
        R.id.nav_profile -> 3
        else -> -1
    }

    private fun highlightPage(page: Int) {
        val b = binding ?: return
        highlightTab(
            page == 0, b.tabParty, b.labelParty,
            RemoteNavIcons.TAB_PARTY,
            AssetIcons.TAB_PARTY_NORMAL, AssetIcons.TAB_PARTY_SELECTED,
        )
        highlightTab(
            false, b.tabDrama, b.labelDrama,
            RemoteNavIcons.TAB_DRAMA,
            AssetIcons.TAB_DRAMA_NORMAL, AssetIcons.TAB_DRAMA_SELECTED,
        )
        highlightTab(
            page == 1, b.tabGames, b.labelGames,
            RemoteNavIcons.TAB_GAMES,
            AssetIcons.TAB_GAME_NORMAL, AssetIcons.TAB_GAME_SELECTED,
        )
        highlight(false, b.tabCreateRoom, b.labelCreateRoom)
        highlightTab(
            page == 2, b.tabChat, b.labelChat,
            RemoteNavIcons.TAB_CHAT,
            AssetIcons.TAB_CHAT_NORMAL, AssetIcons.TAB_CHAT_SELECTED,
        )
        highlightTab(
            page == 3, b.tabMe, b.labelMe,
            RemoteNavIcons.TAB_ME,
            AssetIcons.TAB_ME_NORMAL, AssetIcons.TAB_ME_SELECTED,
        )
    }

    private fun pageScreenKey(page: Int): String = when (page) {
        1 -> "game"
        2 -> "chat"
        3 -> "profile"
        else -> "home"
    }

    private fun handleAgencyAction() {
        RoomOpenChooser.open(this)
    }

    private fun loadAgencyAction(container: AppContainer?) {
        if (container == null) return
        container.ioExecutor.execute {
            val result: Result<MiscDtos.AgencyMineDto> = container.agencyRepository.mine()
            runOnUiThread {
                if (binding == null) return@runOnUiThread
                agencyStateLoaded = true
                agencyMine = if (result.success) result.data else null
                bindAgencyAction()
            }
        }
    }

    private fun bindAgencyAction() {
        val b = binding ?: return
        var label = R.string.my_room
        val mine = agencyMine
        if (mine != null && mine.isEligibleHost) {
            label = R.string.my_room
        } else if (mine?.application != null) {
            val status = mine.application.status
            if (status == null || status.equals("pending", ignoreCase = true)) {
                label = R.string.agency_under_review
            }
        }
        b.tabCreateRoomWrap.visibility = View.GONE
        b.labelCreateRoom.setText(label)
        b.tabCreateRoom.contentDescription = getString(label)
    }

    private fun applyNavIcons() {
        val b = binding ?: return
        RemoteNavIcons.bind(
            b.tabParty, RemoteNavIcons.TAB_PARTY, false,
            AssetIcons.TAB_PARTY_NORMAL, AssetIcons.TAB_PARTY_SELECTED,
        )
        RemoteNavIcons.bind(
            b.tabDrama, RemoteNavIcons.TAB_DRAMA, false,
            AssetIcons.TAB_DRAMA_NORMAL, AssetIcons.TAB_DRAMA_SELECTED,
        )
        RemoteNavIcons.bind(
            b.tabGames, RemoteNavIcons.TAB_GAMES, false,
            AssetIcons.TAB_GAME_NORMAL, AssetIcons.TAB_GAME_SELECTED,
        )
        RemoteNavIcons.bind(
            b.tabChat, RemoteNavIcons.TAB_CHAT, false,
            AssetIcons.TAB_CHAT_NORMAL, AssetIcons.TAB_CHAT_SELECTED,
        )
        RemoteNavIcons.bind(
            b.tabMe, RemoteNavIcons.TAB_ME, false,
            AssetIcons.TAB_ME_NORMAL, AssetIcons.TAB_ME_SELECTED,
        )
        clearNavIconTint(b.tabCreateRoom)
    }

    private fun clearNavIconTint(icon: ImageView?) {
        if (icon == null) return
        icon.clearColorFilter()
        icon.imageTintList = null
    }

    /**
     * Stories tab visibility follows the live dashboard Stories switch.
     */
    private fun maybeShowDailyLoginReward(container: AppContainer) {
        val prefs = getSharedPreferences("daily_login_popup", MODE_PRIVATE)
        container.ioExecutor.execute {
            val result = ApiCall.execute(container.getTasksApi().dailyLoginStatus())
            runOnUiThread {
                if (isFinishing || isDestroyed || !result.success) return@runOnUiThread
                val status = result.data ?: return@runOnUiThread
                val today = status.today ?: return@runOnUiThread
                if (!status.enabled || !status.shouldShow || prefs.getString("seen_date", "") == today) return@runOnUiThread
                showDailyLoginRewardDialog(container, status, prefs)
            }
        }
    }

    /**
     * Dashboard uploads may return a path relative to the JEHO host.
     * Glide requires an absolute URL, so resolve relative reward artwork
     * against the one authoritative JEHO-OWN origin used by this APK.
     */
    private fun resolveDailyLoginImageUrl(rawUrl: String?): String {
        val value = rawUrl?.trim().orEmpty()
        if (value.isEmpty()) return ""
        if (value.startsWith("https://", true) || value.startsWith("http://", true)) return value
        if (value.startsWith("//")) return "https:$value"
        return ApiOrigin.origin().trimEnd('/') + "/" + value.trimStart('/')
    }

    private fun dailyLoginThemeColor(status: MiscDtos.DailyLoginStatusDto, key: String, fallback: Int): Int {
        val raw = status.theme?.get(key)?.toString() ?: return fallback
        return try { android.graphics.Color.parseColor(raw) } catch (_: Throwable) { fallback }
    }

    private fun dailyLoginThemeNumber(status: MiscDtos.DailyLoginStatusDto, key: String, fallback: Int): Float {
        return (status.theme?.get(key) as? Number)?.toFloat() ?: fallback.toFloat()
    }

    private fun showDailyLoginRewardDialog(
        container: AppContainer,
        status: MiscDtos.DailyLoginStatusDto,
        prefs: SharedPreferences,
    ) {
        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            minimumWidth = (320 * resources.displayMetrics.density).toInt()
            background = roundedBackground(dailyLoginThemeColor(status, "backgroundColor", Color.rgb(223, 240, 184)), 26, dailyLoginThemeColor(status, "cardBorderColor", Color.rgb(218, 180, 82)))
            clipToOutline = true
        }
        val bgUrl = status.theme?.get("backgroundImageUrl")?.toString()?.trim().orEmpty()
        if (bgUrl.isNotEmpty()) {
            val overlayColor = dailyLoginThemeColor(status, "overlayColor", Color.WHITE)
            val opacity = dailyLoginThemeNumber(status, "overlayOpacity", 0).coerceIn(0f, 1f)
            Glide.with(this).load(resolveDailyLoginImageUrl(bgUrl)).into(object : com.bumptech.glide.request.target.CustomTarget<Drawable>() {
                override fun onResourceReady(resource: Drawable, transition: com.bumptech.glide.request.transition.Transition<in Drawable>?) {
                    val tint = ColorDrawable(Color.argb((opacity * 255).toInt(), Color.red(overlayColor), Color.green(overlayColor), Color.blue(overlayColor)))
                    root.background = LayerDrawable(arrayOf(resource, tint))
                }
                override fun onLoadCleared(placeholder: Drawable?) {}
            })
        }
        val top = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(-1, -2).apply {
                topMargin = (dailyLoginThemeNumber(status, "titleTop", 24) * resources.displayMetrics.density).toInt()
            }
        }
        val logoUrl = status.theme?.get("logoUrl")?.toString()?.trim().orEmpty()
        if (logoUrl.isNotEmpty()) {
            val logo = ImageView(this).apply {
                layoutParams = LinearLayout.LayoutParams((44 * resources.displayMetrics.density).toInt(), (44 * resources.displayMetrics.density).toInt()).apply {
                    marginEnd = (dailyLoginThemeNumber(status, "headerGap", 14) * resources.displayMetrics.density).toInt()
                }
                scaleType = ImageView.ScaleType.FIT_CENTER
            }
            Glide.with(this).load(resolveDailyLoginImageUrl(logoUrl)).placeholder(android.R.drawable.ic_menu_gallery).error(android.R.drawable.ic_menu_gallery).into(logo)
            top.addView(logo)
        }
        val heading = TextView(this).apply {
            text = status.theme?.get("title")?.toString() ?: "مكافآت تسجيل الدخول لمدة 7 أيام"
            textSize = 20f
            setTextColor(dailyLoginThemeColor(status, "titleColor", Color.rgb(61, 49, 88)))
            typeface = when (status.theme?.get("fontFamily")?.toString()) {
                "serif" -> Typeface.SERIF
                "sans" -> Typeface.SANS_SERIF
                else -> Typeface.DEFAULT_BOLD
            }
            layoutParams = LinearLayout.LayoutParams(-1, -2)
        }
        val close = TextView(this).apply {
            text = "×"
            textSize = 28f
            setTextColor(Color.rgb(126, 113, 82))
            gravity = Gravity.CENTER
            setPadding(pad / 2, 0, pad / 2, 0)
        }
        val headerCopy = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        }
        headerCopy.addView(heading)
        headerCopy.addView(TextView(this).apply {
            text = status.theme?.get("subtitle")?.toString() ?: "سجّل دخولك يومياً واحصل على مكافأتك"
            textSize = 12f
            setTextColor(dailyLoginThemeColor(status, "subtitleColor", Color.rgb(118, 107, 128)))
            setPadding(0, (3 * resources.displayMetrics.density).toInt(), 0, 0)
        })
        top.addView(headerCopy)
        top.addView(close)
        root.addView(top)

        val daysScroll = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val daysRow = android.widget.GridLayout(this).apply { columnCount = 4 }
        val dayList = status.days ?: emptyList()
        for (day in dayList) {
            val tile = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPadding(pad / 2, pad / 2, pad / 2, pad / 2)
                background = roundedBackground(
                    if (day.claimed) Color.rgb(237, 249, 241) else Color.rgb(255, 255, 255),
                    14,
                    if (day.claimed) Color.rgb(58, 157, 92) else Color.rgb(231, 222, 237),
                )
                layoutParams = android.widget.GridLayout.LayoutParams(
                    android.widget.GridLayout.spec(android.widget.GridLayout.UNDEFINED),
                    android.widget.GridLayout.spec(android.widget.GridLayout.UNDEFINED, 1f),
                ).apply {
                    width = 0
                    height = (104 * resources.displayMetrics.density).toInt()
                    setMargins((5 * resources.displayMetrics.density).toInt(), (dailyLoginThemeNumber(status, "cardGap", 12) * resources.displayMetrics.density / 2).toInt(), (dailyLoginThemeNumber(status, "cardGap", 12) * resources.displayMetrics.density / 2).toInt(), (dailyLoginThemeNumber(status, "cardGap", 12) * resources.displayMetrics.density / 2).toInt())
                }
            }
            tile.elevation = (if (day.day == 7 || day.day == status.currentDay) 3 else 0) * resources.displayMetrics.density
            tile.addView(TextView(this).apply {
                text = when {
                    day.day == 7 -> "🏆 اليوم 7"
                    day.day == status.currentDay -> "اليوم ${day.day} · الحالي"
                    else -> "اليوم ${day.day}"
                }
                textSize = if (day.day == 7) 10f else 11f
                setTextColor(if (day.day == 7) Color.rgb(143, 99, 13) else Color.rgb(57, 49, 34))
                typeface = Typeface.DEFAULT_BOLD
            })
            val dayPreview = day.previewUrl ?: day.imageUrl ?: day.iconUrl ?: day.animationUrl
            if (day.type == "cosmetic" && !dayPreview.isNullOrBlank()) {
                val dayImage = ImageView(this).apply {
                    layoutParams = LinearLayout.LayoutParams((48 * resources.displayMetrics.density).toInt(), (dailyLoginThemeNumber(status, "cardImageSize", 76) * resources.displayMetrics.density).toInt())
                    scaleType = ImageView.ScaleType.FIT_CENTER
                    contentDescription = day.name ?: "مكافأة اليوم"
                }
                Glide.with(this).load(resolveDailyLoginImageUrl(dayPreview)).placeholder(android.R.drawable.ic_menu_gallery).error(android.R.drawable.ic_menu_gallery).into(dayImage)
                tile.addView(dayImage)
            } else {
                tile.addView(TextView(this).apply {
                    text = if (day.type == "coins") "🪙" else "🎁"
                    textSize = 24f
                    setPadding(0, pad / 5, 0, pad / 5)
                })
            }
            tile.addView(TextView(this).apply {
                text = when {
                    day.claimed -> "✓ تم الاستلام"
                    day.day == 7 -> "الجائزة الكبرى"
                    day.day == status.currentDay -> if (day.type == "coins") "${day.amount} كوينز" else (day.name ?: "مكافأة اليوم")
                    day.type == "coins" -> "${day.amount} كوينز"
                    else -> "مكافأة قادمة"
                }
                textSize = 12f
                typeface = Typeface.DEFAULT_BOLD
                setTextColor(
                    when {
                        day.claimed -> Color.rgb(42, 139, 78)
                        day.day == 7 -> Color.rgb(143, 99, 13)
                        day.day == status.currentDay -> Color.rgb(151, 111, 22)
                        else -> Color.rgb(127, 119, 102)
                    },
                )
                gravity = Gravity.CENTER
            })
            daysRow.addView(tile)
        }
        daysScroll.addView(daysRow)
        root.addView(daysScroll, LinearLayout.LayoutParams(-1, -2).apply {
            topMargin = (16 * resources.displayMetrics.density).toInt()
        })

        val claimButton = Button(this).apply {
            text = status.theme?.get("buttonText")?.toString() ?: "استلام المكافأة"
            isAllCaps = false
            textSize = 16f
            setTextColor(dailyLoginThemeColor(status, "buttonTextColor", Color.WHITE))
            background = roundedBackground(dailyLoginThemeColor(status, "buttonColor", Color.rgb(118, 82, 165)), 28, Color.rgb(93, 62, 135))
            layoutParams = LinearLayout.LayoutParams(-1, (54 * resources.displayMetrics.density).toInt()).apply {
                topMargin = (18 * resources.displayMetrics.density).toInt()
                bottomMargin = (16 * resources.displayMetrics.density).toInt()
            }
        }
        root.addView(claimButton)

        val scroll = ScrollView(this).apply {
            isFillViewport = true
            addView(root)
        }
        val dialog = AlertDialog.Builder(this).setView(scroll).create()
        dialog.window?.setBackgroundDrawableResource(android.R.color.transparent)
        // Closing the dialog without claiming must not mark today's reward as seen.
        // Otherwise the user loses the chance to claim it again during the same day.
        close.setOnClickListener { dialog.dismiss() }
        claimButton.setOnClickListener {
            claimButton.isEnabled = false
            claimButton.text = "جارٍ الاستلام…"
            container.ioExecutor.execute {
                val result = ApiCall.execute(container.getTasksApi().claimDailyLogin())
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    if (result.success) {
                        // The server has committed the claim. Persist the local display guard
                        // immediately, then replace the reward grid with a real success state.
                        prefs.edit().putString("seen_date", status.today).apply()
                        val payload = result.data
                        val reward = payload?.get("reward") as? Map<*, *>
                        val rewardType = reward?.get("type")?.toString().orEmpty()
                        val rewardName = reward?.get("name")?.toString()?.takeIf { it.isNotBlank() }
                            ?: if (rewardType.equals("cosmetic", true)) "المكافأة التجميلية" else {
                                val amount = reward?.get("amount")?.toString()
                                if (!amount.isNullOrBlank()) "+$amount كوينز" else "مكافأتك اليومية"
                            }
                        val previewUrl = listOf("previewUrl", "imageUrl", "iconUrl")
                            .firstNotNullOfOrNull { key -> reward?.get(key)?.toString()?.takeIf { it.isNotBlank() } }
                        root.removeAllViews()
                        root.gravity = Gravity.CENTER
                        root.setPadding(pad, pad * 2, pad, pad * 2)
                        root.addView(TextView(this).apply {
                            text = "✉"
                            textSize = 42f
                            gravity = Gravity.CENTER
                            setTextColor(dailyLoginThemeColor(status, "titleColor", Color.rgb(143, 99, 13)))
                        }, LinearLayout.LayoutParams(-1, -2))
                        if (rewardType.equals("cosmetic", true) && !previewUrl.isNullOrBlank()) {
                            val rewardImage = ImageView(this).apply {
                                layoutParams = LinearLayout.LayoutParams(
                                    (116 * resources.displayMetrics.density).toInt(),
                                    (116 * resources.displayMetrics.density).toInt()
                                ).apply { gravity = Gravity.CENTER; topMargin = pad / 2 }
                                scaleType = ImageView.ScaleType.FIT_CENTER
                            }
                            root.addView(rewardImage)
                            Glide.with(this).load(resolveDailyLoginImageUrl(previewUrl))
                                .placeholder(android.R.drawable.ic_menu_gallery)
                                .error(android.R.drawable.ic_menu_gallery).into(rewardImage)
                        }
                        root.addView(TextView(this).apply {
                            text = "تم الاستلام"
                            textSize = 22f
                            typeface = Typeface.DEFAULT_BOLD
                            gravity = Gravity.CENTER
                            setTextColor(dailyLoginThemeColor(status, "titleColor", Color.rgb(61, 49, 88)))
                            setPadding(0, pad, 0, pad / 3)
                        }, LinearLayout.LayoutParams(-1, -2))
                        root.addView(TextView(this).apply {
                            text = rewardName
                            textSize = 15f
                            gravity = Gravity.CENTER
                            setTextColor(dailyLoginThemeColor(status, "subtitleColor", Color.rgb(118, 107, 128)))
                        }, LinearLayout.LayoutParams(-1, -2))
                        root.addView(Button(this).apply {
                            text = "حسناً"
                            isAllCaps = false
                            textSize = 16f
                            setTextColor(Color.WHITE)
                            background = roundedBackground(
                                dailyLoginThemeColor(status, "buttonColor", Color.rgb(118, 82, 165)),
                                28, Color.rgb(93, 62, 135)
                            )
                            setOnClickListener { dialog.dismiss() }
                        }, LinearLayout.LayoutParams(-1, (52 * resources.displayMetrics.density).toInt()).apply {
                            topMargin = pad
                        })
                        root.requestLayout()
                    } else {
                        claimButton.text = "استلام"
                        claimButton.isEnabled = true
                        Toast.makeText(this, result.error ?: "تعذر استلام المكافأة، حاول مجددًا", Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
        dialog.show()
    }

    /** Native Canvas illustration: a softly lit, dimensional gift box (no WebView/assets required). */
    private inner class ThreeDimensionalGiftView(context: android.content.Context) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG)

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0f || h <= 0f) return
            val cx = w * 0.5f
            val boxTop = h * 0.39f
            val boxBottom = h * 0.88f
            val half = w * 0.31f
            val depth = w * 0.15f
            val ribbon = w * 0.085f

            paint.shader = android.graphics.RadialGradient(
                cx, h * 0.52f, w * 0.47f,
                intArrayOf(Color.argb(70, 255, 220, 125), Color.argb(0, 255, 220, 125)),
                null, Shader.TileMode.CLAMP,
            )
            canvas.drawCircle(cx, h * 0.5f, w * 0.47f, paint)
            paint.shader = null
            paint.color = Color.argb(45, 92, 62, 13)
            canvas.drawOval(cx - half * 1.1f, boxBottom - 2, cx + half * 1.1f, boxBottom + h * 0.07f, paint)

            val front = Path().apply {
                moveTo(cx - half, boxTop)
                lineTo(cx + half, boxTop)
                lineTo(cx + half, boxBottom - h * 0.02f)
                lineTo(cx - half, boxBottom - h * 0.02f)
                close()
            }
            paint.shader = LinearGradient(cx - half, boxTop, cx + half, boxBottom,
                intArrayOf(Color.rgb(255, 205, 76), Color.rgb(226, 151, 28), Color.rgb(178, 103, 14)),
                null, Shader.TileMode.CLAMP)
            canvas.drawPath(front, paint)
            paint.shader = null

            val side = Path().apply {
                moveTo(cx + half, boxTop)
                lineTo(cx + half + depth, boxTop - h * 0.07f)
                lineTo(cx + half + depth, boxBottom - h * 0.09f)
                lineTo(cx + half, boxBottom - h * 0.02f)
                close()
            }
            paint.shader = LinearGradient(cx + half, boxTop, cx + half + depth, boxBottom,
                intArrayOf(Color.rgb(199, 126, 17), Color.rgb(133, 74, 8)), null, Shader.TileMode.CLAMP)
            canvas.drawPath(side, paint)
            paint.shader = null

            val lid = Path().apply {
                moveTo(cx - half - w * 0.06f, boxTop)
                lineTo(cx + half + w * 0.06f, boxTop)
                lineTo(cx + half + depth + w * 0.04f, boxTop - h * 0.09f)
                lineTo(cx - half + w * 0.02f, boxTop - h * 0.09f)
                close()
            }
            paint.shader = LinearGradient(cx, boxTop - h * 0.1f, cx, boxTop,
                intArrayOf(Color.rgb(255, 244, 190), Color.rgb(255, 211, 91), Color.rgb(204, 139, 30)),
                null, Shader.TileMode.CLAMP)
            canvas.drawPath(lid, paint)
            paint.shader = null
            paint.color = Color.rgb(255, 246, 204)
            canvas.drawRect(cx - ribbon * 0.5f, boxTop - h * 0.005f, cx + ribbon * 0.5f, boxBottom, paint)
            canvas.drawRect(cx - half, boxTop + h * 0.15f, cx + half, boxTop + h * 0.15f + ribbon * 0.55f, paint)

            paint.style = Paint.Style.STROKE
            paint.strokeWidth = w * 0.045f
            paint.color = Color.rgb(255, 238, 165)
            canvas.drawOval(cx - w * 0.22f, boxTop - h * 0.19f, cx + w * 0.005f, boxTop - h * 0.055f, paint)
            canvas.drawOval(cx - w * 0.005f, boxTop - h * 0.19f, cx + w * 0.22f, boxTop - h * 0.055f, paint)
            paint.style = Paint.Style.FILL
            paint.shader = LinearGradient(cx - ribbon, boxTop - h * 0.08f, cx + ribbon, boxTop,
                intArrayOf(Color.rgb(255, 249, 213), Color.rgb(238, 177, 49)), null, Shader.TileMode.CLAMP)
            canvas.drawCircle(cx, boxTop - h * 0.055f, w * 0.055f, paint)
            paint.shader = null
        }
    }

    private fun cosmeticTypeLabel(type: String): String = when (type.lowercase()) {
        "frame", "avatar_frame", "profile_frame" -> "إطار"
        "entry_effect", "entrance", "entrance_effect", "entry" -> "دخولية"
        "name_card", "namecard", "name_plate", "nameplate", "title_card" -> "كرت اسم"
        else -> "عنصر تجميلي"
    }

    private fun roundedBackground(fill: Int, radiusDp: Int, stroke: Int): GradientDrawable {
        val drawable = GradientDrawable()
        drawable.setColor(fill)
        drawable.cornerRadius = radiusDp * resources.displayMetrics.density
        drawable.setStroke((1 * resources.displayMetrics.density).toInt().coerceAtLeast(1), stroke)
        return drawable
    }


    /** Opens the current user's active story from the profile avatar via the inbox story viewer. */
    fun openOwnStory(userId: String) {
        if (userId.isBlank()) return
        go(R.id.nav_messages)
        binding?.mainPager?.postDelayed({
            val inbox = supportFragmentManager.findFragmentByTag("f2") as? MessagesFragment
            inbox?.openOwnStory(userId)
        }, 360L)
    }

    private fun currentScreenKey(): String =
        pageScreenKey(mainPager?.currentItem ?: currentPage)

    override fun inferScreenKey(): String = currentScreenKey()

    override fun onResume() {
        super.onResume()
        val container = ContainerProvider.from(this)
        com.Dramizo.Series.util.UnreadMessageBadge.refresh(this)
        updateUnreadMessagesDot(com.Dramizo.Series.util.UnreadMessageBadge.current(this))
        // The initial icon fetch is started in onCreate. Refresh again whenever
        // the user returns to the foreground so Dashboard changes appear without
        // requiring an APK update or a manual app restart.
        if (hasResumedOnce) {
            container.ioExecutor.execute {
                RemoteNavIcons.refreshBlocking(container)
                runOnUiThread {
                    if (binding == null) return@runOnUiThread
                    applyNavIcons()
                    highlightPage(currentPage)
                }
            }
        } else {
            hasResumedOnce = true
        }
        loadAgencyAction(container)
        bindActiveRoomMini()
        playInAppUpdateHelper?.onResume()
        dashboardIconRefreshHandler.removeCallbacks(dashboardIconRefreshRunnable)
        dashboardIconRefreshHandler.postDelayed(dashboardIconRefreshRunnable, 60_000L)
    }

    override fun onPause() {
        dashboardIconRefreshHandler.removeCallbacks(dashboardIconRefreshRunnable)
        super.onPause()
    }

    private fun bindActiveRoomMini() {
        val b = binding ?: return
        val mini = b.activeRoomMini ?: return
        val activeRoomId = VoiceRoomForegroundService.activeRoomId(this)
        val visible = !activeRoomId.isNullOrEmpty()
        val miniRoot = mini.root
        miniRoot.visibility = if (visible) View.VISIBLE else View.GONE
        if (!visible) {
            mini.imgMiniRoomCover?.clearAnimation()
            return
        }
        if (!activeRoomDragConfigured) {
            activeRoomDragConfigured = true
            enableFloatingDrag(miniRoot, "active_room")
        } else {
            val prefs = getSharedPreferences(FLOATING_PREFS, MODE_PRIVATE)
            miniRoot.post { restoreFloatingPosition(miniRoot, "active_room", prefs) }
        }
        miniRoot.bringToFront()
        val title = VoiceRoomForegroundService.activeRoomTitle(this)
        mini.tvMiniRoomTitle.text =
            if (!title.isNullOrEmpty()) title else getString(R.string.voice_room)
        Glide.with(this)
            .load(AssetCatalog.absoluteUrl(VoiceRoomForegroundService.activeRoomCover(this)))
            .placeholder(R.drawable.placeholder_cover)
            .error(R.drawable.placeholder_cover)
            .circleCrop()
            .into(mini.imgMiniRoomCover)
        mini.imgMiniRoomCover.clipToOutline = true
        mini.imgMiniRoomCover.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) {
                outline.setOval(0, 0, max(1, view.width), max(1, view.height))
            }
        }
        val ring = miniRoot.findViewById<View>(R.id.miniRoomRing)
        if (ring != null) {
            ring.clipToOutline = true
            ring.outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setOval(0, 0, max(1, view.width), max(1, view.height))
                }
            }
            ring.isClickable = false
            ring.isFocusable = false
            ring.setOnClickListener(null)
        }
        miniRoot.setOnClickListener {
            startActivity(
                createVoiceRoomIntent()
                    .putExtra("room_id", activeRoomId)
                    .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
        }
        val spin = RotateAnimation(
            0f, 360f,
            Animation.RELATIVE_TO_SELF, 0.5f,
            Animation.RELATIVE_TO_SELF, 0.5f,
        ).apply {
            duration = 4200
            repeatCount = Animation.INFINITE
            interpolator = LinearInterpolator()
        }
        mini.imgMiniRoomCover.clearAnimation()
        mini.imgMiniRoomCover.startAnimation(spin)

        mini.btnMiniRoomClose.bringToFront()
        mini.btnMiniRoomClose.setOnClickListener {
            VoiceRoomForegroundService.leaveActiveRoom(this)
            mini.imgMiniRoomCover.clearAnimation()
            miniRoot.visibility = View.GONE
            Toast.makeText(this, R.string.left_room, Toast.LENGTH_SHORT).show()
        }

        val micBtn = mini.btnMiniRoomMic
        micBtn.bringToFront()
        syncMiniRoomMicUi(micBtn)
        micBtn.setOnClickListener { toggleMiniRoomMic(activeRoomId, micBtn) }
    }

    private fun syncMiniRoomMicUi(micBtn: ImageView?) {
        if (micBtn == null) return
        val micOn = RoomRtcEngine.getInstance().isMicEnabled
        micBtn.setImageResource(
            if (micOn) R.drawable.ic_asset_mic_open else R.drawable.ic_asset_mic_close,
        )
        micBtn.setBackgroundResource(
            if (micOn) R.drawable.bg_mini_room_mic else R.drawable.bg_mini_room_mic_off,
        )
        micBtn.contentDescription = if (micOn) {
            getString(R.string.mini_mic_mute_desc)
        } else {
            getString(R.string.mini_mic_unmute_desc)
        }
    }

    private fun toggleMiniRoomMic(activeRoomId: String?, micBtn: ImageView) {
        val nextOn = !RoomRtcEngine.getInstance().isMicEnabled
        RoomRtcEngine.getInstance().setMicEnabled(nextOn)
        syncMiniRoomMicUi(micBtn)
        Toast.makeText(
            this,
            if (nextOn) R.string.mini_mic_enabled_toast else R.string.mini_mic_muted_toast,
            Toast.LENGTH_SHORT,
        ).show()
        if (activeRoomId.isNullOrEmpty()) return
        val c = ContainerProvider.from(this)
        val muted = !nextOn
        c.ioExecutor.execute { c.roomRepository.setMic(activeRoomId, muted) }
    }

    private fun enableFloatingDrag(floatingView: View, preferenceKey: String) {
        val prefs = getSharedPreferences(FLOATING_PREFS, MODE_PRIVATE)
        floatingView.isClickable = true
        floatingView.isFocusable = true
        floatingView.post { restoreFloatingPosition(floatingView, preferenceKey, prefs) }
        val downRaw = FloatArray(2)
        val startTrans = FloatArray(2)
        var moved = false
        val touchSlop = ViewConfiguration.get(this).scaledTouchSlop.toFloat()
        val dragListener = View.OnTouchListener { _, event ->
            val target = floatingView
            val parentView = target.parent as? View ?: return@OnTouchListener false
            val closeBtn = target.findViewById<View>(R.id.btnMiniRoomClose)
            val micBtn = target.findViewById<View>(R.id.btnMiniRoomMic)
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    if (closeBtn != null && closeBtn.visibility == View.VISIBLE
                        && touchInsideChild(target, closeBtn, event)
                    ) {
                        return@OnTouchListener false
                    }
                    if (micBtn != null && micBtn.visibility == View.VISIBLE
                        && touchInsideChild(target, micBtn, event)
                    ) {
                        return@OnTouchListener false
                    }
                    downRaw[0] = event.rawX
                    downRaw[1] = event.rawY
                    startTrans[0] = target.translationX
                    startTrans[1] = target.translationY
                    moved = false
                    target.parent?.requestDisallowInterceptTouchEvent(true)
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downRaw[0]
                    val dy = event.rawY - downRaw[1]
                    if (hypot(dx.toDouble(), dy.toDouble()) > touchSlop) moved = true
                    val bottomLimit = binding?.customBottomBar?.top?.takeIf { it > 0 }
                        ?.toFloat()
                        ?: parentView.height.toFloat()
                    val minTx = -target.left.toFloat()
                    var maxTx = (parentView.width - target.left - target.width).toFloat()
                    val minTy = -target.top.toFloat()
                    var maxTy = bottomLimit - target.top - target.height
                    if (maxTx < minTx) maxTx = minTx
                    if (maxTy < minTy) maxTy = minTy
                    val tx = max(minTx, min(maxTx, startTrans[0] + dx))
                    val ty = max(minTy, min(maxTy, startTrans[1] + dy))
                    target.translationX = tx
                    target.translationY = ty
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    target.parent?.requestDisallowInterceptTouchEvent(false)
                    saveFloatingPosition(target, preferenceKey, prefs, parentView)
                    if (event.actionMasked == MotionEvent.ACTION_UP && !moved) {
                        target.performClick()
                    }
                    true
                }
                else -> false
            }
        }
        floatingView.setOnTouchListener(dragListener)
        floatingView.findViewById<View>(R.id.miniRoomRing)?.apply {
            isClickable = false
            isFocusable = false
            setOnTouchListener(dragListener)
        }
        floatingView.findViewById<View>(R.id.imgMiniRoomCover)?.apply {
            isClickable = false
            isFocusable = false
            setOnTouchListener(dragListener)
        }
    }

    private fun touchInsideChild(parent: View?, child: View?, event: MotionEvent): Boolean {
        if (parent == null || child == null) return false
        val parentLoc = IntArray(2)
        val childLoc = IntArray(2)
        parent.getLocationOnScreen(parentLoc)
        child.getLocationOnScreen(childLoc)
        val x = event.rawX
        val y = event.rawY
        return x >= childLoc[0] && x <= childLoc[0] + child.width
            && y >= childLoc[1] && y <= childLoc[1] + child.height
    }

    private fun restoreFloatingPosition(view: View, key: String, prefs: SharedPreferences) {
        val parent = view.parent as? View
        if (parent == null || !prefs.contains("${key}_tx")) {
            if (parent != null && prefs.contains("${key}_x")) {
                val maxX = max(1f, (parent.width - view.width).toFloat())
                val bottom = binding?.customBottomBar?.top?.takeIf { it > 0 }
                    ?.toFloat()
                    ?: parent.height.toFloat()
                val maxY = max(1f, bottom - view.height)
                val absX = maxX * prefs.getFloat("${key}_x", 0f)
                val absY = maxY * prefs.getFloat("${key}_y", 1f)
                view.translationX = absX - view.left
                view.translationY = absY - view.top
            }
            return
        }
        val bottom = binding?.customBottomBar?.top?.takeIf { it > 0 }
            ?.toFloat()
            ?: parent.height.toFloat()
        val minTx = -view.left.toFloat()
        val maxTx = (parent.width - view.left - view.width).toFloat()
        val minTy = -view.top.toFloat()
        val maxTy = bottom - view.top - view.height
        val tx = minTx + (maxTx - minTx) * prefs.getFloat("${key}_tx", 0f)
        val ty = minTy + (maxTy - minTy) * prefs.getFloat("${key}_ty", 0f)
        view.translationX = tx
        view.translationY = ty
    }

    private fun saveFloatingPosition(
        view: View,
        key: String,
        prefs: SharedPreferences,
        parent: View,
    ) {
        val bottom = binding?.customBottomBar?.top?.takeIf { it > 0 }
            ?.toFloat()
            ?: parent.height.toFloat()
        val minTx = -view.left.toFloat()
        val maxTx = max(minTx + 1f, (parent.width - view.left - view.width).toFloat())
        val minTy = -view.top.toFloat()
        val maxTy = max(minTy + 1f, bottom - view.top - view.height)
        val nx = (view.translationX - minTx) / (maxTx - minTx)
        val ny = (view.translationY - minTy) / (maxTy - minTy)
        prefs.edit()
            .putFloat("${key}_tx", max(0f, min(1f, nx)))
            .putFloat("${key}_ty", max(0f, min(1f, ny)))
            .apply()
    }

    private fun highlight(on: Boolean, icon: ImageView?, label: TextView?) {
        if (icon == null || label == null) return
        icon.alpha = if (on) 1f else 0.55f
        label.alpha = 1f
        label.setTextColor(
            getColor(if (on) R.color.bottom_chrome_label else R.color.bottom_chrome_label_muted),
        )
        label.setTypeface(null, if (on) Typeface.BOLD else Typeface.NORMAL)
        clearNavIconTint(icon)
        icon.scaleX = if (on) 1.05f else 1f
        icon.scaleY = if (on) 1.05f else 1f
        icon.background = null
    }

    private fun highlightTab(
        on: Boolean,
        icon: ImageView?,
        label: TextView?,
        tabKey: String,
        normalAsset: String,
        selectedAsset: String,
    ) {
        highlight(on, icon, label)
        if (icon != null) {
            icon.alpha = 1f
            RemoteNavIcons.bind(icon, tabKey, on, normalAsset, selectedAsset)
        }
    }

    private fun attachTaskInviteListener(container: AppContainer) {
        if (taskInviteListener != null) return
        val listener = object : RealtimeClient.RoomListener {
            override fun onRoomEvent(
                roomId: String?,
                event: String?,
                payload: JsonObject?,
                fromUserId: String?,
                fromUsername: String?,
            ) {
                if (event != "room:task_invited" || payload == null) return
                if (isVoiceRoomUiVisible()) return
                val guestId = if (payload.has("guestId") && !payload.get("guestId").isJsonNull) {
                    payload.get("guestId").asString
                } else {
                    null
                }
                val myId = container.sessionManager.userId
                if (myId == null || guestId == null || myId != guestId) return
                val inviteRoomId = if (payload.has("roomId") && !payload.get("roomId").isJsonNull) {
                    payload.get("roomId").asString
                } else {
                    roomId
                }
                if (inviteRoomId.isNullOrEmpty()) return
                runOnUiThread { promptTaskRoomInvite(inviteRoomId) }
            }

            override fun onUserJoined(roomId: String?, userId: String?, username: String?) {}
            override fun onUserLeft(roomId: String?, userId: String?) {}
            override fun onConnected() {}
            override fun onDisconnected() {}
        }
        taskInviteListener = listener
        RealtimeClient.getInstance().addRoomListener(listener)
    }

    private fun promptTaskRoomInvite(inviteRoomId: String) {
        if (isFinishing) return
        AuraDialogHelper.confirm(
            this,
            getString(R.string.task_invite_title),
            getString(R.string.task_invite_message),
            getString(R.string.enter_room),
            {
                startActivity(
                    createVoiceRoomIntent()
                        .putExtra("room_id", inviteRoomId),
                )
            },
            getString(R.string.later),
            null,
        )
    }

    override fun onDestroy() {
        try { unregisterReceiver(unreadBadgeReceiver) } catch (_: Exception) {}
        playInAppUpdateHelper?.onDestroy()
        playInAppUpdateHelper = null
        taskInviteListener?.let {
            RealtimeClient.getInstance().removeRoomListener(it)
            taskInviteListener = null
        }
        binding = null
        super.onDestroy()
    }
}
