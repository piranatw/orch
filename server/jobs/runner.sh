#!/bin/sh
# Runs one command from files in a job directory, independently of the server.
# No value from a prompt or a user is ever parsed as shell code: each argument is
# read from its own file and passed through as a single word.
d=$1

# Trapped (not ignored) signals are reset in the child, so interrupts still reach it,
# while this script survives to record the exit status.
trap ':' INT TERM HUP

n=$(cat "$d/argc")
set --
i=0
while [ "$i" -lt "$n" ]; do
	a=$(cat "$d/arg$i"; printf x)
	set -- "$@" "${a%x}"
	i=$((i + 1))
done

if [ -f "$d/env" ]; then
	. "$d/env"
	rm -f "$d/env"
fi

if cd "$(cat "$d/cwd")"; then
	"$@" <"$d/stdin" >>"$d/stdout" 2>>"$d/stderr"
	code=$?
else
	echo "cannot enter the working directory" >>"$d/stderr"
	code=126
fi
# In a scope of our own, the kernel counts what it had to end for using too much memory.
g=$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null)
case $g in
*/orch-job-*.scope) sed -n 's/^oom_kill //p' "/sys/fs/cgroup$g/memory.events" >"$d/oom" 2>/dev/null ;;
esac
echo "$code" >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"
