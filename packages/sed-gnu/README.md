# GNU sed

Run GNU sed 4.10 as `sed-gnu` in /usr/bin or /bin. The separate command leaves the existing sed program in place.

~~~sh
sed-gnu -i.bak 's/old/new/g' one.txt two.txt
~~~

In-place edits replace the named file. Use --follow-symlinks to edit a link's target. The e command runs a shell command and needs /bin/sh. Use --sandbox to reject scripts that run commands or read and write other files.

The recipe builds the unmodified release with its bundled regular expression engine. It omits translated messages, ACLs, extended attributes, SELinux and Smack. It keeps multibyte text support.

~~~sh
bun scripts/build-family.ts sed-gnu
bun run --cwd packages/sed-gnu test:wasi
~~~
