# JNA finds its structures and callbacks by reflection, and the bindings UniFFI writes are called by name from Rust.
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-keep class com.bridge.core.** { *; }
-dontwarn java.awt.**
