package expo.modules.drivertracking

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import org.json.JSONObject
import java.util.concurrent.Executor

/** One platform provider, user-started location FGS. No boot receiver, wake lock, or auto-restart. */
class TrackingService : Service(), LocationListener {
  private lateinit var worker: HandlerThread
  private lateinit var handler: Handler
  private lateinit var locations: LocationManager
  private lateinit var store: TrackingStore
  private var owner: String? = null
  private var shift: String? = null
  private var subscribed = false
  private var lastAcceptedNanos = 0L
  // Registered only for this live, driver-started service. These broadcasts
  // never create a service or resume an interrupted/stopped shift.
  private val providerChanges = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      handler.post {
        synchronized(controlLock) {
          if (!ownsActiveShift()) return@post
          val enabled = locations.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
            locations.isProviderEnabled(LocationManager.NETWORK_PROVIDER) ||
            (Build.VERSION.SDK_INT >= 31 && locations.hasProvider(LocationManager.FUSED_PROVIDER) && locations.isProviderEnabled(LocationManager.FUSED_PROVIDER))
          if (!enabled) providerDisabled("location")
          else if (!subscribed && store.failure == "provider_disabled") subscribe()
        }
      }
    }
  }
  private val heartbeat = object : Runnable {
    override fun run() {
      synchronized(controlLock) {
        if (instance !== this@TrackingService || !store.desired || store.account != owner || store.shift != shift) return
        try { store.append("tracking.health", JSONObject().put("state", store.status()["state"]).put("providerEnabled", subscribed).put("policyVersion", TrackingPolicy.VERSION), null) }
        catch (_: Exception) { store.failure = "health_not_saved" }
        handler.postDelayed(this, 120_000)
      }
    }
  }
  override fun onCreate() {
    super.onCreate()
    store = TrackingStore.get(this)
    locations = getSystemService(LOCATION_SERVICE) as LocationManager
    worker = HandlerThread("matter-shift-capture").also { it.start() }
    handler = Handler(worker.looper)
    synchronized(controlLock) { instance = this }
    val filter = IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION).apply { addAction(LocationManager.MODE_CHANGED_ACTION) }
    if (Build.VERSION.SDK_INT >= 33) registerReceiver(providerChanges, filter, Context.RECEIVER_NOT_EXPORTED)
    else registerReceiver(providerChanges, filter)
  }
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    synchronized(controlLock) {
      if (intent?.action == ACTION_STOP) { stop(this, "notification_stop"); return START_NOT_STICKY }
      val nextOwner = intent?.getStringExtra("account")
      val nextShift = intent?.getStringExtra("shift")
      if (!store.desired || nextOwner == null || nextOwner != store.account || nextShift != store.shift) { stopSelf(startId); return START_NOT_STICKY }
      if (TrackingPolicy.subscriptionHealthy(store.running, subscribed, store.failure) && owner == nextOwner && shift == nextShift) return START_NOT_STICKY
      owner = nextOwner; shift = nextShift
      try {
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(NotificationChannel(CHANNEL, "Active shift location", NotificationManager.IMPORTANCE_LOW))
        val stopIntent = PendingIntent.getService(this, 771, Intent(this, TrackingService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
        builder.setSmallIcon(android.R.drawable.ic_menu_mylocation).setContentTitle("MATTER shift tracking")
          .setContentText("Location updates saved on this phone.")
          .setCategory(Notification.CATEGORY_SERVICE).setOngoing(true)
          .addAction(Notification.Action.Builder(null, "Stop shift", stopIntent).build())
        if (launchIntent != null) builder.setContentIntent(PendingIntent.getActivity(this, 772, launchIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, builder.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION) else startForeground(NOTIFICATION_ID, builder.build())
        handler.post { subscribe() }
      } catch (_: Exception) {
        store.failure = "foreground_service_unavailable"
        stopSelf(startId)
      }
    }
    return START_NOT_STICKY
  }
  private fun subscribe() {
    synchronized(controlLock) {
      if (!ownsActiveShift()) return
      if (TrackingPolicy.subscriptionHealthy(store.running, subscribed, store.failure)) return
      try {
        val fine = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        // Platform fused works where supplied by the device, without assuming Google Play services.
        val provider = when {
          Build.VERSION.SDK_INT >= 31 && locations.hasProvider(LocationManager.FUSED_PROVIDER) && locations.isProviderEnabled(LocationManager.FUSED_PROVIDER) -> LocationManager.FUSED_PROVIDER
          fine && locations.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
          locations.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
          else -> throw IllegalStateException("No enabled location provider")
        }
        locations.removeUpdates(this)
        if (Build.VERSION.SDK_INT >= 31) {
          val request = LocationRequest.Builder(TrackingPolicy.REQUEST_INTERVAL_MS)
            .setMinUpdateIntervalMillis(TrackingPolicy.REQUEST_INTERVAL_MS)
            .setMinUpdateDistanceMeters(TrackingPolicy.MIN_UPDATE_DISTANCE_METRES)
            .setMaxUpdateDelayMillis(0L)
            .setQuality(if (fine) LocationRequest.QUALITY_HIGH_ACCURACY else LocationRequest.QUALITY_BALANCED_POWER_ACCURACY)
            .build()
          locations.requestLocationUpdates(provider, request, Executor { command -> handler.post(command) }, this)
        } else {
          locations.requestLocationUpdates(provider, TrackingPolicy.REQUEST_INTERVAL_MS, TrackingPolicy.MIN_UPDATE_DISTANCE_METRES, this, worker.looper)
        }
        subscribed = true; store.running = true; store.starting = false; store.failure = null
        store.append("tracking.health", JSONObject().put("state", "running").put("provider", provider).put("policyVersion", TrackingPolicy.VERSION), null)
        handler.removeCallbacks(heartbeat); handler.postDelayed(heartbeat, 120_000)
      } catch (error: Exception) {
        store.failure = if (error is SecurityException) "permission_denied" else "provider_unavailable"
        store.running = false
        stopSelf()
      }
    }
  }
  override fun onLocationChanged(location: Location) {
    synchronized(controlLock) {
      if (instance !== this || !store.running || location.elapsedRealtimeNanos == lastAcceptedNanos) return
      try {
        store.saveLocation(location, owner ?: return, shift ?: return)
        // Late native fixes remain historical evidence; latest selection uses source monotonic time.
        lastAcceptedNanos = maxOf(lastAcceptedNanos, location.elapsedRealtimeNanos)
      } catch (_: Exception) {
        store.failure = "location_not_saved_storage_pressure"
        try { store.append("tracking.gap", JSONObject().put("reason", "storage_pressure").put("at", TrackingStore.now()), null) } catch (_: Exception) { /* Status remains visibly failed even when the disk is full. */ }
        detach()
        stopSelf()
      }
    }
  }
  override fun onProviderDisabled(provider: String) {
    synchronized(controlLock) {
      if (ownsActiveShift()) providerDisabled(provider)
    }
  }
  private fun ownsActiveShift(): Boolean = instance === this && store.desired && store.account == owner && store.shift == shift
  private fun providerDisabled(provider: String) {
    if (store.failure == "provider_disabled" && !subscribed) return
    subscribed = false
    store.failure = "provider_disabled"
    try { store.append("tracking.health", JSONObject().put("state", "provider_disabled").put("provider", provider), null) } catch (_: Exception) { }
  }
  override fun onProviderEnabled(provider: String) {
    handler.post { synchronized(controlLock) {
      if (ownsActiveShift() && !subscribed && store.failure == "provider_disabled") subscribe()
    } }
  }
  @Deprecated("Platform callback retained for API 24 compatibility")
  override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
  private fun detach() {
    handler.removeCallbacksAndMessages(null)
    try { locations.removeUpdates(this) } catch (_: Exception) { }
    subscribed = false; store.running = false; store.starting = false
  }
  override fun onDestroy() {
    unregisterReceiver(providerChanges)
    synchronized(controlLock) {
      detach()
      if (instance === this) instance = null
      // desired remains true on OS interruption: next launch reports interrupted, never silently restarts.
    }
    worker.quitSafely()
    super.onDestroy()
  }
  companion object {
    val controlLock = Any()
    @Volatile private var instance: TrackingService? = null
    private const val CHANNEL = "matter-shift-capture-v1"
    private const val NOTIFICATION_ID = 4701
    private const val ACTION_STOP = "expo.modules.drivertracking.STOP"
    fun stop(context: Context, reason: String) {
      synchronized(controlLock) {
        instance?.detach()
        TrackingStore.get(context).end(reason)
        context.stopService(Intent(context, TrackingService::class.java))
      }
    }
  }
}
