#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$ROOT")"
OUT_APK="${OUT_APK:-$REPO_ROOT/ZothSpatialDesk.apk}"
BUILD_DIR="$ROOT/build"
PORT="${ZOTH_VR_PORT:-8448}"

# Locate Android SDK cleanly (env vars -> ~/Android/Sdk -> Unity AndroidPlayer SDK)
SDK_ROOT="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
if [ -z "$SDK_ROOT" ]; then
  if [ -d "$HOME/Android/Sdk" ]; then
    SDK_ROOT="$HOME/Android/Sdk"
  else
    SDK_ROOT="$(find "$HOME/Unity/Hub/Editor" -maxdepth 5 -path '*/AndroidPlayer/SDK' -type d 2>/dev/null | head -n 1 || true)"
  fi
fi

if [ -z "$SDK_ROOT" ] || [ ! -d "$SDK_ROOT" ]; then
  echo "ERROR: Android SDK not found. Set ANDROID_SDK_ROOT or install Android SDK build-tools + android-34." >&2
  exit 1
fi

BUILD_TOOLS="$(find "$SDK_ROOT/build-tools" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort -V | tail -n 1 || true)"
PLATFORM="$SDK_ROOT/platforms/android-34/android.jar"
if [ ! -f "$PLATFORM" ]; then
  PLATFORM="$(find "$SDK_ROOT/platforms" -name "android.jar" 2>/dev/null | sort -V | tail -n 1 || true)"
fi

if [ -z "$BUILD_TOOLS" ] || [ ! -x "$BUILD_TOOLS/aapt2" ] || [ ! -f "$PLATFORM" ]; then
  echo "ERROR: Android build-tools (aapt2/d8/zipalign/apksigner) or android.jar missing under $SDK_ROOT" >&2
  exit 1
fi

if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
  JAVAC="$JAVA_HOME/bin/javac"
  KEYTOOL="$JAVA_HOME/bin/keytool"
elif [ -x "/usr/lib/jvm/java-1.21.0-openjdk-amd64/bin/javac" ]; then
  JAVAC="/usr/lib/jvm/java-1.21.0-openjdk-amd64/bin/javac"
  KEYTOOL="/usr/lib/jvm/java-1.21.0-openjdk-amd64/bin/keytool"
elif command -v javac >/dev/null 2>&1; then
  JAVAC="$(command -v javac)"
  KEYTOOL="$(command -v keytool)"
else
  echo "ERROR: JDK (javac/keytool) not found. Install OpenJDK 17+ or set JAVA_HOME." >&2
  exit 1
fi

KEYSTORE="${KEYSTORE:-$HOME/.android/debug.keystore}"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  "$KEYTOOL" -genkey -v -keystore "$KEYSTORE" -storepass android -alias androiddebugkey \
    -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=ZothOS,O=NealFrazierTech,C=US"
fi

# Resolve default host URLs from env overrides or local host LAN/Tailscale discovery
DEFAULT_WIFI_URL="${WIFI_URL:-}"
DEFAULT_TAILSCALE_URL="${TAILSCALE_URL:-}"
if [ -z "$DEFAULT_WIFI_URL" ]; then
  LAN_IP="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' | grep -v '^172\.17\.' | head -n 1 || true)"
  DEFAULT_WIFI_URL="https://${LAN_IP:-192.168.1.100}:${PORT}"
fi
if [ -z "$DEFAULT_TAILSCALE_URL" ]; then
  TS_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
  DEFAULT_TAILSCALE_URL="https://${TS_IP:-100.64.0.1}:${PORT}"
fi

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/res" "$BUILD_DIR/gen/tech/nullai/zothvrdesk" "$BUILD_DIR/classes"

cat > "$BUILD_DIR/gen/tech/nullai/zothvrdesk/BuildConfig.java" <<EOF
package tech.nullai.zothvrdesk;

public final class BuildConfig {
    public static final String DEFAULT_WIFI_URL = "${DEFAULT_WIFI_URL}";
    public static final String DEFAULT_TAILSCALE_URL = "${DEFAULT_TAILSCALE_URL}";
    public static final String DEFAULT_USB_URL = "https://127.0.0.1:${PORT}";
    public static final String VERSION_NAME = "3.0.0";
}
EOF

"$BUILD_TOOLS/aapt2" compile --dir "$ROOT/res" -o "$BUILD_DIR/res/resources.zip"
"$BUILD_TOOLS/aapt2" link "$BUILD_DIR/res/resources.zip" \
  -I "$PLATFORM" \
  --manifest "$ROOT/AndroidManifest.xml" \
  --java "$BUILD_DIR/gen" \
  --min-sdk-version 29 \
  --target-sdk-version 34 \
  --version-code 300 \
  --version-name "3.0.0" \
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
echo "Built Quest Launcher APK (Wi-Fi: $DEFAULT_WIFI_URL | Tailscale: $DEFAULT_TAILSCALE_URL)"
ls -lh "$OUT_APK"
