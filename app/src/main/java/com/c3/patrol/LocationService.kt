package com.c3.patrol

import android.annotation.SuppressLint
import android.app.*
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import okhttp3.*
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Foreground service: keeps GPS running with the screen off and holds its own WebSocket to the C3 server.
 * - sends this phone's positions (queued while offline, sent on reconnect)
 * - shows alerts as notifications while the app is in the background (no Google/Firebase needed)
 */
class LocationService : Service(), LocationListener {
    companion object {
        var onFix: ((Double, Double) -> Unit)? = null
        const val ACTION_SESSION = "com.c3.patrol.SESSION"
        private const val TRACK = "c3track"; private const val ALERTS = "c3alerts"; private const val MAX_QUEUE = 300
    }
    private var lm: LocationManager? = null
    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder().pingInterval(25, TimeUnit.SECONDS).connectTimeout(15, TimeUnit.SECONDS).build()
    private var ws: WebSocket? = null
    private var up = false
    private var retry = 0
    private var session: Session.S? = null
    private val queue = LinkedHashMap<String, String>() // uid -> event json, until the server acks it
    private var notifId = 100

    @SuppressLint("MissingPermission")
    override fun onStartCommand(i: Intent?, f: Int, id: Int): Int {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(TRACK, "Tracking", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel(ALERTS, "Alerts and orders", NotificationManager.IMPORTANCE_HIGH).apply {
            enableVibration(true); vibrationPattern = longArrayOf(0, 300, 100, 300)
        })
        try {
            startForeground(1, NotificationCompat.Builder(this, TRACK)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("C3 Patrol").setContentText("Position sharing is on")
                .setContentIntent(openApp()).setOngoing(true).build())
        } catch (e: Exception) { stopSelf(); return START_NOT_STICKY } // e.g. restarted by the system while the app is not on screen
        if (lm == null) {
            lm = getSystemService(Context.LOCATION_SERVICE) as LocationManager
            lm!!.requestLocationUpdates(LocationManager.GPS_PROVIDER, 3000L, 5f, this)
        }
        val s = Session.load(this)
        if (s != session) { // new login (or first start): reconnect with it
            if (s?.token != session?.token) { disconnect(); queue.clear() }
            session = s; retry = 0
        }
        connect()
        return START_STICKY
    }

    private fun openApp() = PendingIntent.getActivity(this, 0,
        Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)

    // ---------------- Positions ----------------
    override fun onLocationChanged(l: Location) {
        onFix?.invoke(l.latitude, l.longitude)
        val s = session ?: return
        if (!s.nativePos) return
        val ts = System.currentTimeMillis()
        val uid = "${s.name}-$ts-n"
        val e = JSONObject().put("t", "pos").put("uid", uid).put("ts", ts).put("pos", JSONArray().put(l.latitude).put(l.longitude))
        queue[uid] = e.toString()
        while (queue.size > MAX_QUEUE) queue.remove(queue.keys.first())
        if (up) ws?.send("{\"k\":\"ev\",\"e\":${queue[uid]}}")
    }

    // ---------------- WebSocket ----------------
    private fun connect() {
        val s = session ?: return
        if (ws != null) return
        val url = s.srv.replaceFirst(Regex("^http"), "ws") + "/ws"
        ws = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(w: WebSocket, r: Response) {
                val since = Session.lastId(this@LocationService).let { if (it > 0) it else -1 }
                w.send(JSONObject().put("k", "hello").put("token", s.token).put("since", since).put("pos", false).toString())
            }
            override fun onMessage(w: WebSocket, text: String) { main.post { if (w === ws) onMsg(w, text) } }
            override fun onClosed(w: WebSocket, code: Int, reason: String) { main.post { if (w === ws) dropped(code) } }
            override fun onFailure(w: WebSocket, t: Throwable, r: Response?) { main.post { if (w === ws) dropped(0) } }
        })
    }
    private fun disconnect() { ws?.close(1000, "bye"); ws = null; up = false }
    private fun dropped(code: Int) {
        ws = null; up = false
        if (code == 4001) { Session.clear(this); session = null; return } // logged out or PIN changed
        val delay = minOf(60_000L, 1000L shl minOf(retry++, 6))
        main.postDelayed({ if (ws == null) connect() }, delay)
    }

    private fun onMsg(w: WebSocket, text: String) {
        val m = try { JSONObject(text) } catch (_: Exception) { return }
        when (m.optString("k")) {
            "auth" -> if (m.optBoolean("ok")) { up = true; retry = 0; queue.values.forEach { w.send("{\"k\":\"ev\",\"e\":$it}") } }
            "ack" -> queue.remove(m.optString("uid"))
            "nack" -> if (!m.optBoolean("retry")) queue.remove(m.optString("uid"))
            "ev" -> {
                val a = m.getJSONArray("e"); var last = Session.lastId(this)
                for (i in 0 until a.length()) {
                    val e = a.getJSONObject(i); last = maxOf(last, e.optLong("seq"))
                    if (e.optString("from") != session?.name && !MainActivity.visible) alert(e)
                }
                Session.setLastId(this, last)
            }
        }
    }

    private val marks = mapOf("enemy" to "Enemy unit", "drone" to "Drone", "ied" to "IED", "minefield" to "Minefield",
        "aed" to "AED", "medevac" to "MEDEVAC 9-line", "cff" to "Call for fire")

    private fun alert(e: JSONObject) {
        val f = e.optString("from"); val at = e.optString("m")
        val (title, urgent) = when (e.optString("t")) {
            "sos" -> "${e.optString("kind")} requested by $f at $at" to true
            "sitrep" -> "Contact report from $f at $at" to true
            "status" -> if (e.optString("status") == "In contact") "$f is IN CONTACT" to true else return
            "order" -> "ORDER from $f: ${e.optString("text").ifEmpty { "attachment" }}" to true
            "msg" -> "Message from $f: ${e.optString("text").ifEmpty { e.optString("fname", "attachment") }}" to false
            "route" -> "New route from $f: ${e.optString("a")} → ${e.optString("b")}" to false
            "danger" -> "DANGER AREA ${e.optInt("r")} m at $at" to true
            "mark" -> "${marks[e.optString("kind")] ?: "Mark"} reported by $f at $at" to (e.optString("kind") != "aed")
            "team" -> if (e.optString("key") == session?.name) "Your team details were updated by $f" to false else return
            else -> return
        }
        val n = NotificationCompat.Builder(this, ALERTS)
            .setSmallIcon(if (urgent) android.R.drawable.stat_sys_warning else android.R.drawable.stat_notify_chat)
            .setContentTitle(if (urgent) "C3 ALERT" else "C3 Patrol").setContentText(title)
            .setStyle(NotificationCompat.BigTextStyle().bigText(title))
            .setPriority(if (urgent) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_HIGH)
            .setCategory(if (urgent) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(openApp()).setAutoCancel(true).build()
        getSystemService(NotificationManager::class.java).notify(notifId++.also { if (notifId > 500) notifId = 100 }, n)
    }

    override fun onDestroy() { lm?.removeUpdates(this); disconnect(); main.removeCallbacksAndMessages(null); super.onDestroy() }
    override fun onBind(i: Intent?): IBinder? = null
}
