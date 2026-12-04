package com.chetan.connectsuite.core.link

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import com.chetan.connectsuite.core.R
import com.chetan.connectsuite.core.app.AppForeground
import com.chetan.connectsuite.core.notification.NotificationChannels
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The always-on half of ConnectSuite: it holds the three listening sockets, the mDNS
 * advertisement, and the locks that keep them usable while the screen is off.
 *
 * It has to be a foreground service. Android will not let a background process keep a server
 * socket open, and a link that dies when the user leaves the app is not worth having.
 */
class LinkService : LifecycleService() {

    private lateinit var server: LinkServer
    private var advertiser: NsdAdvertiser? = null

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    /**
     * Why this service was started, which decides the foreground types it may claim.
     *
     * Read in [onStartCommand] rather than [onCreate] because the intent only exists there, and
     * `startForeground` therefore moved with it. That is a real change to a working service, so
     * the reason it is safe is written down: every route into this service goes through
     * `startForegroundService`/`startService`, `onBind` returns null, and `onStartCommand` runs on
     * the main thread immediately after `onCreate` — so the five-second deadline is met by the
     * same tick it was met by before. See [LinkAutoStart].
     */
    private var startReason: LinkStartReason = LinkStartReason.UNKNOWN
    /**
     * Whether this service has **ever** reached the foreground. Defect 103.
     *
     * It is deliberately not "are we foreground now". That field existed, was assigned `true` in one
     * place and cleared in none, and the guard it fed then skipped the re-claim for the life of the
     * process — so a service the platform had demoted never asked to be foreground again. Observed
     * as `isForeground=false types=0x00000000` on a ServiceRecord alive twelve hours with
     * `startForegroundCount=1`. Defect 97's shape on the phone: one writer, no reader of the
     * platform's actual state.
     *
     * **The platform is the source of truth and it is not readable**, so nothing tries to mirror it.
     * `startForeground` is now called on every start command, exactly as `MirrorService` does — which
     * is why `MirrorService` recovered by itself on 2026-09-12 while this one stayed demoted.
     *
     * This flag is write-once and decides one thing only: whether a refusal is fatal. Failing to
     * reach the foreground the **first** time means there is nothing to protect, so stopping is
     * honest. Failing on a **later** re-claim means live sockets exist, and killing them because one
     * re-claim was refused would be worse than the demotion — defect 102 is the concrete reason, a
     * restriction the phone can apply and lift while the app is running.
     */
    private var everForeground = false

    /**
     * Defect 199: the reaction to `onTimeout`, with the real effects. Its order and idempotence are
     * `LinkTimeoutStop`'s and are tested there; this only wires it.
     */
    private val timeoutStop by lazy {
        LinkTimeoutStop(
            latch = LinkTimeoutLatch.process,
            stopService = {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                effects.removed()
                stopSelf()
            },
            closeLink = { reason -> advertiser?.stop(); advertiser = null; server.stop(reason) },
            releaseLocks = { effects.releaseLocks() },
            showInterrupted = { sentence -> showInterrupted(sentence) },
            log = { line -> LinkLog.w("service", line) },
            now = System::currentTimeMillis,
        )
    }

    /**
     * Published together so a lapse count is never read without the denominators beside it.
     *
     * ### Refresh, do not repair — the correction the overnight run forced
     *
     * The first version of defect 61's fix re-acquired only when the lock was **not held**, which
     * repairs a lapse instead of preventing one. With a 60-minute timeout and a 20-minute ticker
     * whose phase is unrelated to the acquire, the worst case is a tick at T+59 finding it held, the
     * platform dropping it at T+60, and the next tick at T+79 — **nineteen minutes with no wake
     * lock**, on a link that believes it is holding one.
     *
     * `scripts/link-night-watch.sh` found the shape of it before it bit: a **59m49s** continuous
     * hold at 07:26:45, eleven seconds short of the timeout. What kept it from mattering is the same
     * thing that hid the original defect — the link drops often enough that `releaseLocks` resets
     * the cycle first, which is precisely the hiding place Phase 6 exists to remove.
     *
     * So a tick on a held lock now calls `acquire` again, which on a non-reference-counted lock
     * re-arms its timeout. [wakeLockRearms] counts the lapses that got through anyway, and it should
     * stay at zero: it is an alarm, not a success, which is why it logs at `W`.
     */
    private var wakeLockAcquires = 0
    private var wakeLockRefreshes = 0
    private var wakeLockRearms = 0

    override fun onCreate() {
        super.onCreate()
        NotificationChannels.createAll(this)
        LinkLog.init(this)

        server = LinkController.get(this, versionName())

        lifecycleScope.launch { server.start() }

        advertiser = NsdAdvertiser(this, server.identity.deviceName, server.identity.deviceId)
            .also { it.start() }
        // F6: a scan republishes the discovery record with the fingerprint of the Mac this phone is
        // now expecting, so a Mac holding a QR can tell it was scanned.
        server.pairIntentSink = { fingerprint: String? -> advertiser?.setPairIntent(fingerprint) }

        // Defect 61: the lock's own timeout is the backstop against a missed release path, and a
        // backstop that is never re-armed is just a leak with a deadline. This is the only thing in
        // the service that ticks while nothing is happening, which is the state the bug lives in.
        lifecycleScope.launch {
            rearmLoop(LinkLockPolicy.REARM_INTERVAL_MS, { server.state.value.isConnected }, effects::acquireLocks, effects::releaseLocks)
        }
        lifecycleScope.launch { measureTicker() }

        // Locks are held only while someone is actually connected. Holding them idle is what turns a
        // background service into an overnight battery complaint. Defect 270: every ping is a new state, so
        // `LinkStateEffects` posts only a changed text and takes or drops the locks only on a change.
        lifecycleScope.launch {
            server.state.collect { state -> effects.onState(state) }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        // Unconditionally, on every start command. There is no "already foreground" guard, because
        // the platform can demote this service and tell us nothing, and a guard over our own
        // bookkeeping then skips the re-claim forever. Re-calling `startForeground` on a service
        // that is already foreground updates its notification and is otherwise a no-op.
        startReason = LinkStartReason.fromExtra(
            intent?.getStringExtra(LinkStartReason.EXTRA),
        )
        // Defect 199: a person asking for the link ends the hold a foreground-service timeout put on
        // the automatic routes, and takes down the notification that explained it.
        if (LinkTimeoutLatch.clearsOn(startReason, AppForeground.isForeground)) {
            LinkTimeoutLatch.process.clear()?.let { cleared ->
                runCatching { NotificationManagerCompat.from(this).cancel(INTERRUPTED_NOTIFICATION_ID) }
                LinkLog.i(
                    "service",
                    "Timeout hold cleared by a $startReason start (app visible: ${AppForeground.isForeground}); " +
                        "the ${LinkTimeout.typeName(cleared.fgsType)} timeout was " +
                        "${(System.currentTimeMillis() - cleared.atMillis) / 1000}s ago",
                )
            }
        }
        if (!startForegroundWithStatus(getString(R.string.link_service_starting))) {
            if (!everForeground) {
                // Never reached the foreground, so there are no sockets to protect. A
                // started-but-not-foreground service is killed within seconds and would take them
                // down in a way nothing logs; stopping is the only honest move.
                LinkLog.w("service", "Foreground refused on the first start — stopping rather than running demoted")
                stopSelf()
                return START_NOT_STICKY
            }
            // A later re-claim was refused while a link is up. Killing it here would turn a
            // recoverable demotion into a dropped connection, and defect 102 is a live example of a
            // restriction that comes and goes under a running app. Logged loudly and kept.
            LinkLog.w(
                "service",
                "Foreground RE-CLAIM refused (reason=$startReason) — the service is demoted and the " +
                    "link is still up; it will be re-attempted on the next start command",
            )
        }
        when (intent?.action) {
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_REFRESH_CAPABILITIES -> server.refreshCapabilities()
        }
        // Samsung's task killer will take us down; come back when it does.
        return START_STICKY
    }

    override fun onBind(intent: Intent): IBinder? {
        super.onBind(intent)
        return null
    }

    /**
     * Android 15+: one of this service's foreground types has used its time budget, and the platform
     * allows a few seconds to stop before it kills the process (defect 199). Since that defect no
     * start claims a time-limited type, so this is expected to be unreachable — it is here so that if
     * it is ever reached the service stops honestly instead of crashing and being restarted by
     * `START_STICKY` into the same state. Never called below API 35.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        timeoutStop.onTimeout(startId, fgsType)
    }

    override fun onDestroy() {
        advertiser?.stop()
        server.stop()
        effects.releaseLocks()
        super.onDestroy()
    }

    /** Defect 199: a plain notification that outlives the service, saying what stopped it and how to resume. */
    private fun showInterrupted(sentence: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            LinkLog.w("service", "Timeout notification not shown: notifications are not permitted; the log line is the record")
            return
        }
        val notification = NotificationCompat.Builder(this, NotificationChannels.CONNECTION)
            .setSmallIcon(R.drawable.ic_connect_status)
            .setContentTitle(getString(R.string.link_service_interrupted_title))
            .setContentText(sentence)
            .setStyle(NotificationCompat.BigTextStyle().bigText(sentence))
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(
                packageManager.getLaunchIntentForPackage(packageName)?.let {
                    PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
                },
            )
            .build()
        runCatching { NotificationManagerCompat.from(this).notify(INTERRUPTED_NOTIFICATION_ID, notification) }
            .onFailure { LinkLog.w("service", "Timeout notification could not be posted: ${it.javaClass.simpleName}") }
    }

    /** The notification's four sentences, for [LinkStatusText] (defect 270 moved the rule where a JVM test reaches it). */
    private val statusStrings = object : LinkStatusStrings {
        override fun stopped() = getString(R.string.link_service_stopped)
        override fun connected(name: String) = getString(R.string.link_service_connected, name)
        override fun connectedMany(count: Int) =
            resources.getQuantityString(R.plurals.link_service_connected_many, count, count)
        override fun waiting() = getString(R.string.link_service_waiting)
    }

    /**
     * Defect 270: what each state does to the notification and the locks, and the record of what was last done.
     * Every lock call in this service goes through it — the collector, [rearmLoop], the timeout stop, `onDestroy`.
     */
    private val effects = LinkStateEffects(
        text = { state -> LinkStatusText.of(state, statusStrings) },
        post = { status -> updateStatus(status) },
        takeLocks = { takeLocks() },
        dropLocks = { dropLocks() },
    )

    /** Debuggable, read from the installed package rather than from a module's BuildConfig. */
    private val debuggable: Boolean by lazy {
        (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
    }

    private fun marker(name: String): Boolean = runCatching { java.io.File(filesDir, name).exists() }.getOrDefault(false)

    /** Defect 205's measurement: whether the last decision held the lock, so a change is logged once. */
    private var lastHoldDecision: Boolean? = null

    /**
     * Defect 61. The guard here used to be `if (wakeLock == null)`, and the field's comment claimed
     * the lock was *"re-armed on every state change"*. It was not: after the platform timed the
     * lock out, `isHeld` went false, the field stayed non-null, and nothing re-acquired it for the
     * rest of the connection.
     *
     * The guard is `isHeld` now, and — the half that matters more — a state change is not what keeps
     * the lock alive. [rearmLoop] is: it calls this every [LinkLockPolicy.REARM_INTERVAL_MS] through
     * [LinkStateEffects.acquireLocks]. A state change calls it only when the link goes from no Mac to a
     * Mac (defect 270). From `7bcc63a` until defect 270 every 5 s ping was a state change and called
     * this too, so this comment's earlier claim — "a quietly healthy connection emits no state changes
     * for hours" — was false for that span; it is true again of what reaches this function.
     *
     * Called only through [LinkStateEffects]; calling it directly would leave its record wrong.
     */
    private fun takeLocks() {
        val hold = LinkLockPolicy.holdsWakeLock(debuggable, marker(LinkLockPolicy.NO_WAKE_LOCK_MARKER))
        if (hold != lastHoldDecision) {
            lastHoldDecision = hold
            if (!hold) LinkLog.w("service", "205 measurement: link wake lock NOT held (debug marker ${LinkLockPolicy.NO_WAKE_LOCK_MARKER} present); the Wi-Fi lock is unchanged")
            else LinkLog.i("service", "205 measurement: link wake lock held (no debug marker)")
        }
        if (!hold) {
            wakeLock?.let { if (it.isHeld) it.release() }
            wakeLock = null
            acquireWifiLock()
            return
        }
        val existing = wakeLock
        when {
            existing == null -> {
                wakeLockAcquires++
                val power = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ConnectSuite:link")
                    .apply {
                        setReferenceCounted(false)
                        acquire(LinkLockPolicy.TIMEOUT_MS)
                    }
            }
            // Held: **extend** it. This is the half the first version of the fix got wrong, and the
            // overnight run is what found it — see the `refresh, do not repair` note above the class.
            // `setReferenceCounted(false)` makes a second `acquire` a re-arm of the timeout rather
            // than a second lock, so this is the whole of the refresh.
            existing.isHeld -> {
                wakeLockRefreshes++
                existing.acquire(LinkLockPolicy.TIMEOUT_MS)
            }
            // Not held. The timeout beat the ticker, which means the margin is wrong or a tick was
            // dropped — so this is an alarm rather than routine, and it is published with the
            // denominator that makes it readable.
            else -> {
                wakeLockRearms++
                LinkLog.w(
                    "service",
                    "Wake lock had lapsed before the ticker reached it — $wakeLockRearms lapse(s) / " +
                        "$wakeLockRefreshes refresh(es) / $wakeLockAcquires first-acquire(s) since start",
                )
                val power = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ConnectSuite:link")
                    .apply {
                        setReferenceCounted(false)
                        acquire(LinkLockPolicy.TIMEOUT_MS)
                    }
            }
        }
        acquireWifiLock()
    }

    private fun acquireWifiLock() {
        if (wifiLock == null) {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL
            }
            wifiLock = wifi.createWifiLock(mode, "ConnectSuite:link").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    /**
     * Defect 205's measurement ticker (debuggable build, [LinkLockPolicy.MEASURE_MARKER] present): one line a
     * minute with the device's own Doze state and whether the lock is held. `delay` does not wake a
     * suspended CPU, so a gap between two lines longer than the interval is a reading too: the CPU slept.
     */
    private suspend fun measureTicker() {
        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        var ticks = 0
        var last = System.currentTimeMillis()
        while (true) {
            delay(60_000)
            if (!LinkLockPolicy.measures(debuggable, marker(LinkLockPolicy.MEASURE_MARKER))) { ticks = 0; continue }
            val now = System.currentTimeMillis()
            ticks++
            val light = if (Build.VERSION.SDK_INT >= 33) power.isDeviceLightIdleMode.toString() else "n/a"
            LinkLog.i(
                "service",
                "205 tick $ticks: deep=${power.isDeviceIdleMode} light=$light interactive=${power.isInteractive} " +
                    "connected=${server.state.value.isConnected} wakeLockHeld=${wakeLock?.isHeld == true} " +
                    "gap=${(now - last) / 1000}s",
            )
            last = now
        }
    }

    /** Called only through [LinkStateEffects]; calling it directly would leave its record wrong. */
    private fun dropLocks() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
    }

    /**
     * Goes foreground, and returns whether it worked.
     *
     * The failure it catches is `ForegroundServiceStartNotAllowedException`, which on Android 15+
     * is how the platform refuses a type that may not be claimed for the start reason in play.
     * Catching it turns a crash on the user's first boot after installing an update into one log
     * line and a clean stop — and, unlike the crash, it says which reason and which types were
     * refused, which is the only thing that would let anyone fix it.
     */
    private fun startForegroundWithStatus(status: String): Boolean {
        val types = LinkAutoStart.foregroundTypesFor(startReason)
        return try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(status), types)
            effects.drawn(status)
            val first = !everForeground
            everForeground = true
            // Logged on every claim, not only the first: a re-claim after a demotion is the event
            // defect 103 exists for, and a line that only appears once cannot show it happening.
            LinkLog.i(
                "service",
                "Foreground ${if (first) "claimed" else "RE-claimed"} as $startReason, types=0x${types.toString(16)}",
            )
            true
        } catch (e: Exception) {
            // The class is named rather than referenced: ForegroundServiceStartNotAllowedException
            // is API 31 and this module's minSdk is 29, so an `is` check would put an unresolvable
            // type in a method that runs on every start. The name in the log is the same evidence
            // and costs nothing.
            LinkLog.e(
                "service",
                "startForeground refused for $startReason with types=0x${types.toString(16)}: " +
                    "${e.javaClass.simpleName} — the link will not come back on this path",
                e,
            )
            false
        }
    }

    /** Posts [status]. True only when it was posted, so [LinkStateEffects] retries a post that could not happen. */
    private fun updateStatus(status: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return false
        }
        return runCatching {
            NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, notification(status))
        }.isSuccess
    }

    private fun notification(status: String): Notification =
        NotificationCompat.Builder(this, NotificationChannels.CONNECTION)
            .setSmallIcon(R.drawable.ic_connect_status)
            .setContentTitle(getString(R.string.app_display_name))
            .setContentText(status)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(
                packageManager.getLaunchIntentForPackage(packageName)?.let {
                    PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
                },
            )
            .addAction(
                0,
                getString(R.string.action_stop),
                PendingIntent.getService(
                    this,
                    1,
                    Intent(this, LinkService::class.java).setAction(ACTION_STOP),
                    PendingIntent.FLAG_IMMUTABLE,
                ),
            )
            .build()

    private fun versionName(): String =
        runCatching { packageManager.getPackageInfo(packageName, 0).versionName }
            .getOrNull() ?: "2.0.0"

    companion object {
        private const val NOTIFICATION_ID = 2001
        private const val INTERRUPTED_NOTIFICATION_ID = 2002

        const val ACTION_STOP = "com.chetan.connectsuite.link.STOP"
        const val ACTION_REFRESH_CAPABILITIES = "com.chetan.connectsuite.link.REFRESH_CAPS"

        @JvmStatic
        @JvmOverloads
        fun start(context: Context, reason: LinkStartReason = LinkStartReason.USER) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, LinkService::class.java)
                    .putExtra(LinkStartReason.EXTRA, reason.name),
            )
        }

        fun refreshCapabilities(context: Context) {
            runCatching {
                context.startService(
                    Intent(context, LinkService::class.java)
                        .setAction(ACTION_REFRESH_CAPABILITIES),
                )
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, LinkService::class.java))
        }
    }
}
