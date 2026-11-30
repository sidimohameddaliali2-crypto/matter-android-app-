#[cfg(target_os = "android")]
const CLASS: &str = "com/matterapp/online/bridge/SystemBridge";

pub fn request(names: &[&str]) -> bool {
    #[cfg(target_os = "android")]
    {
        crate::platform::with_env(|env| request_android(env, names)).unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = names;
        false
    }
}

#[cfg(target_os = "android")]
fn request_android(env: &mut jni::JNIEnv<'_>, names: &[&str]) -> Result<bool, String> {
    use jni::objects::{JObject, JValue};
    use jni::sys::jsize;

    let found = env.find_class("java/lang/String");
    let string_class = crate::platform::clear_on_err(env, found)?;
    let empty = JObject::null();
    let created = env.new_object_array(names.len() as jsize, string_class, &empty);
    let array = crate::platform::clear_on_err(env, created)?;
    for (index, name) in names.iter().enumerate() {
        let value = crate::platform::java_string(env, name)?;
        let set = env.set_object_array_element(&array, index as jsize, &value);
        crate::platform::clear_on_err(env, set)?;
    }
    let class = crate::platform::bridge_class(env, CLASS)?;
    let array_obj: &JObject<'_> = array.as_ref();
    let called = env.call_static_method(
        class,
        "requestPermissions",
        "([Ljava/lang/String;)Z",
        &[JValue::Object(array_obj)],
    );
    let value = crate::platform::clear_on_err(env, called)?;
    crate::platform::clear_on_err(env, value.z())
}
