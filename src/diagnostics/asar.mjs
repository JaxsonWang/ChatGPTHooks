import { open } from 'node:fs/promises';

async function readBlock(file, position, length) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error('ASAR 文件不完整');
    offset += bytesRead;
  }
  return buffer;
}

function* scripts(node, prefix = '') {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (entry.files) yield* scripts(entry, path);
    else if (name.endsWith('.js') && entry.offset != null) yield { path, entry };
  }
}

// 顺序读取内嵌脚本，避免同时把完整归档和解码后的源码留在内存里
export async function* readScripts(archivePath) {
  const archive = await open(archivePath, 'r');
  try {
    const prefix = await readBlock(archive, 0, 16);
    const dataOffset = 8 + prefix.readUInt32LE(4);
    const header = JSON.parse(await readBlock(archive, 16, prefix.readUInt32LE(12)));
    for (const { path, entry } of scripts(header)) {
      const buffer = await readBlock(archive, dataOffset + Number(entry.offset), entry.size);
      yield { path, source: buffer.toString('utf8') };
    }
  } finally {
    await archive.close();
  }
}
