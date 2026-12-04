package com.chetan.connectsuite.sync.v2

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import androidx.core.content.getSystemService
import com.chetan.connectsuite.core.link.LinkLog
import com.chetan.connectsuite.core.notification.NotificationChannels

/**
 * The phone's surface for an entry from the Mac, in the two shapes the setting produces.
 *
 * **Offered** (`SettingsStore.clipboardAutoApply` off, the default): *the Mac copied this — tap to
 * put it on your clipboard.* **Applied** (the setting on): *this is on your clipboard now*, with no
 * action, because there is nothing left to do.
 *
 * ### The two are different notifications and not one with a reworded title
 *
 * A notification that says *Copied on your Mac* over an entry already applied, still carrying a
 * *Copy to this phone* button, is a claim about the device's state that is false in both halves —
 * and pressing that button would do nothing visible, which is the shape of bug people report as
 * "the clipboard is broken". [post] takes `applied` and builds the right one; there is no default,
 * so a third caller has to decide which it means.
 *
 * The write itself is permitted from the background on this device (`docs/testing.md` → Slice 11,
 * reading 5), so **which of the two happens was never a platform question**. It is a decision about
 * a single-slot store with no undo — and on this side, unlike the Mac's, the undo cannot be built,
 * because the phone may not read the clipboard it is about to overwrite.
 *
 * The preview is truncated for the notification and **the full text never leaves memory**: the
 * action carries it in the PendingIntent extra rather than through any store, and nothing here is
 * logged.
 */
object ClipNotifications {

    private const val NOTIFICATION_ID = 3101
    private const val REQUEST_ID = 3102
    private const val OPEN_REQUEST_ID = 3103
    private const val PREVIEW_CHARS = 120

    const val ACTION_APPLY = "com.chetan.connectsuite.CLIP_APPLY"
    const val EXTRA_TEXT = "com.chetan.connectsuite.CLIP_TEXT"

    /**
     * D7: an image offer's handle. **Only a key** — an image cannot ride in an Intent (the binder limit is
     * far under 8 MiB), so the image is held in memory by [ClipImageArrivals] and the tap names it.
     */
    const val EXTRA_IMAGE_KEY = "com.chetan.connectsuite.CLIP_IMAGE_KEY"

    /** What a tap on an image offer says when the image is no longer held. */
    const val IMAGE_GONE = "That image is no longer held here — copy it again on the Mac."

    /** "640 × 480 · 4.9 KB" — the line an image notification and an image row both carry. */
    fun imageLine(width: Int, height: Int, bytes: Long): String = "$width × $height · ${humanBytes(bytes)}"

    private fun humanBytes(bytes: Long): String = when {
        bytes >= 1024L * 1024 -> String.format(java.util.Locale.ROOT, "%.1f MB", bytes / (1024.0 * 1024))
        bytes >= 1024 -> String.format(java.util.Locale.ROOT, "%.1f KB", bytes / 1024.0)
        else -> "$bytes bytes"
    }

    /**
     * D7: the notification for an arriving image — the offer when [applied] is false, the report when true.
     * Gated by the same deliverability rule as text; [ClipFeature] decided it before writing anything.
     */
    fun postImage(context: Context, image: ClipImagePayloads.Arriving, applied: Boolean, offerKey: String?) {
        val app = context.applicationContext
        val manager = app.getSystemService<NotificationManager>() ?: return
        if (!canPost(app)) {
            LinkLog.w("clip", if (applied) "BUG: an image was applied on a phone that cannot report it — see ClipArrival." else "Notifications are not permitted, so the arriving image could not be offered")
            return
        }
        val builder = builder(app, applied)
            .setContentTitle(if (applied) "Image on your clipboard" else "Image copied on your Mac")
            .setContentText(imageLine(image.width, image.height, image.bytes))
            .setSmallIcon(android.R.drawable.ic_menu_gallery)
        image.thumb?.let { bytes ->
            runCatching { android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }.getOrNull()?.let(builder::setLargeIcon)
        }
        if (!applied && offerKey != null) {
            builder.addAction(
                Notification.Action.Builder(
                    null,
                    "Copy to this phone",
                    PendingIntent.getBroadcast(
                        app,
                        REQUEST_ID,
                        Intent(app, ClipApplyReceiver::class.java)
                            .setAction(ACTION_APPLY)
                            .putExtra(EXTRA_IMAGE_KEY, offerKey),
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    ),
                ).build(),
            )
        }
        runCatching { manager.notify(NOTIFICATION_ID, builder.build()) }
            .onFailure { LinkLog.w("clip", "Could not post the clipboard image notification", it) }
    }

    /** D7: the answer to a tap on an image offer that is no longer held. */
    fun postImageGone(context: Context) {
        val app = context.applicationContext
        val manager = app.getSystemService<NotificationManager>() ?: return
        if (!canPost(app)) return
        // A report: there is nothing left to do, so a body tap opens Clip and dismisses it.
        val n = builder(app, applied = true)
            .setContentTitle("Nothing was copied")
            .setContentText(IMAGE_GONE)
            .setSmallIcon(android.R.drawable.ic_menu_gallery)
            .build()
        runCatching { manager.notify(NOTIFICATION_ID, n) }
    }

    /**
     * @param applied whether the text is already on this phone's clipboard. Not defaulted: the two
     *   notifications make opposite claims about the device, and a caller that has not decided
     *   which one it means should not be able to post either.
     */
    fun post(context: Context, text: String, applied: Boolean) {
        val app = context.applicationContext
        val manager = app.getSystemService<NotificationManager>() ?: return
        if (!canPost(app)) {
            // **The reasoning that used to be here was wrong, and it is worth keeping the
            // correction visible.** It read: *with auto-apply on the clipboard was written and only
            // the telling failed, which is a materially smaller problem than an offer nobody can
            // reach.* That is backwards. An offer nobody can reach changes nothing on the device;
            // an unreportable apply destroys a clip the phone cannot read back, cannot keep and
            // cannot restore — the exact asymmetry `docs/protocol.md` builds this namespace on. It
            // happened seven times on the author's own phone before anyone looked.
            //
            // `ClipFeature` now decides deliverability **before** writing (see [ClipArrival]), so
            // reaching this line with `applied = true` means somebody added a caller that skipped
            // that decision. It is logged as the louder case for exactly that reason.
            LinkLog.w(
                "clip",
                if (applied) {
                    "BUG: a clipboard entry was applied on a phone that cannot report it. The " +
                        "apply must be gated on NotificationDelivery.canPost — see ClipArrival."
                } else {
                    "Notifications are not permitted, so the arriving clipboard entry could not be " +
                        "offered; it is in the history and can be applied from the app"
                },
            )
            return
        }

        val preview = text.take(PREVIEW_CHARS).replace('\n', ' ')
        val builder = builder(app, applied)
            .setContentTitle(if (applied) "On your clipboard" else "Copied on your Mac")
            .setContentText(preview)
            .setStyle(Notification.BigTextStyle().bigText(preview))
            .setSmallIcon(android.R.drawable.ic_menu_edit)

        if (!applied) {
            // The action exists only where there is something to do. An applied entry carrying a
            // "Copy to this phone" button would invite a tap that changes nothing.
            builder.addAction(
                Notification.Action.Builder(
                    null,
                    "Copy to this phone",
                    PendingIntent.getBroadcast(
                        app,
                        REQUEST_ID,
                        Intent(app, ClipApplyReceiver::class.java)
                            .setAction(ACTION_APPLY)
                            .putExtra(EXTRA_TEXT, text),
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    ),
                ).build(),
            )
        }

        runCatching { manager.notify(NOTIFICATION_ID, builder.build()) }
            .onFailure { LinkLog.w("clip", "Could not post the clipboard notification", it) }
    }

    /**
     * Defect 239: the one place a clipboard notification is built, so none can be posted without a body tap.
     * The body opens Sidekick at Clip; whether it also dismisses is [ClipNotificationTap.dismissesOnOpen] —
     * an offer stays, because its *Copy to this phone* may be the only one there is.
     */
    private fun builder(app: Context, applied: Boolean): Notification.Builder =
        Notification.Builder(app, NotificationChannels.CLIPBOARD)
            .setCategory(Notification.CATEGORY_STATUS)
            .setAutoCancel(ClipNotificationTap.dismissesOnOpen(applied))
            .also { b -> openClip(app)?.let { b.setContentIntent(it) } }

    private fun openClip(app: Context): PendingIntent? {
        val launch = app.packageManager.getLaunchIntentForPackage(app.packageName)
            ?.putExtra(NotificationChannels.EXTRA_OPEN_TAB, ClipNotificationTap.TAB_CLIP)
            ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            ?: return null.also { LinkLog.w("clip", "No launch intent for this package, so the clipboard notification's body opens nothing") }
        return PendingIntent.getActivity(app, OPEN_REQUEST_ID, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun dismiss(context: Context) {
        context.applicationContext.getSystemService<NotificationManager>()?.cancel(NOTIFICATION_ID)
    }

    // One home for this rule: [NotificationDelivery]. This file used to ask only about the runtime
    // grant and so called a notification deliverable to a shade that will drop it — the same rule
    // AppsNotifications already asked correctly, two expressions, and the weaker one was on the path
    // that writes somebody's clipboard.
    private fun canPost(context: Context): Boolean = NotificationDelivery.canPost(context)
}

/**
 * The tap that applies an offered entry.
 *
 * Registered `exported="false"`: the extra carries the user's clipboard text, and an exported
 * receiver taking arbitrary text from any app on the device would be a way to write somebody's
 * clipboard from outside. The only sender is our own immutable PendingIntent.
 */
class ClipApplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ClipNotifications.ACTION_APPLY) return
        intent.getStringExtra(ClipNotifications.EXTRA_IMAGE_KEY)?.let { key ->
            ClipFeature.applyOfferedImage(context.applicationContext, key)
            return
        }
        val text = intent.getStringExtra(ClipNotifications.EXTRA_TEXT) ?: return
        ClipFeature.apply(context.applicationContext, text)
        ClipNotifications.dismiss(context)
    }
}
