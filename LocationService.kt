package com.c3.patrol

import android.annotation.SuppressLint
import android.app.*
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.IBinder
import androidx.core.app.NotificationCompat

/** Keeps the app process alive and GPS running while the screen is off. */
class LocationService : Service(), LocationListener {
    companion object { var onFix: ((Double, Double) -> Unit)? = null }
    private lateinit var lm: LocationManager

    @SuppressLint("MissingPermission")
    override fun onStartCommand(i: Intent?, f: Int, id: Int): Int {
        val ch = "c3track"
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel(ch, "Tracking", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        startForeground(1, NotificationCompat.Builder(this, ch)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("C3 Patrol").setContentText("Position sharing is on")
            .setContentIntent(open).setOngoing(true).build())
        lm = getSystemService(Context.LOCATION_SERVICE) as LocationManager
        lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 3000L, 5f, this)
        return START_STICKY
    }
    override fun onLocationChanged(l: Location) { onFix?.invoke(l.latitude, l.longitude) }
    override fun onDestroy() { if (::lm.isInitialized) lm.removeUpdates(this); super.onDestroy() }
    override fun onBind(i: Intent?): IBinder? = null
}
