---
title: Linux
description: Containers, kernel settings and other details for Linux.
---

[Install](/tanstack-ai-adapters/sandbox-native/install/) shows how to install bubblewrap. This page has the details for some hosts.

## Docker containers

bubblewrap cannot start in a default container. Start the container with these options:

```bash
docker run --init \
  --security-opt seccomp=unconfined \
  --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  your-image
```

The `--security-opt` options make the container itself weaker. Without `--init`, each command leaves a dead process behind.

## Hardened kernels

Some kernels do not let a user start a sandbox, for example `linux-hardened` on Arch. This setting allows it. It is not tested:

```bash
sudo sysctl -w kernel.unprivileged_userns_clone=1
```

## Close vsock

Virtual machines use vsock to talk to their host. bubblewrap does not close it. Newer kernels can close it for new networks:

```bash
sudo sysctl net.vsock.child_ns_mode=local
```

Run it before you start your app. It stays until the next restart, and it also applies to containers.

## Start with empty keys

A command can read the keys in the session keyring of your app. Few programs keep secrets there. This command starts your app with an empty one:

```bash
keyctl session - node app.js
```

## Good to know

- **Each command has its own `/tmp`.** If a later command needs a file, put it in `$TMPDIR`.
- **Each command has its own loopback.** A server that one command starts cannot be reached from another command. Use [`publishPorts`](/tanstack-ai-adapters/sandbox-native/ports/) to reach it yourself.
- **You can see empty folders in your project while a command runs.** They keep commands from creating a path that you denied. The provider removes them when the command ends.
- **A `*` entry in `denyWrite` gets slow with many files.** A command takes about 0.5 seconds to start with 500 files in that folder, and 2 seconds with 1,000. It fails with more than about 2,500.
- **A single executable file built with Node.js does not work.** Run your app with `node` or `bun`, or compile it with `bun build --compile`. Electron is not tested.

The README has [all limits on Linux](https://github.com/ueberBrot/tanstack-ai-adapters/blob/main/packages/sandbox-native/README.md#limits-on-linux).
