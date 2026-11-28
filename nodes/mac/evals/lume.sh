#!/bin/bash
# Runs the eval inside a throwaway Lume macOS VM (MIT, https://cua.ai/docs/lume) instead of on the host desktop, so
# nothing drives the owner's own apps. Not yet run: the owner's MacBook has 8 GB of RAM and too little disk for a guest.
#
#   evals/lume.sh golden            make the golden VM once (macOS 26, SSH user lume/lume, SIP off for TCC grants)
#   evals/lume.sh run [run.sh args] clone the golden VM, run the eval in the clone, copy results back, delete the clone
#
# Lume asks for 8 GB of free RAM and about 50 GB of disk per guest, and Apple's licence allows two macOS guests per Mac.
# The golden VM is made once by hand after "golden": in it, install Node, copy "Remy Eval.app" to ~/remy-eval, run
# evals/run.sh --grant and allow every prompt, then stop it. Clones are APFS copy-on-write, so each run starts clean.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
GOLDEN="${REMY_EVAL_GOLDEN:-remy-eval-golden}"
free_gb() { df -k "$HOME" | awk 'NR==2 {print int($4/1024/1024)}'; }

case "${1:-}" in
golden)
  # A macOS image is about 30 GB on disk; refuse unless 50 GB stay free afterwards.
  if [ "$(free_gb)" -lt 80 ]; then echo "Only $(free_gb) GB free; making a macOS guest must leave 50 GB free. Not pulling."; exit 1; fi
  lume create "$GOLDEN" --ipsw latest --unattended tahoe --memory 6GB --disk-size 60GB
  lume sip "$GOLDEN" disable || echo "Disable SIP in the golden VM by hand (needed to bake in the TCC grants)."
  echo "Now run it ('lume run $GOLDEN'), set it up as described above, and stop it."
  ;;
run)
  shift
  lume get "$GOLDEN" >/dev/null || { echo "No golden VM: evals/lume.sh golden first."; exit 1; }
  CLONE="remy-eval-$(date +%Y%m%d-%H%M%S)"
  trap 'lume stop "$CLONE" >/dev/null 2>&1 || true; lume delete "$CLONE" --force >/dev/null 2>&1 || true' EXIT
  lume clone "$GOLDEN" "$CLONE"
  lume run "$CLONE" --no-display >/dev/null 2>&1 &
  for _ in $(seq 60); do lume ssh "$CLONE" true >/dev/null 2>&1 && break; sleep 5; done
  lume cp "$HERE" "$CLONE:/Users/lume/evals"
  lume ssh "$CLONE" "cd ~/evals && ./run.sh --attended --allow-battery $*"
  mkdir -p "$HERE/results"
  lume cp "$CLONE:/Users/lume/evals/results" "$HERE/results/vm-$CLONE"
  ;;
*) echo "usage: $0 golden | run [run.sh arguments]"; exit 2 ;;
esac
