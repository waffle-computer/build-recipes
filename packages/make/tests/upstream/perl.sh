#!/bin/sh
# Upstream's recipes call tests/thelp.pl for steps that behave alike on every system. Waffle has no Perl, so this makes
# the same steps with the same output. Its first argument is the path of thelp.pl.
say() { [ -n "$quiet" ] || printf '%s %s\n' "$1" "$2"; }
fail() { printf '%s\n' "$1" >&2; exit 2; }
wait_for() {
  end=$(($(date +%s) + timeout))
  while ! [ -f "$1" ]; do
    [ "$(date +%s)" -le "$end" ] || fail "wait $1: timeout after $timeout seconds"
    sleep 0.1
  done
}

quiet= timeout=10
# The only program text is a printf with one string, which the shell reads alike.
if [ "$1" = -e ]; then
  eval "$2"
  exit
fi
# Nor do upstream's own scripts hold more than that.
case $1 in
  */thelp.pl) shift ;;
  *) . "$1"; exit ;;
esac
if [ "$1" = -q ]; then
  quiet=1
  shift
fi
while [ $# -gt 0 ]; do
  case $1 in
    out) printf '%s\n' "$2" ;;
    raw) printf '%s' "$2" ;;
    env)
      [ -n "$quiet" ] || printf '%s=' "$2"
      eval "printf '%s\n' \"\${$2-<unset>}\""
      ;;
    file)
      # After this step a submake of features/output-sync writes its first line. The test expects the second command line of
      # the top make before that, and doesn't wait for it. Perl starts slowly enough, and this shell doesn't.
      case $2 in *_start) sleep 0.1 ;; esac
      say file "$2"
      : > "$2" || exit 2
      ;;
    dir) say dir "$2"; mkdir "$2" || exit 2 ;;
    exist) [ -f "$2" ] || fail "$2: file should exist"; say exist "$2" ;;
    noexist) ! [ -f "$2" ] || fail "$2: file exists"; say noexist "$2" ;;
    rm)
      if [ -d "$2" ]; then rmdir "$2"; else rm "$2"; fi || exit 2
      say rm "$2"
      ;;
    tmout) timeout=$2; say tmout "$2" ;;
    wait) wait_for "$2"; say wait "$2" ;;
    sleep) sleep "$2"; say sleep "$2" ;;
    term) say term "$2"; kill -TERM "$2" ;;
    fail) say fail "$2"; exit "$2" ;;
    *) fail "Invalid command: $1 $2" ;;
  esac
  shift 2
done
