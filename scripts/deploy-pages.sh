#!/usr/bin/env bash
# Builds the site and publishes the build to the gh-pages branch of origin (GitHub Pages).
# Usage: npm run deploy
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
npm run build
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
cp -R dist/. "$out"/
touch "$out/.nojekyll"
src="$(git rev-parse --short HEAD)"
url="$(git remote get-url origin)"
name="$(git config user.name)"
email="$(git config user.email)"
cd "$out"
git init -q -b gh-pages
git add -A
git -c user.name="$name" -c user.email="$email" commit -q -m "Deploy site build from main@$src"
git push -f "$url" gh-pages:gh-pages
echo "Published. GitHub Pages rebuilds in about a minute."
