#!/usr/bin/env bash
set -euo pipefail

# Run in a disposable release checkout. Pass dependencies before their consumers.
version=${1:?expected a version and crate names}
shift
: "${1:?expected at least one crate}"
test "$(cargo xtask bump current)" = "$version"

sed -i 's/^publish = false$/publish = true/' Cargo.toml
for crate in "$@"; do
  status="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
    --user-agent archrules-release "https://crates.io/api/v1/crates/$crate/$version")"
  case "$status" in
    200) echo "::notice::$crate $version is on crates.io already" ;;
    404) cargo publish --package "$crate" --locked --allow-dirty ;;
    *) echo "::error::Cannot tell if $crate $version is published (HTTP $status)"; exit 1 ;;
  esac
done
