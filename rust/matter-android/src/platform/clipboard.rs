#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/ClipboardBridge";

pub fn copy(text: &str) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            let text = crate::platform::java_string(env, text)?;
            crate::platform::static_void(
                env,
                CLASS,
                "copy",
                "(Ljava/lang/String;)V",
                &[jni::objects::JValue::Object(text.as_ref())],
            )
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = text;
        Err("android-only".to_string())
    }
}
