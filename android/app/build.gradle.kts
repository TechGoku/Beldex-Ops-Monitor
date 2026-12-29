import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
}

// ---------------------------------------------------------------------------------------------
// Build settings. Each one is read from, in this order:
//   -Pname=value on the command line (or gradle.properties) > android/local.properties > environment
//
//   monitorHost    MONITOR_HOST             optional. Host of ONE monitor ("monitor.example.com",
//                                           no https://). Skips the setup screen, opens links to
//                                           that host in the app and lets the browser hand
//                                           notifications to the app. Without it the app is
//                                           universal: it asks for the address on first launch.
//   applicationId  ANDROID_APPLICATION_ID   default io.beldex.opsmonitor. Another id installs
//                                           side by side. Must equal ANDROID_APP_PACKAGE on the monitor.
//   appName        ANDROID_APP_NAME         label under the launcher icon, default "Beldex Ops".
//   versionCode / versionName               default 10300 / 1.3.0.
// ---------------------------------------------------------------------------------------------

fun readProperties(name: String) = Properties().apply {
    val file = rootProject.file(name)
    if (file.isFile) file.inputStream().use { load(it) }
}

val localProperties = readProperties("local.properties")
val keystoreProperties = readProperties("keystore.properties")

fun setting(name: String, env: String): String? =
    (providers.gradleProperty(name).orNull
        ?: localProperties.getProperty(name)
        ?: providers.environmentVariable(env).orNull)
        ?.trim()?.takeIf { it.isNotEmpty() }

val hostPattern = Regex("^(?=.{1,253}(:|$))[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(:[0-9]{1,5})?$")

/** "monitor.example.com" or "monitor.example.com:8443"; null for the universal build. */
val monitorHost: String? = setting("monitorHost", "MONITOR_HOST")?.let { raw ->
    val host = raw.lowercase().removePrefix("https://").trimEnd('/')
    if (!hostPattern.matches(host)) {
        throw GradleException(
            "monitorHost \"$raw\" is not a host name. Give the host of your monitor only, " +
                "for example -PmonitorHost=monitor.example.com (https is implied)."
        )
    }
    host
}
val monitorOrigin: String? = monitorHost?.let { "https://${it.removeSuffix(":443")}" }

val appId: String = (setting("applicationId", "ANDROID_APPLICATION_ID") ?: "io.beldex.opsmonitor").also {
    if (!Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$").matches(it)) {
        throw GradleException("applicationId \"$it\" is not a valid Android application id (example: io.beldex.opsmonitor.staging).")
    }
}
val appLabel: String = setting("appName", "ANDROID_APP_NAME") ?: "Beldex Ops"

android {
    // Package of the code and of R; independent of the applicationId chosen above.
    namespace = "io.beldex.opsmonitor"
    compileSdk = 36
    // Newer than this plugin version's default (36.0.0); the plugin installs it when it is missing.
    buildToolsVersion = "36.1.0"

    defaultConfig {
        applicationId = appId
        minSdk = 24 // android-browser-helper's minimum
        targetSdk = 36
        versionCode = (setting("versionCode", "ANDROID_VERSION_CODE") ?: "10300").toInt()
        versionName = setting("versionName", "ANDROID_VERSION_NAME") ?: "1.3.0"

        manifestPlaceholders["appName"] = appLabel
        // Only referenced by src/pinned/AndroidManifest.xml.
        manifestPlaceholders["monitorHost"] = monitorHost?.substringBefore(':') ?: ""

        // "" = universal build: the setup screen asks for the address.
        buildConfigField("String", "DEFAULT_ORIGIN", "\"${monitorOrigin ?: ""}\"")

        if (monitorOrigin != null) {
            // The app's half of the Digital Asset Link. Quotes are escaped for the string resource.
            val statements = """[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"web","site":"$monitorOrigin"}}]"""
            resValue("string", "asset_statements", statements.replace("\"", "\\\""))
        }

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        // android/keystore.properties (git-ignored; see keystore.properties.example).
        if (keystoreProperties.getProperty("storeFile") != null) {
            create("release") {
                storeFile = rootProject.file(keystoreProperties.getProperty("storeFile"))
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword") ?: keystoreProperties.getProperty("storePassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Without keystore.properties the release build is left unsigned (app-release-unsigned.apk).
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
        resValues = true // asset_statements of a build for one monitor
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true // Robolectric inflates the real layouts and themes
        }
    }

    lint {
        // The address is typed in by the owner; there is no web host to check app links against.
        // IconDuplicates: the splash image and the legacy launcher icon are the same picture at two sizes.
        disable += setOf("AppLinkUrlError", "IconDuplicates")
        abortOnError = true
    }
}

// A build for one monitor additionally declares the link filter and the asset statement.
if (monitorHost != null) {
    androidComponents {
        onVariants { variant ->
            variant.sources.manifests.addStaticManifestFile("src/pinned/AndroidManifest.xml")
        }
    }
}

tasks.withType<Test>().configureEach {
    maxHeapSize = "768m"
}

tasks.withType<JavaCompile>().configureEach {
    options.compilerArgs.addAll(listOf("-Xlint:deprecation", "-Xlint:unchecked"))
}

dependencies {
    implementation(libs.androidbrowserhelper)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.core)

    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
}

if (keystoreProperties.getProperty("storeFile") == null) {
    tasks.matching { it.name == "assembleRelease" || it.name == "bundleRelease" }.configureEach {
        doFirst {
            logger.warn("No android/keystore.properties: the release build will NOT be signed. See android/README.md.")
        }
    }
}
