import { crc32, deflateSync } from "node:zlib";

const chunk = (name: string, contents: Buffer) => {
  const data = Buffer.alloc(contents.length + 12);
  data.writeUInt32BE(contents.length);
  data.write(name, 4);
  contents.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
};

export function png(width: number, height: number, paint: (x: number, y: number) => number): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = Buffer.alloc((3 * width + 1) * height);
  for (let y = 0, at = 0; y < height; y++) {
    at++;
    for (let x = 0; x < width; x++, at += 3) pixels.writeUIntBE(paint(x, y), at, 3);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
