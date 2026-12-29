#!/usr/bin/env bash
# Build and verify Providence GSE across the TypeScript sidecar, map CLI, base NeoForge, and Cobblemon+CobbleDollars.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build/verification

echo "=== 1) GSE TypeScript & map authoring checks ==="
pnpm --dir gse run typecheck
pnpm --dir gse test
pnpm --dir gse run build
node gse/dist/cli.js pack validate packs/amber-vale-league
node gse/dist/cli.js map validate packs/amber-vale-league
node gse/dist/cli.js pack simulate packs/amber-vale-league

echo "=== 2) NeoForge base build & GameTest (builtin economy, no Cobblemon/CobbleDollars) ==="
./gradlew build runGameTestServer 2>&1 | tee build/verification/base.log
grep -Fq 'GSE GameTest passed (cobblemon=false, economy=builtin)' build/verification/base.log
grep -Fq 'BUILD SUCCESSFUL' build/verification/base.log

echo "=== 3) NeoForge GameTest with Cobblemon 1.8.4 + CobbleDollars 2.0.0+Beta-6.1 ==="
bash scripts/cobble-test.sh 2>&1 | tee build/verification/cobblemon.log
grep -Fq 'GSE GameTest passed (cobblemon=true, economy=cobbledollars)' build/verification/cobblemon.log
grep -Fq 'BUILD SUCCESSFUL' build/verification/cobblemon.log

echo "=== 4) Release jar hygiene ==="
jar tf build/libs/providence-2.0.0-gse.jar > build/verification/contents.txt
grep -Fxq 'META-INF/neoforge.mods.toml' build/verification/contents.txt
grep -Fq 'assets/providence/textures/entity/npc/professor.png' build/verification/contents.txt
if grep -E 'GseGameTest|council\.nbt|\.jar$' build/verification/contents.txt; then
    echo "Unexpected content in release jar"
    exit 1
fi
echo "ALL CHECKS PASSED"
