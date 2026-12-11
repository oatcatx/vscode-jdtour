#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

# Locate JDT.LS plugins directory (from $1, $JDTLS_PLUGINS, or local redhat.java extension)
if [ -n "${1:-}" ]; then
  if [ -d "$1/server/plugins" ]; then
    plugins="$1/server/plugins"
    jdk=$(ls -d "$1"/jre/* 2>/dev/null | head -1 || true)
  elif [ -d "$1/plugins" ]; then
    plugins="$1/plugins"
    jdk=""
  else
    plugins="$1"
    jdk=""
  fi
elif [ -n "${JDTLS_PLUGINS:-}" ]; then
  plugins="$JDTLS_PLUGINS"
  jdk=""
else
  redhat_ext=$(ls -d "$HOME"/.vscode/extensions/redhat.java-* 2>/dev/null | sort -V | tail -1 || true)
  if [ -z "$redhat_ext" ] || [ ! -d "$redhat_ext/server/plugins" ]; then
    echo "Usage: $0 <path-to-redhat.java-extension-or-jdtls-dir>" >&2
    exit 1
  fi
  plugins="$redhat_ext/server/plugins"
  jdk=$(ls -d "$redhat_ext"/jre/* 2>/dev/null | head -1 || true)
fi

if [ -n "${jdk:-}" ] && [ -x "$jdk/bin/javac" ]; then
  JAVAC="$jdk/bin/javac"
  JAR="$jdk/bin/jar"
else
  JAVAC="${JAVA_HOME:+$JAVA_HOME/bin/}javac"
  JAR="${JAVA_HOME:+$JAVA_HOME/bin/}jar"
fi

npm run compile
rm -rf build/classes
mkdir -p build/classes jdtls
"$JAVAC" --release 21 -cp "$plugins/*" -d build/classes src/jdtour/Handler.java
"$JAR" cfm jdtls/jdtour.jar MANIFEST.MF plugin.xml -C build/classes .
npx vsce package
