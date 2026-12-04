package expo.modules.drivertracking

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/** Bearer token encrypted by an app-owned Android Keystore key; never in WorkManager Data/logs. */
class CaptureCredentials(private val context: Context) {
  private val prefs = context.getSharedPreferences("matter-capture-credentials-v1", Context.MODE_PRIVATE)
  data class Session(val account: String, val token: String, val api: String, val generation: String)
  private fun key(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val existing = store.getKey(KEY, null) as? SecretKey
    if (existing != null) return existing
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
      init(KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
    }.generateKey()
  }
  fun save(account: String, token: String, api: String): Session = synchronized(lock) {
    CaptureWire.requireDestination(context.packageName, api)
    require(account.isNotBlank() && token.length in 1..16384 && !token.any { it == '\r' || it == '\n' }) { "Invalid capture credentials" }
    val session = Session(account, token, api, UUID.randomUUID().toString())
    val json = JSONObject().put("account", account).put("token", token).put("api", api).put("generation", session.generation)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()); updateAAD(context.packageName.toByteArray()) }
    val encoded = Base64.encodeToString(cipher.doFinal(json.toString().toByteArray()), Base64.NO_WRAP)
    check(prefs.edit().putString("ciphertext", encoded).putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP)).putString("generation", session.generation).commit()) { "Upload credentials could not be saved" }
    session
  }
  fun read(): Session? = synchronized(lock) {
    val encoded = prefs.getString("ciphertext", null) ?: return null
    val iv = prefs.getString("iv", null) ?: throw IllegalStateException("Upload credentials unavailable; sign in again")
    val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
      init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)))
      updateAAD(context.packageName.toByteArray())
    }
    val json = JSONObject(String(cipher.doFinal(Base64.decode(encoded, Base64.NO_WRAP)), Charsets.UTF_8))
    CaptureWire.requireDestination(context.packageName, json.getString("api"))
    Session(json.getString("account"), json.getString("token"), json.getString("api"), json.getString("generation"))
  }
  fun current(session: Session): Boolean = synchronized(lock) { prefs.getString("generation", null) == session.generation }
  fun clear() = synchronized(lock) { check(prefs.edit().clear().commit()) { "Upload credentials could not be cleared" } }
  companion object { private const val KEY = "matter-capture-token-v1"; private val lock = Any() }
}
