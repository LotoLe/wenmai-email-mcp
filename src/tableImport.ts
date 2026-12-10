/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { EmailConnectorPermissionMode } from './types';

export type ParsedBatchEmailRow = {
  rowNumber: number;
  provider: '163' | 'gmail';
  email: string;
  authCode: string;
  displayName?: string;
  permissionMode: EmailConnectorPermissionMode;
};

export type BatchParseError = {
  rowNumber: number;
  email?: string;
  reason: string;
};

export type ParsedBatchTableResult = {
  rows: ParsedBatchEmailRow[];
  errors: BatchParseError[];
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 Excel (.xlsx) 文件格式');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cursor = buffer.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < totalEntries && cursor + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + fileNameLen).toString('utf8');
    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = buffer.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) {
      entries.set(name, rawSlice);
    } else if (compressionMethod === 8) {
      entries.set(name, inflateRawSync(rawSlice));
    }
  }
  return entries;
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Z]/gi, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseSharedStrings(xml: string): string[] {
  const result: string[] = [];
  const siMatches = xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g);
  for (const match of siMatches) {
    const inner = match[1] ?? '';
    const texts: string[] = [];
    for (const tMatch of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      texts.push(decodeXmlEntities(tMatch[1] ?? ''));
    }
    result.push(texts.join(''));
  }
  return result;
}

function parseXlsxToGrid(buffer: Buffer): string[][] {
  const entries = readZipEntries(buffer);
  const sharedStringsBuf = entries.get('xl/sharedStrings.xml');
  const sharedStrings = sharedStringsBuf ? parseSharedStrings(sharedStringsBuf.toString('utf8')) : [];

  const sheetKey =
    entries.has('xl/worksheets/sheet1.xml')
      ? 'xl/worksheets/sheet1.xml'
      : [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (!sheetKey) {
    throw new Error('Excel 文件中未找到工作表');
  }

  const sheetXml = entries.get(sheetKey)!.toString('utf8');
  const grid: string[][] = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const rowXml = rowMatch[1] ?? '';
    const cells: string[] = [];
    for (const cellMatch of rowXml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[1] ?? '';
      const body = cellMatch[2] ?? '';
      const refMatch = attrs.match(/\br="([^"]+)"/);
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : cells.length;
      const cellType = typeMatch?.[1] ?? '';

      let value = '';
      if (cellType === 's') {
        const vMatch = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        const idx = vMatch ? parseInt(vMatch[1].trim(), 10) : -1;
        value = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else if (cellType === 'inlineStr') {
        const parts: string[] = [];
        for (const tMatch of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
          parts.push(decodeXmlEntities(tMatch[1] ?? ''));
        }
        value = parts.join('');
      } else {
        const vMatch = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        value = vMatch ? decodeXmlEntities(vMatch[1]) : '';
      }

      while (cells.length < colIdx) cells.push('');
      cells[colIdx] = value.trim();
    }
    if (cells.some((c) => c.length > 0)) {
      grid.push(cells);
    }
  }
  return grid;
}

function decodeTextBuffer(buffer: Buffer): string {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gb18030').decode(buffer);
  } catch {
    return utf8;
  }
}

function parseDelimitedLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseDelimitedTextToGrid(text: string): string[][] {
  const cleaned = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = cleaned.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];
  const firstLine = lines[0];
  const delimiter = firstLine.includes('\t') ? '\t' : firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  return lines.map((line) => parseDelimitedLine(line, delimiter));
}

function inferProvider(rawProvider: string | undefined, email: string): '163' | 'gmail' | null {
  const p = (rawProvider ?? '').trim().toLowerCase();
  if (p === '163' || p.includes('网易') || p === '126' || p === 'yeah') return '163';
  if (p === 'gmail' || p.includes('谷歌') || p.includes('google')) return 'gmail';

  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  if (domain === '163.com' || domain === '126.com' || domain === 'yeah.net') return '163';
  if (domain === 'gmail.com' || domain === 'googlemail.com') return 'gmail';
  return null;
}

function parsePermission(raw?: string): EmailConnectorPermissionMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'allow_send' || v === 'send' || v.includes('允许') || v.includes('发信') || v === 'yes' || v === 'true') {
    return 'allow_send';
  }
  return 'read_and_draft';
}

type ColumnMap = {
  email: number;
  authCode: number;
  displayName: number;
  permissionMode: number;
  provider: number;
  hasHeader: boolean;
};

function detectColumnMap(firstRow: readonly string[]): ColumnMap {
  const normalized = firstRow.map((cell) => cell.trim().toLowerCase());
  const findCol = (patterns: readonly string[], exclude: ReadonlySet<number> = new Set()): number => {
    const exact = normalized.findIndex((cell, idx) => !exclude.has(idx) && patterns.some((p) => cell === p));
    if (exact >= 0) return exact;
    return normalized.findIndex((cell, idx) => !exclude.has(idx) && patterns.some((p) => cell.includes(p)));
  };

  const provider = findCol(['邮箱平台', '平台', '邮箱类型', 'provider', 'type']);
  const used = new Set<number>(provider >= 0 ? [provider] : []);
  const email = findCol(['邮箱地址', '邮箱', 'email', 'mail', '账号', 'account'], used);
  if (email >= 0) used.add(email);
  const authCode = findCol(['授权码', '密码', '应用专用密码', 'authcode', 'auth_code', 'password', 'pass', 'code'], used);
  if (authCode >= 0) used.add(authCode);
  const permissionMode = findCol(['发信权限', '权限', 'permission', 'mode'], used);
  if (permissionMode >= 0) used.add(permissionMode);
  const displayName = findCol(['备注名称', '备注', '名称', '别名', 'remark', 'note', 'displayname', 'name', '标签'], used);

  if (email >= 0 || authCode >= 0) {
    return {
      email: email >= 0 ? email : 0,
      authCode: authCode >= 0 ? authCode : 1,
      displayName,
      permissionMode,
      provider,
      hasHeader: true,
    };
  }

  // Headerless fallback: col 0 = email, col 1 = authCode, col 2 = displayName, col 3 = permissionMode
  return {
    email: 0,
    authCode: 1,
    displayName: 2,
    permissionMode: 3,
    provider: -1,
    hasHeader: false,
  };
}

export function parseBatchEmailGrid(grid: readonly string[][]): ParsedBatchTableResult {
  if (grid.length === 0) {
    return { rows: [], errors: [{ rowNumber: 0, reason: '表格内容为空' }] };
  }

  const colMap = detectColumnMap(grid[0]);
  const startIdx = colMap.hasHeader ? 1 : 0;
  const rows: ParsedBatchEmailRow[] = [];
  const errors: BatchParseError[] = [];

  for (let i = startIdx; i < grid.length; i += 1) {
    const rawRow = grid[i];
    const rowNumber = i + 1;
    const email = (rawRow[colMap.email] ?? '').trim();
    const authCode = (rawRow[colMap.authCode] ?? '').replace(/\s+/g, '').trim();
    const displayName = colMap.displayName >= 0 ? (rawRow[colMap.displayName] ?? '').trim() || undefined : undefined;
    const rawPerm = colMap.permissionMode >= 0 ? rawRow[colMap.permissionMode] : undefined;
    const rawProvider = colMap.provider >= 0 ? rawRow[colMap.provider] : undefined;

    if (!email && !authCode) continue;
    if (!email || !EMAIL_REGEX.test(email)) {
      errors.push({ rowNumber, email, reason: '邮箱地址格式无效' });
      continue;
    }
    if (!authCode) {
      errors.push({ rowNumber, email, reason: '缺少客户端授权码 / 应用专用密码' });
      continue;
    }
    const provider = inferProvider(rawProvider, email);
    if (!provider) {
      errors.push({ rowNumber, email, reason: '暂仅支持 163 / 126 / yeah.net 与 Gmail 邮箱' });
      continue;
    }

    rows.push({
      rowNumber,
      provider,
      email: email.toLowerCase(),
      authCode,
      displayName,
      permissionMode: parsePermission(rawPerm),
    });
  }

  return { rows, errors };
}

export function parseBatchEmailUpload(input: {
  fileName?: string;
  fileBase64?: string;
  text?: string;
}): ParsedBatchTableResult {
  if (input.fileBase64) {
    const buf = Buffer.from(input.fileBase64, 'base64');
    const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
    if (isZip || /\.xlsx$/i.test(input.fileName ?? '')) {
      return parseBatchEmailGrid(parseXlsxToGrid(buf));
    }
    return parseBatchEmailGrid(parseDelimitedTextToGrid(decodeTextBuffer(buf)));
  }
  if (input.text?.trim()) {
    return parseBatchEmailGrid(parseDelimitedTextToGrid(input.text));
  }
  return { rows: [], errors: [{ rowNumber: 0, reason: '请上传 .xlsx / .csv 文件或粘贴表格内容' }] };
}

export const BATCH_IMPORT_TEMPLATE_CSV =
  '\uFEFF邮箱地址,授权码,备注名称,发信权限\n' +
  'example1@163.com,16位网易授权码,美区店铺1号,仅读取与草稿\n' +
  'example2@gmail.com,16位Google应用专用密码,客服主邮箱,允许直接发信\n';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipArchive(files: ReadonlyArray<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const dataBuf = Buffer.from(file.content, 'utf8');
    const compressed = deflateRawSync(dataBuf);
    const checksum = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inlineCell(ref: string, text: string, styleIdx = 0): string {
  const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : '';
  return `<c r="${ref}" t="inlineStr"${sAttr}><is><t>${escapeXml(text)}</t></is></c>`;
}

let cachedTemplateXlsx: Buffer | null = null;

/**
 * Generates a real .xlsx template with styled headers, column widths, and an Excel/WPS/Numbers
 * Data Validation dropdown on column D (`发信权限`: 仅读取与草稿 / 允许直接发信).
 */
export function buildBatchImportTemplateXlsx(): Buffer {
  if (cachedTemplateXlsx) return cachedTemplateXlsx;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="邮箱导入模板" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="PingFang SC"/></font>
    <font><b/><sz val="11"/><color rgb="FF14161A"/><name val="PingFang SC"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:E3"/>
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0"/>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="22"/>
  <cols>
    <col min="1" max="1" width="14" customWidth="1"/>
    <col min="2" max="2" width="26" customWidth="1"/>
    <col min="3" max="3" width="26" customWidth="1"/>
    <col min="4" max="4" width="18" customWidth="1"/>
    <col min="5" max="5" width="18" customWidth="1"/>
  </cols>
  <sheetData>
    <row r="1" spans="1:5" ht="24" customHeight="1">
      ${inlineCell('A1', '邮箱平台', 1)}
      ${inlineCell('B1', '邮箱地址', 1)}
      ${inlineCell('C1', '授权码', 1)}
      ${inlineCell('D1', '备注名称', 1)}
      ${inlineCell('E1', '发信权限', 1)}
    </row>
    <row r="2" spans="1:5" ht="22" customHeight="1">
      ${inlineCell('A2', '网易 163', 2)}
      ${inlineCell('B2', 'example1@163.com', 2)}
      ${inlineCell('C2', '16位网易授权码', 2)}
      ${inlineCell('D2', '美区店铺1号', 2)}
      ${inlineCell('E2', '仅读取与草稿', 2)}
    </row>
    <row r="3" spans="1:5" ht="22" customHeight="1">
      ${inlineCell('A3', 'Gmail', 2)}
      ${inlineCell('B3', 'example2@gmail.com', 2)}
      ${inlineCell('C3', '16位Google应用专用密码', 2)}
      ${inlineCell('D3', '客服主邮箱', 2)}
      ${inlineCell('E3', '允许直接发信', 2)}
    </row>
  </sheetData>
  <dataValidations count="2">
    <dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" promptTitle="选择邮箱平台" prompt="请从下拉框中选择：网易 163 / Gmail（留空也会按邮箱后缀自动识别）" errorTitle="无效的邮箱平台" error="请从下拉框中选择「网易 163」或「Gmail」" sqref="A2:A500">
      <formula1>&quot;网易 163,Gmail&quot;</formula1>
    </dataValidation>
    <dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" promptTitle="选择发信权限" prompt="请从下拉框中选择：仅读取与草稿 / 允许直接发信" errorTitle="无效的发信权限" error="请从下拉框中选择「仅读取与草稿」或「允许直接发信」" sqref="E2:E500">
      <formula1>&quot;仅读取与草稿,允许直接发信&quot;</formula1>
    </dataValidation>
  </dataValidations>
</worksheet>`;

  cachedTemplateXlsx = buildZipArchive([
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: rootRelsXml },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
    { name: 'xl/styles.xml', content: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml },
  ]);
  return cachedTemplateXlsx;
}
