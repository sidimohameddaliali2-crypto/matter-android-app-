pub mod camera;
pub mod clipboard;
pub mod intents;
pub mod location;
pub mod notify;
pub mod perms;
pub mod photo;
pub mod qr;
pub mod system;

#[cfg(not(target_os = "android"))]
pub fn files_dir() -> std::path::PathBuf {
    std::env::temp_dir()
}

#[cfg(target_os = "android")]
mod jni_vm {
    use std::ffi::c_void;
    use std::sync::Mutex;

    use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
    use jni::{AttachGuard, JNIEnv, JavaVM};
    use slint::android::AndroidApp;

    struct VmState {
        /// Keeps the activity handle alive so `vm_as_ptr` stays valid.
        _app: AndroidApp,
        vm: JavaVM,
        /// Activity class loader, so worker threads can see app bridge classes.
        loader: Option<GlobalRef>,
    }

    static VM: Mutex<Option<VmState>> = Mutex::new(None);

    enum BridgeError {
        Jni(jni::errors::Error),
        Msg(String),
    }

    impl From<jni::errors::Error> for BridgeError {
        fn from(err: jni::errors::Error) -> Self {
            Self::Jni(err)
        }
    }

    /// Stores the process [`JavaVM`] so other modules can call the static bridges.
    pub fn install_android_app(app: AndroidApp) {
        // SAFETY: `vm_as_ptr` is the process JVM and stays valid for the activity lifetime.
        let vm = match unsafe { JavaVM::from_raw(app.vm_as_ptr().cast()) } {
            Ok(vm) => vm,
            Err(_) => return,
        };
        let loader = capture_loader(&vm, app.activity_as_ptr());
        if let Ok(mut guard) = VM.lock() {
            *guard = Some(VmState {
                _app: app,
                vm,
                loader,
            });
        }
    }

    fn capture_loader(vm: &JavaVM, activity_ptr: *mut c_void) -> Option<GlobalRef> {
        if activity_ptr.is_null() {
            return None;
        }
        let mut attached = vm.attach_current_thread().ok()?;
        let loaded = attached.with_local_frame(8, |env| {
            // SAFETY: `activity_as_ptr` is AndroidApp's global ref, still held by `app`.
            // `JObject` does not delete on drop, so this does not free that global.
            let activity = unsafe { JObject::from_raw(activity_ptr as jni::sys::jobject) };
            let called = env.call_method(
                &activity,
                "getClassLoader",
                "()Ljava/lang/ClassLoader;",
                &[],
            );
            let obj = called?.l()?;
            if obj.as_raw().is_null() {
                return Err(BridgeError::Msg("null classloader".to_string()));
            }
            Ok(env.new_global_ref(&obj)?)
        });
        match loaded {
            Ok(loader) => Some(loader),
            Err(_) => {
                let _ = attached.exception_clear();
                None
            }
        }
    }

    fn java_vm() -> Result<JavaVM, String> {
        let guard = VM.lock().map_err(|_| "vm lock poisoned".to_string())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "android vm not installed".to_string())?;
        let ptr = state.vm.get_java_vm_pointer();
        // SAFETY: wrapper drop does not destroy the process JVM.
        unsafe { JavaVM::from_raw(ptr) }.map_err(|err| err.to_string())
    }

    fn class_loader() -> Option<GlobalRef> {
        VM.lock().ok()?.as_ref()?.loader.clone()
    }

    /// Attaches this thread and runs `f` in a local frame so refs do not accumulate on `android_main`.
    pub(crate) fn with_env<T>(
        f: impl for<'local> FnOnce(&mut JNIEnv<'local>) -> Result<T, String>,
    ) -> Result<T, String> {
        let vm = java_vm()?;
        let mut attached: AttachGuard<'_> =
            vm.attach_current_thread().map_err(|err| err.to_string())?;
        // Clear a pending exception before popping the frame; PopLocalFrame is not exception-safe.
        let result = attached.with_local_frame(jni::DEFAULT_LOCAL_FRAME_CAPACITY, |env| {
            let result = f(env);
            if result.is_err() {
                let _ = env.exception_clear();
            }
            result.map_err(BridgeError::Msg)
        });
        match result {
            Ok(value) => Ok(value),
            Err(err) => Err(match err {
                BridgeError::Jni(err) => err.to_string(),
                BridgeError::Msg(msg) => msg,
            }),
        }
    }

    pub(crate) fn clear_on_err<T>(
        env: &JNIEnv<'_>,
        result: jni::errors::Result<T>,
    ) -> Result<T, String> {
        match result {
            Ok(value) => Ok(value),
            Err(err) => {
                let _ = env.exception_clear();
                Err(err.to_string())
            }
        }
    }

    pub(crate) fn java_string<'local>(
        env: &mut JNIEnv<'local>,
        text: &str,
    ) -> Result<JString<'local>, String> {
        let created = env.new_string(text);
        clear_on_err(env, created)
    }

    /// `FindClass` on an attached worker uses the system loader. Fall back to the Activity loader.
    pub(crate) fn bridge_class<'local>(
        env: &mut JNIEnv<'local>,
        slash_name: &str,
    ) -> Result<JClass<'local>, String> {
        match env.find_class(slash_name) {
            Ok(class) => Ok(class),
            Err(err) => {
                let _ = env.exception_clear();
                match load_class(env, slash_name) {
                    Ok(Some(class)) => Ok(class),
                    Ok(None) => Err(err.to_string()),
                    Err(load_err) => Err(load_err),
                }
            }
        }
    }

    fn load_class<'local>(
        env: &mut JNIEnv<'local>,
        slash_name: &str,
    ) -> Result<Option<JClass<'local>>, String> {
        let Some(loader) = class_loader() else {
            return Ok(None);
        };
        let dotted = slash_name.replace('/', ".");
        let name = java_string(env, &dotted)?;
        let called = env.call_method(
            loader.as_obj(),
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(name.as_ref())],
        );
        let value = clear_on_err(env, called)?;
        let obj = clear_on_err(env, value.l())?;
        if obj.as_raw().is_null() {
            return Ok(None);
        }
        Ok(Some(JClass::from(obj)))
    }

    pub(crate) fn object_to_string<'local>(
        env: &mut JNIEnv<'local>,
        obj: JObject<'local>,
    ) -> Result<Option<String>, String> {
        if obj.as_raw().is_null() {
            return Ok(None);
        }
        let jstr = JString::from(obj);
        let got = env.get_string(&jstr);
        let java_str = clear_on_err(env, got)?;
        Ok(Some(String::from(java_str)))
    }

    pub(crate) fn static_void(
        env: &mut JNIEnv<'_>,
        class_name: &str,
        method: &str,
        sig: &str,
        args: &[JValue<'_, '_>],
    ) -> Result<(), String> {
        let class = bridge_class(env, class_name)?;
        let called = env.call_static_method(class, method, sig, args);
        let value = clear_on_err(env, called)?;
        clear_on_err(env, value.v())
    }

    pub(crate) fn static_bool(
        env: &mut JNIEnv<'_>,
        class_name: &str,
        method: &str,
        sig: &str,
        args: &[JValue<'_, '_>],
    ) -> Result<bool, String> {
        let class = bridge_class(env, class_name)?;
        let called = env.call_static_method(class, method, sig, args);
        let value = clear_on_err(env, called)?;
        clear_on_err(env, value.z())
    }

    pub(crate) fn static_int(
        env: &mut JNIEnv<'_>,
        class_name: &str,
        method: &str,
        sig: &str,
        args: &[JValue<'_, '_>],
    ) -> Result<i32, String> {
        let class = bridge_class(env, class_name)?;
        let called = env.call_static_method(class, method, sig, args);
        let value = clear_on_err(env, called)?;
        clear_on_err(env, value.i())
    }

    pub(crate) fn static_string(
        env: &mut JNIEnv<'_>,
        class_name: &str,
        method: &str,
        sig: &str,
        args: &[JValue<'_, '_>],
    ) -> Result<Option<String>, String> {
        let class = bridge_class(env, class_name)?;
        let called = env.call_static_method(class, method, sig, args);
        let value = clear_on_err(env, called)?;
        let obj = clear_on_err(env, value.l())?;
        object_to_string(env, obj)
    }

    pub fn files_dir() -> std::path::PathBuf {
        let path = with_env(|env| {
            static_string(
                env,
                "com/matterapp/online/bridge/SystemBridge",
                "filesDir",
                "()Ljava/lang/String;",
                &[],
            )
        })
        .ok()
        .flatten()
        .filter(|path| !path.is_empty());
        match path {
            Some(path) => std::path::PathBuf::from(path),
            None => std::env::temp_dir(),
        }
    }
}

#[cfg(target_os = "android")]
pub use jni_vm::files_dir;
#[cfg(target_os = "android")]
pub use jni_vm::install_android_app;
#[cfg(target_os = "android")]
pub(crate) use jni_vm::{
    bridge_class, clear_on_err, java_string, static_bool, static_int, static_string, static_void,
    with_env,
};
