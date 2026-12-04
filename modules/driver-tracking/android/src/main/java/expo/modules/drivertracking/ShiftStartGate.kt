package expo.modules.drivertracking

import android.app.Activity
import android.os.Looper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

internal object ShiftStartGate {
  fun requireResumed(activity: Activity?) {
    check(Looper.myLooper() == Looper.getMainLooper()) { "Shift start must be checked on the main thread" }
    // Permission/system windows can take focus without backgrounding a resumed activity.
    // Read lifecycle and start the service in the same main-thread turn; never queue a
    // start for a future resume after the driver leaves the app.
    check(activity != null && !activity.isFinishing && !activity.isDestroyed &&
      (activity as? LifecycleOwner)?.lifecycle?.currentState == Lifecycle.State.RESUMED) {
      "Return to Profile and tap Start shift again when the app is open"
    }
  }
}
