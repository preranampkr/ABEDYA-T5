package `in`.abhedya.setu

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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

    private val askGps = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) locate()
        else place(null, "Android did not allow location. Open Settings, Apps, SETU, Permissions and allow it")
    }
    private var gpsListener: LocationListener? = null
    private val gpsTimer = Handler(Looper.getMainLooper())

    // Without it carrier mode still runs; only its notification is hidden.
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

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
        web.settings.domStorageEnabled = true // only the chosen language is kept there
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

    /**
     * One position from the phone's own GPS chip, which needs no internet or mobile signal. Answers
     * with a "place" event: latitude, longitude and accuracy in metres, or a reason it failed.
     */
    @SuppressLint("MissingPermission")
    private fun locate() {
        if (gpsListener != null) return
        val fine = Manifest.permission.ACCESS_FINE_LOCATION
        if (checkSelfPermission(fine) != PackageManager.PERMISSION_GRANTED) {
            askGps.launch(arrayOf(fine, Manifest.permission.ACCESS_COARSE_LOCATION))
            return
        }
        val manager = getSystemService(LocationManager::class.java)
        if (!manager.isProviderEnabled(LocationManager.GPS_PROVIDER)) { place(null, "Turn on Location in quick settings. GPS works with no internet"); return }
        val recent = manager.getLastKnownLocation(LocationManager.GPS_PROVIDER)
        if (recent != null && System.currentTimeMillis() - recent.time < 60_000) { place(recent, ""); return }
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) { stopGps(); place(location, "") }
            override fun onProviderEnabled(provider: String) = Unit
            override fun onProviderDisabled(provider: String) { stopGps(); place(null, "Location was turned off") }
            @Deprecated("Needed before Android 10") override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
        }
        gpsListener = listener
        manager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, listener, Looper.getMainLooper())
        gpsTimer.postDelayed({ if (gpsListener != null) { stopGps(); place(null, "No GPS fix after 90 seconds. Stand in the open, away from walls, and try again") } }, 90_000)
    }
    private fun stopGps() {
        gpsTimer.removeCallbacksAndMessages(null)
        gpsListener?.let { getSystemService(LocationManager::class.java).removeUpdates(it) }
        gpsListener = null
    }
    private fun place(location: Location?, problem: String) {
        val event = JSONObject().put("e", "place")
        if (location == null) event.put("problem", problem)
        else event.put("lat", location.latitude).put("lng", location.longitude).put("acc", location.accuracy.toDouble())
        emit(event)
    }

    override fun onDestroy() {
        stopGps()
        CarrierService.stop(this)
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
        @JavascriptInterface fun locate() = runOnUiThread { this@MainActivity.locate() }
        /** Battery level in percent, for the field-test log. */
        @JavascriptInterface fun battery(): Int = getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        /** Carrier mode: the radio keeps running with the screen off. Off again: the screen stays on, as before. */
        @JavascriptInterface fun carry(on: Boolean) = runOnUiThread {
            if (on) {
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
                CarrierService.start(this@MainActivity)
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                CarrierService.stop(this@MainActivity)
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
        @JavascriptInterface fun radio(on: Boolean, name: String) = runOnUiThread {
            if (!on) { wantedName = null; radio.stop(); return@runOnUiThread }
            wantedName = name
            val missing = missingPermissions()
            if (missing.isEmpty()) radio.start(name) else askPermissions.launch(missing.toTypedArray())
        }
    }
}
