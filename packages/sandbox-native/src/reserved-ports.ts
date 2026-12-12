const holders = new Map<number, number>();

export const reservePort = (port: number) => {
  holders.set(port, (holders.get(port) ?? 0) + 1);
};

export const releasePort = (port: number) => {
  const left = (holders.get(port) ?? 0) - 1;

  if (left > 0) {
    holders.set(port, left);
  } else {
    holders.delete(port);
  }
};

export const isReservedPort = (port: number) => holders.has(port);

const channelPorts = new Set<number>();

export const claimChannelPort = (port: number) => {
  if (channelPorts.has(port)) {
    return false;
  }

  channelPorts.add(port);

  return true;
};
