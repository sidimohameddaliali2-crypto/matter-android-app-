package expo.modules.drivertracking

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
import android.graphics.Color
import android.location.Location
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.MessageDigest
import java.util.UUID

/** Real SQLite/filesystem tests with synthetic fixes; no provider, service, network or production singleton. */
@RunWith(AndroidJUnit4::class)
class TrackingStoreInstrumentedTest {
  private lateinit var isolated: IsolatedStoreContext
  private lateinit var store: TrackingStore
  private val opened = mutableListOf<TrackingStore>()

  @Before fun prepare() {
    isolated = IsolatedStoreContext(InstrumentationRegistry.getInstrumentation().targetContext)
    store = openIsolated()
    store.configure("synthetic-account-a")
  }
  @After fun cleanup() { opened.forEach { it.close() }; isolated.dispose() }
  private fun openIsolated(): TrackingStore {
    // Only our own private constructor is accessed; the deployed-app singleton is never requested.
    val constructor = TrackingStore::class.java.getDeclaredConstructor(Context::class.java)
    constructor.isAccessible = true
    return constructor.newInstance(isolated).also { opened.add(it) }
  }
  private fun action(id: String, notes: String = "original"): JSONObject = JSONObject()
    .put("eventId", id).put("accountId", "synthetic-account-a")
    .put("eventType", "delivery.completion_requested").put("deliveryId", "synthetic-delivery")
    .put("actionAt", "2026-11-10T05:00:00.000Z").put("notes", notes)
  private fun fix(latitude: Double = 25.0, elapsed: Long = SystemClock.elapsedRealtimeNanos() - 1_000_000): Location = Location("synthetic-test-provider").apply {
    this.latitude = latitude; longitude = 55.0; accuracy = 10f
    time = 1_794_286_800_000L; elapsedRealtimeNanos = elapsed
  }
  private fun beginSyntheticShift(): String = store.begin().also {
    // Storage eligibility only: this flag is not a successful foreground service or real GPS test.
    store.running = true
  }
  private fun expectFailure(block: () -> Unit) {
    var failure: Throwable? = null
    try { block() } catch (error: Exception) { failure = error }
    assertNotNull("Operation must fail instead of returning a saved receipt", failure)
  }

  @Test fun providerLossCannotReuseEvenAFreshFixAsCaptureEvidence() {
    val shift = beginSyntheticShift()
    store.saveLocation(fix(), "synthetic-account-a", shift)
    assertEquals(true, store.captureContext()["available"])
    store.failure = "provider_disabled"
    assertEquals(false, store.captureContext()["available"])
    assertEquals("provider_disabled", store.captureContext()["reason"])
    assertNull(store.captureContext()["location"])
    assertEquals("failed", store.status()["state"])
    store.failure = null
    assertEquals(true, store.captureContext()["available"])
  }

  @Test fun committedIntentSurvivesDiskCloseAndReopenUnchanged() {
    store.begin()
    val result = store.recordAction(action("stable-intent"))
    assertEquals(true, result["savedLocally"])
    assertEquals(false, result["businessApplied"])
    val before = store.readEvents(128)
    val file = isolated.getDatabasePath("matter-tracking-v1.db")
    assertTrue(file.isFile && file.length() > 0)
    store.close(); store = openIsolated()
    assertEquals("synthetic-account-a", store.account)
    assertEquals(before, store.readEvents(128))
    assertEquals(before.size, store.pendingCount())
    assertEquals("interrupted", store.status()["actualState"])
    assertFalse(store.running)
  }

  @Test fun newShiftCannotReusePreviousShiftFix() {
    val first = beginSyntheticShift()
    store.saveLocation(fix(), "synthetic-account-a", first)
    assertEquals(true, store.captureContext()["available"])
    store.running = false; store.end("synthetic-end")
    val second = beginSyntheticShift()
    assertNotEquals(first, second)
    assertNull(store.latestFix())
    assertEquals(false, store.captureContext()["available"])
    assertEquals("no_fix", store.captureContext()["reason"])
    assertEquals(1, store.readEvents(128).count { it["eventType"] == "location.observed" })
  }

  @Test fun accountReadsAreIsolatedAndOriginalWorkRemainsRetained() {
    store.recordAction(action("owned-by-a"))
    store.configure("synthetic-account-b")
    assertTrue(store.readEvents(128).isEmpty())
    store.recordAction(action("owned-by-b").put("accountId", "synthetic-account-b"))
    assertEquals(listOf("owned-by-b"), store.readEvents(128).map { it["eventId"] })
    assertEquals(1, store.pendingCount()) // The active driver's count excludes other accounts' retained work.
    expectFailure { store.recordAction(action("owned-by-a")) }
    store.configure("synthetic-account-a")
    assertEquals(listOf("owned-by-a"), store.readEvents(128).map { it["eventId"] })
  }

  @Test fun retryIdentityPreservesOriginalPayloadAndRejectsChangedEvidence() {
    store.recordAction(action("same-id"))
    val original = store.readEvents(128).single()
    store.recordAction(action("same-id"))
    assertEquals(1, store.pendingCount())
    assertEquals(original, store.readEvents(128).single())
    expectFailure { store.recordAction(action("same-id", "changed-original")) }
    assertEquals(original, store.readEvents(128).single())
  }

  @Test fun lateHistoricalFixCannotReplaceNewerLiveFix() {
    val shift = beginSyntheticShift()
    val newer = SystemClock.elapsedRealtimeNanos() - 1_000_000
    store.saveLocation(fix(25.0, newer), "synthetic-account-a", shift)
    store.saveLocation(fix(26.0, newer - 1_000_000), "synthetic-account-a", shift)
    assertEquals(2, store.readEvents(128).count { it["eventType"] == "location.observed" })
    assertEquals(25.0, store.latestFix()!!.getDouble("latitude"), 0.0)
  }

  @Test fun futureAndInvalidFixesAreFlaggedAndNeverUsableEvidence() {
    val shift = beginSyntheticShift()
    store.saveLocation(fix(25.0, SystemClock.elapsedRealtimeNanos() + 60_000_000_000), "synthetic-account-a", shift)
    assertEquals(false, store.captureContext()["available"])
    assertNull(store.latestFix())
    val data = store.readEvents(128).single { it["eventType"] == "location.observed" }["data"] as Map<*, *>
    assertTrue((data["qualityFlags"] as List<*>).contains("invalid_monotonic_time"))
    store.saveLocation(fix(Double.NaN), "synthetic-account-a", shift)
    assertEquals(1, store.readEvents(128).count { it["eventType"] == "location.rejected" })
    assertEquals(false, store.captureContext()["available"])
  }

  @Test fun inaccurateAndMissingTimeFixesAreUnavailable() {
    val shift = beginSyntheticShift()
    store.saveLocation(fix().apply { accuracy = 500f }, "synthetic-account-a", shift)
    assertEquals(false, store.captureContext()["available"])
    assertEquals("poor_accuracy", store.captureContext()["reason"])
    assertEquals("inaccurate", store.status()["state"])
    store.saveLocation(fix(elapsed = 0L), "synthetic-account-a", shift)
    assertEquals(false, store.captureContext()["available"])
    assertEquals(2, store.readEvents(128).count { it["eventType"] == "location.observed" })
  }

  @Test fun staleFixIsRetainedWithoutInventingCaptureCoordinates() {
    assertTrue("Run on a device booted for at least 30 seconds", SystemClock.elapsedRealtimeNanos() > 30_000_000_001L)
    val shift = beginSyntheticShift()
    store.saveLocation(fix(elapsed = 1L), "synthetic-account-a", shift)
    val context = store.captureContext()
    assertEquals(false, context["available"])
    assertEquals("stale_fix", context["reason"])
    assertNull(context["location"])
    assertEquals("1", store.latestFix()!!.getString("fixElapsedRealtimeNs"))
    assertEquals(1, store.readEvents(128).count { it["eventType"] == "location.observed" })
  }

  @Test fun freshCadenceJitterIsUsableButStaleFixCannotLookHealthy() {
    val shift = beginSyntheticShift()
    val now = SystemClock.elapsedRealtimeNanos()
    store.saveLocation(fix(elapsed = now - 20_000_000_000L), "synthetic-account-a", shift)
    assertEquals(true, store.captureContext()["available"])
    assertEquals("tracking", store.status()["state"])
    // A separate shift keeps the older fix from replacing a newer observation.
    store.running = false; store.end("test-next-shift")
    val next = beginSyntheticShift()
    store.saveLocation(fix(elapsed = SystemClock.elapsedRealtimeNanos() - 31_000_000_000L), "synthetic-account-a", next)
    assertEquals(false, store.captureContext()["available"])
    assertEquals("stale_fix", store.captureContext()["reason"])
    assertEquals("stale", store.status()["state"])
    assertEquals(2, store.readEvents(128).count { it["eventType"] == "location.observed" })
  }

  @Test fun realPhotoOwnershipAndHashSurviveReopenAndTamperingIsRejected() {
    val directory = File(isolated.filesDir, "delivery-photos").apply { check(mkdirs()) }
    val image = File(directory, "synthetic-photo.jpg")
    val bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
    try {
      bitmap.eraseColor(Color.GREEN)
      image.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, 75, it)) }
    } finally { bitmap.recycle() }
    val metadata = JSONObject().put("accountId", "synthetic-account-a").put("deliveryId", "synthetic-delivery")
      .put("photoId", "synthetic-photo").put("uri", image.toURI().toString())
      .put("byteSize", image.length()).put("contentMd5", md5(image)).put("capturedAt", "2026-11-10T05:00:00.000Z")
    assertEquals(true, store.recordPhoto(metadata)["savedLocally"])
    val original = store.readEvents(128).single()
    store.close(); store = openIsolated()
    assertEquals(original, store.readEvents(128).single())
    assertTrue(image.isFile)
    assertEquals(metadata.getString("contentMd5"), md5(image))
    image.appendBytes(byteArrayOf(1))
    expectFailure { store.recordPhoto(JSONObject(metadata.toString())) }
    assertEquals(original, store.readEvents(128).single())
  }

  @Test fun sqlitePageExhaustionRefusesSaveAndPreservesCommittedIntent() {
    store.recordAction(action("committed-before-full"))
    val before = store.readEvents(128)
    val db = store.writableDatabase
    val pages = db.rawQuery("PRAGMA page_count", null).use { it.moveToFirst(); it.getLong(0) }
    db.setMaximumSize(pages * db.pageSize)
    // Actual SQLite allocation refusal, not a mock or a phone-wide ENOSPC assertion.
    expectFailure { store.recordAction(action("cannot-fit", "x".repeat(48_000))) }
    assertEquals(before, store.readEvents(128))
    assertEquals(1, store.pendingCount())
    assertFalse(store.readEvents(128).any { it["eventId"] == "cannot-fit" })
  }

  private fun md5(file: File): String {
    val digest = MessageDigest.getInstance("MD5")
    file.inputStream().use { input ->
      val buffer = ByteArray(4096)
      while (true) { val count = input.read(buffer); if (count < 0) break; digest.update(buffer, 0, count) }
    }
    return digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
  }

  @Test fun additiveV1MigrationAndReceiptReopenPreserveOriginalEvidence() {
    // Build a genuine v1 database before the v2 helper first opens it.
    val db = isolated.openOrCreateDatabase("matter-tracking-v1.db", Context.MODE_PRIVATE, null)
    val original = JSONObject().put("schemaVersion", 1).put("eventId", "v1-action").put("accountId", "synthetic-account-a")
      .put("installationId", "original-install").put("shiftId", JSONObject.NULL).put("bootSessionId", "original-boot")
      .put("eventType", "delivery.completion_requested").put("localQueuedAt", "2026-11-10T05:00:00.000Z")
      .put("data", action("v1-action").put("payload", JSONObject().put("photoId", "original-photo").put("notes", "private-local-note")))
    val originalBytes = original.toString()
    db.execSQL("CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,account TEXT NOT NULL,shift TEXT,kind TEXT NOT NULL,boot TEXT NOT NULL,fix_elapsed INTEGER,payload TEXT NOT NULL,bytes INTEGER NOT NULL)")
    db.execSQL("INSERT INTO events(event_id,account,kind,boot,payload,bytes) VALUES(?,?,?,?,?,?)", arrayOf("v1-action", "synthetic-account-a", "delivery.completion_requested", "original-boot", originalBytes, originalBytes.length))
    db.version = 1; db.close()
    val wire = store.uploadBatch("synthetic-account-a").single()
    assertFalse(wire.toString().contains("private-local-note"))
    store.applyReceipt("synthetic-account-a", CaptureWire.Receipt(listOf("v1-action"), emptyMap(), emptyList()))
    store.close(); store = openIsolated()
    assertEquals(0, store.pendingCount())
    assertTrue(store.uploadBatch("synthetic-account-a").isEmpty())
    assertEquals("original-boot", store.readEvents(128).single()["bootSessionId"])
    store.readableDatabase.rawQuery("SELECT payload FROM events WHERE event_id='v1-action'", null).use {
      assertTrue(it.moveToFirst()); assertEquals(originalBytes, it.getString(0))
    }
    assertEquals(2, store.readableDatabase.version)
  }

  @Test fun partialReceiptsRetainRetriesConflictsAndPhotoBytes() {
    store.recordAction(action("accepted").put("payload", JSONObject()))
    store.recordAction(action("retryable").put("payload", JSONObject()))
    store.recordAction(action("conflict").put("payload", JSONObject()))
    val original = store.readEvents(128)
    store.uploadBatch("synthetic-account-a")
    store.applyReceipt("synthetic-account-a", CaptureWire.Receipt(listOf("accepted"), mapOf("conflict" to "event_identity_conflict"), listOf("retryable")))
    store.close(); store = openIsolated()
    assertEquals(2, store.pendingCount())
    assertEquals(1, store.status()["blockedCount"])
    assertEquals(listOf("retryable"), store.uploadBatch("synthetic-account-a").map { it.getString("eventId") })
    assertEquals(original, store.readEvents(128))
    // An unknown identity rolls back the complete acknowledgement transaction.
    expectFailure { store.applyReceipt("synthetic-account-a", CaptureWire.Receipt(listOf("retryable", "unknown"), emptyMap(), emptyList())) }
    assertEquals(2, store.pendingCount())
    expectFailure { store.applyReceipt("other-account", CaptureWire.Receipt(listOf("retryable"), emptyMap(), emptyList())) }
    assertEquals(2, store.pendingCount())
  }

  @Test fun photoLedgerReceiptAloneCannotClaimOriginalBytesUploaded() {
    val dir = File(isolated.filesDir, "delivery-photos").apply { check(mkdirs()) }
    val image = File(dir, "upload-photo.jpg")
    val bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
    try { bitmap.eraseColor(Color.BLUE); image.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, 75, it)) } }
    finally { bitmap.recycle() }
    val metadata = JSONObject().put("accountId", "synthetic-account-a").put("deliveryId", "synthetic-delivery")
      .put("photoId", "upload-photo").put("uri", image.toURI().toString()).put("byteSize", image.length())
      .put("contentMd5", md5(image)).put("capturedAt", "2026-11-10T05:00:00.000Z").put("captureCompletedAt", "2026-11-10T05:00:01.000Z")
      .put("captureLocation", JSONObject().put("status", "unavailable").put("reason", "no_fix"))
    store.recordPhoto(metadata)
    val wire = store.uploadBatch("synthetic-account-a").single()
    assertFalse(wire.getJSONObject("data").has("uri"))
    expectFailure { store.acknowledgePhoto("synthetic-account-a", "photo:upload-photo") }
    store.applyReceipt("synthetic-account-a", CaptureWire.Receipt(listOf("photo:upload-photo"), emptyMap(), emptyList()))
    store.close(); store = openIsolated()
    assertEquals(1, store.pendingCount())
    assertEquals(1, store.uploadPhotos("synthetic-account-a").size)
    store.acknowledgePhoto("synthetic-account-a", "photo:upload-photo")
    assertEquals(0, store.pendingCount())
    assertTrue(image.isFile)
    assertEquals(metadata.getString("contentMd5"), md5(image))
    assertEquals(1, store.readEvents(128).size)
  }

  @Test fun malformedOrIncompleteReceiptsCannotDropPendingEvidence() {
    val valid = JSONObject("""{"success":true,"data":{"ledgerOnly":true,"deliveryStateApplied":false,"accepted":[{"eventId":"one"}],"rejected":[],"retryable":[{"eventId":"two"}]}}""")
    assertEquals(listOf("one"), CaptureWire.receipt(valid, setOf("one", "two")).accepted)
    for (changed in listOf(
      JSONObject(valid.toString()).apply { getJSONObject("data").getJSONArray("accepted").put(JSONObject().put("eventId", "two")) },
      JSONObject(valid.toString()).apply { getJSONObject("data").getJSONArray("accepted").getJSONObject(0).put("eventId", "other") },
      JSONObject(valid.toString()).apply { getJSONObject("data").put("retryable", org.json.JSONArray()) },
      JSONObject(valid.toString()).apply { getJSONObject("data").put("deliveryStateApplied", true) })) {
      expectFailure { CaptureWire.receipt(changed, setOf("one", "two")) }
    }
  }

  @Test fun keystoreTokenIsEncryptedReopenableAndRevokedOnClear() {
    val credentialsContext = object : ContextWrapper(isolated) { override fun getPackageName() = CaptureWire.PACKAGE }
    val vault = CaptureCredentials(credentialsContext)
    val session = vault.save("synthetic-account-a", "synthetic-sensitive-bearer", CaptureWire.API)
    val diskValues = credentialsContext.getSharedPreferences("matter-capture-credentials-v1", Context.MODE_PRIVATE).all.values.joinToString()
    assertFalse(diskValues.contains("synthetic-sensitive-bearer"))
    assertEquals("synthetic-sensitive-bearer", CaptureCredentials(credentialsContext).read()!!.token)
    assertTrue(vault.current(session))
    vault.clear()
    assertNull(vault.read())
    assertFalse(vault.current(session))
  }

  @Test fun newUnsentEvidenceCannotInheritAnOldAcknowledgementStatus() {
    store.recordAction(action("previously-uploaded").put("payload", JSONObject()))
    store.uploadBatch("synthetic-account-a")
    store.applyReceipt("synthetic-account-a", CaptureWire.Receipt(listOf("previously-uploaded"), emptyMap(), emptyList()))
    store.uploadState("acknowledged")
    assertEquals("acknowledged", store.status()["uploadState"])
    store.recordAction(action("saved-while-offline").put("payload", JSONObject()))
    assertEquals(1, store.pendingCount())
    assertEquals("queued", store.status()["uploadState"])
    store.close(); store = openIsolated()
    assertEquals(1, store.pendingCount())
    assertEquals("queued", store.status()["uploadState"])
    assertEquals(2, store.readEvents(128).size)
  }

  @Test fun uploadReceiptsAndLateWorkerStatesStayWithTheirOwningAccount() {
    store.recordAction(action("account-a-event").put("payload", JSONObject()))
    store.uploadBatch("synthetic-account-a")
    store.applyReceipt("synthetic-account-a", CaptureWire.Receipt(listOf("account-a-event"), emptyMap(), emptyList()))
    store.uploadState("acknowledged", "synthetic-account-a")
    val acknowledgement = store.status()["lastAcknowledgedAt"]
    assertNotNull(acknowledgement)
    store.configure("synthetic-account-b")
    assertNull(store.status()["lastAcknowledgedAt"])
    assertEquals("sign_in_required", store.status()["uploadState"])
    assertEquals(0, store.pendingCount())
    store.uploadState("retry_pending", "synthetic-account-a")
    assertEquals("sign_in_required", store.status()["uploadState"])
    store.configure("synthetic-account-a")
    assertEquals(acknowledgement, store.status()["lastAcknowledgedAt"])
    assertEquals("acknowledged", store.status()["uploadState"])
  }

  private class IsolatedStoreContext(base: Context) : ContextWrapper(base) {
    private val token = "tracking-test-${UUID.randomUUID()}-"
    private val allowedRoot = File(base.cacheDir, "tracking-instrumentation").canonicalFile
    private val root = File(allowedRoot, UUID.randomUUID().toString()).canonicalFile.apply { check(mkdirs()) }
    private val preferenceNames = mutableSetOf<String>()
    override fun getFilesDir(): File = File(root, "files").apply { mkdirs() }
    override fun getDatabasePath(name: String): File {
      require(name == "matter-tracking-v1.db")
      return File(root, name).canonicalFile.also { check(it.path.startsWith(root.path + File.separator)) }
    }
    override fun getSharedPreferences(name: String, mode: Int): SharedPreferences {
      val isolatedName = token + name
      preferenceNames.add(isolatedName)
      return baseContext.getSharedPreferences(isolatedName, mode)
    }
    override fun openOrCreateDatabase(name: String, mode: Int, factory: SQLiteDatabase.CursorFactory?): SQLiteDatabase = openOrCreateDatabase(name, mode, factory, null)
    override fun openOrCreateDatabase(name: String, mode: Int, factory: SQLiteDatabase.CursorFactory?, errorHandler: DatabaseErrorHandler?): SQLiteDatabase =
      SQLiteDatabase.openDatabase(getDatabasePath(name).path, factory, SQLiteDatabase.CREATE_IF_NECESSARY, errorHandler)
    fun dispose() {
      preferenceNames.forEach { name -> check(name.startsWith(token)); baseContext.deleteSharedPreferences(name) }
      check(root.path.startsWith(allowedRoot.path + File.separator))
      root.deleteRecursively()
    }
  }
}
