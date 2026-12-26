# Remove unreachable dependency code only. Keep readable crash traces, Android
# component names, WebView callbacks, private JNI fields and AIDL endpoints.
-dontobfuscate
-keep class com.dsharnessmobile.shell.** { *; }

# ShizukuProbe and ShizukuSupport also discover the API by name.
-keep class rikka.shizuku.** { *; }
-keep class moe.shizuku.** { *; }
