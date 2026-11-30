#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/QrBridge";

pub fn start() {
    #[cfg(target_os = "android")]
    {
        // QrBridge.start returns boolean. A void signature will not resolve.
        let _ = crate::platform::with_env(|env| {
            crate::platform::static_bool(env, CLASS, "start", "()Z", &[])
        });
    }
}

pub fn stop() {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            crate::platform::static_void(env, CLASS, "stop", "()V", &[])
        });
    }
}

pub fn poll_code() -> Option<String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            crate::platform::static_string(env, CLASS, "pollCode", "()Ljava/lang/String;", &[])
        })
        .ok()
        .flatten()
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

pub fn set_torch(on: bool) {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            crate::platform::static_void(
                env,
                CLASS,
                "setTorch",
                "(Z)V",
                &[jni::objects::JValue::from(on)],
            )
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = on;
    }
}
