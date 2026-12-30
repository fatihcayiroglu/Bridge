// The plugins are on one class path, here, so that Kotlin's sees Android's. The versions are those of
// gradle/libs.versions.toml (agp, kotlin); keep them equal. Without the Android SDK (-Pbridge.coreOnly=true) the
// Android plugin is left out and only :core is built.
buildscript {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.1.0")
        classpath("org.jetbrains.kotlin:compose-compiler-gradle-plugin:2.1.0")
        if (providers.gradleProperty("bridge.coreOnly").orNull != "true") {
            classpath("com.android.tools.build:gradle:8.7.3")
        }
    }
}
