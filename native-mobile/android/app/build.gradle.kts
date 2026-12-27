// The native Android app (ADR-0018). Identifier com.bridge.app.next until it replaces the Capacitor app (com.bridge.app),
// which it may only after every row of docs/mobile/NATIVE-PARITY.md and real devices.
// The core library for each phone processor comes from native-mobile/scripts/android-core.sh into src/main/jniLibs.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.bridge.mobile.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.bridge.app.next"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        // Only the ten languages of Bridge; no text of a library in an eleventh.
        resourceConfigurations += listOf("en", "tr", "es", "ru", "ja", "ko", "zh", "pt", "de", "fr")
    }

    buildTypes {
        // Plain HTTP only in the debug build, and there only to the emulator's computer and this device
        // (src/debug/res/xml/network_security.xml); the core refuses it to anything else in every build.
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = false
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    lint {
        warningsAsErrors = true
        // Every finding in the job's log, not only the first.
        textReport = true
        textOutput = file("stdout")
        abortOnError = true
        // Versions of the libraries are chosen on purpose and moved in one step with the version catalogue.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

dependencies {
    implementation(project(":core")) {
        // JNA as a plain jar has no library for Android; its Android archive below has.
        exclude(group = "net.java.dev.jna")
    }
    implementation("net.java.dev.jna:jna:${libs.versions.jna.get()}@aar")
    implementation(libs.coroutines.android)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.material.icons)
}
