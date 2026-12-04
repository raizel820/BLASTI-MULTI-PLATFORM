#!/usr/bin/env bash
#
# BLASTI — ONE-COMMAND Android build-environment bootstrap for the VPS.
#
#   bash scripts/setup-android-build-env.sh
#
# WHY THIS EXISTS (0.6.136)
#   The server-side release builder (Admin → Public Apps Settings → App
#   Signing → "Build on server") needs THREE things the bare VPS does not
#   ship: a JDK 17+ (which ALSO provides `keytool` — the keystore checker —
#   and the JVM Gradle runs on), the Android SDK (platform-tools, android-36
#   platform, build-tools), and the env wiring so every consumer finds them
#   (the API server process, scripts/gradle.js, app-signing verification).
#   Running the build without them fails exactly like build-1796111598988:
#   "[gradle] No JDK found." / "keytool is not available on the server."
#
# WHAT IT DOES (idempotent — safe to re-run any time):
#   1. Reuses an existing JDK 17–24 when one is already installed (apt/dnf/
#      Android Studio JBR/~/.blasti/jdk all recognized — the admin's JDK 21 is
#      detected and KEPT; among several candidates the newest 17–24 wins);
#      otherwise installs one via the system package manager (21 preferred,
#      17 fallback), falling back to a user-local Eclipse Temurin 21 tarball
#      when there is no root/sudo. keytool ships INSIDE the JDK.
#   2. Reuses an existing Android SDK when ANDROID_HOME / ~/Android/Sdk /
#      /opt/android-sdk looks valid; otherwise downloads Google's
#      cmdline-tools and sdkmanager-installs platform-tools +
#      platforms;android-36 + build-tools into ~/.blasti/android-sdk
#      (no root needed), accepting all licenses.
#   3. Writes <repo>/.android-env.json (JAVA_HOME, ANDROID_HOME, keytool,
#      sdkmanager paths) — THE file every BLASTI consumer reads to find the
#      toolchain even when the API process was started without those env
#      vars (systemd, no login shell).
#   4. Writes apps/mobile/android/local.properties (sdk.dir) when missing.
#   5. (0.6.140) ARM64 hosts: pre-provisions the AAPT2 emulation stack
#      (qemu-user-static + the x86_64 glibc runtime via multiarch on Debian /
#      arch:all cross packages on Ubuntu) so a release build never gambles
#      on build-time apt — gradle.js re-checks and stays the fallback.
#
# SECURITY: this script installs only public build tooling (Adoptium JDK,
# Google cmdline-tools). It NEVER touches the signing keystore, the signing
# config, or any secret — those stay where app-signing.ts put them.
#
set -u

# ─── Layout ──────────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ANDROID_DIR="${BLASTI_ANDROID_DIR:-$REPO_ROOT/apps/mobile/android}"
BLASTI_TOOLING="${HOME}/.blasti"
JDK_DIR="$BLASTI_TOOLING/jdk"
SDK_DIR="$BLASTI_TOOLING/android-sdk"
ENV_JSON="$REPO_ROOT/.android-env.json"

log()  { printf '\033[1;36m[android-env]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[android-env]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[android-env]\033[0m %s\n' "$*" >&2; exit 1; }

# ─── Primitives ──────────────────────────────────────────────────────────────
SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

fetch() { # fetch <url> <out>
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --retry-delay 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 -O "$2" "$1"
  else
    return 97
  fi
}

unzip_to() { # unzip_to <zip> <destDir>
  local zip="$1" dest="$2"
  mkdir -p "$dest"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$zip" -d "$dest"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$zip" "$dest" <<'PYEOF'
import sys, zipfile, os
zip_path, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zip_path) as z:
    z.extractall(dest)
PYEOF
  else
    return 98
  fi
}

java_version_of() { # java_version_of <javaHome> → major version, 0 when unknown
  local rel="$1/release"
  if [ -r "$rel" ]; then
    local v
    v="$(sed -n 's/^JAVA_VERSION="\([0-9]*\).*/\1/p' "$rel" | head -1)"
    [ -n "$v" ] && { echo "$v"; return; }
  fi
  local exe="$1/bin/java"
  [ -x "$exe" ] || { echo 0; return; }
  "$exe" -version 2>&1 | head -1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' || echo 0
}

looks_like_sdk() {
  [ -n "$1" ] && { [ -d "$1/platform-tools" ] || [ -d "$1/platforms" ] || [ -d "$1/build-tools" ]; }
}

# ─── STEP 1: JDK 17–24 (provides java, javac AND keytool) ───────────────────
# 0.6.137 — the VPS standard is JDK 21 (admin-installed; Gradle 8.14 runs on
# 17–24 and AGP 8.13 requires 17+). When several valid JDKs coexist, the
# NEWEST 17–24 wins so an existing 21 is never shadowed by an older 17.
RESOLVED_JAVA_HOME=""
RESOLVED_JAVA_VER=0

# 1a. Env var already valid?
if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ] && [ -x "$JAVA_HOME/bin/keytool" ]; then
  RESOLVED_JAVA_HOME="$JAVA_HOME"
  RESOLVED_JAVA_VER="$(java_version_of "$JAVA_HOME")"
  log "Reusing JAVA_HOME from environment: $JAVA_HOME (JDK ${RESOLVED_JAVA_VER:-?})"
fi

# 1b. Scan the usual Linux locations for the NEWEST JDK in the 17–24 range.
if [ -z "$RESOLVED_JAVA_HOME" ]; then
  CANDIDATE_ROOTS="/usr/lib/jvm /opt/java /usr/java $JDK_DIR /opt/android-studio/jbr /usr/local/android-studio/jbr $HOME/.sdkman/candidates/java"
  for root in $CANDIDATE_ROOTS; do
    [ -d "$root" ] || continue
    for dir in "$root"/*; do
      [ -d "$dir" ] || continue
      [ -x "$dir/bin/java" ] || continue
      ver="$(java_version_of "$dir")"
      if [ "${ver:-0}" -ge 17 ] 2>/dev/null && [ "${ver:-0}" -le 24 ] 2>/dev/null \
         && [ "${ver:-0}" -gt "${RESOLVED_JAVA_VER:-0}" ] 2>/dev/null \
         && [ -x "$dir/bin/keytool" ]; then
        RESOLVED_JAVA_HOME="$dir"
        RESOLVED_JAVA_VER="$ver"
      fi
    done
  done
  [ -n "$RESOLVED_JAVA_HOME" ] && log "Found existing JDK $RESOLVED_JAVA_VER at: $RESOLVED_JAVA_HOME (keeping the admin-installed JDK)."
fi

# 1c. Install a JDK via the system package manager (21 preferred, 17 fallback).
if [ -z "$RESOLVED_JAVA_HOME" ]; then
  if command -v apt-get >/dev/null 2>&1; then
    log "Installing OpenJDK 21 via apt (this may take a minute)…"
    $SUDO apt-get update -y >/dev/null 2>&1 || true
    if $SUDO apt-get install -y openjdk-21-jdk-headless >/dev/null 2>&1 \
       || $SUDO apt-get install -y openjdk-17-jdk-headless >/dev/null 2>&1; then
      for dir in /usr/lib/jvm/java-21-openjdk-* /usr/lib/jvm/java-17-openjdk-*; do
        if [ -d "$dir" ] && [ -x "$dir/bin/java" ] && [ -x "$dir/bin/keytool" ]; then RESOLVED_JAVA_HOME="$dir"; break; fi
      done
    fi
  elif command -v dnf >/dev/null 2>&1; then
    log "Installing java-21-openjdk-devel via dnf…"
    $SUDO dnf install -y java-21-openjdk-devel >/dev/null 2>&1 \
      || $SUDO dnf install -y java-17-openjdk-devel >/dev/null 2>&1 || true
    for dir in /usr/lib/jvm/java-21-openjdk* /usr/lib/jvm/java-17-openjdk*; do
      if [ -d "$dir" ] && [ -x "$dir/bin/java" ] && [ -x "$dir/bin/keytool" ]; then RESOLVED_JAVA_HOME="$dir"; break; fi
    done
  elif command -v yum >/dev/null 2>&1; then
    log "Installing java-21-openjdk-devel via yum…"
    $SUDO yum install -y java-21-openjdk-devel >/dev/null 2>&1 \
      || $SUDO yum install -y java-17-openjdk-devel >/dev/null 2>&1 || true
    for dir in /usr/lib/jvm/java-21-openjdk* /usr/lib/jvm/java-17-openjdk*; do
      if [ -d "$dir" ] && [ -x "$dir/bin/java" ] && [ -x "$dir/bin/keytool" ]; then RESOLVED_JAVA_HOME="$dir"; break; fi
    done
  elif command -v pacman >/dev/null 2>&1; then
    $SUDO pacman -Sy --noconfirm jdk21-openjdk >/dev/null 2>&1 \
      || $SUDO pacman -Sy --noconfirm jdk17-openjdk >/dev/null 2>&1 || true
    for dir in /usr/lib/jvm/java-21-openjdk /usr/lib/jvm/java-17-openjdk; do
      if [ -d "$dir" ] && [ -x "$dir/bin/java" ] && [ -x "$dir/bin/keytool" ]; then RESOLVED_JAVA_HOME="$dir"; break; fi
    done
  fi
  [ -n "$RESOLVED_JAVA_HOME" ] && log "Package manager installed the JDK."
fi

# 1d. Last resort: user-local Eclipse Temurin 21 tarball (no root required).
if [ -z "$RESOLVED_JAVA_HOME" ]; then
  case "$(uname -m)" in
    x86_64|amd64)  JDK_ARCH="x64" ;;
    aarch64|arm64) JDK_ARCH="aarch64" ;;
    *) die "Unsupported architecture: $(uname -m) — install a JDK 21 manually and set JAVA_HOME." ;;
  esac
  JDK_URL="https://api.adoptium.net/v3/binary/latest/21/ga/linux/${JDK_ARCH}/jdk/hotspot/normal/eclipse"
  log "No JDK 17–24 via packages — downloading Eclipse Temurin 21 ($JDK_ARCH) into $JDK_DIR …"
  mkdir -p "$JDK_DIR"
  TMP_TGZ="$JDK_DIR/temurin21.tar.gz"
  fetch "$JDK_URL" "$TMP_TGZ" || die "Could not download the JDK — install a JDK 21 manually and re-run."
  tar -xzf "$TMP_TGZ" -C "$JDK_DIR"
  rm -f "$TMP_TGZ"
  for dir in "$JDK_DIR"/jdk-21* "$JDK_DIR"/jdk*; do
    if [ -d "$dir" ] && [ -x "$dir/bin/java" ] && [ -x "$dir/bin/keytool" ]; then RESOLVED_JAVA_HOME="$dir"; break; fi
  done
  [ -n "$RESOLVED_JAVA_HOME" ] || die "JDK downloaded but not found under $JDK_DIR — inspect the folder and set JAVA_HOME."
fi

[ -x "$RESOLVED_JAVA_HOME/bin/java" ] || die "Resolved JAVA_HOME has no bin/java: $RESOLVED_JAVA_HOME"
KEYTOOL="$RESOLVED_JAVA_HOME/bin/keytool"
[ -x "$KEYTOOL" ] || die "keytool is missing from the JDK at $RESOLVED_JAVA_HOME (unexpected — a full JDK always ships it; JRE-only installs do NOT)."
export JAVA_HOME="$RESOLVED_JAVA_HOME"
export PATH="$JAVA_HOME/bin:$PATH"
log "JDK ready: $RESOLVED_JAVA_HOME"
if [ "${RESOLVED_JAVA_VER:-0}" -gt 0 ] 2>/dev/null; then
  log "  version: JDK $RESOLVED_JAVA_VER (supported range 17–24 — 21 is the VPS standard)"
else
  log "  $("$RESOLVED_JAVA_HOME/bin/java" -version 2>&1 | head -1)"
fi
log "keytool ready: $KEYTOOL — keystore verification ('can I check the key?') now works."

# ─── STEP 2: Android SDK ─────────────────────────────────────────────────────
RESOLVED_SDK=""

# 2a. local.properties from a previous run/Android Studio wins.
if [ -f "$ANDROID_DIR/local.properties" ]; then
  LP_SDK="$(sed -n 's/^sdk\.dir=//p' "$ANDROID_DIR/local.properties" | head -1)"
  if looks_like_sdk "$LP_SDK"; then
    RESOLVED_SDK="$LP_SDK"
    log "Reusing SDK from local.properties: $LP_SDK"
  fi
fi

# 2b. Env vars / well-known locations.
if [ -z "$RESOLVED_SDK" ]; then
  for cand in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk" /opt/android-sdk /usr/local/android-sdk "$SDK_DIR"; do
    if looks_like_sdk "$cand"; then RESOLVED_SDK="$cand"; log "Found existing Android SDK: $cand"; break; fi
  done
fi

# 2c. Install cmdline-tools + packages into ~/.blasti/android-sdk.
if [ -z "$RESOLVED_SDK" ]; then
  log "Installing the Android SDK into $SDK_DIR …"
  mkdir -p "$SDK_DIR/cmdline-tools"
  SDK_ZIP="$SDK_DIR/cmdline-tools.zip"
  SDK_OK=0
  # Known-good cmdline-tools builds — first one that downloads wins.
  for BUILD in 13114758 11076708 10496908; do
    URL="https://dl.google.com/android/repository/commandlinetools-linux-${BUILD}_latest.zip"
    log "Downloading cmdline-tools build $BUILD …"
    if fetch "$URL" "$SDK_ZIP"; then SDK_OK=1; break; fi
    warn "cmdline-tools build $BUILD failed to download — trying the next one."
  done
  [ "$SDK_OK" -eq 1 ] || die "Could not download the Android cmdline-tools — check the server's internet access and re-run."

  unzip_to "$SDK_ZIP" "$SDK_DIR/.ct-extract" || die "unzip failed (no unzip/python3 available?) — install unzip and re-run."
  rm -f "$SDK_ZIP"
  rm -rf "$SDK_DIR/cmdline-tools/latest"
  mkdir -p "$SDK_DIR/cmdline-tools/latest"
  if [ -d "$SDK_DIR/.ct-extract/cmdline-tools" ]; then
    mv "$SDK_DIR/.ct-extract/cmdline-tools"/* "$SDK_DIR/cmdline-tools/latest/"
  else
    mv "$SDK_DIR/.ct-extract"/* "$SDK_DIR/cmdline-tools/latest/" 2>/dev/null || true
  fi
  rm -rf "$SDK_DIR/.ct-extract"
  chmod -R u+rwX "$SDK_DIR/cmdline-tools"
  find "$SDK_DIR/cmdline-tools/latest/bin" -type f -exec chmod +x {} \; 2>/dev/null || true

  SDKMANAGER="$SDK_DIR/cmdline-tools/latest/bin/sdkmanager"
  [ -x "$SDKMANAGER" ] || die "sdkmanager not found after extraction at $SDKMANAGER."

  log "Accepting Android SDK licenses…"
  yes | "$SDKMANAGER" --sdk_root="$SDK_DIR" --licenses >/dev/null 2>&1 || true

  log "Installing platform-tools + android-36 platform + build-tools (several hundred MB, be patient)…"
  SDK_INSTALLED=0
  for BT in "36.0.0" "35.0.0" "34.0.0"; do
    if yes | "$SDKMANAGER" --sdk_root="$SDK_DIR" "platform-tools" "platforms;android-36" "build-tools;$BT" >/dev/null 2>&1; then
      SDK_INSTALLED=1
      log "Installed build-tools $BT."
      break
    fi
    warn "sdkmanager failed with build-tools $BT — trying the next version."
  done
  [ "$SDK_INSTALLED" -eq 1 ] || die "sdkmanager could not install the required packages — inspect $SDK_DIR manually."
  RESOLVED_SDK="$SDK_DIR"
fi

[ -d "$RESOLVED_SDK/platforms" ] || warn "SDK has no platforms/ dir yet — Gradle will install what AGP asks for if licenses were accepted."

# ─── STEP 2.5 (0.6.140): ARM64 hosts — pre-provision AAPT2 emulation ───────
# Google Maven ships AAPT2 for Linux as an x86_64-only ELF; on an ARM64
# server it cannot execute natively. scripts/gradle.js re-checks and
# auto-provisions at build time (with download+extract fallbacks), but doing
# it HERE — interactively, with no release in flight — is the safe moment:
# package failures surface while the admin is watching, with a full error,
# instead of silently killing a timed release build (build-1796129461856).
if [ "$(uname -m)" = "aarch64" ] && command -v apt-get >/dev/null 2>&1; then
  if command -v qemu-x86_64-static >/dev/null 2>&1 || command -v qemu-x86_64 >/dev/null 2>&1 \
     || [ -e /usr/bin/qemu-x86_64-static ] || [ -e /usr/bin/qemu-x86_64 ]; then
    QEMU_OK=1
  else
    QEMU_OK=0
  fi
  if [ -e /lib64/ld-linux-x86-64.so.2 ] \
     || [ -e /usr/x86_64-linux-gnu/lib/ld-linux-x86-64.so.2 ] \
     || [ -e /usr/x86_64-linux-gnu/lib64/ld-linux-x86-64.so.2 ]; then
    LOADER_OK=1
  else
    LOADER_OK=0
  fi
  if [ "$QEMU_OK" -eq 1 ] && [ "$LOADER_OK" -eq 1 ]; then
    log "AAPT2 emulation already provisioned (qemu + x86_64 loader found) — nothing to do."
  else
    DISTRO_ID="$(. /etc/os-release 2>/dev/null; printf '%s' "${ID:-}")"
    if [ "$DISTRO_ID" = "ubuntu" ]; then
      # ports.ubuntu.com carries NO amd64 packages — the arch:all cross
      # packages are the only sane apt route on Ubuntu ARM (libc6:amd64
      # multiarch can never resolve there).
      PKGS="qemu-user-static libc6-amd64-cross libstdc++6-amd64-cross"
    else
      # Debian mirrors serve amd64 natively → plain multiarch works.
      $SUDO dpkg --add-architecture amd64 2>/dev/null || true
      PKGS="qemu-user-static libc6:amd64 libstdc++6:amd64"
    fi
    log "ARM64 host: pre-provisioning AAPT2 emulation (apt install $PKGS)…"
    $SUDO apt-get update -y >/dev/null 2>&1 || true
    if $SUDO apt-get install -y $PKGS >/dev/null 2>&1; then
      log "AAPT2 emulation packages installed — builds no longer depend on build-time apt."
    else
      # 0.6.141 — field case: universe disabled on Ubuntu ARM → BOTH
      # qemu-user-static and the -cross packages have "no installation
      # candidate". Enable universe and retry once before giving up.
      UNIVERSE_RETRY=0
      if [ "$DISTRO_ID" = "ubuntu" ]; then
        if ! grep -qsE '^\s*Components:.*\buniverse\b' /etc/apt/sources.list.d/*.sources 2>/dev/null \
           && ! grep -qsE '^\s*deb\b.*\buniverse\b' /etc/apt/sources.list /etc/apt/sources.list.d/*.list 2>/dev/null; then
          warn "universe (carries qemu-user-static + the amd64-cross libc) is not enabled — enabling it…"
          if command -v add-apt-repository >/dev/null 2>&1; then
            $SUDO add-apt-repository -y universe >/dev/null 2>&1 && UNIVERSE_RETRY=1
          else
            for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do
              [ -f "$f" ] || continue
              if grep -qE '^\s*deb\b.*\bmain\b' "$f" && ! grep -qE '^\s*deb\b.*\buniverse\b' "$f"; then
                $SUDO cp "$f" "$f.blasti-backup"
                $SUDO sed -i '/^\s*deb\b.*\bmain\b.*\buniverse\b/! s/^\(\s*deb\b.*\bmain\b[^#]*\)$/\1 universe/' "$f"
                UNIVERSE_RETRY=1
              fi
            done
            if [ -d /etc/apt/sources.list.d ]; then
              for f in /etc/apt/sources.list.d/*.sources; do
                [ -f "$f" ] || continue
                if ! grep -qE '^\s*Components:.*\buniverse\b' "$f"; then
                  $SUDO cp "$f" "$f.blasti-backup"
                  $SUDO sed -i 's/^\s*Components:.*/Components: main restricted universe multiverse/' "$f"
                  UNIVERSE_RETRY=1
                fi
              done
            fi
          fi
          [ "$UNIVERSE_RETRY" -eq 1 ] && $SUDO apt-get update -y >/dev/null 2>&1
        fi
      fi
      if [ "$UNIVERSE_RETRY" -eq 1 ] && $SUDO apt-get install -y $PKGS >/dev/null 2>&1; then
        log "AAPT2 emulation packages installed after enabling universe."
      else
        warn "Could not install the AAPT2-emulation packages here. gradle.js will retry with"
        warn "  download+extract fallbacks during the build and print apt diagnostics. Manual fix:"
        if [ "$DISTRO_ID" = "ubuntu" ]; then
          warn "    add-apt-repository universe && apt-get update && apt-get install -y qemu-user-static libc6-amd64-cross libstdc++6-amd64-cross"
        else
          warn "    dpkg --add-architecture amd64 && apt-get update && apt-get install -y qemu-user-static libc6:amd64 libstdc++6:amd64"
        fi
      fi
    fi
  fi
fi

# ─── STEP 3: persist the resolution (.android-env.json + local.properties) ──
json_str() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')"; }
SDKMANAGER_PATH="$RESOLVED_SDK/cmdline-tools/latest/bin/sdkmanager"
[ -x "$SDKMANAGER_PATH" ] || SDKMANAGER_PATH=""
if [ -n "$SDKMANAGER_PATH" ]; then SDKMANAGER_JSON="$(json_str "$SDKMANAGER_PATH")"; else SDKMANAGER_JSON="null"; fi
JAVA_VER_JSON="${RESOLVED_JAVA_VER:-0}"
[ "$JAVA_VER_JSON" -gt 0 ] 2>/dev/null || JAVA_VER_JSON="null"
cat > "$ENV_JSON" <<JSON
{
  "javaHome": $(json_str "$RESOLVED_JAVA_HOME"),
  "androidHome": $(json_str "$RESOLVED_SDK"),
  "keytool": $(json_str "$KEYTOOL"),
  "sdkmanager": $SDKMANAGER_JSON,
  "javaVersion": $JAVA_VER_JSON,
  "source": "setup-android-build-env.sh",
  "updatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON

if [ ! -f "$ANDROID_DIR/local.properties" ]; then
  mkdir -p "$ANDROID_DIR"
  printf 'sdk.dir=%s\n' "$RESOLVED_SDK" > "$ANDROID_DIR/local.properties"
  log "Wrote $ANDROID_DIR/local.properties (sdk.dir=$RESOLVED_SDK)"
fi

log "Wrote $ENV_JSON — every BLASTI consumer (API server, gradle.js, keytool verification) now finds the toolchain even without shell env vars."

# ─── Summary ─────────────────────────────────────────────────────────────────
echo ""
echo "══════════════════════════════════════════════════════════"
echo "  Android build environment is READY"
echo ""
echo "  JAVA_HOME     $RESOLVED_JAVA_HOME"
echo "  Android SDK   $RESOLVED_SDK"
echo "  keytool       $KEYTOOL"
echo ""
echo "  NEXT: re-run the server build from"
echo "  Admin → Public Apps Settings → App Signing → Build on server."
echo "  'Verify stored key' also works now (keytool is installed)."
echo ""
echo "  Re-run this script any time — it is idempotent and only"
echo "  refreshes what is missing."
echo "══════════════════════════════════════════════════════════"
echo ""
