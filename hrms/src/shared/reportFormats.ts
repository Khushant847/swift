/**
 * Dependency-free report renderers. Every format is generated from the same
 * role-scoped ReportTable so CSV, Excel, PDF, JSON and HTML always match.
 */

export const REPORT_FORMATS = ['CSV', 'XLSX', 'PDF', 'JSON', 'HTML'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export const REPORT_FORMAT_META: Record<ReportFormat, {
  label: string;
  description: string;
  extension: string;
  contentType: string;
}> = {
  CSV: {
    label: 'CSV (.csv)',
    description: 'Simple comma-separated file that opens in Excel, Google Sheets or any data tool.',
    extension: 'csv',
    contentType: 'text/csv; charset=utf-8',
  },
  XLSX: {
    label: 'Excel (.xlsx)',
    description: 'Formatted Excel workbook with bold header, frozen header row, filters and auto column widths.',
    extension: 'xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  PDF: {
    label: 'PDF (.pdf)',
    description: 'Print-ready landscape document with repeated page headers, neat table rows and page numbers.',
    extension: 'pdf',
    contentType: 'application/pdf',
  },
  JSON: {
    label: 'JSON (.json)',
    description: 'Structured data as an array of row objects, useful for backups and integrations.',
    extension: 'json',
    contentType: 'application/json; charset=utf-8',
  },
  HTML: {
    label: 'HTML (.html)',
    description: 'Neat styled report page that opens in any browser and can be printed or saved as PDF.',
    extension: 'html',
    contentType: 'text/html; charset=utf-8',
  },
};

export type ReportCell = string | number | boolean | null | undefined | Date;

export interface ReportTable {
  columns: string[];
  rows: ReportCell[][];
}

export interface ReportRenderOptions {
  kind: string;
  title: string;
  generatedAt: Date;
}

export interface RenderedReport {
  content: Buffer;
  contentType: string;
  extension: string;
}

/** Neutralize spreadsheet formula prefixes (=, +, -, @, tab, CR) without losing the value. */
export function neutralizeSpreadsheetCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString()
    : typeof value === 'object' ? JSON.stringify(value)
      : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return text;
}

/** Escape CSV cells and neutralize spreadsheet formula injection. */
export function csvCell(value: unknown): string {
  const text = neutralizeSpreadsheetCell(value);
  return `"${text.replace(/"/g, '""')}"`;
}

export function csvDocument(columns: string[], rows: unknown[][]): string {
  return [columns.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';
}

function cellText(value: ReportCell): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function formatGeneratedIst(date: Date): string {
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)} IST`;
}

function renderCsv(table: ReportTable): string {
  return csvDocument(table.columns, table.rows);
}

export function renderReportJson(table: ReportTable, options: ReportRenderOptions): string {
  const rows = table.rows.map((row) => {
    const entry: Record<string, string | number | boolean | null> = {};
    table.columns.forEach((column, index) => {
      const value = row[index];
      entry[column] = value instanceof Date ? value.toISOString()
        : value === undefined ? null
          : value;
    });
    return entry;
  });
  return JSON.stringify({
    report: options.kind,
    title: options.title,
    generatedAt: options.generatedAt.toISOString(),
    generatedAtIst: formatGeneratedIst(options.generatedAt),
    rowCount: rows.length,
    columns: table.columns,
    rows,
  }, null, 2) + '\n';
}

export function escapeHtml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderReportHtml(table: ReportTable, options: ReportRenderOptions): string {
  const title = escapeHtml(options.title);
  const generated = escapeHtml(formatGeneratedIst(options.generatedAt));
  const head = table.columns.map((column) => `<th scope="col">${escapeHtml(column)}</th>`).join('');
  const body = table.rows.length === 0
    ? `<tr><td class="empty" colspan="${Math.max(1, table.columns.length)}">No records found for this report.</td></tr>`
    : table.rows.map((row) => {
      const cells = table.columns.map((_column, index) => {
        const raw = row[index];
        const text = escapeHtml(cellText(raw));
        const numeric = typeof raw === 'number' && Number.isFinite(raw);
        return `<td${numeric ? ' class="num"' : ''}>${text}</td>`;
      }).join('');
      return `<tr>${cells}</tr>`;
    }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - Swift Workforce</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #eef3f8; color: #102a43; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
  .sheet { max-width: 1400px; margin: 0 auto; background: #fff; border: 1px solid #d9e4ef; border-radius: 12px; overflow: hidden; box-shadow: 0 8px 24px rgba(11,45,77,.08); }
  header { background: #0b2d4d; color: #fff; padding: 20px 24px; display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; justify-content: space-between; }
  header h1 { margin: 0; font-size: 20px; letter-spacing: .2px; }
  header p { margin: 4px 0 0; color: #cfe0f2; font-size: 12px; }
  .badge { display: inline-block; border: 1px solid rgba(255,255,255,.35); border-radius: 999px; padding: 4px 10px; font-size: 11px; font-weight: 600; color: #fff; margin-left: 8px; vertical-align: middle; }
  .table-wrap { overflow-x: auto; max-height: 78vh; }
  table { border-collapse: collapse; width: 100%; min-width: 720px; }
  th { position: sticky; top: 0; z-index: 1; background: #133b61; color: #fff; text-align: left; font-size: 11px; letter-spacing: .4px; text-transform: uppercase; padding: 10px 12px; white-space: nowrap; border-right: 1px solid rgba(255,255,255,.12); }
  td { padding: 9px 12px; border-bottom: 1px solid #e3ebf3; border-right: 1px solid #eef2f6; vertical-align: top; white-space: pre-wrap; word-break: break-word; }
  tbody tr:nth-child(even) td { background: #f7fafd; }
  tbody tr:hover td { background: #eaf4fb; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.empty { text-align: center; color: #64748b; padding: 28px; }
  footer { padding: 10px 24px; border-top: 1px solid #e3ebf3; color: #526b84; font-size: 11px; display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  @media print {
    @page { size: A4 landscape; margin: 10mm; }
    body { background: #fff; padding: 0; }
    .sheet { border: 0; border-radius: 0; box-shadow: none; max-width: none; }
    .table-wrap { max-height: none; overflow: visible; }
    th { position: static; }
    table { min-width: 0; font-size: 10px; }
    th, td { padding: 5px 6px; }
  }
</style>
</head>
<body>
<main class="sheet">
  <header>
    <div>
      <h1>${title}<span class="badge">${escapeHtml(options.kind)}</span></h1>
      <p>Generated ${generated} - Swift Workforce HRMS</p>
    </div>
    <p>${table.rows.length} row${table.rows.length === 1 ? '' : 's'} - ${table.columns.length} column${table.columns.length === 1 ? '' : 's'}</p>
  </header>
  <div class="table-wrap">
    <table>
      <thead><tr>${head}</tr></thead>
      <tbody>
${body}
      </tbody>
    </table>
  </div>
  <footer><span>Confidential - role-scoped report generated by Swift Workforce.</span><span>Max 500 rows per report. Generated files expire after 24 hours.</span></footer>
</main>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Minimal XLSX writer (valid OOXML zip, stored entries, no external deps)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i] ?? 0;
    crc = (CRC_TABLE[(crc ^ byte) & 0xFF] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function zipStored(entries: { name: string; content: Buffer }[]): Buffer {
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | (Math.floor(now.getSeconds() / 2) & 0x1F);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.content;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, end]);
}

function xmlEscape(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function renderReportXlsx(table: ReportTable, options: ReportRenderOptions): Buffer {
  const columnCount = Math.max(1, table.columns.length);
  const lastCol = columnLetter(columnCount - 1);
  const lastRow = table.rows.length + 1;

  const widths = Array.from({ length: columnCount }, (_v, idx) => {
    let maxLen = cellText(table.columns[idx] ?? '').length;
    for (const row of table.rows) maxLen = Math.max(maxLen, cellText(row[idx]).length);
    return Math.min(60, Math.max(10, Math.round(maxLen * 1.1 + 2)));
  });

  const sheetRows: string[] = [];
  const headerCells = Array.from({ length: columnCount }, (_v, idx) => {
    const ref = `${columnLetter(idx)}1`;
    const text = neutralizeSpreadsheetCell(table.columns[idx] ?? '');
    return `<c r="${ref}" s="1" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
  }).join('');
  sheetRows.push(`<row r="1" ht="24" customHeight="1">${headerCells}</row>`);

  table.rows.forEach((row, rowIndex) => {
    const r = rowIndex + 2;
    const cells = Array.from({ length: columnCount }, (_v, idx) => {
      const raw = row[idx];
      const ref = `${columnLetter(idx)}${r}`;
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return `<c r="${ref}" s="2"><v>${raw}</v></c>`;
      }
      const text = neutralizeSpreadsheetCell(raw);
      return `<c r="${ref}" s="2" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
    }).join('');
    sheetRows.push(`<row r="${r}">${cells}</row>`);
  });

  const cols = widths.map((width, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${width}" customWidth="1"/>`).join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetPr><tabColor rgb="FF0B2D4D"/></sheetPr>
<dimension ref="A1:${lastCol}${Math.max(1, lastRow)}"/>
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${cols}</cols>
<sheetData>${sheetRows.join('')}</sheetData>
<autoFilter ref="A1:${lastCol}${Math.max(1, lastRow)}"/>
<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
</worksheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><color rgb="FF1F2937"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B2D4D"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD8E3EE"/></left><right style="thin"><color rgb="FFD8E3EE"/></right><top style="thin"><color rgb="FFD8E3EE"/></top><bottom style="thin"><color rgb="FFD8E3EE"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  void options;
  return zipStored([
    { name: '[Content_Types].xml', content: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', content: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', content: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', content: Buffer.from(workbookRels, 'utf8') },
    { name: 'xl/styles.xml', content: Buffer.from(stylesXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', content: Buffer.from(sheetXml, 'utf8') },
  ]);
}

// ---------------------------------------------------------------------------
// Minimal PDF writer (landscape A4, Helvetica, multi-page table)
// ---------------------------------------------------------------------------

function pdfSafeText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/₹/g, 'Rs.')
    .replace(/[→←]/g, '->')
    .replace(/[≤]/g, '<=')
    .replace(/[≥]/g, '>=')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapPdfText(text: string, maxWidth: number, fontSize: number, bold = false): string[] {
  const clean = pdfSafeText(text);
  if (!clean) return [''];
  const charWidth = fontSize * (bold ? 0.56 : 0.52);
  const maxChars = Math.max(1, Math.floor(maxWidth / charWidth));
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (word.length > maxChars) {
      if (current) { lines.push(current); current = ''; }
      let rest = word;
      while (rest.length > maxChars) {
        lines.push(rest.slice(0, maxChars));
        rest = rest.slice(maxChars);
      }
      current = rest;
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

interface PdfTextOp { x: number; yTop: number; text: string; font: 'F1' | 'F2'; size: number; color: [number, number, number]; }
interface PdfRectOp { x: number; yTop: number; w: number; h: number; color: [number, number, number]; }

const PDF_PAGE_W = 842;
const PDF_PAGE_H = 595;
const PDF_MARGIN = 24;
const PDF_FOOTER_H = 18;
const PDF_NAVY: [number, number, number] = [0.043, 0.176, 0.302];
const PDF_WHITE: [number, number, number] = [1, 1, 1];
const PDF_TEXT: [number, number, number] = [0.12, 0.16, 0.22];
const PDF_MUTED: [number, number, number] = [0.36, 0.44, 0.53];
const PDF_ZEBRA: [number, number, number] = [0.965, 0.976, 0.988];
const PDF_LINE: [number, number, number] = [0.86, 0.9, 0.94];

export function renderReportPdf(table: ReportTable, options: ReportRenderOptions): Buffer {
  const columns = table.columns.length ? table.columns : [''];
  const colCount = columns.length;
  const fontBody = colCount <= 7 ? 8.4 : colCount <= 10 ? 7.6 : 6.8;
  const fontHeader = Math.max(6.8, fontBody - 0.2);
  const lineHeight = fontBody + 2.4;
  const cellPadX = 3;
  const cellPadY = 3;
  const tableWidth = PDF_PAGE_W - PDF_MARGIN * 2;

  // Column widths proportional to content length; sum always equals available width.
  const weights = columns.map((column, idx) => {
    let maxLen = pdfSafeText(column).length;
    for (const row of table.rows) maxLen = Math.max(maxLen, pdfSafeText(cellText(row[idx])).length);
    return Math.max(7, Math.min(42, maxLen));
  });
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
  const colWidths = weights.map((w) => (tableWidth * w) / weightSum);

  const headerLines = columns.map((column, idx) => wrapPdfText(column, (colWidths[idx] ?? 40) - cellPadX * 2, fontHeader, true));
  const headerLineCount = Math.max(1, ...headerLines.map((l) => l.length));
  const headerHeight = headerLineCount * (fontHeader + 2) + cellPadY * 2;

  interface PreparedRow { lines: string[][]; height: number; }
  const prepared: PreparedRow[] = table.rows.map((row) => {
    const lines = columns.map((_column, idx) => {
      const wrapped = wrapPdfText(cellText(row[idx]), (colWidths[idx] ?? 40) - cellPadX * 2, fontBody);
      return wrapped.length > 4 ? [...wrapped.slice(0, 3), `${wrapped[3]}...`] : wrapped;
    });
    const maxLines = Math.max(1, ...lines.map((l) => l.length));
    return { lines, height: maxLines * lineHeight + cellPadY * 2 };
  });

  const firstPageTop = PDF_MARGIN + 44;
  const nextPageTop = PDF_MARGIN + 16;
  const maxY = PDF_PAGE_H - PDF_MARGIN - PDF_FOOTER_H;

  // Paginate rows first so page numbers are exact.
  const pages: { rows: { row: PreparedRow; striped: boolean }[] }[] = [];
  let currentRows: { row: PreparedRow; striped: boolean }[] = [];
  let y = firstPageTop + headerHeight;
  let striped = false;
  for (const row of prepared) {
    if (y + row.height > maxY) {
      pages.push({ rows: currentRows });
      currentRows = [];
      y = nextPageTop + headerHeight;
      striped = false;
    }
    currentRows.push({ row, striped });
    striped = !striped;
    y += row.height;
  }
  pages.push({ rows: currentRows });
  if (pages.length === 0) pages.push({ rows: [] });

  const pageContents: string[] = [];
  pages.forEach((page, pageIndex) => {
    const texts: PdfTextOp[] = [];
    const rects: PdfRectOp[] = [];
    const isFirst = pageIndex === 0;

    if (isFirst) {
      texts.push({ x: PDF_MARGIN, yTop: PDF_MARGIN + 4, text: options.title, font: 'F2', size: 16, color: PDF_NAVY });
      texts.push({
        x: PDF_MARGIN, yTop: PDF_MARGIN + 25,
        text: `Generated ${formatGeneratedIst(options.generatedAt)}  |  ${table.rows.length} row${table.rows.length === 1 ? '' : 's'}  |  ${colCount} column${colCount === 1 ? '' : 's'}`,
        font: 'F1', size: 8.4, color: PDF_MUTED,
      });
    } else {
      texts.push({ x: PDF_MARGIN, yTop: PDF_MARGIN, text: `${options.title} (continued)`, font: 'F2', size: 10, color: PDF_NAVY });
    }

    const tableTop = isFirst ? firstPageTop : nextPageTop;
    // Header row
    rects.push({ x: PDF_MARGIN, yTop: tableTop, w: tableWidth, h: headerHeight, color: PDF_NAVY });
    let xCursor = PDF_MARGIN;
    headerLines.forEach((lines, idx) => {
      const width = colWidths[idx] ?? 40;
      lines.forEach((line, lineIdx) => {
        texts.push({
          x: xCursor + cellPadX,
          yTop: tableTop + cellPadY + lineIdx * (fontHeader + 2) + fontHeader * 0.15,
          text: line, font: 'F2', size: fontHeader, color: PDF_WHITE,
        });
      });
      xCursor += width;
    });

    // Data rows
    let rowTop = tableTop + headerHeight;
    for (const entry of page.rows) {
      const { row } = entry;
      if (entry.striped) rects.push({ x: PDF_MARGIN, yTop: rowTop, w: tableWidth, h: row.height, color: PDF_ZEBRA });
      rects.push({ x: PDF_MARGIN, yTop: rowTop + row.height - 0.5, w: tableWidth, h: 0.5, color: PDF_LINE });
      let cellX = PDF_MARGIN;
      row.lines.forEach((lines, idx) => {
        const width = colWidths[idx] ?? 40;
        lines.forEach((line, lineIdx) => {
          texts.push({
            x: cellX + cellPadX,
            yTop: rowTop + cellPadY + lineIdx * lineHeight + fontBody * 0.15,
            text: line, font: 'F1', size: fontBody, color: PDF_TEXT,
          });
        });
        cellX += width;
      });
      rowTop += row.height;
    }

    if (table.rows.length === 0) {
      texts.push({ x: PDF_MARGIN + 6, yTop: tableTop + headerHeight + 14, text: 'No records found for this report.', font: 'F1', size: 9, color: PDF_MUTED });
    }

    // Footer
    const footerY = PDF_PAGE_H - PDF_MARGIN - 6;
    rects.push({ x: PDF_MARGIN, yTop: footerY - 10, w: tableWidth, h: 0.5, color: PDF_LINE });
    texts.push({ x: PDF_MARGIN, yTop: footerY, text: 'Confidential - Swift Workforce HRMS', font: 'F1', size: 7.4, color: PDF_MUTED });
    const pageLabel = `Page ${pageIndex + 1} of ${pages.length}`;
    texts.push({ x: PDF_PAGE_W - PDF_MARGIN - pageLabel.length * 3.9, yTop: footerY, text: pageLabel, font: 'F1', size: 7.4, color: PDF_MUTED });

    const commands: string[] = [];
    for (const r of rects) {
      const yPdf = PDF_PAGE_H - r.yTop - r.h;
      commands.push(`${r.color[0].toFixed(3)} ${r.color[1].toFixed(3)} ${r.color[2].toFixed(3)} rg ${r.x.toFixed(2)} ${yPdf.toFixed(2)} ${r.w.toFixed(2)} ${r.h.toFixed(2)} re f`);
    }
    for (const t of texts) {
      const baseline = PDF_PAGE_H - t.yTop - t.size * 0.8;
      commands.push(`BT /${t.font} ${t.size.toFixed(2)} Tf ${t.color[0].toFixed(3)} ${t.color[1].toFixed(3)} ${t.color[2].toFixed(3)} rg 1 0 0 1 ${t.x.toFixed(2)} ${baseline.toFixed(2)} Tm (${pdfEscape(t.text)}) Tj ET`);
    }
    pageContents.push(commands.join('\n'));
  });

  // Assemble PDF objects.
  const objects: Buffer[] = [];
  const addObj = (content: Buffer | string) => {
    objects.push(Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1'));
    return objects.length;
  };
  const catalogId = addObj(''); // 1
  const pagesId = addObj(''); // 2
  const f1Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'); // 3
  const f2Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'); // 4
  const pageIds: number[] = [];
  for (const content of pageContents) {
    const contentBuf = Buffer.from(content, 'latin1');
    const contentId = addObj(Buffer.concat([
      Buffer.from(`<< /Length ${contentBuf.length} >>\nstream\n`, 'latin1'),
      contentBuf,
      Buffer.from('\nendstream', 'latin1'),
    ]));
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PDF_PAGE_W} ${PDF_PAGE_H}] /Resources << /Font << /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }
  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    'latin1',
  );

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let offset = chunks[0]!.length;
  const offsets: number[] = [];
  objects.forEach((body, idx) => {
    offsets.push(offset);
    const prefix = Buffer.from(`${idx + 1} 0 obj\n`, 'latin1');
    const suffix = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(prefix, body, suffix);
    offset += prefix.length + body.length + suffix.length;
  });
  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

export function serializeReport(
  format: ReportFormat,
  table: ReportTable,
  options: ReportRenderOptions,
): RenderedReport {
  const meta = REPORT_FORMAT_META[format];
  let content: Buffer;
  if (format === 'CSV') content = Buffer.from(renderCsv(table), 'utf8');
  else if (format === 'XLSX') content = renderReportXlsx(table, options);
  else if (format === 'PDF') content = renderReportPdf(table, options);
  else if (format === 'JSON') content = Buffer.from(renderReportJson(table, options), 'utf8');
  else content = Buffer.from(renderReportHtml(table, options), 'utf8');
  return { content, contentType: meta.contentType, extension: meta.extension };
}
