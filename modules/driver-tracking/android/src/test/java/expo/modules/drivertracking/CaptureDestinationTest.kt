package expo.modules.drivertracking

import org.junit.Assert.*
import org.junit.Test

class CaptureDestinationTest {
  @Test fun exactStagingDestinationAndPackageAreRequired() {
    CaptureWire.requireDestination("com.matterapp.online.staging.pr2pr4", "https://staging.matterapp.online/api")
    val rejected = listOf("https://matterapp.online/api", "http://staging.matterapp.online/api",
      "https://staging.matterapp.online:443/api", "https://staging.matterapp.online/api/",
      "https://staging.matterapp.online.evil.invalid/api", "https://other.matterapp.online/api",
      "https://user@staging.matterapp.online/api", "https://staging.matterapp.online/api?token=secret")
    rejected.forEach { url ->
      try { CaptureWire.requireDestination(CaptureWire.PACKAGE, url); fail("Accepted unapproved destination") }
      catch (_: IllegalArgumentException) { }
    }
    try { CaptureWire.requireDestination("com.matterapp.online", CaptureWire.API); fail("Production package accepted") }
    catch (_: IllegalArgumentException) { }
  }
}
