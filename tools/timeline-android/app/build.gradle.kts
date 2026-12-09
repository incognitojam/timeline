plugins {
    id("com.android.application")
}

android {
    namespace = "dev.incognitojam.timeline.companion"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.incognitojam.timeline.companion"
        minSdk = 33
        targetSdk = 36
        versionCode = 1
        versionName = "0.1"
    }
}

// Debug builds only: no release signing key exists.
androidComponents {
    beforeVariants(selector().withBuildType("release")) { it.enable = false }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
