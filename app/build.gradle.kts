plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }
android {
    namespace = "com.c3.patrol"
    compileSdk = 34
    defaultConfig { applicationId = "com.c3.patrol"; minSdk = 29; targetSdk = 34; versionCode = 9; versionName = "0.10" }
    buildTypes { release { isMinifyEnabled = false } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }

}
dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
