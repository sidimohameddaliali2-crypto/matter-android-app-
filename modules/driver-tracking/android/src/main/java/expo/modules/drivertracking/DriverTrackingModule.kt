package expo.modules.drivertracking

import android.Manifest
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class DriverTrackingModule : Module() {
  private val context: Context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val store get() = TrackingStore.get(context)

  override fun definition() = ModuleDefinition {
    Name("MatterDriverTracking")
    AsyncFunction("configureAccount") { accountId: String? ->
      synchronized(TrackingService.controlLock) {
        if (store.account != accountId?.trim()?.takeIf { it.isNotEmpty() }) {
          CaptureCredentials(context).clear()
          CaptureUploadScheduler.cancel(context)
          TrackingService.stop(context, "account_changed")
          store.configure(accountId)
        }
        store.status()
      }
    }
    AsyncFunction("configureTransport") { accountId: String?, token: String?, apiUrl: String? ->
      synchronized(TrackingService.controlLock) {
        check(context.packageName == CaptureWire.PACKAGE) { "Capture transport is staging-only" }
        CaptureUploadScheduler.cancel(context)
        val vault = CaptureCredentials(context)
        vault.clear()
        if (accountId == null || token == null || apiUrl == null || apiUrl.startsWith("http://10.0.2.2:")) {
          store.uploadState("sign_in_required")
        } else {
          check(store.account == accountId) { "Upload account does not match local evidence" }
          vault.save(accountId, token, apiUrl)
          store.uploadState("queued")
          CaptureUploadScheduler.configure(context)
        }
        store.status()
      }
    }
    AsyncFunction("requestUpload") { CaptureUploadScheduler.kick(context); store.status() }
    AsyncFunction("startShift") {
      synchronized(TrackingService.controlLock) {
        check(context.packageName == CaptureWire.PACKAGE) { "Shift tracking is staging-only" }
        val activity = appContext.currentActivity
        ShiftStartGate.requireResumed(activity)
        val process = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(process)
        check(process.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) { "Tracking must be started from the visible app" }
        val granted = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED || context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        check(granted) { "Location permission is required before starting a shift" }
        val shiftId = store.begin()
        store.starting = !store.running
        try {
          val intent = Intent(context, TrackingService::class.java).putExtra("account", store.account).putExtra("shift", shiftId)
          if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        } catch (error: Exception) {
          store.starting = false
          store.end("service_start_failed")
          store.failure = "service_start_failed"
          throw error
        }
        store.status()
      }
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("stopShift") { reason: String? ->
      synchronized(TrackingService.controlLock) { TrackingService.stop(context, reason ?: "driver_stopped"); store.status() }
    }
    AsyncFunction("getStatus") { store.status() }
    AsyncFunction("getCaptureContext") { store.captureContext() }
    AsyncFunction("recordPhoto") { metadata: String ->
      require(metadata.toByteArray(Charsets.UTF_8).size <= 48 * 1024) { "Photo metadata exceeds the limit" }
      synchronized(TrackingService.controlLock) {
        store.recordPhoto(JSONObject(metadata))
      }
    }
    AsyncFunction("recordAction") { metadata: String ->
      require(metadata.toByteArray(Charsets.UTF_8).size <= 48 * 1024) { "Action metadata exceeds the limit" }
      synchronized(TrackingService.controlLock) { store.recordAction(JSONObject(metadata)) }
    }
    AsyncFunction("getPendingUpdateCount") { store.pendingCount() }
    AsyncFunction("readEvents") { limit: Int -> store.readEvents(limit) }
  }
}
