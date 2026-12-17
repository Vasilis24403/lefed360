package com.c3.patrol

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.util.Base64
import android.webkit.*
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {
    companion object { @Volatile var visible = false; private const val ORIGIN_HOST = "appassets.androidplatform.net" }
    private lateinit var web: WebView
    private lateinit var tiles: TileCache
    private var chooser: ValueCallback<Array<Uri>>? = null
    private var pendingWebPerm: PermissionRequest? = null

    private val perms = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        pendingWebPerm?.grant(pendingWebPerm?.resources); pendingWebPerm = null
        startTracking()
    }
    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        chooser?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data)); chooser = null
    }
    // Camera button (<input capture>): the photo goes to Pictures/C3Patrol and is handed to the page.
    private var cameraUri: Uri? = null
    private val takePhoto = registerForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val u = cameraUri; cameraUri = null
        if (!ok && u != null) runCatching { contentResolver.delete(u, null, null) }
        chooser?.onReceiveValue(if (ok && u != null) arrayOf(u) else null); chooser = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        tiles = TileCache(this, OkHttpClient.Builder().connectTimeout(8, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build())
        tiles.serverHost = Session.load(this)?.host
        Thread { tiles.trim() }.start()
        web = WebView(this); setContentView(web)
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web.settings.apply {
            javaScriptEnabled = true; domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false; setGeolocationEnabled(true)
            allowFileAccess = false; allowContentAccess = false
        }
        web.addJavascriptInterface(Bridge(), "AndroidBridge")
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? =
                if (r.method == "GET" && tiles.handles(r.url)) tiles.get(r.url) else loader.shouldInterceptRequest(r.url)
            // The page (and its JS bridge) may only ever be the bundled app.
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest) = r.url.host != ORIGIN_HOST
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(o: String, cb: GeolocationPermissions.Callback) = cb.invoke(o, true, false)
            override fun onPermissionRequest(r: PermissionRequest) {
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) r.grant(r.resources)
                else { pendingWebPerm = r; perms.launch(arrayOf(Manifest.permission.RECORD_AUDIO)) }
            }
            override fun onShowFileChooser(w: WebView, cb: ValueCallback<Array<Uri>>, p: FileChooserParams): Boolean {
                chooser?.onReceiveValue(null); chooser = cb
                try {
                    if (p.isCaptureEnabled && p.acceptTypes.any { it.startsWith("image") }) {
                        val v = ContentValues().apply {
                            put(MediaStore.Images.Media.DISPLAY_NAME, "C3_${System.currentTimeMillis()}.jpg")
                            put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
                            put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/C3Patrol")
                        }
                        cameraUri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v)
                        takePhoto.launch(cameraUri!!)
                    } else pickFile.launch(p.createIntent())
                } catch (e: Exception) {
                    // Never leave the page waiting: a pending chooser blocks every later file pick.
                    chooser?.onReceiveValue(null); chooser = null
                    Toast.makeText(this@MainActivity, "Cannot open: ${e.message}", Toast.LENGTH_LONG).show()
                }
                return true
            }
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript("window.androidBack?androidBack():false") { r -> if (r != "true") moveTaskToBack(true) }
            }
        })
        perms.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS))
        web.loadUrl("https://$ORIGIN_HOST/assets/index.html")
    }

    override fun onStart() { super.onStart(); visible = true }
    override fun onStop() { visible = false; super.onStop() }

    private var startPending = false
    private fun startTracking(action: String? = null) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return
        LocationService.onFix = { la, lo -> runOnUiThread { web.evaluateJavascript("window.nativePos&&nativePos($la,$lo)", null) } }
        // Android 12+ only lets a location service start while the app is on screen; otherwise retry on next resume.
        try { ContextCompat.startForegroundService(this, Intent(this, LocationService::class.java).setAction(action)) }
        catch (e: Exception) { startPending = true }
    }
    override fun onResume() { super.onResume(); if (startPending) { startPending = false; startTracking(LocationService.ACTION_SESSION) } }

    inner class Bridge {
        /** Saves a data: URL (attachments, CSV mission log) into the Downloads folder. */
        @JavascriptInterface fun saveFile(name: String, dataUrl: String) {
            val mime = dataUrl.substringAfter("data:").substringBefore(";")
            val bytes = Base64.decode(dataUrl.substringAfter(","), Base64.DEFAULT)
            val v = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name.replace(Regex("[\\\\/:*?\"<>|]"), "_")); put(MediaStore.Downloads.MIME_TYPE, mime)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v) ?: return
            contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
            runOnUiThread { Toast.makeText(this@MainActivity, "Saved to Downloads: $name", Toast.LENGTH_LONG).show() }
        }
        /** Called after login: the background service connects with the same session. */
        @JavascriptInterface fun setSession(srv: String, token: String, name: String, nativePos: Boolean) {
            val s = Session.S(srv, token, name, nativePos)
            Session.save(this@MainActivity, s); tiles.serverHost = s.host
            runOnUiThread { startTracking(LocationService.ACTION_SESSION) }
        }
        @JavascriptInterface fun clearSession() {
            Session.clear(this@MainActivity); tiles.serverHost = null
            runOnUiThread { stopService(Intent(this@MainActivity, LocationService::class.java)) }
        }
    }
}
