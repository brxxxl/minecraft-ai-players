#!/bin/sh
# Builds AIPlayers.jar with javac (JDK 21 or newer) against the libraries of a Paper server.
#   PAPER_DIR  the Paper server folder, run once so that libraries/ holds the Paper API
set -e
cd "$(dirname "$0")"
: "${PAPER_DIR:?set PAPER_DIR to the Paper server folder}"
rm -rf out && mkdir -p out
"${JAVAC:-javac}" --release 21 -nowarn -cp "$(find "$PAPER_DIR/libraries" -name '*.jar' | tr '\n' ':')" -d out src/aiplayers/*.java
cp src/plugin.yml src/config.yml out/
rm -f AIPlayers.jar
"${JAR:-jar}" cf AIPlayers.jar -C out .
echo "built AIPlayers.jar"
