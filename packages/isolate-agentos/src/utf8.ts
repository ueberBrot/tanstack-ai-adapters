const utf8Bytes = (codePoint: number) => {
  if (codePoint < 0x80) {
    return 1;
  }

  if (codePoint < 0x8_00) {
    return 2;
  }

  return codePoint < 0x1_00_00 ? 3 : 4;
};

export const utf8ByteLength = (text: string) => {
  let bytes = 0;
  let index = 0;

  while (index < text.length) {
    const codePoint = text.codePointAt(index) ?? 0;

    bytes += utf8Bytes(codePoint);

    index += codePoint < 0x1_00_00 ? 1 : 2;
  }

  return bytes;
};
