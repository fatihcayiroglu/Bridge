// The Kotlin side of rust/bridge-mobile: the bindings UniFFI writes from the compiled library (never by hand), and the
// little that only Kotlin needs. Its tests load the library built for this computer through JNA.
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("org.jetbrains.kotlin.jvm")
}

val rust: File = rootProject.projectDir.resolve("../../rust").canonicalFile
val hostLibrary: File = rust.resolve("target/debug/" + System.mapLibraryName("bridge_mobile"))
val generated = layout.buildDirectory.dir("generated/uniffi")

val buildHostCore by tasks.registering(Exec::class) {
    description = "Builds rust/bridge-mobile for this computer"
    workingDir = rust
    commandLine("cargo", "build", "--locked", "-p", "bridge-mobile")
    inputs.dir(rust.resolve("bridge-mobile/src"))
    inputs.dir(rust.resolve("bridge-net/src"))
    inputs.dir(rust.resolve("bridge-play/src"))
    outputs.file(hostLibrary)
}

val bindings by tasks.registering(Exec::class) {
    description = "Writes the Kotlin bindings of rust/bridge-mobile"
    dependsOn(buildHostCore)
    workingDir = rust
    val out = generated.get().asFile
    commandLine(
        "cargo", "run", "--locked", "-q", "-p", "bridge-mobile", "--features", "bindgen", "--bin", "uniffi-bindgen", "--",
        "generate", "--library", hostLibrary.absolutePath, "--language", "kotlin", "--out-dir", out.absolutePath, "--no-format",
    )
    inputs.file(hostLibrary)
    inputs.file(rust.resolve("bridge-mobile/uniffi.toml"))
    outputs.dir(out)
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        allWarningsAsErrors.set(false)
    }
    sourceSets.main {
        kotlin.srcDir(bindings)
    }
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

dependencies {
    // `api`: the generated classes name JNA's types. The app replaces this jar by JNA's Android archive.
    api(libs.jna)
    api(libs.coroutines.core)
    testImplementation(libs.junit.jupiter)
    testImplementation(libs.coroutines.test)
    testRuntimeOnly(libs.junit.launcher)
}

tasks.test {
    useJUnitPlatform()
    dependsOn(buildHostCore)
    systemProperty("jna.library.path", hostLibrary.parentFile.absolutePath)
    // A real server, when one is given (native-mobile.yml starts one): BRIDGE_DEV_URL, BRIDGE_DEV_USER, BRIDGE_DEV_PASSWORD.
    listOf("BRIDGE_DEV_URL", "BRIDGE_DEV_USER", "BRIDGE_DEV_PASSWORD").forEach { name ->
        System.getenv(name)?.let { environment(name, it) }
    }
    testLogging { events("passed", "failed", "skipped"); showStandardStreams = false }
}
