package expo.modules.drivertracking

import org.junit.Assert.*
import org.junit.Test

class TrackingPolicyTest {
  @Test fun failedLiveServiceCannotSkipSubscriptionRecovery() {
    assertFalse(TrackingPolicy.subscriptionHealthy(true, true, "provider_disabled"))
    assertFalse(TrackingPolicy.subscriptionHealthy(true, false, null))
    assertFalse(TrackingPolicy.subscriptionHealthy(false, true, null))
    assertFalse(TrackingPolicy.subscriptionHealthy(true, true, "permission_denied"))
    assertTrue(TrackingPolicy.subscriptionHealthy(true, true, null))
  }
  @Test fun pendingEvidenceCannotReuseAnEarlierAcknowledgedLabel() {
    assertEquals("queued", TrackingPolicy.uploadState("acknowledged", 3, 0))
    assertEquals("acknowledged", TrackingPolicy.uploadState("acknowledged", 0, 0))
    assertEquals("sign_in_required", TrackingPolicy.uploadState("sign_in_required", 3, 0))
    assertEquals("retry_pending", TrackingPolicy.uploadState("retry_pending", 3, 0))
    assertEquals("uploading", TrackingPolicy.uploadState("uploading", 3, 0))
    assertEquals("attention_required", TrackingPolicy.uploadState("acknowledged", 3, 1))
  }
  @Test fun monotonicAgeRejectsFutureOrMissingFix() {
    assertNull(TrackingPolicy.fixAgeMs(100, 101))
    assertNull(TrackingPolicy.fixAgeMs(100, 0))
    assertEquals(500L, TrackingPolicy.fixAgeMs(1_500_000_000, 1_000_000_000))
  }
  @Test fun evidenceRequiresFreshFiniteCoordinatesAndAccuracy() {
    assertTrue(TrackingPolicy.evidenceEligible(30_000, 100f))
    assertFalse(TrackingPolicy.evidenceEligible(30_001, 1f))
    assertFalse(TrackingPolicy.evidenceEligible(null, 1f))
    assertFalse(TrackingPolicy.evidenceEligible(-1, 1f))
    assertFalse(TrackingPolicy.evidenceEligible(1, Float.NaN))
    assertFalse(TrackingPolicy.validCoordinates(Double.NaN, 55.0))
    assertFalse(TrackingPolicy.validCoordinates(25.0, 181.0))
    assertTrue(TrackingPolicy.validCoordinates(25.0, 55.0))
  }
  @Test fun qualityProblemsRemainExplicitInsteadOfInventingFreshEvidence() {
    assertNull(TrackingPolicy.evidenceIssue(20_000, 10f))
    assertEquals("stale_fix", TrackingPolicy.evidenceIssue(165_000, 10f))
    assertEquals("poor_accuracy", TrackingPolicy.evidenceIssue(1_000, 500f))
    assertEquals("accuracy_unavailable", TrackingPolicy.evidenceIssue(1_000, Float.NaN))
    assertEquals("invalid_fix_time", TrackingPolicy.evidenceIssue(null, 10f))
  }
}
