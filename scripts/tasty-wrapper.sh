#!/usr/bin/env bash
# Only the test process writes to the extension's stdout. Cabal can print
# package setup and Git diagnostics even with -v0.
exec "$@" >&3 3>&-
