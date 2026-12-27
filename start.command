#!/bin/zsh
# Double-click this file in Finder to open Screen Recorder.
cd "$(dirname "$0")" || exit 1
if ! command -v npm >/dev/null; then
  echo "Screen Recorder needs Node.js. Install it from https://nodejs.org, then open this file again."
  exit 1
fi
[ -d node_modules ] || npm install || exit 1
npm start
