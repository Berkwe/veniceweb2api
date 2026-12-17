#!/usr/bin/env fish
# Share installation and option handling with the POSIX installer.
exec sh (dirname (status filename))/install.sh $argv
