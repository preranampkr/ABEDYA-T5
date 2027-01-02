package `in`.abhedya.setu

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat

/**
 * Carrier mode: keeps the app, and with it the radio, running while the phone is in a pocket with
 * the screen off, so a volunteer walking between two camps carries news both ways. It does no work
 * itself; the radio and the screens stay in [MainActivity]. The notification says it is on.
 */
class CarrierService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "Carrying news", NotificationManager.IMPORTANCE_LOW))
        }
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(this)
        val notification = builder
            .setSmallIcon(R.drawable.ic_setu)
            .setContentTitle("SETU is carrying news")
            .setContentText("Phones you pass get your team's needs and boats. Open SETU to stop.")
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0
        // Android refuses this without the Bluetooth permissions: then nothing runs once the screen is off.
        try { ServiceCompat.startForeground(this, 1, notification, type) } catch (_: Exception) { stopSelf() }
        return START_NOT_STICKY
    }

    companion object {
        private const val CHANNEL = "carrier"
        fun start(context: Context) {
            val intent = Intent(context, CarrierService::class.java)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }
        fun stop(context: Context) { context.stopService(Intent(context, CarrierService::class.java)) }
    }
}
