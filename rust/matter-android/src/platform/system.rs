pub use super::files_dir;

#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/SystemBridge";

pub fn vibrate(ms: u64) {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            crate::platform::static_void(
                env,
                CLASS,
                "vibrate",
                "(J)V",
                &[jni::objects::JValue::Long(ms as jni::sys::jlong)],
            )
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = ms;
    }
}

pub fn device_offset_minutes() -> i32 {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            crate::platform::static_int(env, CLASS, "deviceOffsetMinutes", "()I", &[])
        })
        .unwrap_or(0)
    }
    #[cfg(not(target_os = "android"))]
    {
        0
    }
}

pub fn local_hour() -> u32 {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            crate::platform::static_int(env, CLASS, "localHour", "()I", &[])
        })
        .unwrap_or(0)
        .max(0) as u32
    }
    // Host has no zone database. A coarse UTC hour still lets a greeting change through the day.
    #[cfg(not(target_os = "android"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        ((secs / 3600) % 24) as u32
    }
}
