package expo.modules.drivertracking

import android.app.Activity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** Eligibility regression only: no real service, provider, account, database or network. */
@RunWith(AndroidJUnit4::class)
class ShiftStartGateInstrumentedTest {
  private class TestActivity : Activity(), LifecycleOwner {
    val registry = LifecycleRegistry(this)
    override val lifecycle: Lifecycle get() = registry
  }

  @Test fun resumedActivityWithoutWindowFocusIsEligible() {
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val activity = TestActivity()
      activity.registry.currentState = Lifecycle.State.RESUMED
      assertFalse(activity.hasWindowFocus())
      ShiftStartGate.requireResumed(activity)
    }
  }

  @Test fun pausedStoppedDestroyedAndMissingActivitiesAreRejected() {
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      for (state in listOf(Lifecycle.State.STARTED, Lifecycle.State.CREATED, Lifecycle.State.DESTROYED)) {
        val activity = TestActivity()
        activity.registry.currentState = Lifecycle.State.RESUMED
        activity.registry.currentState = state
        expectRejected { ShiftStartGate.requireResumed(activity) }
      }
      expectRejected { ShiftStartGate.requireResumed(null) }
    }
  }

  @Test fun checkingFromWorkerThreadIsRejected() {
    expectRejected { ShiftStartGate.requireResumed(null) }
  }

  private fun expectRejected(block: () -> Unit) {
    try { block(); fail("Ineligible shift start must be rejected") }
    catch (expected: IllegalStateException) { assertNotNull(expected.message) }
  }
}
