//! Proof JPEGs are compressed in Android BitmapFactory (inSampleSize) rather than the Rust image crate because the framework decoder downsamples without a full RGBA buffer in the Rust heap.

/// Resize width passed to `CameraBridge.compressProof`. Java scales only when the bitmap is wider.
pub const PROOF_MAX_WIDTH: i32 = 1200;
/// JPEG quality 75, matching expo-image-manipulator `compress: 0.75`.
pub const PROOF_JPEG_QUALITY: i32 = 75;

#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/CameraBridge";

// CameraBridge must reuse buffers; Rust must not hold the JPEG bytes after writing the path.
pub fn capture_jpeg() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            match crate::platform::static_string(
                env,
                CLASS,
                "captureJpeg",
                "()Ljava/lang/String;",
                &[],
            )? {
                Some(path) if !path.is_empty() => Ok(path),
                _ => Err("capture returned null".to_string()),
            }
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("android-only".to_string())
    }
}

pub fn compress_proof(source: &str, dest_dir: &str) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| {
            use jni::objects::JValue;
            let source = crate::platform::java_string(env, source)?;
            let dest_dir = crate::platform::java_string(env, dest_dir)?;
            let path = crate::platform::static_string(
                env,
                CLASS,
                "compressProof",
                "(Ljava/lang/String;Ljava/lang/String;II)Ljava/lang/String;",
                &[
                    JValue::Object(source.as_ref()),
                    JValue::Object(dest_dir.as_ref()),
                    JValue::Int(PROOF_MAX_WIDTH),
                    JValue::Int(PROOF_JPEG_QUALITY),
                ],
            )?;
            path.filter(|dest| !dest.is_empty())
                .ok_or_else(|| "compress returned null".to_string())
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (source, dest_dir);
        Err("android-only".to_string())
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

pub fn release() {
    #[cfg(target_os = "android")]
    {
        let _ = crate::platform::with_env(|env| {
            crate::platform::static_void(env, CLASS, "release", "()V", &[])
        });
    }
}
