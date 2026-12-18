// Pure Web-standard reference file parser (no Node-only modules).
// Supports images (PNG/JPEG/WebP), PDFs, Word (.docx via native DecompressionStream), and plain text.

export const MAX_REFERENCE_FILES = 6;
export const MAX_SINGLE_FILE_BYTES = 12 * 1024 * 1024;
export const MAX_TOTAL_BINARY_BYTES = 16 * 1024 * 1024;
export const MAX_SINGLE_TEXT_CHARS = 30000;
export const MAX_TOTAL_TEXT_CHARS = 50000;
export const MAX_DOCX_IMAGES = 4;
export const MAX_DOCX_SINGLE_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_DOCX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_ZIP_XML_BYTES = 12 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'html',
  'htm',
  'xml',
  'tex',
  'yaml',
  'yml',
]);

const IMAGE_EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

const utf8Decoder = new TextDecoder('utf-8');

function fileExt(name) {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function fileBasename(name) {
  const idx = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function sanitizeFilename(name, fallback = '参考文件') {
  const cleaned = String(name || '')
    .replace(/[\r\n\t\0]/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 120);
}

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseGenericDataUrl(dataUrl) {
  const m = /^data:([^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const mimeType = (m[1] || 'application/octet-stream').toLowerCase().trim();
  const base64 = m[2].replace(/\s+/g, '');
  return { mimeType, base64 };
}

function decodeXmlEntities(str) {
  return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (_, entity) => {
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'amp') return '&';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    return '';
  });
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export function extractWordXmlText(xml) {
  if (!xml) return '';
  let processed = xml.replace(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g, (run) => {
    const vertMatch = /<w:vertAlign\b[^>]*\bw:val="(superscript|subscript)"[^>]*\/?>/.exec(run);
    if (!vertMatch) return run;
    const textParts = [];
    for (const m of run.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      textParts.push(m[1]);
    }
    const combined = textParts.join('');
    if (!combined || combined.length > 16) return run;
    const marker = vertMatch[1] === 'superscript' ? '^' : '_';
    return `${marker}{${combined}}`;
  });

  processed = processed
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>\s*<\/w:tc>/g, '\t')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/\t\s*<\/w:tr>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');

  return decodeXmlEntities(processed)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function inflateRawBytes(compressed, maxBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前浏览器环境不支持原生 ZIP 解压');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressed).then(() => writer.close());
  writePromise.catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Word 文件内部数据过大');
      }
      chunks.push(value);
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readZipEntries(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) {
    throw new Error('Word 文件（.docx）格式无效或已损坏');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Word 文件（.docx）格式无效或已损坏');

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > bytes.length) throw new Error('Word 文件（.docx）索引损坏');

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < entryCount && pos + 46 <= bytes.length; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const compression = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const name = utf8Decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.set(name, { compression, compressedSize, uncompressedSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipEntryBytes(bytes, entry, maxBytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > bytes.length || view.getUint32(offset, true) !== 0x04034b50) {
    throw new Error('Word 文件（.docx）内部条目损坏');
  }
  const nameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) throw new Error('Word 文件（.docx）内部数据不完整');
  const raw = bytes.subarray(dataStart, dataEnd);
  if (entry.compression === 0) {
    if (raw.length > maxBytes) throw new Error('Word 文件内部数据过大');
    return raw;
  }
  if (entry.compression === 8) return inflateRawBytes(raw, maxBytes);
  throw new Error('Word 文件使用了不支持的压缩格式');
}

export async function extractDocxContent(bytes, filename = '参考文档.docx') {
  const entries = readZipEntries(bytes);
  const docEntry = entries.get('word/document.xml');
  if (!docEntry) throw new Error(`文件“${filename}”不是有效的 Word（.docx）文档`);

  const xmlSections = [];
  const primaryXml = utf8Decoder.decode(
    await readZipEntryBytes(bytes, docEntry, MAX_ZIP_XML_BYTES),
  );
  const mainText = extractWordXmlText(primaryXml);
  if (mainText) xmlSections.push(mainText);

  for (const extraName of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const extraEntry = entries.get(extraName);
    if (!extraEntry) continue;
    try {
      const extraXml = utf8Decoder.decode(
        await readZipEntryBytes(bytes, extraEntry, MAX_ZIP_XML_BYTES),
      );
      const extraText = extractWordXmlText(extraXml);
      if (extraText) xmlSections.push(extraText);
    } catch {
      /* Ignore unreadable optional footnote XML. */
    }
  }

  const mediaNames = [...entries.keys()]
    .filter((n) => n.startsWith('word/media/') && IMAGE_EXT_MIME[fileExt(n)])
    .sort(naturalCompare);

  const images = [];
  let totalImgBytes = 0;
  for (const mediaName of mediaNames) {
    if (images.length >= MAX_DOCX_IMAGES) break;
    const entry = entries.get(mediaName);
    if (!entry) continue;
    const estSize = entry.uncompressedSize || entry.compressedSize;
    if (estSize < 512 || estSize > MAX_DOCX_SINGLE_IMAGE_BYTES) continue;
    if (totalImgBytes + estSize > MAX_DOCX_TOTAL_IMAGE_BYTES) continue;
    try {
      const imgBytes = await readZipEntryBytes(bytes, entry, MAX_DOCX_SINGLE_IMAGE_BYTES);
      if (imgBytes.length < 512 || totalImgBytes + imgBytes.length > MAX_DOCX_TOTAL_IMAGE_BYTES)
        continue;
      const mimeType = IMAGE_EXT_MIME[fileExt(mediaName)];
      const data = bytesToBase64(imgBytes);
      totalImgBytes += imgBytes.length;
      images.push({
        name: fileBasename(mediaName),
        mimeType,
        data,
        dataUrl: `data:${mimeType};base64,${data}`,
        bytes: imgBytes.length,
      });
    } catch {
      /* Skip corrupt embedded media. */
    }
  }

  let text = xmlSections.join('\n\n').trim();
  if (text.length > MAX_SINGLE_TEXT_CHARS) {
    text = text.slice(0, MAX_SINGLE_TEXT_CHARS) + '\n[注：参考文档正文过长，已自动截断]';
  }
  if (!text && !images.length) {
    throw new Error(
      `Word 文件“${filename}”中未提取到可读取的文字或图片，建议另存为 PDF 或截图后上传`,
    );
  }
  return { text, images };
}

function validateEmbeddedImage(img, parentName) {
  const parsed = parseGenericDataUrl(
    img?.dataUrl || (img?.mimeType && img?.data ? `data:${img.mimeType};base64,${img.data}` : ''),
  );
  if (!parsed || !/^image\/(png|jpeg|webp)$/.test(parsed.mimeType)) {
    throw new Error(`参考文件“${parentName}”中的附图格式无效`);
  }
  const bytesLen = Math.floor((parsed.base64.length * 3) / 4);
  if (bytesLen > MAX_DOCX_SINGLE_IMAGE_BYTES) {
    throw new Error(`参考文件“${parentName}”中的单张附图过大`);
  }
  return {
    name: sanitizeFilename(img?.name, '附图'),
    mimeType: parsed.mimeType,
    data: parsed.base64,
    dataUrl: `data:${parsed.mimeType};base64,${parsed.base64}`,
    bytes: bytesLen,
  };
}

export async function parseReferenceFile(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('参考文件数据格式无效');
  const name = sanitizeFilename(raw.name, '参考文件');
  const ext = fileExt(name);
  const declaredMime = String(raw.mimeType || '')
    .toLowerCase()
    .trim();

  if (ext === 'doc' || declaredMime === 'application/msword') {
    throw new Error(`暂不支持旧版 .doc 格式（${name}），请先另存为 .docx 或 PDF 后上传`);
  }

  if (
    !raw.dataUrl &&
    !(raw.bytes instanceof Uint8Array) &&
    (typeof raw.text === 'string' || Array.isArray(raw.images))
  ) {
    let text = String(raw.text || '')
      .replace(/^\uFEFF/, '')
      .trim();
    if (text.length > MAX_SINGLE_TEXT_CHARS) {
      text = text.slice(0, MAX_SINGLE_TEXT_CHARS) + '\n[注：参考文本过长，已自动截断]';
    }
    const rawImages = Array.isArray(raw.images) ? raw.images.slice(0, MAX_DOCX_IMAGES) : [];
    const images = rawImages.map((img) => validateEmbeddedImage(img, name));
    if (!text && !images.length) throw new Error(`参考文件“${name}”内容为空`);
    const kind = raw.kind === 'docx' || ext === 'docx' ? 'docx' : 'text';
    const imageBytes = images.reduce((sum, im) => sum + im.bytes, 0);
    return {
      name,
      kind,
      mimeType:
        kind === 'docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'text/plain',
      text,
      images,
      bytes: new TextEncoder().encode(text).byteLength + imageBytes,
      binaryBytes: imageBytes,
    };
  }

  let effectiveMime = declaredMime || 'application/octet-stream';
  let base64 = '';
  let bytes;
  if (raw.bytes instanceof Uint8Array) {
    bytes = raw.bytes;
  } else {
    const parsed = parseGenericDataUrl(raw.dataUrl);
    if (!parsed) throw new Error(`参考文件“${name}”数据格式无效`);
    if (parsed.mimeType !== 'application/octet-stream') effectiveMime = parsed.mimeType;
    base64 = parsed.base64;
    bytes = base64ToBytes(base64);
  }

  if (!bytes.length) throw new Error(`参考文件“${name}”内容为空`);
  if (bytes.length > MAX_SINGLE_FILE_BYTES) {
    throw new Error(
      `参考文件“${name}”超过 ${Math.round(MAX_SINGLE_FILE_BYTES / (1024 * 1024))} MB 上限，请压缩或拆分后上传`,
    );
  }

  if (/^image\/(png|jpeg|webp)$/.test(effectiveMime) || IMAGE_EXT_MIME[ext]) {
    const mimeType = /^image\/(png|jpeg|webp)$/.test(effectiveMime)
      ? effectiveMime
      : IMAGE_EXT_MIME[ext];
    const data = base64 || bytesToBase64(bytes);
    return {
      name,
      kind: 'image',
      mimeType,
      data,
      dataUrl: `data:${mimeType};base64,${data}`,
      bytes: bytes.length,
      binaryBytes: bytes.length,
    };
  }

  if (effectiveMime === 'application/pdf' || ext === 'pdf') {
    if (
      bytes.length < 5 ||
      bytes[0] !== 0x25 ||
      bytes[1] !== 0x50 ||
      bytes[2] !== 0x44 ||
      bytes[3] !== 0x46 ||
      bytes[4] !== 0x2d
    ) {
      throw new Error(`PDF 参考文件“${name}”文件头无效，请确认未损坏`);
    }
    const data = base64 || bytesToBase64(bytes);
    return {
      name,
      kind: 'pdf',
      mimeType: 'application/pdf',
      data,
      dataUrl: `data:application/pdf;base64,${data}`,
      bytes: bytes.length,
      binaryBytes: bytes.length,
    };
  }

  if (
    effectiveMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === 'docx'
  ) {
    const extracted = await extractDocxContent(bytes, name);
    const imageBytes = extracted.images.reduce((sum, im) => sum + im.bytes, 0);
    return {
      name,
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      text: extracted.text,
      images: extracted.images,
      bytes: bytes.length,
      binaryBytes: imageBytes,
    };
  }

  if (
    effectiveMime.startsWith('text/') ||
    effectiveMime === 'application/json' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    let text = utf8Decoder
      .decode(bytes)
      .replace(/^\uFEFF/, '')
      .trim();
    if (!text) throw new Error(`参考文本文件“${name}”内容为空`);
    if (text.length > MAX_SINGLE_TEXT_CHARS) {
      text = text.slice(0, MAX_SINGLE_TEXT_CHARS) + '\n[注：参考文本过长，已自动截断]';
    }
    return {
      name,
      kind: 'text',
      mimeType: 'text/plain',
      text,
      images: [],
      bytes: bytes.length,
      binaryBytes: 0,
    };
  }

  throw new Error(
    `暂不支持参考文件“${name}”的格式，请上传图片（PNG/JPG/WebP）、PDF、Word（.docx）或文本文件`,
  );
}

export async function parseReferenceBlob(file) {
  if (!file) throw new Error('请选择参考文件');
  const bytes = new Uint8Array(await file.arrayBuffer());
  return parseReferenceFile({ name: file.name, mimeType: file.type, bytes });
}

export async function normalizeReferenceFiles(rawList = []) {
  if (!rawList) return [];
  if (!Array.isArray(rawList)) throw new Error('参考文件列表格式无效');
  if (rawList.length > MAX_REFERENCE_FILES) {
    throw new Error(`最多同时上传 ${MAX_REFERENCE_FILES} 份参考文件`);
  }
  const normalized = [];
  let totalBinary = 0;
  let totalText = 0;
  for (const item of rawList) {
    const parsed = await parseReferenceFile(item);
    totalBinary += parsed.binaryBytes || 0;
    if (totalBinary > MAX_TOTAL_BINARY_BYTES) {
      throw new Error(
        `已上传的参考文件总大小超过 ${Math.round(MAX_TOTAL_BINARY_BYTES / (1024 * 1024))} MB 上限，请减少文件数量或压缩图片/PDF`,
      );
    }
    if (parsed.text) {
      const remaining = MAX_TOTAL_TEXT_CHARS - totalText;
      if (remaining <= 0) {
        parsed.text = '[注：所有参考文件文本总量已达上限，此文件正文已省略]';
      } else if (parsed.text.length > remaining) {
        parsed.text = parsed.text.slice(0, remaining) + '\n[注：已达总文本上限，后续内容截断]';
      }
      totalText += parsed.text.length;
    }
    normalized.push(parsed);
  }
  return normalized;
}
