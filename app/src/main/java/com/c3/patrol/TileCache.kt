package com.c3.patrol

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceResponse
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.io.File
import java.security.MessageDigest

/**
 * Offline maps: every map tile the WebView loads is kept on disk and served from there when there is no network.
 * Tiles from the C3 server's map packs (/tiles/...) are cached the same way, so "Save map area" works offline later.
 * Only tiles the user actually views or saves are fetched (no bulk download from public tile servers).
 */
class TileCache(ctx: Context, private val http: OkHttpClient) {
    private val dir = File(ctx.cacheDir, "tiles")
    @Volatile var serverHost: String? = null

    companion object {
        private val HOSTS = setOf("tile.openstreetmap.org", "server.arcgisonline.com", "tile.opentopomap.org")
        private const val FRESH_MS = 30L * 24 * 3600 * 1000
        private const val MAX_BYTES = 500L * 1024 * 1024
        private const val UA = "C3Patrol/0.3 (Android; on-device tile cache)"
    }

    fun handles(u: Uri) = u.host in HOSTS || (u.host != null && u.host == serverHost && u.path?.startsWith("/tiles/") == true)

    fun get(u: Uri): WebResourceResponse {
        val key = MessageDigest.getInstance("SHA-1").digest((u.host + u.path).toByteArray()).joinToString("") { "%02x".format(it) }
        val f = File(dir, key.take(2) + "/" + key)
        if (f.exists() && System.currentTimeMillis() - f.lastModified() < FRESH_MS) return ok(f.readBytes())
        try {
            http.newCall(Request.Builder().url(u.toString()).header("User-Agent", UA).build()).execute().use { r ->
                if (r.isSuccessful) {
                    val bytes = r.body!!.bytes()
                    f.parentFile?.mkdirs()
                    val tmp = File(f.path + ".tmp"); tmp.writeBytes(bytes); tmp.renameTo(f)
                    return ok(bytes)
                }
                if (!f.exists()) return fail(r.code, r.message.ifEmpty { "Error" })
            }
        } catch (_: Exception) { }
        return if (f.exists()) ok(f.readBytes()) else fail(504, "Offline")
    }

    /** Drops the oldest tiles once the cache passes its size limit. */
    fun trim() {
        val files = dir.walkTopDown().filter { it.isFile }.toMutableList()
        var total = files.sumOf { it.length() }
        if (total <= MAX_BYTES) return
        files.sortBy { it.lastModified() }
        for (f in files) { if (total <= MAX_BYTES * 8 / 10) break; total -= f.length(); f.delete() }
    }

    private fun ok(b: ByteArray): WebResourceResponse {
        val mime = when {
            b.size > 3 && b[0] == 0xFF.toByte() && b[1] == 0xD8.toByte() -> "image/jpeg"
            b.size > 12 && String(b, 8, 4) == "WEBP" -> "image/webp"
            else -> "image/png"
        }
        return WebResourceResponse(mime, null, 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(b))
    }
    private fun fail(code: Int, why: String) =
        WebResourceResponse("text/plain", null, code, why, emptyMap(), ByteArrayInputStream(ByteArray(0)))
}
