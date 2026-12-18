import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_PREFIX = Buffer.from('CRX3 SignedData\x00', 'ascii');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLenField(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function decodeVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos };
    shift += 7;
    if (shift > 35) throw new Error('Invalid protobuf varint');
  }
  throw new Error('Truncated protobuf varint');
}

function decodeProtobufFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = Math.floor(key.value / 8);
    const wireType = key.value & 7;
    if (wireType === 0) {
      const val = decodeVarint(buf, pos);
      pos = val.next;
      fields.push({ fieldNumber, wireType, value: val.value });
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const end = pos + len.value;
      if (end > buf.length) throw new Error('Truncated protobuf length-delimited field');
      fields.push({ fieldNumber, wireType, value: buf.subarray(pos, end) });
      pos = end;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
  return fields;
}

export function extensionIdFromCrxId(crxId) {
  if (!Buffer.isBuffer(crxId) || crxId.length !== 16) {
    throw new Error('CRX ID must be 16 bytes');
  }
  let id = '';
  for (let i = 0; i < crxId.length; i++) {
    const byte = crxId[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

export function createZipBuffer(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? compressed : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);

    offset += local.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildSignPayload(signedHeaderData, zipBuffer) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([CRX3_PREFIX, lenBuf, signedHeaderData, zipBuffer]);
}

export function packCrx3Buffer(zipBuffer, privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(`Unsupported private key type: ${privateKey.asymmetricKeyType}`);
  }
  const publicKeyDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const crxId = createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);

  const signedHeaderData = encodeLenField(1, crxId);
  const signInput = buildSignPayload(signedHeaderData, zipBuffer);
  const signature = sign('RSA-SHA256', signInput, privateKey);

  const proof = Buffer.concat([encodeLenField(1, publicKeyDer), encodeLenField(2, signature)]);
  const header = Buffer.concat([encodeLenField(2, proof), encodeLenField(10000, signedHeaderData)]);

  const preamble = Buffer.alloc(12);
  CRX3_MAGIC.copy(preamble, 0);
  preamble.writeUInt32LE(3, 4);
  preamble.writeUInt32LE(header.length, 8);

  return Buffer.concat([preamble, header, zipBuffer]);
}

export function verifyCrx3Buffer(crxBuffer) {
  if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 16) {
    throw new Error('CRX buffer is too small');
  }
  if (!crxBuffer.subarray(0, 4).equals(CRX3_MAGIC)) {
    throw new Error('Invalid CRX magic header');
  }
  const version = crxBuffer.readUInt32LE(4);
  if (version !== 3) throw new Error(`Unsupported CRX version: ${version}`);
  const headerSize = crxBuffer.readUInt32LE(8);
  const headerEnd = 12 + headerSize;
  if (headerEnd >= crxBuffer.length) throw new Error('Invalid CRX header length');

  const headerBytes = crxBuffer.subarray(12, headerEnd);
  const zipBuffer = crxBuffer.subarray(headerEnd);

  if (zipBuffer.length < 22 || zipBuffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Missing valid ZIP payload');
  }
  let hasEocd = false;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65558); i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      hasEocd = true;
      break;
    }
  }
  if (!hasEocd) throw new Error('ZIP End-Of-Central-Directory record missing');

  const headerFields = decodeProtobufFields(headerBytes);
  const signedDataField = headerFields.find((f) => f.fieldNumber === 10000 && f.wireType === 2);
  if (!signedDataField) throw new Error('Missing signed_header_data in CRX3 header');
  const signedHeaderData = signedDataField.value;
  const signedFields = decodeProtobufFields(signedHeaderData);
  const crxIdField = signedFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
  if (!crxIdField || crxIdField.value.length !== 16) {
    throw new Error('Missing or invalid crx_id in signed_header_data');
  }
  const crxId = crxIdField.value;

  const proofs = headerFields.filter((f) => f.fieldNumber === 2 && f.wireType === 2);
  if (!proofs.length) throw new Error('Missing AsymmetricKeyProof in CRX3 header');

  const signInput = buildSignPayload(signedHeaderData, zipBuffer);
  let verified = false;
  for (const proofField of proofs) {
    const proofItems = decodeProtobufFields(proofField.value);
    const pubField = proofItems.find((f) => f.fieldNumber === 1 && f.wireType === 2);
    const sigField = proofItems.find((f) => f.fieldNumber === 2 && f.wireType === 2);
    if (!pubField || !sigField) continue;
    const keyHash = createHash('sha256').update(pubField.value).digest().subarray(0, 16);
    if (!keyHash.equals(crxId)) continue;
    const pubKey = createPublicKey({ key: pubField.value, format: 'der', type: 'spki' });
    if (verify('RSA-SHA256', signInput, pubKey, sigField.value)) {
      verified = true;
      break;
    }
  }
  if (!verified) throw new Error('CRX3 signature verification failed');

  return {
    crxId,
    extensionId: extensionIdFromCrxId(crxId),
    headerSize,
    zipSize: zipBuffer.length,
  };
}

export async function collectDistEntries(rootDir, currentDir = rootDir) {
  const entries = [];
  for (const dirent of await readdir(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, dirent.name);
    const rel = path.relative(rootDir, fullPath).replaceAll('\\', '/');
    if (/(?:^|\/)(?:tests|文档)(?:\/|$)/.test(rel) || /\.(?:env|pem|crx)$/i.test(dirent.name)) {
      throw new Error(`Unsafe file or directory detected in dist: ${rel}`);
    }
    if (dirent.isDirectory()) {
      entries.push(...(await collectDistEntries(rootDir, fullPath)));
    } else if (dirent.isFile()) {
      entries.push({ name: rel, data: await readFile(fullPath) });
    }
  }
  return entries;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const distDir = path.join(root, 'dist');
  const releaseDir = path.join(root, 'release');
  const envKey = process.env.CRX_PRIVATE_KEY?.trim();
  const keyPath = envKey ? path.resolve(envKey) : path.join(root, 'deepthought.pem');
  if (!existsSync(keyPath)) {
    console.error(
      `未找到签名私钥：${keyPath}\n请通过环境变量 CRX_PRIVATE_KEY 指定仓库外部的 .pem 私钥路径（切勿将私钥放入代码仓库）。`,
    );
    process.exit(1);
  }
  const manifest = JSON.parse(await readFile(path.join(distDir, 'manifest.json'), 'utf8'));
  const tag = manifest.version_name || `V${manifest.version}`;
  const outName = `DeepThought-${tag}.crx`;
  const outPath = path.join(releaseDir, outName);

  await mkdir(releaseDir, { recursive: true });
  const entries = await collectDistEntries(distDir);
  const zipBuffer = createZipBuffer(entries);
  const pem = await readFile(keyPath, 'utf8');
  const crxBuffer = packCrx3Buffer(zipBuffer, pem);
  const verified = verifyCrx3Buffer(crxBuffer);

  await writeFile(outPath, crxBuffer);
  console.log(
    `Packed release/${outName} (${crxBuffer.length} bytes, ${entries.length} files, id: ${verified.extensionId})`,
  );
}
