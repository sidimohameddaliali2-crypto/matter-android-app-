package expo.modules.drivertracking

import android.content.Context
import android.os.SystemClock
import androidx.work.*
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

object CaptureUploadScheduler {
  private const val ON_DEMAND = "matter-capture-upload"
  private const val RECOVERY = "matter-capture-upload-recovery"
  private val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
  fun kick(context: Context) {
    if (context.packageName != CaptureWire.PACKAGE) return
    try {
      WorkManager.getInstance(context).enqueueUniqueWork(ON_DEMAND, ExistingWorkPolicy.KEEP,
        OneTimeWorkRequest.Builder(CaptureUploadWorker::class.java).setConstraints(constraints)
          .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build())
    } catch (_: Exception) { /* Saving local evidence never depends on scheduler availability. */ }
  }
  fun configure(context: Context) {
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(RECOVERY, ExistingPeriodicWorkPolicy.KEEP,
      PeriodicWorkRequest.Builder(CaptureUploadWorker::class.java, 15, TimeUnit.MINUTES).setConstraints(constraints)
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build())
    kick(context)
  }
  fun cancel(context: Context) {
    if (context.packageName != CaptureWire.PACKAGE) return
    WorkManager.getInstance(context).cancelUniqueWork(ON_DEMAND)
    WorkManager.getInstance(context).cancelUniqueWork(RECOVERY)
    CaptureHttp.cancel()
  }
}

class CaptureUploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  override fun doWork(): Result {
    if (applicationContext.packageName != CaptureWire.PACKAGE) return Result.success()
    if (!uploaderLock.tryLock()) return Result.retry()
    val store = TrackingStore.get(applicationContext)
    val owner = store.account
    val vault = CaptureCredentials(applicationContext)
    try {
      val session = vault.read() ?: run { store.uploadState("sign_in_required", owner); return Result.success() }
      if (owner != session.account || store.account != session.account) return Result.success()
      store.uploadState("uploading", owner)
      val deadline = SystemClock.elapsedRealtime() + 90_000
      var retry = false
      for (attempt in 0 until 6) {
        if (isStopped || !vault.current(session) || owner != session.account || store.account != session.account) return Result.success()
        if (SystemClock.elapsedRealtime() >= deadline) { retry = true; break }
        val batch = store.uploadBatch(session.account)
        if (batch.isNotEmpty()) {
          val body = JSONObject().put("events", JSONArray(batch))
          val response = CaptureHttp.json(vault, session, "/driver-events/batch", body)
          val receipt = CaptureWire.receipt(response, batch.map { it.getString("eventId") }.toSet())
          if (!vault.current(session) || owner != session.account || store.account != session.account) return Result.success()
          store.applyReceipt(session.account, receipt)
          if (receipt.retryable.isNotEmpty()) retry = true
        }
        val photos = store.uploadPhotos(session.account)
        photos.forEach { event ->
          if (isStopped || SystemClock.elapsedRealtime() >= deadline) { retry = true; return@forEach }
          if (!vault.current(session) || owner != session.account || store.account != session.account) return Result.success()
          val data = event.getJSONObject("data")
          val image = File(URI(data.getString("uri"))).canonicalFile
          if (!image.path.startsWith(applicationContext.filesDir.canonicalPath + File.separator) || image.parentFile?.name != "delivery-photos" || !image.isFile || image.length() != data.getLong("byteSize")) {
            store.blockUpload(session.account, event.getString("eventId"), "local_photo_missing_or_changed"); return@forEach
          }
          if (CaptureHttp.md5(image) != data.getString("contentMd5").lowercase()) {
            store.blockUpload(session.account, event.getString("eventId"), "local_photo_checksum_changed"); return@forEach
          }
          val receipt = try { CaptureHttp.photo(vault, session, data.getString("photoId"), event.getString("eventId"), image, data.getString("contentMd5")) }
          catch (error: CaptureHttp.Failure) {
            if (error.status in setOf(403, 409, 413, 422)) {
              store.blockUpload(session.account, event.getString("eventId"), "photo_rejected_http_${error.status}"); return@forEach
            }
            throw error
          }
          val accepted = receipt.getJSONObject("data")
          require(receipt.optBoolean("success") && accepted.getString("eventId") == event.getString("eventId")
            && accepted.getString("photoId") == data.getString("photoId") && accepted.getString("contentMd5").equals(data.getString("contentMd5"), true)
            && accepted.getLong("byteSize") == image.length() && accepted.optBoolean("durablyStored")) { "Photo receipt mismatch" }
          if (vault.current(session) && store.account == session.account) store.acknowledgePhoto(session.account, event.getString("eventId"))
        }
        if ((batch.isEmpty() && photos.isEmpty()) || retry) break
      }
      val status = store.status()
      val pending = (status["pendingCount"] as? Number)?.toLong() ?: 0L
      val blocked = (status["blockedCount"] as? Number)?.toLong() ?: 0L
      store.uploadState(if (blocked > 0) "attention_required" else if (pending == 0L) "acknowledged" else "queued", owner)
      return if (retry || pending > blocked) Result.retry() else Result.success()
    } catch (error: CaptureHttp.Failure) {
      store.uploadState(when (error.status) { 401, 403 -> "sign_in_or_access_required"; 404 -> "staging_endpoint_missing"; 409 -> "evidence_conflict"; else -> "retry_pending" }, owner)
      return if (error.status in setOf(401, 403, 409, 413, 422)) Result.success() else Result.retry()
    } catch (_: Exception) {
      store.uploadState("retry_pending", owner) // No token, coordinates, local path or server body in logs/errors.
      return Result.retry()
    } finally { uploaderLock.unlock() }
  }
  companion object { private val uploaderLock = ReentrantLock() }
}
