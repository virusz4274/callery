package com.getcallery.mobile.auth

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import com.getcallery.mobile.api.Me
import com.getcallery.mobile.api.RegisteredClient
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

@Serializable
internal class Credentials(
    val me: Me,
    val token: String,
    val refreshToken: String? = null,
    val expiresAt: Long? = null,
)

@Serializable
internal class SavedLogin(
    val origin: String,
    val client: RegisteredClient? = null,
    val pending: PendingAuthorization? = null,
    val credentials: Credentials? = null,
    val reconnectOrigin: String? = null,
    val reviewClient: RegisteredClient? = null,
)

/** Serialized by SessionManager. No key material or plaintext credentials in backups. */
internal class CredentialVault(context: Context, private val alias: String = "com.getcallery.mobile.session.v1") {
    private val file = AtomicFile(File(context.noBackupFilesDir, alias))
    private val keyStore by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }
    private val json = Json { ignoreUnknownKeys = true }

    fun load(): SavedLogin? {
        val encrypted = try {
            file.readFully()
        } catch (_: FileNotFoundException) {
            return null
        }
        val key = keyStore.getKey(alias, null) as? SecretKey ?: return null
        if (encrypted.size <= IV_LENGTH + 16) return null
        return try {
            val cipher = Cipher.getInstance(ALGORITHM)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, encrypted, 0, IV_LENGTH))
            val clear = cipher.doFinal(encrypted, IV_LENGTH, encrypted.size - IV_LENGTH)
            json.decodeFromString<SavedLogin>(clear.decodeToString())
        } catch (_: KeyPermanentlyInvalidatedException) {
            keyStore.deleteEntry(alias)
            null
        } catch (_: AEADBadTagException) {
            null
        } catch (_: SerializationException) {
            null
        }
    }

    fun save(login: SavedLogin) {
        val key = keyStore.getKey(alias, null) as? SecretKey ?: createKey()
        val cipher = Cipher.getInstance(ALGORITHM)
        // The Keystore provider generates a fresh random IV for every write.
        cipher.init(Cipher.ENCRYPT_MODE, key)
        check(cipher.iv.size == IV_LENGTH)
        val encrypted = cipher.doFinal(json.encodeToString(login).toByteArray())
        val out = file.startWrite()
        try {
            out.write(cipher.iv)
            out.write(encrypted)
            file.finishWrite(out)
        } catch (failure: Exception) {
            file.failWrite(out)
            throw failure
        }
    }

    fun clear() {
        file.delete()
        keyStore.deleteEntry(alias)
    }

    private fun createKey(): SecretKey {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(spec)
            generateKey()
        }
    }

    private companion object {
        const val ALGORITHM = "AES/GCM/NoPadding"
        const val IV_LENGTH = 12
    }
}
