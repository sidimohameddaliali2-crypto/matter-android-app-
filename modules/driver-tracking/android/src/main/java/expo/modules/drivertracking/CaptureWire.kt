package expo.modules.drivertracking

import org.json.JSONObject
import org.json.JSONArray

/** Explicit wire contract: local paths and opaque business payloads never leave the journal. */
object CaptureWire {
  const val API = "https://staging.matterapp.online/api"
  const val PACKAGE = "com.matterapp.online.staging.pr2pr4"
  const val MAX_BATCH_BYTES = 60 * 1024
  fun requireDestination(packageName: String, api: String) {
    require(packageName == PACKAGE && api == API) { "Capture uploads require the approved staging package and exact API URL" }
  }
  private val photoKeys = setOf("schemaVersion", "eventId", "photoId", "accountId", "deliveryId", "capturedAt", "captureCompletedAt", "shiftId", "bootSessionId", "contextObservedAt", "contextObservedElapsedRealtimeNs", "captureLocation", "byteSize", "contentMd5", "contentSha256", "localSavedAt", "acceptedAt")
  private val actionKeys = setOf("eventId", "eventType", "accountId", "resourceId", "deliveryId", "bagId", "actionAt")
  private val actionPayloadKeys = setOf("status", "photoId", "photoIds", "locationEventId", "locationEventIds", "bagId", "verified", "qrSkipped", "proofType", "deliveryMethod", "reasonCode", "scannedAt")
  private val locationKeys = setOf("latitude", "longitude", "fixAt", "fixElapsedRealtimeNs", "observedElapsedRealtimeNs", "ageAtCaptureMs", "accuracy", "qualityFlags", "provider", "mocked", "speedMps", "heading", "reason", "rawLatitude", "rawLongitude")
  private val healthKeys = setOf("state", "reason", "at", "provider", "providerEnabled", "desiredActive", "permissionState", "pendingCount", "oldestPendingAt", "lastFixAt", "lastAcknowledgedAt", "policyVersion")
  private fun select(source: JSONObject, keys: Set<String>): JSONObject = JSONObject().also { out ->
    keys.forEach { if (source.has(it)) out.put(it, source.get(it)) }
  }
  fun event(original: JSONObject, sequence: String): JSONObject {
    val value = select(original, setOf("schemaVersion", "eventId", "eventType", "accountId", "installationId", "shiftId", "bootSessionId", "localQueuedAt"))
    val source = original.getJSONObject("data")
    val kind = original.getString("eventType")
    val data = when (kind) {
      "photo.captured" -> select(source, photoKeys).apply {
        source.optJSONObject("captureLocation")?.let { location ->
          val selected = select(location, setOf("status", "reason", "latitude", "longitude", "fixAt", "accuracyM", "ageMs", "provider", "fixElapsedRealtimeNs", "mocked", "qualityFlags"))
          location.optJSONObject("lastKnownFix")?.let { selected.put("lastKnownFix", select(it, setOf("latitude", "longitude", "fixAt", "accuracyM"))) }
          put("captureLocation", selected)
        }
      }
      "delivery.completion_requested", "delivery.status_requested", "bag.return_requested" -> select(source, actionKeys).apply {
        put("payload", select(source.optJSONObject("payload") ?: JSONObject(), actionPayloadKeys))
      }
      "location.observed", "location.rejected" -> select(source, locationKeys)
      "tracking.health" -> select(source, healthKeys)
      "shift.started", "shift.stopped" -> select(source, setOf("requestedAt", "actionAt", "state", "reason"))
      "tracking.gap" -> select(source, setOf("reason", "at", "startAt", "endAt", "state"))
      else -> throw IllegalArgumentException("Unsupported capture event")
    }
    return value.put("sequence", sequence).put("data", data)
  }
  data class Receipt(val accepted: List<String>, val rejected: Map<String, String>, val retryable: List<String>)
  fun receipt(response: JSONObject, sent: Set<String>): Receipt {
    require(response.optBoolean("success")) { "Capture receipt was unsuccessful" }
    val data = response.getJSONObject("data")
    require(data.optBoolean("ledgerOnly") && data.has("deliveryStateApplied") && !data.getBoolean("deliveryStateApplied")) { "Unexpected capture receipt contract" }
    require(data.has("accepted") && data.has("rejected") && data.has("retryable")) { "Incomplete capture receipt" }
    val seen = mutableSetOf<String>()
    fun entries(name: String): List<JSONObject> {
      val list = data.getJSONArray(name)
      require(list.length() <= sent.size) { "Oversized capture receipt" }
      return (0 until list.length()).map { list.getJSONObject(it) }.onEach {
        val id = it.getString("eventId")
        require(id in sent && seen.add(id)) { "Unknown or duplicate receipt identity" }
      }
    }
    val accepted = entries("accepted").map { it.getString("eventId") }
    val rejected = entries("rejected").associate { it.getString("eventId") to it.getString("reason").take(100) }
    val retryable = entries("retryable").map { it.getString("eventId") }
    require(seen == sent) { "Capture receipt omitted event identities" }
    return Receipt(accepted, rejected, retryable)
  }
}
