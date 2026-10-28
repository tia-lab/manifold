#!/bin/bash
# List processes holding a test root's Manifold DB (deleted or live inodes).
# Usage: tests/live/fds.sh [path-fragment]   (default: manifold-live)
fragment=${1:-manifold-live}
for p in /proc/[0-9]*; do
  for fd in "$p"/fd/*; do
    t=$(readlink "$fd" 2>/dev/null)
    case "$t" in
      *manifold.sqlite*)
        case "$t" in
          *"$fragment"*) echo "${p#/proc/} $t" ;;
        esac
        ;;
    esac
  done
done | sort -u
