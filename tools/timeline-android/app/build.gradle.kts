plugins {
    id("com.android.application")
}

val companionBuild = providers.gradleProperty("companionBuild").orNull?.toInt()

android {
    namespace = "dev.incognitojam.timeline.companion"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.incognitojam.timeline.companion"
        minSdk = 33
        targetSdk = 36
        versionCode = companionBuild ?: 1
        versionName = companionBuild?.let { "android-$it" } ?: "0.1"
    }
    buildFeatures { buildConfig = true }
    buildTypes { getByName("debug") { versionNameSuffix = "-debug" } }
}

androidComponents {
    beforeVariants(selector().withBuildType("release")) { it.enable = companionBuild != null }
}

// CallLogTest compares the app's output with Timeline's parser fixture.
tasks.withType<Test>().configureEach {
    inputs.file("../../../src/platforms/phone/fixtures/companion-calls.xml")
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
