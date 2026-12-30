package `in`.abhedya.setu

import android.content.Context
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

/**
 * Finds other SETU phones over Bluetooth and Wi-Fi and stays connected to them, with no internet.
 * It only carries messages. Who may join, and what they may read, is decided by SETU itself
 * (packages/setu/link.ts), so accepting every connection here shares nothing with a stranger.
 * All calls and callbacks run on the main thread.
 */
class Radio(context: Context, private val emit: (JSONObject) -> Unit) {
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

    fun start(name: String) {
        if (on) return
        on = true
        self = "$name|$tag"
        val strategy = Strategy.P2P_CLUSTER
        client.startAdvertising(self, SERVICE, lifecycle, AdvertisingOptions.Builder().setStrategy(strategy).build())
            .addOnFailureListener { failed(it) }
        client.startDiscovery(SERVICE, discovery, DiscoveryOptions.Builder().setStrategy(strategy).build())
            .addOnFailureListener { failed(it) }
        status(true, "Looking for phones nearby")
    }

    fun stop() {
        main.removeCallbacksAndMessages(null)
        on = false
        client.stopAdvertising()
        client.stopDiscovery()
        client.stopAllEndpoints()
        connected.toList().forEach { down(it) }
        found.clear(); names.clear(); digits.clear(); asking.clear()
        status(false, "")
    }

    fun send(peer: String, text: String) {
        if (peer in connected) client.sendPayload(peer, Payload.fromBytes(text.toByteArray(Charsets.UTF_8)))
    }

    private fun status(on: Boolean, detail: String) = emit(JSONObject().put("e", "radio").put("on", on).put("detail", detail))

    private fun failed(error: Exception) {
        val code = (error as? ApiException)?.statusCode
        if (code == ConnectionsStatusCodes.STATUS_ALREADY_ADVERTISING || code == ConnectionsStatusCodes.STATUS_ALREADY_DISCOVERING) return
        stop()
        status(false, "Turn on Bluetooth and Wi-Fi, then reconnect" + (code?.let { " (code $it)" } ?: ""))
    }

    private fun down(id: String) {
        if (connected.remove(id)) emit(JSONObject().put("e", "down").put("peer", id))
    }

    /** Both phones see each other, but only the one with the smaller tag calls, so calls never cross. */
    private fun call(id: String) {
        val name = found[id] ?: return
        if (!on || id in connected || id in asking || tag >= name.substringAfterLast('|')) return
        asking += id
        client.requestConnection(self, id, lifecycle).addOnFailureListener { asking -= id; again(id) }
    }

    private fun again(id: String) { main.postDelayed({ call(id) }, RETRY_MS) }

    private val discovery = object : EndpointDiscoveryCallback() {
        override fun onEndpointFound(id: String, info: DiscoveredEndpointInfo) {
            if (info.serviceId != SERVICE) return
            found[id] = info.endpointName
            call(id)
        }
        override fun onEndpointLost(id: String) { found -= id }
    }

    private val lifecycle = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(id: String, info: ConnectionInfo) {
            names[id] = info.endpointName.substringBeforeLast('|')
            digits[id] = info.authenticationDigits
            client.acceptConnection(id, payloads).addOnFailureListener { asking -= id; again(id) }
        }
        override fun onConnectionResult(id: String, result: ConnectionResolution) {
            asking -= id
            if (!result.status.isSuccess) { again(id); return }
            if (!on) { client.disconnectFromEndpoint(id); return }
            connected += id
            emit(JSONObject().put("e", "up").put("peer", id).put("name", names[id] ?: "Phone").put("digits", digits[id] ?: ""))
        }
        override fun onDisconnected(id: String) { down(id); again(id) }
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
    }
}
