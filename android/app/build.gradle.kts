plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "in.abhedya.setu"
    compileSdk = 35
    defaultConfig {
        applicationId = "in.abhedya.setu"
        minSdk = 26
        targetSdk = 34
        versionCode = 3
        versionName = "0.3"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

// The screens are built from ../mobile first: npx vite build -c mobile/vite.config.ts
val screens = layout.projectDirectory.file("src/main/assets/www/index.html").asFile
tasks.named("preBuild") {
    doFirst { check(screens.exists()) { "Build the screens first: npx vite build -c mobile/vite.config.ts" } }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.9.3")
    // Play services brings an old Fragment that breaks permission results; this replaces it.
    implementation("androidx.fragment:fragment:1.8.5")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.android.gms:play-services-nearby:19.3.0")
}
