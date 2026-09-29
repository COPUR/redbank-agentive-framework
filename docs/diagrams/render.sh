#!/usr/bin/env sh
# Renders every Mermaid source in docs/diagrams/ to docs/<name>.svg.
#
# The Markdown docs embed the same Mermaid source inline (GitHub renders it
# natively); the SVGs exist for the storyboard portal and for tools that cannot
# render Mermaid. Requires @mermaid-js/mermaid-cli (mmdc) and a Chromium:
#
#   npx -y @mermaid-js/mermaid-cli --version
#
# Optional: PUPPETEER_CONFIG=path/to/puppeteer.json to point at a local Chromium.
set -eu
cd "$(dirname "$0")"
MMDC=${MMDC:-mmdc}
CONFIG_ARG=""
if [ -n "${PUPPETEER_CONFIG:-}" ]; then CONFIG_ARG="-p ${PUPPETEER_CONFIG}"; fi
for src in *.mmd; do
  name="${src%.mmd}"
  echo "rendering ${src} -> ../${name}.svg"
  # shellcheck disable=SC2086
  "$MMDC" $CONFIG_ARG -i "$src" -o "../${name}.svg" -b white -q
done
echo "done"
