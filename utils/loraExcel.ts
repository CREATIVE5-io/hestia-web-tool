// LoRa device import/export via Excel (.xlsx) or CSV.
// Pure helpers: template generation, file parsing and per-row validation.
// Writing to the module is done by importSingleChDevices / importEightChDevices in useLoRaConnection.

import readXlsxFile from 'read-excel-file/browser';
import writeXlsxFile from 'write-excel-file/browser';
import type { LoRaDevice, EightChDevice } from '../types';
import { LORA_MAX_DEVICES_EXTENDED, parseLoRaFwVersion } from '../types';

export type LoRaModuleKind = 'Single Channel' | '8 Channels';

export const SHEET_SINGLE = 'Single Channel';
export const SHEET_EIGHT = '8 Channels';
const SHEET_HELP = 'Instructions';
export const TEMPLATE_FILE_NAME = 'Hestia_LoRa_Devices_Template.xlsx';

// Column titles. Matching on import is case-insensitive and ignores spaces, brackets and punctuation.
const SINGLE_COLS = {
  idx: 'Index',
  id: 'Device ID',
  nsKey: 'Network Session Key',
  appKey: 'Application Session Key',
  devEUI: 'OTAA DevEUI',
  appEUI: 'OTAA AppEUI',
  otaaAppKey: 'OTAA AppKey',
} as const;

const EIGHT_COLS = {
  devEUI: 'DevEUI',
  devAddr: 'DevAddr',
  mode: 'Mode',
  nwkSKey: 'NwkSKey',
  appSKey: 'AppSKey',
  appEUI: 'AppEUI',
  appKey: 'AppKey',
} as const;

const EIGHT_CH_TEMPLATE_ROWS = 100;

// ------------------------------------------------------------------ template

const text = (value: string) => ({ value, type: String, format: '@' });
const header = (value: string) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#DCE6F1' });

export async function downloadLoRaTemplate(): Promise<void> {
  const singleData = [
    Object.values(SINGLE_COLS).map(header),
    // Pre-filled index column; rows left blank are ignored on import
    ...Array.from({ length: LORA_MAX_DEVICES_EXTENDED }, (_, i) => [
      i, text(''), text(''), text(''), text(''), text(''), text(''),
    ]),
  ];
  const eightData = [
    Object.values(EIGHT_COLS).map(header),
    ...Array.from({ length: EIGHT_CH_TEMPLATE_ROWS }, () => [
      text(''), text(''), text(''), text(''), text(''), text(''), text(''),
    ]),
  ];
  const help = [
    [header('Hestia Control Suite: LoRa device import template')],
    [''],
    ['Fill in the sheet that matches your LoRa module, save the file, then use Import in the LoRa Configuration tab.'],
    ['All key and ID columns are formatted as Text. Keep them as Text so Excel does not drop leading zeros.'],
    ['Values are hexadecimal (0-9, A-F). A leading 0x is allowed and removed.'],
    [''],
    [header(`Sheet "${SHEET_SINGLE}"`)],
    ['Index: device slot. 0-15 on LoRa FW older than V1.3.2, 0-30 on V1.3.2 or newer. Rows with no Device ID and keys are ignored.'],
    ['Device ID: 8 hex characters. Network Session Key, Application Session Key: 32 hex characters each.'],
    ['OTAA DevEUI, OTAA AppEUI (16 hex each) and OTAA AppKey (32 hex): optional. Fill all three to enable OTAA (LoRa FW V1.3.0 or newer), or leave all three empty.'],
    [''],
    [header(`Sheet "${SHEET_EIGHT}"`)],
    ['DevEUI: 16 hex, DevAddr: 8 hex, Mode: ABP or OTAA.'],
    ['ABP needs NwkSKey and AppSKey (32 hex each). OTAA needs AppEUI (16 hex) and AppKey (32 hex).'],
    [''],
    ['Example (Single Channel)'],
    ['0', '002fb278', '2B7E151628AED2A6ABF7158809CF4F3C', '2B7E151628AED2A6ABF7158809CF4F3C'],
  ];

  const blob = await writeXlsxFile([
    {
      sheet: SHEET_SINGLE,
      data: singleData,
      columns: [{ width: 8 }, { width: 12 }, { width: 38 }, { width: 38 }, { width: 20 }, { width: 20 }, { width: 38 }],
      stickyRowsCount: 1,
    },
    {
      sheet: SHEET_EIGHT,
      data: eightData,
      columns: [{ width: 20 }, { width: 12 }, { width: 8 }, { width: 38 }, { width: 38 }, { width: 20 }, { width: 38 }],
      stickyRowsCount: 1,
    },
    { sheet: SHEET_HELP, data: help, columns: [{ width: 120 }] },
  ] as Parameters<typeof writeXlsxFile>[0]).toBlob();

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = TEMPLATE_FILE_NAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ------------------------------------------------------------------ reading

/** A cell as read from the file. Numeric cells keep Excel's stored text so leading zeros can be restored. */
type Cell = { kind: 'text'; value: string } | { kind: 'number'; value: string } | { kind: 'other' } | null;

interface RawSheet {
  name: string;
  rows: Cell[][];
}

function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.trim() === '' ? null : { kind: 'text', value: v.trim() };
  if (typeof v === 'object' && v !== null && 'numeric' in v) return { kind: 'number', value: String((v as { numeric: string }).numeric) };
  if (typeof v === 'number') return { kind: 'number', value: String(v) };
  return { kind: 'other' };
}

function parseCsv(textContent: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const delim = (textContent.split(/\r?\n/, 1)[0].match(/;/g)?.length ?? 0) > (textContent.split(/\r?\n/, 1)[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  for (let i = 0; i < textContent.length; i++) {
    const ch = textContent[i];
    if (inQuotes) {
      if (ch === '"') {
        if (textContent[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && textContent[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function readSheets(file: File): Promise<RawSheet[]> {
  if (/\.csv$/i.test(file.name)) {
    const content = (await file.text()).replace(/^﻿/, '');
    return [{ name: file.name, rows: parseCsv(content).map(r => r.map(toCell)) }];
  }
  if (!/\.xlsx$/i.test(file.name)) {
    throw new Error('Unsupported file type. Use an .xlsx file (Excel) or a .csv file.');
  }
  const sheets = await readXlsxFile<{ numeric: string }>(file, { parseNumber: (s: string) => ({ numeric: s }) });
  return sheets.map(s => ({ name: s.sheet, rows: s.data.map(r => r.map(toCell)) }));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Map each wanted column key to its index in the header row, or throw with the missing titles. */
function mapColumns<C extends Record<string, string>>(headerRow: Cell[], cols: C, required: (keyof C)[]): Record<keyof C, number> {
  const titles = headerRow.map(c => (c && c.kind !== 'other' ? norm(c.value) : ''));
  const out = {} as Record<keyof C, number>;
  const missing: string[] = [];
  for (const key of Object.keys(cols) as (keyof C)[]) {
    const want = norm(cols[key]);
    // exact match first, then a header that ends with the title (e.g. "OTAA AppKey (32 hex)")
    let idx = titles.findIndex(t => t === want);
    if (idx < 0) idx = titles.findIndex(t => t.startsWith(want));
    out[key] = idx;
    if (idx < 0 && required.includes(key)) missing.push(cols[key]);
  }
  if (missing.length) throw new Error(`Missing column(s): ${missing.join(', ')}. Use the template's header row.`);
  return out;
}

// ------------------------------------------------------------------ validation

export interface ImportRow<T> {
  /** 1-based row number in the spreadsheet, for messages. */
  rowNumber: number;
  device: T | null;
  errors: string[];
}

export interface ParsedImport<T> {
  fileName: string;
  sheetName: string;
  rows: ImportRow<T>[];
  ignoredBlankRows: number;
}

function hexField(cell: Cell, label: string, len: number, errors: string[], optional = false): string {
  if (!cell) {
    if (!optional) errors.push(`${label} is empty`);
    return '';
  }
  if (cell.kind === 'other') {
    errors.push(`${label} is not text (check the cell format)`);
    return '';
  }
  let v = cell.value.replace(/\s+/g, '');
  if (/^0x/i.test(v)) v = v.slice(2);
  if (cell.kind === 'number') {
    // Excel stored the value as a number: leading zeros are gone and long values lose precision
    if (!/^\d+$/.test(v) || v.length > 15) {
      errors.push(`${label}: Excel turned this into a number (${cell.value}). Format the column as Text and type it again`);
      return '';
    }
    v = v.padStart(len, '0');
  }
  if (!/^[0-9a-fA-F]*$/.test(v)) errors.push(`${label} must be hexadecimal (0-9, A-F)`);
  else if (v.length !== len) errors.push(`${label} must be ${len} hex characters (has ${v.length})`);
  return v;
}

const cellAt = (row: Cell[], idx: number): Cell => (idx >= 0 ? row[idx] ?? null : null);

function pickSheet(sheets: RawSheet[], wanted: string): RawSheet {
  const byName = sheets.find(s => norm(s.name) === norm(wanted));
  if (byName) return byName;
  const data = sheets.filter(s => norm(s.name) !== norm(SHEET_HELP));
  const other = wanted === SHEET_SINGLE ? SHEET_EIGHT : SHEET_SINGLE;
  if (data.length === 1 && norm(data[0].name) !== norm(other)) return data[0];
  throw new Error(`No "${wanted}" sheet found in the file. Use the template and fill the "${wanted}" sheet.`);
}

export async function parseSingleChFile(file: File): Promise<ParsedImport<LoRaDevice>> {
  const sheet = pickSheet(await readSheets(file), SHEET_SINGLE);
  if (sheet.rows.length === 0) throw new Error(`Sheet "${sheet.name}" is empty.`);
  const col = mapColumns(sheet.rows[0], SINGLE_COLS, ['idx', 'id', 'nsKey', 'appKey']);
  const rows: ImportRow<LoRaDevice>[] = [];
  let ignored = 0;

  sheet.rows.slice(1).forEach((r, i) => {
    const rowNumber = i + 2;
    const keyCells = (['id', 'nsKey', 'appKey', 'devEUI', 'appEUI', 'otaaAppKey'] as const).map(k => cellAt(r, col[k]));
    if (keyCells.every(c => !c)) { ignored++; return; }

    const errors: string[] = [];
    const idxCell = cellAt(r, col.idx);
    const idxStr = idxCell && idxCell.kind !== 'other' ? idxCell.value : '';
    if (!/^\d+$/.test(idxStr)) errors.push('Index must be a whole number');

    const id = hexField(cellAt(r, col.id), 'Device ID', 8, errors);
    const nsKey = hexField(cellAt(r, col.nsKey), 'Network Session Key', 32, errors);
    const appKey = hexField(cellAt(r, col.appKey), 'Application Session Key', 32, errors);

    const otaaCells = [cellAt(r, col.devEUI), cellAt(r, col.appEUI), cellAt(r, col.otaaAppKey)];
    const otaaMode = otaaCells.some(c => c);
    let devEUI = '', appEUI = '', otaaAppKey = '';
    if (otaaMode) {
      devEUI = hexField(otaaCells[0], 'OTAA DevEUI', 16, errors);
      appEUI = hexField(otaaCells[1], 'OTAA AppEUI', 16, errors);
      otaaAppKey = hexField(otaaCells[2], 'OTAA AppKey', 32, errors);
    }

    rows.push({
      rowNumber,
      errors,
      device: {
        idx: String(Number(idxStr || NaN)),
        id, nsKey, appKey,
        transmit_interval: '60',
        otaaMode,
        ...(otaaMode ? { devEUI, appEUI, otaaAppKey } : {}),
      },
    });
  });

  return { fileName: file.name, sheetName: sheet.name, rows, ignoredBlankRows: ignored };
}

export async function parseEightChFile(file: File): Promise<ParsedImport<EightChDevice>> {
  const sheet = pickSheet(await readSheets(file), SHEET_EIGHT);
  if (sheet.rows.length === 0) throw new Error(`Sheet "${sheet.name}" is empty.`);
  const col = mapColumns(sheet.rows[0], EIGHT_COLS, ['devEUI', 'devAddr', 'mode']);
  const rows: ImportRow<EightChDevice>[] = [];
  let ignored = 0;

  sheet.rows.slice(1).forEach((r, i) => {
    const rowNumber = i + 2;
    const cells = (Object.keys(EIGHT_COLS) as (keyof typeof EIGHT_COLS)[]).map(k => cellAt(r, col[k]));
    if (cells.every(c => !c)) { ignored++; return; }

    const errors: string[] = [];
    const modeCell = cellAt(r, col.mode);
    const modeStr = modeCell && modeCell.kind !== 'other' ? modeCell.value.toUpperCase() : '';
    if (modeStr !== 'ABP' && modeStr !== 'OTAA') errors.push('Mode must be ABP or OTAA');
    const mode: 'ABP' | 'OTAA' = modeStr === 'OTAA' ? 'OTAA' : 'ABP';
    // Which keys are required depends on the mode; with an invalid mode only check what is filled in
    const known = modeStr === 'ABP' || modeStr === 'OTAA';
    const abp = mode === 'ABP';

    const devEUI = hexField(cellAt(r, col.devEUI), 'DevEUI', 16, errors);
    const devAddr = hexField(cellAt(r, col.devAddr), 'DevAddr', 8, errors);
    const nwkSKey = hexField(cellAt(r, col.nwkSKey), 'NwkSKey', 32, errors, !known || !abp);
    const appSKey = hexField(cellAt(r, col.appSKey), 'AppSKey', 32, errors, !known || !abp);
    const appEUI = hexField(cellAt(r, col.appEUI), 'AppEUI', 16, errors, !known || abp);
    const appKey = hexField(cellAt(r, col.appKey), 'AppKey', 32, errors, !known || abp);

    rows.push({ rowNumber, errors, device: { devEUI, devAddr, nwkSKey, appSKey, appEUI, appKey, mode } });
  });

  return { fileName: file.name, sheetName: sheet.name, rows, ignoredBlankRows: ignored };
}

/**
 * Checks that depend on the connected module (slot count, OTAA support) and on other rows
 * (duplicates). Re-run when the LoRa FW version becomes known.
 */
export function validateSingleChRows(rows: ImportRow<LoRaDevice>[], maxDevices: number, fwVersion: string | null): string[][] {
  const seen = new Map<string, number>();
  const fw = parseLoRaFwVersion(fwVersion);
  const otaaUnsupported = fw !== null && (fw[0] < 1 || (fw[0] === 1 && fw[1] < 3));
  return rows.map(row => {
    const errs: string[] = [];
    const d = row.device;
    if (!d) return errs;
    const idx = Number(d.idx);
    if (Number.isInteger(idx)) {
      if (idx < 0 || idx >= maxDevices) {
        errs.push(maxDevices < LORA_MAX_DEVICES_EXTENDED && idx < LORA_MAX_DEVICES_EXTENDED
          ? `Index ${idx} needs LoRa FW V1.3.2 or newer (this module has slots 0-${maxDevices - 1})`
          : `Index must be 0-${maxDevices - 1}`);
      }
      const first = seen.get(d.idx);
      if (first !== undefined) errs.push(`Index ${idx} is also used in row ${first}`);
      else seen.set(d.idx, row.rowNumber);
    }
    if (d.otaaMode && otaaUnsupported) errs.push(`OTAA needs LoRa FW V1.3.0 or newer (module has ${fwVersion})`);
    return errs;
  });
}

export function validateEightChRows(rows: ImportRow<EightChDevice>[]): string[][] {
  const seen = new Map<string, number>();
  return rows.map(row => {
    const errs: string[] = [];
    const d = row.device;
    if (!d || !d.devEUI) return errs;
    const key = d.devEUI.toLowerCase();
    const first = seen.get(key);
    if (first !== undefined) errs.push(`DevEUI is also used in row ${first}`);
    else seen.set(key, row.rowNumber);
    return errs;
  });
}
