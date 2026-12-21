#!/bin/sh
set -eu
# Host key lives on a volume so the pinned knownHosts entry survives recreation.
if [ ! -f /etc/ssh/keys/ssh_host_ed25519_key ]; then
  ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/keys/ssh_host_ed25519_key
fi
chown -R runner:runner /home/runner/work
exec /usr/sbin/sshd -D -e
