package expo.modules.drivertracking

/** Pure rules: requested cadence is not a guarantee of received GPS fixes. */
object TrackingPolicy {
  const val VERSION = 2
  const val REQUEST_INTERVAL_MS = 15_000L
  const val MIN_UPDATE_DISTANCE_METRES = 0f
  // Two requested intervals allow scheduling jitter; older fixes stay unusable.
  const val MAX_FIX_AGE_MS = 30_000L
  const val MAX_EVIDENCE_ACCURACY_METRES = 100f
  const val MAX_READ_ROWS = 128
  const val DATABASE_BYTES = 32_000_000L
  const val HISTORY_BYTES = 24_000_000L
  // A live foreground service is not proof that its location listener works.
  fun subscriptionHealthy(running: Boolean, subscribed: Boolean, failure: String?): Boolean =
    running && subscribed && failure == null
  fun uploadState(recorded: String, pending: Long, blocked: Int): String = when {
    blocked > 0 -> "attention_required"
    pending > 0 && recorded == "acknowledged" -> "queued"
    else -> recorded
  }
  fun fixAgeMs(nowNanos: Long, fixNanos: Long): Long? =
    if (fixNanos <= 0 || nowNanos < fixNanos) null else (nowNanos - fixNanos) / 1_000_000
  fun validCoordinates(latitude: Double, longitude: Double): Boolean =
    latitude.isFinite() && longitude.isFinite() && latitude in -90.0..90.0 && longitude in -180.0..180.0
  fun evidenceIssue(ageMs: Long?, accuracy: Float): String? = when {
    ageMs == null || ageMs < 0 -> "invalid_fix_time"
    ageMs > MAX_FIX_AGE_MS -> "stale_fix"
    !accuracy.isFinite() || accuracy < 0 -> "accuracy_unavailable"
    accuracy > MAX_EVIDENCE_ACCURACY_METRES -> "poor_accuracy"
    else -> null
  }
  fun evidenceEligible(ageMs: Long?, accuracy: Float): Boolean = evidenceIssue(ageMs, accuracy) == null
}
