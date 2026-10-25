import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// Build-time settings: from local.properties (gitignored) or -P on the command line.
//   vrfleet.serverUrl=ws://192.168.1.10:8080/ws/device
//   vrfleet.enrolmentSecret=<from server/data/dev-secrets.json or the server's ENROLMENT_SECRET>
val local = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun setting(name: String, default: String): String =
    (project.findProperty(name) as String?) ?: local.getProperty(name) ?: default

android {
    namespace = "io.github.fenlor.vrfleet.agent"
    compileSdk = 35
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "io.github.fenlor.vrfleet.agent"
        minSdk = 29
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"

        buildConfigField("String", "SERVER_URL", "\"${setting("vrfleet.serverUrl", "ws://127.0.0.1:8080/ws/device")}\"")
        buildConfigField("String", "ENROLMENT_SECRET", "\"${setting("vrfleet.enrolmentSecret", "")}\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.media3:media3-exoplayer:1.8.0")
    implementation("androidx.media3:media3-ui:1.8.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:okhttp:4.12.0")
}
