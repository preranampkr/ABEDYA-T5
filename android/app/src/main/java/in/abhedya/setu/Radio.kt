package `in`.abhedya.setu

import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.nearby.Nearby
import com.google.android.gms.nearby.connection.AdvertisingOptions
import com.google.android.gms.nearby.connection.ConnectionInfo
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback
import com.google.android.gms.nearby.connection.ConnectionResolution
import com.google.android.gms.nearby.connection.ConnectionsStatusCodes
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo
import com.google.android.gms.nearby.connection.DiscoveryOptions
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback
import com.google.android.gms.nearby.connection.Payload
import com.google.android.gms.nearby.connection.PayloadCallback
import com.google.android.gms.nearby.connection.PayloadTransferUpdate
import com.google.android.gms.nearby.connection.Strategy
import org.json.JSONObject
import java.util.UUID
import kotlin.random.Random

/**
 * Finds other SETU phones over Bluetooth and Wi-Fi and stays connected to them, with no internet.
 * It only carries messages. Who may join, and what they may read, is decided by SETU itself
 * (packages/setu/link.ts), so accepting every connection here shares nothing with a stranger.
 * All calls and callbacks run on the main thread.
 *
 * [askForLocation] is called when Play services wants location; it returns true if the person is being asked.
 */
class Radio(private val context: Context, private val emit: (JSONObject) -> Unit, private val askForLocation: () -> Boolean) {
    private val client = Nearby.getConnectionsClient(context)
    private val main = Handler(Looper.getMainLooper())
    private val tag = UUID.randomUUID().toString().take(8)
    private val found = mutableMapOf<String, String>()   // endpoint -> advertised name
    private val names = mutableMapOf<String, String>()
    private val digits = mutableMapOf<String, String>()
    private val connected = mutableSetOf<String>()
    private val asking = mutableSetOf<String>()
    private var self = ""
    private var on = false
    private var visible = "starting"    // can others find this phone
    private var looking = "starting"    // can this phone find others
    private var lastCall = "none"

    fun start(name: String) {
        if (on) return
        on = true
        self = "$name|$tag"
        advertise()
        discover()
        status()
    }

    private fun advertise() {
        if (!on) return
        client.startAdvertising(self, SERVICE, lifecycle, AdvertisingOptions.Builder().setStrategy(Strategy.P2P_CLUSTER).build())
            .addOnSuccessListener { visible = OK; status() }
            .addOnFailureListener { visible = reason(it); recover(it) { advertise() } }
    }

    private fun discover() {
        if (!on) return
        client.startDiscovery(SERVICE, discovery, DiscoveryOptions.Builder().setStrategy(Strategy.P2P_CLUSTER).build())
            .addOnSuccessListener { looking = OK; status() }
            .addOnFailureListener { looking = reason(it); recover(it) { discover() } }
    }

    private fun recover(error: Exception, retry: () -> Unit) {
        if (!on) return
        when ((error as? ApiException)?.statusCode) {
            ConnectionsStatusCodes.STATUS_ALREADY_ADVERTISING -> visible = OK
            ConnectionsStatusCodes.STATUS_ALREADY_DISCOVERING -> looking = OK
            else -> {
                if ("LOCATION" in reason(error) && askForLocation()) { stop(); return }
                main.postDelayed(retry, RETRY_MS)
            }
        }
        status()
    }

    private fun reason(error: Exception): String {
        val code = (error as? ApiException)?.statusCode ?: return error.javaClass.simpleName
        return "$code ${ConnectionsStatusCodes.getStatusCodeString(code)}"
    }

    fun stop() {
        main.removeCallbacksAndMessages(null)
        on = false
        client.stopAdvertising()
        client.stopDiscovery()
        client.stopAllEndpoints()
        connected.toList().forEach { down(it) }
        found.clear(); names.clear(); digits.clear(); asking.clear()
        visible = "off"; looking = "off"
        status()
    }

    /**
     * A message that fails to go would leave a gap inside a longer message, so the link is dropped
     * instead: both phones reconnect and start again from a fresh hello, losing nothing.
     */
    fun send(peer: String, text: String) {
        if (peer !in connected) return
        client.sendPayload(peer, Payload.fromBytes(text.toByteArray(Charsets.UTF_8)))
            .addOnFailureListener {
                lastCall = "send failed: ${reason(it)}"
                client.disconnectFromEndpoint(peer)
                down(peer)
                again(peer)
                status()
            }
    }

    /** Says why the radio is off, for a cause outside this class. */
    fun report(problem: String) = send(false, problem)

    private fun status() = send(on, when {
        !on -> ""
        !bluetoothOn() -> "Turn on Bluetooth"
        visible != OK && looking != OK && visible != "starting" -> "Phone radio did not start. Trying again"
        found.isNotEmpty() && connected.isEmpty() -> "Found ${found.values.joinToString { it.substringBeforeLast('|') }}, connecting"
        else -> "Looking for phones nearby"
    })

    private fun send(on: Boolean, detail: String) {
        emit(JSONObject().put("e", "radio").put("on", on).put("detail", detail).put("diagnosis", diagnosis()))
    }

    private fun bluetoothOn() = context.getSystemService(BluetoothManager::class.java)?.adapter?.isEnabled == true

    /** What to screenshot when two phones will not connect. Holds no names and no records. */
    private fun diagnosis(): String {
        val wifi = context.applicationContext.getSystemService(WifiManager::class.java)?.isWifiEnabled
        val location = context.getSystemService(LocationManager::class.java)
        val play = try { context.packageManager.getPackageInfo("com.google.android.gms", 0).versionName } catch (_: PackageManager.NameNotFoundException) { "missing" }
        val app = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
        val refused = app.requestedPermissions.orEmpty().filter { context.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        return listOf(
            "SETU ${app.versionName}, ${Build.MODEL}, Android ${Build.VERSION.RELEASE}, Play services $play",
            "Bluetooth ${bluetoothOn()}, Wi-Fi $wifi, Location ${if (Build.VERSION.SDK_INT >= 28) location?.isLocationEnabled else "unknown"}",
            "Others can find this phone: $visible",
            "This phone is looking: $looking",
            "Found ${found.size}, connected ${connected.size}, last call: $lastCall",
            "Not granted: ${refused.joinToString { it.substringAfterLast('.') }.ifEmpty { "nothing" }}",
        ).joinToString("\n")
    }

    private fun down(id: String) {
        if (connected.remove(id)) emit(JSONObject().put("e", "down").put("peer", id))
    }

    /**
     * When both phones see each other, the one with the smaller tag calls first so calls rarely cross.
     * The other calls a little later anyway: it may be the only one that noticed.
     */
    private fun call(id: String) {
        if (!on || id !in found || id in connected || id in asking) return
        asking += id
        client.requestConnection(self, id, lifecycle)
            .addOnSuccessListener { lastCall = "asked"; status() }
            .addOnFailureListener { lastCall = reason(it); asking -= id; again(id); status() }
        status()
    }

    private fun again(id: String) { main.postDelayed({ call(id) }, RETRY_MS + Random.nextLong(RETRY_MS)) }

    private val discovery = object : EndpointDiscoveryCallback() {
        override fun onEndpointFound(id: String, info: DiscoveredEndpointInfo) {
            if (info.serviceId != SERVICE) return
            found[id] = info.endpointName
            if (tag < info.endpointName.substringAfterLast('|')) call(id) else again(id)
            status()
        }
        override fun onEndpointLost(id: String) { found -= id; status() }
    }

    private val lifecycle = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(id: String, info: ConnectionInfo) {
            asking += id // the other phone called: do not call it back meanwhile
            names[id] = info.endpointName.substringBeforeLast('|')
            digits[id] = info.authenticationDigits
            client.acceptConnection(id, payloads).addOnFailureListener { lastCall = reason(it); asking -= id; again(id); status() }
        }
        override fun onConnectionResult(id: String, result: ConnectionResolution) {
            asking -= id
            if (!result.status.isSuccess) {
                lastCall = "${result.status.statusCode} ${ConnectionsStatusCodes.getStatusCodeString(result.status.statusCode)}"
                again(id); status(); return
            }
            if (!on) { client.disconnectFromEndpoint(id); return }
            lastCall = "connected"
            connected += id
            emit(JSONObject().put("e", "up").put("peer", id).put("name", names[id] ?: "Phone").put("digits", digits[id] ?: ""))
            status()
        }
        override fun onDisconnected(id: String) { asking -= id; down(id); again(id); status() }
    }

    private val payloads = object : PayloadCallback() {
        override fun onPayloadReceived(id: String, payload: Payload) {
            val bytes = payload.asBytes() ?: return
            if (id in connected) emit(JSONObject().put("e", "msg").put("peer", id).put("text", String(bytes, Charsets.UTF_8)))
        }
        override fun onPayloadTransferUpdate(id: String, update: PayloadTransferUpdate) = Unit
    }

    private companion object {
        const val SERVICE = "in.abhedya.setu"
        const val RETRY_MS = 3000L
        const val OK = "yes"
    }
}
