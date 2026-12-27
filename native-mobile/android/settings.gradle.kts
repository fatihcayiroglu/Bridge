// The native Android client (ADR-0018). `:core` is the Kotlin side of rust/bridge-mobile and runs on any JVM;
// `:app` is the Compose app and needs the Android SDK. Without the SDK (`-Pbridge.coreOnly=true`) only `:core` is built.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "bridge-native-android"
include(":core")
if (providers.gradleProperty("bridge.coreOnly").orNull != "true") {
    include(":app")
}
