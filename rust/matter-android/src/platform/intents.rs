#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/IntentBridge";

pub fn can_open(url: &str) -> bool {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            let url = crate::platform::java_string(env, url)?;
            crate::platform::static_bool(
                env,
                CLASS,
                "canOpen",
                "(Ljava/lang/String;)Z",
                &[jni::objects::JValue::Object(url.as_ref())],
            )
        })
        .unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = url;
        false
    }
}

pub fn open_url(url: &str) -> bool {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            let url = crate::platform::java_string(env, url)?;
            crate::platform::static_bool(
                env,
                CLASS,
                "open",
                "(Ljava/lang/String;)Z",
                &[jni::objects::JValue::Object(url.as_ref())],
            )
        })
        .unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = url;
        false
    }
}

pub fn google_maps_url(lat: f64, lng: f64) -> String {
    format!("https://www.google.com/maps/search/?api=1&query={lat},{lng}")
}

/// Coordinates win over `address`. An empty address with no coordinates yields `""`.
pub fn two_gis_url(lat: Option<(f64, f64)>, address: Option<&str>) -> String {
    if let Some((lat, lng)) = lat {
        return format!("https://2gis.ae/search/{lat},{lng}");
    }
    match address {
        Some(address) if !address.is_empty() => {
            format!("https://2gis.ae/search/{}", percent_encode(address))
        }
        _ => String::new(),
    }
}

/// RFC 3986 unreserved characters stay literal. Everything else, including space, is `%HH`.
fn percent_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0x0f) as usize] as char);
            }
        }
    }
    out
}
