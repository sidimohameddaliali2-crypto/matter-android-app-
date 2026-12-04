package expo.modules.drivertracking

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.location.Location
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import org.json.JSONObject
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.io.File
import java.net.URI
import java.security.MessageDigest

/** Sole native database writer. One row/event, immutable original payloads, bounded reads. */
class TrackingStore private constructor(private val context: Context) : SQLiteOpenHelper(context, "matter-tracking-v1.db", null, 2) {
  private val preferences = context.getSharedPreferences("matter-tracking-control-v1", Context.MODE_PRIVATE)
  @Volatile var running = false
  @Volatile var starting = false
  @Volatile var failure: String? = null
  val account: String? get() = preferences.getString("account", null)
  val desired: Boolean get() = preferences.getBoolean("desired", false)
  val shift: String? get() = preferences.getString("shift", null)
  private val installationId: String = preferences.getString("installation", null) ?: UUID.randomUUID().toString().also {
    check(preferences.edit().putString("installation", it).commit()) { "Installation identity could not be saved" }
  }
  val boot: String = try { "boot:${Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT)}" } catch (_: Exception) { "process:${UUID.randomUUID()}" }

  override fun onCreate(db: SQLiteDatabase) {
    db.execSQL("CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,account TEXT NOT NULL,shift TEXT,kind TEXT NOT NULL,boot TEXT NOT NULL,fix_elapsed INTEGER,payload TEXT NOT NULL,bytes INTEGER NOT NULL)")
    db.execSQL("CREATE INDEX events_owner_kind ON events(account,kind,sequence)")
    db.execSQL("CREATE INDEX events_fix ON events(account,shift,boot,fix_elapsed)")
    createUploadTables(db)
  }
  override fun onConfigure(db: SQLiteDatabase) {
    super.onConfigure(db)
    db.setMaximumSize(TrackingPolicy.DATABASE_BYTES)
    db.execSQL("PRAGMA synchronous=FULL")
    // This PRAGMA returns its effective value; Android 16 rejects execSQL for it.
    db.rawQuery("PRAGMA secure_delete=ON", null).use {
      check(it.moveToFirst() && it.getInt(0) == 1) { "Secure deletion could not be enabled" }
    }
  }
  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    check(oldVersion == 1 && newVersion == 2) { "Unsupported tracking schema migration" }
    createUploadTables(db) // Additive; v1 events and original payload bytes are untouched.
  }
  private fun createUploadTables(db: SQLiteDatabase) {
    db.execSQL("CREATE TABLE capture_uploads(event_id TEXT PRIMARY KEY,account TEXT NOT NULL,wire_payload TEXT,ledger_ack_at TEXT,photo_ack_at TEXT,blocked_reason TEXT)")
    db.execSQL("CREATE INDEX capture_upload_owner ON capture_uploads(account,event_id)")
  }
  private fun checkedCommit(editor: android.content.SharedPreferences.Editor) {
    check(editor.commit()) { "Tracking control state could not be saved" }
  }
  @Synchronized fun configure(id: String?) {
    check(!running) { "Stop the shift before switching account" }
    val normalized = id?.trim()?.takeIf { it.isNotEmpty() }
    if (account == normalized) return
    checkedCommit(preferences.edit().putString("account", normalized).putBoolean("desired", false).remove("shift"))
    failure = null
    starting = false
  }
  @Synchronized fun begin(): String {
    check(account != null) { "Sign in before starting a shift" }
    if (desired && shift != null) return requireNotNull(shift)
    val next = UUID.randomUUID().toString()
    checkedCommit(preferences.edit().putString("shift", next).putBoolean("desired", true))
    try { append("shift.started", JSONObject().put("requestedAt", now()), null) }
    catch (error: Exception) { checkedCommit(preferences.edit().putBoolean("desired", false)); throw error }
    failure = null
    return next
  }
  @Synchronized fun end(reason: String) {
    starting = false
    checkedCommit(preferences.edit().putBoolean("desired", false))
    if (account != null && shift != null) {
      try { append("shift.stopped", JSONObject().put("reason", reason).put("actionAt", now()), null) }
      catch (_: Exception) { failure = "stop_event_not_saved" }
    }
  }
  @Synchronized fun append(kind: String, data: JSONObject, elapsed: Long?): String {
    val owner = requireNotNull(account) { "No account owns this evidence" }
    val eventId = data.optString("eventId").takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
    val event = JSONObject().put("schemaVersion", 1).put("eventId", eventId).put("accountId", owner).put("installationId", installationId)
      .put("shiftId", shift ?: JSONObject.NULL).put("bootSessionId", boot).put("eventType", kind)
      .put("localQueuedAt", now()).put("data", data)
    val encoded = event.toString()
    val bytes = encoded.toByteArray(Charsets.UTF_8).size
    require(bytes <= 64 * 1024) { "Evidence exceeds the event size limit" }
    val db = writableDatabase
    db.beginTransaction()
    try {
      if (kind == "location.observed") {
        val existingBytes = db.rawQuery("SELECT COALESCE(SUM(bytes),0) FROM events WHERE kind='location.observed'", null).use { it.moveToFirst(); it.getLong(0) }
        check(existingBytes + bytes < TrackingPolicy.HISTORY_BYTES && databaseBytes() + bytes + 8192 < TrackingPolicy.HISTORY_BYTES) { "Location storage is full; retained fixes have not been deleted" }
      }
      val values = ContentValues().apply {
        put("event_id", eventId); put("account", owner); put("shift", shift); put("kind", kind)
        put("boot", boot); if (elapsed != null) put("fix_elapsed", elapsed)
        put("payload", encoded); put("bytes", bytes)
      }
      // Repeated bridge calls with the same ID preserve the original evidence.
      val row = db.insertWithOnConflict("events", null, values, SQLiteDatabase.CONFLICT_IGNORE)
      if (row == -1L) {
        db.rawQuery("SELECT account,payload FROM events WHERE event_id=?", arrayOf(eventId)).use {
          check(it.moveToFirst() && it.getString(0) == owner) { "Event identity conflict" }
          val original = JSONObject(it.getString(1))
          check(original.getString("eventType") == kind && original.getJSONObject("data").toString() == data.toString()) { "Event identity conflict" }
        }
      }
      db.setTransactionSuccessful()
    } finally { db.endTransaction() }
    CaptureUploadScheduler.kick(context)
    return eventId
  }
  @Synchronized fun saveLocation(location: Location, expectedAccount: String, expectedShift: String) {
    if (!desired || account != expectedAccount || shift != expectedShift) return
    if (!TrackingPolicy.validCoordinates(location.latitude, location.longitude)) {
      append("location.rejected", JSONObject().put("reason", "invalid_coordinates")
        .put("rawLatitude", location.latitude.toString()).put("rawLongitude", location.longitude.toString())
        .put("fixElapsedRealtimeNs", location.elapsedRealtimeNanos.toString()), null)
      return
    }
    val nowNanos = SystemClock.elapsedRealtimeNanos()
    val quality = JSONArray()
    val age = TrackingPolicy.fixAgeMs(nowNanos, location.elapsedRealtimeNanos)
    if (age == null) quality.put("invalid_monotonic_time")
    if (!location.hasAccuracy() || !location.accuracy.isFinite() || location.accuracy < 0) quality.put("accuracy_unavailable")
    val accuracy = if (location.hasAccuracy() && location.accuracy.isFinite() && location.accuracy >= 0) location.accuracy.toDouble() else JSONObject.NULL
    val observation = JSONObject().put("latitude", location.latitude).put("longitude", location.longitude)
      .put("fixAt", formatTime(location.time)).put("fixElapsedRealtimeNs", location.elapsedRealtimeNanos.toString())
      .put("observedElapsedRealtimeNs", nowNanos.toString()).put("ageAtCaptureMs", age ?: JSONObject.NULL)
      .put("accuracy", accuracy).put("qualityFlags", quality)
      .put("provider", location.provider ?: "unknown")
      .put("mocked", if (Build.VERSION.SDK_INT >= 31) location.isMock else location.isFromMockProvider)
    if (location.hasSpeed() && location.speed.isFinite()) observation.put("speedMps", location.speed.toDouble())
    if (location.hasBearing() && location.bearing.isFinite()) observation.put("heading", location.bearing.toDouble())
    append("location.observed", observation, location.elapsedRealtimeNanos)
  }
  @Synchronized fun latestFix(): JSONObject? {
    val owner = account ?: return null
    val activeShift = shift ?: return null
    return readableDatabase.rawQuery("SELECT payload FROM events WHERE account=? AND shift=? AND boot=? AND kind='location.observed' AND fix_elapsed>0 AND fix_elapsed<=? ORDER BY fix_elapsed DESC LIMIT 1", arrayOf(owner, activeShift, boot, SystemClock.elapsedRealtimeNanos().toString())).use {
      if (it.moveToFirst()) JSONObject(it.getString(0)).getJSONObject("data") else null
    }
  }
  @Synchronized fun captureContext(): Map<String, Any?> {
    val fix = latestFix()
    val age = fix?.optString("fixElapsedRealtimeNs")?.toLongOrNull()?.let { TrackingPolicy.fixAgeMs(SystemClock.elapsedRealtimeNanos(), it) }
    val reason = when {
      !desired -> "stopped"
      !running -> "tracking_interrupted"
      failure != null -> failure
      fix == null -> "no_fix"
      else -> TrackingPolicy.evidenceIssue(age, fix.optDouble("accuracy", Double.NaN).toFloat())
    }
    val usable = reason == null
    return mapOf("available" to usable, "reason" to reason, "accountId" to account, "installationId" to installationId, "shiftId" to shift, "bootSessionId" to boot,
      "observedAt" to now(), "observedElapsedRealtimeNs" to SystemClock.elapsedRealtimeNanos().toString(),
      "locationStatus" to if (usable) "available" else "unavailable",
      "location" to if (usable) jsonMap(requireNotNull(fix)).plus("ageAtCaptureMs" to age) else null)
  }
  @Synchronized fun status(): Map<String, Any?> {
    val owner = account
    val counts = if (owner == null) 0L to 0L else readableDatabase.rawQuery("SELECT COUNT(*),COALESCE(SUM(e.bytes),0) FROM events e LEFT JOIN capture_uploads u ON e.event_id=u.event_id WHERE e.account=? AND (u.ledger_ack_at IS NULL OR (e.kind='photo.captured' AND u.photo_ack_at IS NULL))", arrayOf(owner)).use { it.moveToFirst(); it.getLong(0) to it.getLong(1) }
    val fix = latestFix()
    val age = fix?.optString("fixElapsedRealtimeNs")?.toLongOrNull()?.let { TrackingPolicy.fixAgeMs(SystemClock.elapsedRealtimeNanos(), it) }
    val blocked = blockedCount(owner)
    return mapOf("accountId" to owner, "shiftId" to shift, "desired" to desired, "running" to running,
      "notificationPermissionGranted" to (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED),
      "desiredState" to if (desired) "running" else "stopped",
      "actualState" to when { failure != null -> "failed"; running -> "running"; starting -> "starting"; desired -> "interrupted"; else -> "stopped" },
      "state" to when { failure != null -> "failed"; starting -> "starting"; desired && !running -> "interrupted"; !desired -> "stopped"; age == null || age > TrackingPolicy.MAX_FIX_AGE_MS -> "stale"; !TrackingPolicy.evidenceEligible(age, fix?.optDouble("accuracy", Double.NaN)?.toFloat() ?: Float.NaN) -> "inaccurate"; else -> "tracking" },
      "policyVersion" to TrackingPolicy.VERSION,
      "error" to failure, "lastFix" to fix?.let { jsonMap(it) }, "fixAgeMs" to age,
      "pendingCount" to counts.first, "pendingBytes" to counts.second, "databaseBytes" to databaseBytes(),
      "storagePressure" to (databaseBytes() >= TrackingPolicy.HISTORY_BYTES), "uploadState" to TrackingPolicy.uploadState(preferences.getString("upload_state:$owner", "sign_in_required") ?: "sign_in_required", counts.first, blocked),
      "lastAcknowledgedAt" to preferences.getString("upload_ack_at:$owner", null), "blockedCount" to blocked,
      "evidenceRetained" to true, "deliveryStateAppliedByUploader" to false)
  }
  private fun databaseBytes(): Long {
    val db = context.getDatabasePath("matter-tracking-v1.db")
    return db.length() + java.io.File(db.path + "-wal").length() + java.io.File(db.path + "-journal").length()
  }
  @Synchronized fun recordPhoto(value: JSONObject): Map<String, Any?> {
    check(account != null && value.optString("accountId") == account) { "Photo account does not match the active account" }
    val photoId = value.optString("photoId")
    require(photoId.isNotBlank() && photoId.length <= 200) { "A stable photo ID is required" }
    require(value.optString("deliveryId").isNotBlank()) { "A delivery association is required" }
    val uri = URI(value.getString("uri"))
    require(uri.scheme == "file" && uri.host.isNullOrEmpty()) { "Proof must be an internal file" }
    val image = File(uri).canonicalFile
    require(image.path.startsWith(context.filesDir.canonicalPath + File.separator) && image.parentFile?.name == "delivery-photos" && image.name.endsWith(".jpg")) { "Proof path is outside owned evidence storage" }
    require(image.isFile && image.length() in 1L..750_000L && image.length() == value.getLong("byteSize")) { "Proof file is incomplete or exceeds the size limit" }
    val digest = MessageDigest.getInstance("MD5")
    image.inputStream().use { stream ->
      val buffer = ByteArray(8192)
      while (true) { val count = stream.read(buffer); if (count < 0) break; digest.update(buffer, 0, count) }
    }
    val checksum = digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
    require(checksum.equals(value.getString("contentMd5"), ignoreCase = true)) { "Proof checksum changed" }
    value.put("eventId", "photo:$photoId")
    return mapOf("eventId" to append("photo.captured", value, null), "savedLocally" to true, "uploaded" to false)
  }
  @Synchronized fun recordAction(value: JSONObject): Map<String, Any?> {
    check(account != null && value.optString("accountId") == account) { "Action account does not match active account" }
    val kind = value.getString("eventType")
    require(kind in setOf("delivery.completion_requested", "delivery.status_requested", "bag.return_requested")) { "Unsupported action event type" }
    val resource = if (kind == "bag.return_requested") value.optString("bagId") else value.optString("deliveryId")
    require(resource.isNotBlank() && resource.length <= 200) { "An action resource is required" }
    require(value.optString("actionAt").isNotBlank()) { "Original driver action time is required" }
    val id = value.optString("eventId").takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
    value.put("eventId", id)
    return mapOf("eventId" to append(kind, value, null), "savedLocally" to true, "uploaded" to false, "businessApplied" to false)
  }
  @Synchronized fun pendingCount(): Int = readableDatabase.rawQuery("SELECT COUNT(*) FROM events e LEFT JOIN capture_uploads u ON e.event_id=u.event_id WHERE e.account=? AND (u.ledger_ack_at IS NULL OR (e.kind='photo.captured' AND u.photo_ack_at IS NULL))", arrayOf(account ?: "")).use { it.moveToFirst(); it.getInt(0) }
  @Synchronized fun uploadState(value: String, owner: String? = account) {
    if (owner == null || account != owner) return
    checkedCommit(preferences.edit().putString("upload_state:$owner", value))
  }
  private fun blockedCount(owner: String?): Int = if (owner == null) 0 else readableDatabase.rawQuery("SELECT COUNT(*) FROM capture_uploads WHERE account=? AND blocked_reason IS NOT NULL", arrayOf(owner)).use { it.moveToFirst(); it.getInt(0) }
  @Synchronized fun uploadBatch(owner: String): List<JSONObject> {
    val db = writableDatabase
    val batch = mutableListOf<JSONObject>()
    var bytes = 32
    db.rawQuery("SELECT e.event_id,e.sequence,e.payload,u.wire_payload FROM events e LEFT JOIN capture_uploads u ON e.event_id=u.event_id WHERE e.account=? AND u.ledger_ack_at IS NULL AND u.blocked_reason IS NULL ORDER BY e.sequence LIMIT 32", arrayOf(owner)).use { cursor ->
      while (cursor.moveToNext()) {
        val wire = cursor.getString(3) ?: CaptureWire.event(JSONObject(cursor.getString(2)), cursor.getLong(1).toString()).toString()
        val size = wire.toByteArray(Charsets.UTF_8).size + 1
        if (bytes + size > CaptureWire.MAX_BATCH_BYTES) {
          if (batch.isEmpty()) blockUpload(owner, cursor.getString(0), "wire_event_exceeds_batch_limit")
          break
        }
        // Freeze the exact wire bytes on first attempt; retries/upgrades cannot reinterpret evidence already sent.
        val row = ContentValues().apply { put("event_id", cursor.getString(0)); put("account", owner); put("wire_payload", wire) }
        db.insertWithOnConflict("capture_uploads", null, row, SQLiteDatabase.CONFLICT_IGNORE)
        db.rawQuery("SELECT wire_payload FROM capture_uploads WHERE event_id=? AND account=?", arrayOf(cursor.getString(0), owner)).use {
          check(it.moveToFirst() && it.getString(0) == wire) { "Prepared wire payload could not be committed" }
        }
        batch.add(JSONObject(wire)); bytes += size
      }
    }
    return batch
  }
  @Synchronized fun applyReceipt(owner: String, receipt: CaptureWire.Receipt) {
    val db = writableDatabase
    db.beginTransaction()
    try {
      receipt.accepted.forEach { id ->
        val count = db.update("capture_uploads", ContentValues().apply { put("ledger_ack_at", now()) }, "event_id=? AND account=? AND wire_payload IS NOT NULL", arrayOf(id, owner))
        check(count == 1) { "Receipt does not match a prepared event" }
      }
      receipt.rejected.forEach { (id, reason) -> blockUpload(owner, id, reason) }
      db.setTransactionSuccessful()
    } finally { db.endTransaction() }
    if (receipt.accepted.isNotEmpty()) checkedCommit(preferences.edit().putString("upload_ack_at:$owner", now()))
  }
  @Synchronized fun blockUpload(owner: String, id: String, reason: String) {
    writableDatabase.insertWithOnConflict("capture_uploads", null, ContentValues().apply { put("event_id", id); put("account", owner) }, SQLiteDatabase.CONFLICT_IGNORE)
    writableDatabase.update("capture_uploads", ContentValues().apply { put("blocked_reason", reason.take(100)) }, "event_id=? AND account=?", arrayOf(id, owner))
  }
  @Synchronized fun uploadPhotos(owner: String): List<JSONObject> = readableDatabase.rawQuery("SELECT e.payload FROM events e JOIN capture_uploads u ON e.event_id=u.event_id WHERE e.account=? AND e.kind='photo.captured' AND u.ledger_ack_at IS NOT NULL AND u.photo_ack_at IS NULL AND u.blocked_reason IS NULL ORDER BY e.sequence LIMIT 4", arrayOf(owner)).use {
    val result = mutableListOf<JSONObject>(); while (it.moveToNext()) result.add(JSONObject(it.getString(0))); result
  }
  @Synchronized fun acknowledgePhoto(owner: String, id: String) {
    check(writableDatabase.update("capture_uploads", ContentValues().apply { put("photo_ack_at", now()) }, "event_id=? AND account=? AND ledger_ack_at IS NOT NULL", arrayOf(id, owner)) == 1) { "Photo receipt has no ledger acceptance" }
    checkedCommit(preferences.edit().putString("upload_ack_at:$owner", now()))
  }
  @Synchronized fun readEvents(limit: Int): List<Map<String, Any?>> {
    val owner = account ?: return emptyList()
    return readableDatabase.rawQuery("SELECT sequence,payload FROM events WHERE account=? ORDER BY sequence LIMIT ?", arrayOf(owner, limit.coerceIn(1, TrackingPolicy.MAX_READ_ROWS).toString())).use {
      val result = mutableListOf<Map<String, Any?>>()
      while (it.moveToNext()) result.add(jsonMap(JSONObject(it.getString(1))).plus("sequence" to it.getLong(0).toString()))
      result
    }
  }
  companion object {
    @Volatile private var instance: TrackingStore? = null
    fun get(context: Context): TrackingStore = instance ?: synchronized(this) { instance ?: TrackingStore(context.applicationContext).also { instance = it } }
    fun formatTime(time: Long): String = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date(time))
    fun now(): String = formatTime(System.currentTimeMillis())
    private fun jsonValue(value: Any?): Any? = when (value) {
      null, JSONObject.NULL -> null
      is JSONObject -> jsonMap(value)
      is JSONArray -> (0 until value.length()).map { jsonValue(value.get(it)) }
      else -> value
    }
    fun jsonMap(json: JSONObject): Map<String, Any?> = json.keys().asSequence().associateWith { key -> jsonValue(json.get(key)) }
  }
}
