//! Fused-location bridge. Host builds return empty fixes. Android calls
//! `com.matterapp.online.bridge.LocationBridge` and never panics on failure.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fix {
    pub latitude: f64,
    pub longitude: f64,
    pub heading: Option<f64>,
}

#[cfg(not(target_os = "android"))]
mod imp {
    use super::Fix;

    pub fn request_permission() -> bool {
        false
    }

    pub fn has_permission() -> bool {
        false
    }

    pub fn current_fix(_timeout_ms: u64) -> Option<Fix> {
        None
    }

    pub fn start_watch(_time_interval_ms: u64, _min_distance_m: f32) {}

    pub fn stop_watch() {}

    pub fn poll_fix() -> Option<Fix> {
        None
    }
}

#[cfg(target_os = "android")]
mod imp {
    use std::sync::Mutex;

    use jni::errors::Error;
    use jni::objects::{GlobalRef, JClass, JDoubleArray, JObject, JValue, JValueOwned};
    use jni::{JNIEnv, JavaVM};

    use super::Fix;

    const BRIDGE: &str = "com/matterapp/online/bridge/LocationBridge";
    const BRIDGE_DOTS: &str = "com.matterapp.online.bridge.LocationBridge";

    struct State {
        /// Keeps the activity handle alive so its VM pointer and global ref stay valid.
        app: slint::android::AndroidApp,
        vm: JavaVM,
        /// Activity class loader. `FindClass` on a natively attached thread only sees
        /// the system loader, so app classes are resolved through this.
        loader: Option<GlobalRef>,
        class: Option<GlobalRef>,
    }

    static STATE: Mutex<Option<State>> = Mutex::new(None);

    pub fn install(app: slint::android::AndroidApp) {
        let vm_ptr = app.vm_as_ptr() as *mut jni::sys::JavaVM;
        // Safety: `vm_as_ptr` is the process JVM owned by this AndroidApp.
        let vm = match unsafe { JavaVM::from_raw(vm_ptr) } {
            Ok(vm) => vm,
            Err(_) => return,
        };
        let loaded = {
            let mut env = match vm.attach_current_thread() {
                Ok(env) => env,
                Err(_) => return,
            };
            let loaded = lookup_bridge(&mut env, app.activity_as_ptr());
            clear_exn(&env);
            loaded
        };
        let Some((class, loader)) = loaded else {
            return;
        };
        let mut slot = STATE.lock().unwrap_or_else(|err| err.into_inner());
        *slot = Some(State {
            app,
            vm,
            class,
            loader,
        });
    }

    pub fn request_permission() -> bool {
        call_bool("requestPermission")
    }

    pub fn has_permission() -> bool {
        call_bool("hasPermission")
    }

    pub fn current_fix(timeout_ms: u64) -> Option<Fix> {
        let timeout = i64::try_from(timeout_ms).unwrap_or(i64::MAX) as jni::sys::jlong;
        with_env(|env, class| {
            let value =
                env.call_static_method(class, "currentFix", "(J)[D", &[JValue::Long(timeout)])?;
            parse_fix(env, value)
        })
        .flatten()
    }

    pub fn start_watch(time_interval_ms: u64, min_distance_m: f32) {
        let interval = i64::try_from(time_interval_ms).unwrap_or(i64::MAX) as jni::sys::jlong;
        let _ = with_env(|env, class| {
            let value = env.call_static_method(
                class,
                "startWatch",
                "(JF)Z",
                &[JValue::Long(interval), JValue::Float(min_distance_m)],
            )?;
            let _started = value.z()?;
            Ok(())
        });
    }

    pub fn stop_watch() {
        let _ = with_env(|env, class| {
            env.call_static_method(class, "stopWatch", "()V", &[])?;
            Ok(())
        });
    }

    pub fn poll_fix() -> Option<Fix> {
        with_env(|env, class| {
            let value = env.call_static_method(class, "pollFix", "()[D", &[])?;
            parse_fix(env, value)
        })
        .flatten()
    }

    fn call_bool(method: &'static str) -> bool {
        with_env(|env, class| {
            let value = env.call_static_method(class, method, "()Z", &[])?;
            value.z()
        })
        .unwrap_or(false)
    }

    fn with_env<T>(f: impl FnOnce(&mut JNIEnv, &JClass) -> Result<T, Error>) -> Option<T> {
        // Copy the VM pointer and global refs out, then drop STATE. currentFix
        // blocks for seconds; the UI thread also needs this mutex for pollFix.
        let (vm_ptr, loader, class) = {
            let slot = STATE.lock().unwrap_or_else(|err| err.into_inner());
            let state = slot.as_ref()?;
            (
                state.vm.get_java_vm_pointer(),
                state.loader.clone(),
                state.class.clone(),
            )
        };
        // Safety: the pointer is the process JVM owned by the AndroidApp kept in STATE.
        // JavaVM has no Drop, so this copy does not destroy the VM.
        let vm = unsafe { JavaVM::from_raw(vm_ptr) }.ok()?;
        let mut env = match vm.attach_current_thread() {
            Ok(env) => env,
            Err(_) => return None,
        };

        let result = if let Some(loader) = loader.as_ref() {
            // Pop the frame so loadClass locals do not accumulate on the UI thread.
            let framed: Result<T, Error> = env.with_local_frame(8, |env| {
                let Some(class) = load_class(env, loader) else {
                    return Err(Error::NullPtr("LocationBridge"));
                };
                clear_exn(env);
                f(env, &class)
            });
            framed
        } else if let Some(class) = class.as_ref() {
            let class: &JClass = class.as_ref().into();
            f(&mut env, class)
        } else {
            return None;
        };

        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        result.ok()
    }

    fn lookup_bridge(
        env: &mut JNIEnv,
        activity_ptr: *mut std::ffi::c_void,
    ) -> Option<(Option<GlobalRef>, Option<GlobalRef>)> {
        let mut loader = None;
        if !activity_ptr.is_null() {
            // Safety: activity_as_ptr is an unowned global ref. Dropping the JObject must not delete it.
            let activity = unsafe { JObject::from_raw(activity_ptr as jni::sys::jobject) };
            if let Some(loader_obj) = class_loader(env, &activity) {
                let class = load_class(env, &loader_obj);
                if let Ok(global) = env.new_global_ref(&loader_obj) {
                    loader = Some(global);
                }
                if let Some(class) = class {
                    if let Ok(class_global) = env.new_global_ref(&class) {
                        clear_exn(env);
                        return Some((Some(class_global), loader));
                    }
                }
            }
            clear_exn(env);
        }
        let class = match env.find_class(BRIDGE) {
            Ok(class) => class,
            Err(_) => {
                clear_exn(env);
                return None;
            }
        };
        let class_global = match env.new_global_ref(&class) {
            Ok(global) => global,
            Err(_) => {
                clear_exn(env);
                return None;
            }
        };
        clear_exn(env);
        Some((Some(class_global), loader))
    }

    fn class_loader<'local>(
        env: &mut JNIEnv<'local>,
        activity: &JObject<'_>,
    ) -> Option<JObject<'local>> {
        let value =
            match env.call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[]) {
                Ok(value) => value,
                Err(_) => {
                    clear_exn(env);
                    return None;
                }
            };
        let loader = value.l().ok()?;
        if loader.as_raw().is_null() {
            None
        } else {
            Some(loader)
        }
    }

    fn load_class<'local>(
        env: &mut JNIEnv<'local>,
        loader: &JObject<'_>,
    ) -> Option<JClass<'local>> {
        let name = match env.new_string(BRIDGE_DOTS) {
            Ok(name) => name,
            Err(_) => {
                clear_exn(env);
                return None;
            }
        };
        let value = match env.call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::from(&name)],
        ) {
            Ok(value) => value,
            Err(_) => {
                clear_exn(env);
                return None;
            }
        };
        let class = match value.l() {
            Ok(class) => class,
            Err(_) => return None,
        };
        if class.as_raw().is_null() {
            None
        } else {
            Some(JClass::from(class))
        }
    }

    fn parse_fix(env: &mut JNIEnv, value: JValueOwned) -> Result<Option<Fix>, Error> {
        let obj = value.l()?;
        if obj.as_raw().is_null() {
            return Ok(None);
        }
        let array = JDoubleArray::from(obj);
        if env.get_array_length(&array)? < 3 {
            return Ok(None);
        }
        let mut buf = [0.0_f64; 3];
        env.get_double_array_region(&array, 0, &mut buf)?;
        Ok(Some(super::fix_from_array(buf)))
    }

    fn clear_exn(env: &JNIEnv) {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    }
}

#[cfg(any(test, target_os = "android"))]
fn fix_from_array(buf: [f64; 3]) -> Fix {
    Fix {
        latitude: buf[0],
        longitude: buf[1],
        heading: if buf[2] >= 0.0 { Some(buf[2]) } else { None },
    }
}

pub fn request_permission() -> bool {
    imp::request_permission()
}

pub fn has_permission() -> bool {
    imp::has_permission()
}

pub fn current_fix(timeout_ms: u64) -> Option<Fix> {
    imp::current_fix(timeout_ms)
}

pub fn start_watch(time_interval_ms: u64, min_distance_m: f32) {
    imp::start_watch(time_interval_ms, min_distance_m)
}

pub fn stop_watch() {
    imp::stop_watch()
}

pub fn poll_fix() -> Option<Fix> {
    imp::poll_fix()
}

#[cfg(target_os = "android")]
pub fn install(app: slint::android::AndroidApp) {
    imp::install(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negative_heading_is_unknown() {
        let unknown = fix_from_array([25.1, 55.2, -1.0]);
        assert!(unknown.heading.is_none());
        assert_eq!(unknown.latitude, 25.1);
        assert_eq!(unknown.longitude, 55.2);
        assert_eq!(fix_from_array([1.0, 2.0, 0.0]).heading, Some(0.0));
        assert_eq!(fix_from_array([1.0, 2.0, 90.0]).heading, Some(90.0));
    }

    #[test]
    #[cfg(not(target_os = "android"))]
    fn host_location_is_a_noop() {
        assert!(!request_permission());
        assert!(!has_permission());
        assert!(current_fix(12_000).is_none());
        assert!(current_fix(8_000).is_none());
        start_watch(4_000, 15.0);
        stop_watch();
        assert!(poll_fix().is_none());
    }
}
