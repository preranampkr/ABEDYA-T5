package `in`.abhedya.setu

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The phone's saved data, encrypted with a key that Android's Keystore holds and never hands out.
 * Copying the file off the phone gives nothing readable. Someone who can unlock the phone can still
 * open the app. Each save replaces the file in one step, so a crash leaves the old or the new one.
 */
class Vault(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "setu.bin"))

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    /** Saved text, "" when nothing was saved, "!" when it is there but cannot be opened. */
    @Synchronized
    fun load(): String {
        if (!file.baseFile.exists()) return ""
        return try {
            val bytes = file.readFully()
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV))
            String(cipher.doFinal(bytes, IV, bytes.size - IV), Charsets.UTF_8)
        } catch (_: GeneralSecurityException) { "!" } catch (_: IOException) { "!" } catch (_: IllegalArgumentException) { "!" }
    }

    @Synchronized
    fun save(text: String): Boolean {
        return try {
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val data = cipher.doFinal(text.toByteArray(Charsets.UTF_8))
            val out = file.startWrite()
            try {
                out.write(cipher.iv)
                out.write(data)
                file.finishWrite(out)
                true
            } catch (_: IOException) { file.failWrite(out); false }
        } catch (_: GeneralSecurityException) { false } catch (_: IOException) { false }
    }

    private companion object {
        const val ALIAS = "setu"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV = 12
    }
}
