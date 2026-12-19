# BLASTI release R8 rules (0.7.05).
#
# WHY PASS-THROUGH: 7004 shipped with minifyEnabled false, so Play Console
# flagged "App Bundle has no deobfuscation file" (no mapping.txt). Turning
# real shrinking on for a Capacitor WebView app without device testing risks
# stripping reflective plugin bridges. These rules run R8 in pass-through
# mode instead:
#   - mapping.txt is still emitted (identity mapping — the app was never
#     obfuscated before, so stack traces stay human-readable),
#   - the produced bytecode is behaviorally identical to the old unminified
#     build (nothing removed, renamed, or rewritten),
#   - the Play Console warning clears because the deobfuscation file exists.
# Enable real -optimization / shrinking per-release ONLY after device tests.
#
# Belt-and-suspenders keeps for the Capacitor bridge stack (the runtime AAR
# and most plugins already ship consumer rules; these make the pass-through
# contract explicit and survive future plugin changes):
-keep class com.getcapacitor.** { *; }
-keep class * extends com.getcapacitor.Plugin { *; }
-keep class org.apache.cordova.** { *; }
-keep class * extends org.apache.cordova.CordovaPlugin { *; }
-keep class com.capgo.** { *; }
-keep class ee.forgr.** { *; }
-keep @android.webkit.JavascriptInterface class * { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# R8 pass-through — the three donts below are THE contract of this release:
-dontshrink
-dontoptimize
-dontobfuscate
