package com.c3.patrol

import android.content.Context
import android.net.Uri

/** Server session handed over from the web UI, so the background service can connect on its own. */
object Session {
    data class S(val srv: String, val token: String, val name: String, val nativePos: Boolean) {
        val host: String? get() = Uri.parse(srv).host
    }
    private fun p(c: Context) = c.getSharedPreferences("c3session", Context.MODE_PRIVATE)

    fun load(c: Context): S? {
        val p = p(c); val t = p.getString("token", null) ?: return null
        return S(p.getString("srv", "")!!, t, p.getString("name", "")!!, p.getBoolean("pos", true))
    }
    fun save(c: Context, s: S) {
        val keep = load(c)?.token == s.token // same login: keep the last-seen event id
        val e = p(c).edit(); if (!keep) e.clear()
        e.putString("srv", s.srv).putString("token", s.token).putString("name", s.name).putBoolean("pos", s.nativePos).apply()
    }
    fun clear(c: Context) = p(c).edit().clear().apply()
    fun lastId(c: Context) = p(c).getLong("lastId", 0)
    fun setLastId(c: Context, v: Long) = p(c).edit().putLong("lastId", v).apply()
}
