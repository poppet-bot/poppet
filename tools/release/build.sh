#!/bin/sh
set -eu

build_dir=$(mktemp -d "${TMPDIR:-/tmp}/poppet-build.XXXXXX")
trap 'rm -rf -- "$build_dir"' EXIT

tar -xf "$1" -C "$build_dir"
(
  cd "$build_dir"
  CI=true bun install --frozen-lockfile
  bun run build:binary
)
cp "$build_dir/dist/poppet" "$2/poppet"
