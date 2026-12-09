#!/usr/bin/env bash
set -euo pipefail

ROOT="/mnt/zoth-dev/zoth-vr-desk/quest-launcher"
OUT_APK="/mnt/zoth-dev/zoth-vr-desk/ZothSpatialDesk.apk"
BUILD_DIR="$ROOT/build"

# Locate Android SDK tools cleanly (Android/Sdk or Unity AndroidPlayer SDK)
if [ -d "/home/zoth/Android/Sdk/build-tools/35.0.0" ]; then
  BUILD_TOOLS="/home/zoth/Android/Sdk/build-tools/35.0.0"
  PLATFORM="/home/zoth/Android/Sdk/platforms/android-34/android.jar"
else
  BUILD_TOOLS="/home/zoth/Unity/Hub/Editor/6000.6.11f1/Editor/Data/PlaybackEngines/AndroidPlayer/SDK/build-tools/36.0.0"
  PLATFORM="/home/zoth/Unity/Hub/Editor/6000.6.11f1/Editor/Data/PlaybackEngines/AndroidPlayer/SDK/platforms/android-34/android.jar"
fi

if [ -x "/usr/lib/jvm/java-1.21.0-openjdk-amd64/bin/javac" ]; then
  JAVAC="/usr/lib/jvm/java-1.21.0-openjdk-amd64/bin/javac"
  KEYTOOL="/usr/lib/jvm/java-1.21.0-openjdk-amd64/bin/keytool"
else
  JAVAC="/home/zoth/Unity/Hub/Editor/6000.6.11f1/Editor/Data/PlaybackEngines/AndroidPlayer/OpenJDK/bin/javac"
  KEYTOOL="/home/zoth/Unity/Hub/Editor/6000.6.11f1/Editor/Data/PlaybackEngines/AndroidPlayer/OpenJDK/bin/keytool"
fi

KEYSTORE="$HOME/.android/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$HOME/.android"
  "$KEYTOOL" -genkey -v -keystore "$KEYSTORE" -storepass android -alias androiddebugkey \
    -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=ZothOS,O=NealFrazierTech,C=US"
fi

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/res" "$BUILD_DIR/gen" "$BUILD_DIR/classes"

"$BUILD_TOOLS/aapt2" compile --dir "$ROOT/res" -o "$BUILD_DIR/res/resources.zip"
"$BUILD_TOOLS/aapt2" link "$BUILD_DIR/res/resources.zip" \
  -I "$PLATFORM" \
  --manifest "$ROOT/AndroidManifest.xml" \
  --java "$BUILD_DIR/gen" \
  --min-sdk-version 29 \
  --target-sdk-version 34 \
  --version-code 100 \
  --version-name "1.0.0" \
  -o "$BUILD_DIR/res.apk" \
  --auto-add-overlay

"$JAVAC" -source 17 -target 17 -d "$BUILD_DIR/classes" \
  -cp "$PLATFORM" \
  $(find "$BUILD_DIR/gen" "$ROOT/java" -name "*.java")

"$BUILD_TOOLS/d8" --release --min-api 29 \
  --output "$BUILD_DIR/classes" \
  --lib "$PLATFORM" \
  $(find "$BUILD_DIR/classes" -name "*.class")

cp "$BUILD_DIR/res.apk" "$BUILD_DIR/unaligned.apk"
(cd "$BUILD_DIR/classes" && zip -uj "$BUILD_DIR/unaligned.apk" classes.dex)

"$BUILD_TOOLS/zipalign" -f -p 4 "$BUILD_DIR/unaligned.apk" "$BUILD_DIR/aligned.apk"
"$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" \
  --ks-pass pass:android \
  --key-pass pass:android \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --out "$OUT_APK" \
  "$BUILD_DIR/aligned.apk"

"$BUILD_TOOLS/apksigner" verify "$OUT_APK"
ls -lh "$OUT_APK"
