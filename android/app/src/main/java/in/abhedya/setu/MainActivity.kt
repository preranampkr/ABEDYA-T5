package `in`.abhedya.setu

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

/** Hosts the screens (packed inside the app) and joins them to the radio and the encrypted storage. */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var radio: Radio
    private lateinit var vault: Vault
    private var wantedName: String? = null
    private var needsLocation = false

    private val askPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val name = wantedName ?: return@registerForActivityResult
        if (missingPermissions().isEmpty()) radio.start(name)
        else radio.report("Android did not allow: " + missingPermissions().joinToString { it.substringAfterLast('.') } +
            ". Open Settings, Apps, SETU, Permissions and allow it")
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        vault = Vault(this)
        radio = Radio(this, ::emit) {
            // Some phones refuse to look for others without location, whatever the documentation says.
            if (needsLocation) false
            else { needsLocation = true; missingPermissions().isNotEmpty().also { if (it) askPermissions.launch(missingPermissions().toTypedArray()) } }
        }

        val assets = WebViewAssetLoader.Builder().addPathHandler("/", ::screenFile).build()
        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = false
        web.addJavascriptInterface(Native(), "SetuNative")
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assets.shouldInterceptRequest(request.url)

            // Only the packed screens may run beside the native bridge.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                request.url.host != WebViewAssetLoader.DEFAULT_DOMAIN
        }
        setContentView(web)
        web.loadUrl("https://${WebViewAssetLoader.DEFAULT_DOMAIN}/index.html")

        // Back sends the app to the background, so a stray swipe does not drop the links.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { moveTaskToBack(true) }
        })
    }

    override fun onDestroy() {
        radio.stop()
        web.destroy()
        super.onDestroy()
    }

    private fun screenFile(path: String): WebResourceResponse? {
        val type = when (path.substringAfterLast('.')) {
            "html" -> "text/html"
            "js" -> "text/javascript"
            "css" -> "text/css"
            "svg" -> "image/svg+xml"
            else -> return null
        }
        return try { WebResourceResponse(type, "utf-8", assets.open("www/$path")) } catch (_: java.io.IOException) { null }
    }

    private fun emit(event: JSONObject) {
        // JSON is valid JavaScript once these two separators are escaped.
        val js = event.toString().replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        runOnUiThread { if (!isDestroyed) web.evaluateJavascript("window.setuEvent && window.setuEvent($js)", null) }
    }

    private fun missingPermissions(): List<String> {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 31) {
            needed += listOf(Manifest.permission.BLUETOOTH_ADVERTISE, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN)
        }
        if (Build.VERSION.SDK_INT >= 33) needed += Manifest.permission.NEARBY_WIFI_DEVICES
        if (Build.VERSION.SDK_INT < 33 || needsLocation) needed += listOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
        return needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
    }

    /** Called from the screens. These run on a background thread. */
    private inner class Native {
        @JavascriptInterface fun load(): String = vault.load()
        @JavascriptInterface fun save(text: String): Boolean = vault.save(text)
        @JavascriptInterface fun send(peer: String, text: String) = runOnUiThread { radio.send(peer, text) }
        @JavascriptInterface fun radio(on: Boolean, name: String) = runOnUiThread {
            if (!on) { wantedName = null; radio.stop(); return@runOnUiThread }
            wantedName = name
            val missing = missingPermissions()
            if (missing.isEmpty()) radio.start(name) else askPermissions.launch(missing.toTypedArray())
        }
    }
}
