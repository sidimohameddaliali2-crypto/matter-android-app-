#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/ClipboardBridge";

pub fn copy(text: &str) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            let text = crate::platform::java_string(env, text)?;
            let copied = crate::platform::static_bool(
                env,
                CLASS,
                "copy",
                "(Ljava/lang/String;)Z",
                &[jni::objects::JValue::Object(text.as_ref())],
            )?;
            if copied {
                Ok(())
            } else {
                Err("clipboard copy failed".to_string())
            }
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = text;
        Err("android-only".to_string())
    }
}
