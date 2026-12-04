package expo.modules.drivertracking

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

/** HTTPS only; no redirect following, custom trust manager, URL override, or body logging. */
object CaptureHttp {
  @Volatile private var active: HttpsURLConnection? = null
  class Failure(val status: Int) : Exception("Capture request failed")
  fun cancel() { active?.disconnect(); active = null }
  fun md5(file: File): String {
    val digest = MessageDigest.getInstance("MD5")
    file.inputStream().use { input -> val buffer = ByteArray(8192); while (true) { val count = input.read(buffer); if (count < 0) break; digest.update(buffer, 0, count) } }
    return digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
  }
  fun json(vault: CaptureCredentials, session: CaptureCredentials.Session, path: String, body: JSONObject): JSONObject {
    val bytes = body.toString().toByteArray(Charsets.UTF_8)
    require(bytes.size <= CaptureWire.MAX_BATCH_BYTES)
    return request(vault, session, path, "POST", "application/json", bytes.size.toLong(), emptyMap()) { it.write(bytes) }
  }
  fun photo(vault: CaptureCredentials, session: CaptureCredentials.Session, photoId: String, eventId: String, file: File, md5: String): JSONObject {
    require(Regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$").matches(photoId) && file.length() in 1L..750_000L)
    return request(vault, session, "/driver-events/photos/$photoId", "PUT", "image/jpeg", file.length(), mapOf("X-Capture-Event-Id" to eventId, "X-Content-MD5" to md5)) { out -> file.inputStream().use { it.copyTo(out, 8192) } }
  }
  private fun request(vault: CaptureCredentials, session: CaptureCredentials.Session, path: String, method: String, contentType: String, length: Long, headers: Map<String, String>, write: (java.io.OutputStream) -> Unit): JSONObject {
    CaptureWire.requireDestination(CaptureWire.PACKAGE, session.api)
    require(path == "/driver-events/batch" || Regex("^/driver-events/photos/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$").matches(path))
    check(vault.current(session)) { "Upload session changed" }
    val connection = URL(session.api + path).openConnection() as HttpsURLConnection
    active = connection
    try {
      check(vault.current(session)) { "Upload session changed" }
      connection.requestMethod = method; connection.instanceFollowRedirects = false
      connection.connectTimeout = 10_000; connection.readTimeout = 15_000
      connection.setRequestProperty("Authorization", "Bearer ${session.token}")
      connection.setRequestProperty("Content-Type", contentType)
      connection.setRequestProperty("Accept", "application/json")
      headers.forEach { (key, value) -> connection.setRequestProperty(key, value) }
      connection.doOutput = true; connection.setFixedLengthStreamingMode(length)
      connection.outputStream.use(write)
      val status = connection.responseCode
      if (status != 200) throw Failure(status)
      val buffer = ByteArrayOutputStream()
      connection.inputStream.use { input ->
        val chunk = ByteArray(4096)
        while (true) { val count = input.read(chunk); if (count < 0) break; require(buffer.size() + count <= 128 * 1024) { "Oversized capture receipt" }; buffer.write(chunk, 0, count) }
      }
      return JSONObject(buffer.toString("UTF-8"))
    } finally { connection.disconnect(); if (active === connection) active = null }
  }
}
