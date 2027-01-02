# BLASTI release R8 rules (gradual safe shrinking enabled in 0.8.40+).
#
# Phase 1 R8 hardening:
#   - Code SHRINKING is now ENABLED (strips unused library/dead bytecode to
#     reduce APK/AAB size).
#   - Keep -dontobfuscate and -dontoptimize temporarily so stack traces remain
#     100% readable and zero reflective bridges break until physical-device
#     verification completes; Phase 2 can remove them for full obfuscation.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,Exceptions

# App code & native Capacitor plugins (direct + play flavors)
-keep class com.blasti.dz.** { *; }

# Capacitor & Cordova bridge stack + third-party plugins
-keep class com.getcapacitor.** { *; }
-keep class * extends com.getcapacitor.Plugin { *; }
-keep class com.capacitorjs.** { *; }
-keep class org.apache.cordova.** { *; }
-keep class * extends org.apache.cordova.CordovaPlugin { *; }
-keep class com.capgo.** { *; }
-keep class ee.forgr.** { *; }
-keep @android.webkit.JavascriptInterface class * { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Firebase / Google Play Services / AndroidX reflective entrypoints
-keep class com.google.firebase.** { *; }
-keep class com.google.android.gms.** { *; }
-keep class androidx.core.app.CoreComponentFactory { *; }
-keep class androidx.biometric.** { *; }
-keep class org.json.** { *; }

# Keep readable stack traces and conservative bytecode optimization until
# physical Android 14+ verification approves full obfuscation.
-dontoptimize
-dontobfuscate
