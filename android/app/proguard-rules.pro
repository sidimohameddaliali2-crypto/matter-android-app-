# minifyEnabled is false for debug and release so JNI class names stay put.
# If minify is turned on later, these keeps are the bridge Rust calls.

-keep class com.matterapp.online.MatterActivity { *; }
-keep class com.matterapp.online.bridge.** { *; }
