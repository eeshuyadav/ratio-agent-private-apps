import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "admin/dist");
const out = path.join(root, "build/admin.zip");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (name === ".DS_Store") return [];
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

const list = files(dist);
if (!list.some((f) => path.relative(dist, f) === "index.html")) {
  console.error("admin/dist/index.html is missing: run npm run admin:build first");
  process.exit(1);
}

const local: Buffer[] = [];
const central: Buffer[] = [];
let offset = 0;
for (const file of list) {
  const name = Buffer.from(path.relative(dist, file).split(path.sep).join("/"));
  const data = readFileSync(file);
  const packed = deflateRawSync(data);
  const crc = crc32(data);
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(0x0800, 6);
  head.writeUInt16LE(8, 8);
  head.writeUInt32LE(0x00210000, 10);
  head.writeUInt32LE(crc, 14);
  head.writeUInt32LE(packed.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(name.length, 26);
  local.push(head, name, packed);
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50, 0);
  dir.writeUInt16LE(20, 4);
  dir.writeUInt16LE(20, 6);
  dir.writeUInt16LE(0x0800, 8);
  dir.writeUInt16LE(8, 10);
  dir.writeUInt32LE(0x00210000, 12);
  dir.writeUInt32LE(crc, 16);
  dir.writeUInt32LE(packed.length, 20);
  dir.writeUInt32LE(data.length, 24);
  dir.writeUInt16LE(name.length, 28);
  dir.writeUInt32LE(offset, 42);
  central.push(dir, name);
  offset += head.length + name.length + packed.length;
}
const centralSize = central.reduce((n, b) => n + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(list.length, 8);
end.writeUInt16LE(list.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);

mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([...local, ...central, end]));
const bytes = statSync(out).size;
console.log(`build/admin.zip ${list.length} files, ${(bytes / 1024).toFixed(1)} KB, dist contents at the zip root`);
if (bytes > 10 * 1024 * 1024) {
  console.error("admin zip is above 10 MB");
  process.exit(1);
}
