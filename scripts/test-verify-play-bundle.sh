#!/bin/bash
# Unit-test scripts/verify-play-bundle.mjs with synthetic AABs.
set -u
cd /tmp && rm -rf aabtest && mkdir aabtest && cd aabtest

# A real protobuf manifest would be binary; the verifier byte-scans, so plain
# XML text stands in for the protobuf the same way (substring presence).
cat > good_manifest.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<manifest package="com.blasti.dz">
  <uses-permission android:name="android.permission.INTERNET"/>
  <application/>
</manifest>
EOF

cat > bad_manifest.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<manifest package="com.blasti.dz">
  <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>
</manifest>
EOF

mkdir -p good/base/manifest good/base/assets/public bad/base/manifest bad/base/assets/public
cp good_manifest.xml good/base/manifest/AndroidManifest.xml
echo "window.__BLASTI_OK__=1" > good/base/assets/public/index.js
cp bad_manifest.xml bad/base/manifest/AndroidManifest.xml
echo "fetch('/api/payment/create-checkout')" > bad/base/assets/public/index.js

# A zip whose manifest alone is clean but whose dex carries the permission string
mkdir -p sneaky/base/manifest sneaky/base/dex
cp good_manifest.xml sneaky/base/manifest/AndroidManifest.xml
printf 'classes.dex\x00android.permission.REQUEST_INSTALL_PACKAGES\x00' > sneaky/base/dex/classes.dex

# A manifest that declares the advertising ID (firebase-analytics merger
# regression — the Play Console Advertising-ID declaration blocker).
cat > adid_manifest.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<manifest package="com.blasti.dz">
  <uses-permission android:name="com.google.android.gms.permission.AD_ID"/>
  <application/>
</manifest>
EOF

mkdir -p adid/base/manifest adid/base/assets/public
cp adid_manifest.xml adid/base/manifest/AndroidManifest.xml
echo "window.__BLASTI_OK__=1" > adid/base/assets/public/index.js

# A bundle that reintroduces a DELETED "payments unavailable" phrase — the
# 0.7.18 wording ban (Arabic i18n sentence, UTF-8).
mkdir -p phrases/base/manifest phrases/base/assets/public
cp good_manifest.xml phrases/base/manifest/AndroidManifest.xml
cat > phrases/base/assets/public/i18n.js <<'EOF'
window.I18N = { paymentsUnavailablePlay: "الدفع غير متاح في هذا الإصدار" };
EOF

python3 - <<'PY'
import zipfile, os
for name in ("good", "bad", "sneaky", "adid", "phrases"):
    with zipfile.ZipFile(f"{name}.aab", "w", zipfile.ZIP_DEFLATED) as z:
        for root, _, files in os.walk(name):
            for f in files:
                p = os.path.join(root, f)
                z.write(p, os.path.relpath(p, name))
print("synthetic AABs written")
PY

echo "=== [1] compliant AAB → expect PASS (exit 0) ==="
node /home/z/my-project/scripts/verify-play-bundle.mjs --aab good.aab; echo "exit=$?"
echo
echo "=== [2] violating AAB (manifest permission + payment endpoint) → expect FAIL (exit 1) ==="
node /home/z/my-project/scripts/verify-play-bundle.mjs --aab bad.aab; echo "exit=$?"
echo
echo "=== [3] sneaky AAB (permission hidden in dex) → expect FAIL (exit 1) ==="
node /home/z/my-project/scripts/verify-play-bundle.mjs --aab sneaky.aab; echo "exit=$?"
echo
echo "=== [4] AD_ID AAB (advertising ID in manifest) → expect FAIL (exit 1) ==="
node /home/z/my-project/scripts/verify-play-bundle.mjs --aab adid.aab; echo "exit=$?"
echo
echo "=== [5] phrase AAB (deleted 'payments unavailable' i18n sentence) → expect FAIL (exit 1) ==="
node /home/z/my-project/scripts/verify-play-bundle.mjs --aab phrases.aab; echo "exit=$?"
