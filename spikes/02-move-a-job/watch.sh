#!/bin/bash
# Runs beside the job. A clock that jumps means the computer slept: the job is held still until the server says whose it is.
# $1 pid file, $2 address that answers "mine" or anything else
last=$(date +%s%N)
while sleep 0.2; do
	now=$(date +%s%N)
	if (( now - last > 2000000000 )); then
		root=$(cat "$1")
		all=$(ps -eo pid=,ppid= | awk -v r="$root" '{p[$1]=$2} END {for (i in p) {j=i; while (j && j!=r) j=p[j]; if (j==r) print i}}')
		kill -STOP $all 2>/dev/null
		if [ "$(curl -s -m 5 "$2")" = mine ]; then kill -CONT $all; else kill -KILL $all; date +%s%3N > "$1.lost"; exit; fi
		now=$(date +%s%N)
	fi
	last=$now
done
