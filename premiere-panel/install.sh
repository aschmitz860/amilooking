#!/bin/sh
# Packages the panel as a .ccx and installs it through Creative Cloud. Restart Premiere afterwards.
set -e
cd "$(dirname "$0")"
mkdir -p ../dist
rm -f ../dist/amilooking.ccx
zip -q -r ../dist/amilooking.ccx manifest.json index.html index.js
"/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent" \
  --install "$PWD/../dist/amilooking.ccx"
