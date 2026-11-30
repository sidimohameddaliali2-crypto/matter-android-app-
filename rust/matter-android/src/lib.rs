//! Slint UI shell. Screen logic lives in `app`. Platform calls live in `platform`.

pub mod app;
pub mod platform;

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn android_main(app: slint::android::AndroidApp) {
    app::start_android(app);
}
