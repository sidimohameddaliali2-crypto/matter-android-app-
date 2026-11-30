#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/NotifyBridge";

pub fn ensure_channel() {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            crate::platform::static_void(env, CLASS, "ensureChannel", "()V", &[])
        });
    }
}

pub fn request_permission() -> bool {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            crate::platform::static_bool(env, CLASS, "requestPermission", "()Z", &[])
        })
        .unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

pub fn show_local(title: &str, body: &str, type_str: &str, count: i32) {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            use jni::objects::JValue;
            let title = crate::platform::java_string(env, title)?;
            let body = crate::platform::java_string(env, body)?;
            let type_str = crate::platform::java_string(env, type_str)?;
            // Java returns boolean. The signature must be Z or JNI throws NoSuchMethodError.
            let _posted = crate::platform::static_bool(
                env,
                CLASS,
                "showLocal",
                "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;I)Z",
                &[
                    JValue::Object(title.as_ref()),
                    JValue::Object(body.as_ref()),
                    JValue::Object(type_str.as_ref()),
                    JValue::Int(count),
                ],
            )?;
            Ok(())
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (title, body, type_str, count);
    }
}

pub fn poll_tap() -> Option<serde_json::Value> {
    #[cfg(target_os = "android")]
    {
        let raw = crate::platform::with_env(|env| {
            crate::platform::static_string(env, CLASS, "pollTap", "()Ljava/lang/String;", &[])
        })
        .ok()
        .flatten()?;
        let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
        if value.is_null() {
            None
        } else {
            Some(value)
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

pub fn current_token() -> Option<String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            crate::platform::static_string(env, CLASS, "currentToken", "()Ljava/lang/String;", &[])
        })
        .ok()
        .flatten()
        .filter(|token| !token.is_empty())
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

pub fn set_token(token: &str) {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            let token = crate::platform::java_string(env, token)?;
            crate::platform::static_void(
                env,
                CLASS,
                "setToken",
                "(Ljava/lang/String;)V",
                &[jni::objects::JValue::Object(token.as_ref())],
            )
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = token;
    }
}
