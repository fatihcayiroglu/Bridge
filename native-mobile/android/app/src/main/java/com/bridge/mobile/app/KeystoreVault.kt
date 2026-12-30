package com.bridge.mobile.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.bridge.core.Vault
import com.bridge.core.VaultException
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The [Vault] of the shared core on Android (ADR-0018): each secret is sealed with AES-GCM under a key that lives in
 * the Android Keystore and never leaves it; only the sealed bytes are written to the app's own preferences, under a
 * name that says nothing. A secret that cannot be sealed or opened is not kept: the person signs in again; there is no
 * weaker place it falls back to.
 */
class KeystoreVault(context: Context) : Vault {
    private val prefs = context.getSharedPreferences("bridge.vault", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
            init(spec)
            generateKey()
        }
    }

    /** The name in the preferences: a hash, so a look at the file does not say which server it is for. */
    private fun slot(name: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(name.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(digest, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
    }

    override fun read(name: String): String? {
        val sealed = prefs.getString(slot(name), null) ?: return null
        return try {
            val bytes = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
            cipher.updateAAD(slot(name).toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
        } catch (e: Exception) {
            // Changed, or sealed with a key that is gone (a restored phone): not trusted, and not kept.
            prefs.edit().remove(slot(name)).apply()
            null
        }
    }

    override fun write(name: String, secret: String) {
        try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, key())
            cipher.updateAAD(slot(name).toByteArray(Charsets.UTF_8))
            val sealed = cipher.iv + cipher.doFinal(secret.toByteArray(Charsets.UTF_8))
            check(cipher.iv.size == IV_BYTES)
            if (!prefs.edit().putString(slot(name), Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()) {
                throw VaultException.Closed()
            }
        } catch (e: VaultException) {
            throw e
        } catch (e: Exception) {
            throw VaultException.Closed()
        }
    }

    override fun erase(name: String) {
        if (!prefs.edit().remove(slot(name)).commit()) throw VaultException.Closed()
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "bridge.vault.v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
