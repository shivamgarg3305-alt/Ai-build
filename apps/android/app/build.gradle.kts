// EVIE Android shell: a Trusted Web Activity over the same PWA (docs/ANDROID.md).
// It contains no EVIE logic, no storage and no second sign-in: Chrome opens the
// web app with its own HttpOnly cookie session, CSP and CSRF checks unchanged.
import java.net.URI

plugins {
    id("com.android.application")
}

val origin: String = (project.findProperty("evie.origin") as String?) ?: "http://localhost:8787"
val originUri: URI = URI(origin)
require(originUri.scheme == "https" || originUri.scheme == "http") { "evie.origin must be an http(s) origin" }
require(originUri.path.isNullOrEmpty() || originUri.path == "/") { "evie.origin must be an origin with no path" }
require(originUri.scheme == "https" || originUri.host == "localhost") {
    "evie.origin must be https, or http://localhost for local development only"
}
val isReleaseTask = gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) }
require(!isReleaseTask || originUri.scheme == "https") { "A release build needs an https evie.origin" }

android {
    namespace = "app.evie.shell"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.evie.shell"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        manifestPlaceholders["evieHost"] = originUri.host
        manifestPlaceholders["evieScheme"] = originUri.scheme
        resValue("string", "evie_url", origin.trimEnd('/') + "/")
        // Digital Asset Links statement binding this app to the EVIE origin. Full
        // verification also needs /.well-known/assetlinks.json on that origin with the
        // signing key's fingerprint, which cannot exist until both are approved.
        resValue(
            "string",
            "asset_statements",
            "[{ \\\"relation\\\": [\\\"delegate_permission/common.handle_all_urls\\\"], " +
                "\\\"target\\\": { \\\"namespace\\\": \\\"web\\\", \\\"site\\\": \\\"${origin.trimEnd('/')}\\\" } }]",
        )
    }

    buildTypes {
        release {
            // Not signed here: a signing key and Play listing are not approved.
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.8.0")
}
