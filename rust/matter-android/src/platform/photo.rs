#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/PhotoBridge";

/// Host returns false. There is no gallery outside Android, and a host `true` would hide a skipped save.
pub fn save_to_gallery(path: &str) -> bool {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            let path = crate::platform::java_string(env, path)?;
            crate::platform::static_bool(
                env,
                CLASS,
                "saveToGallery",
                "(Ljava/lang/String;)Z",
                &[jni::objects::JValue::Object(path.as_ref())],
            )
        })
        .unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = path;
        false
    }
}
