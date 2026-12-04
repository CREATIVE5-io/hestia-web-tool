import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowUpTrayIcon,
  TableCellsIcon,
  ExclamationTriangleIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import type { LoRaDevice, EightChDevice, ImportRowStatus } from '../types';
import {
  downloadLoRaTemplate,
  parseSingleChFile,
  parseEightChFile,
  validateSingleChRows,
  validateEightChRows,
  type LoRaModuleKind,
  type ParsedImport,
} from '../utils/loraExcel';

interface Props {
  moduleType: LoRaModuleKind;
  isConnected: boolean;
  isBusy: boolean;
  maxDevices: number;
  loraFwVersion: string | null;
  importSingleChDevices: (rows: LoRaDevice[], overwrite: boolean, onStatus: (i: number, s: ImportRowStatus) => void) => Promise<void>;
  importEightChDevices: (rows: EightChDevice[], overwrite: boolean, onStatus: (i: number, s: ImportRowStatus) => void) => Promise<void>;
  cancelImport: () => void;
}

type Parsed =
  | { kind: 'Single Channel'; data: ParsedImport<LoRaDevice> }
  | { kind: '8 Channels'; data: ParsedImport<EightChDevice> };

const STATUS_STYLE: Record<ImportRowStatus['state'], string> = {
  working: 'text-cyan-300',
  done: 'text-green-400',
  skipped: 'text-amber-300',
  failed: 'text-red-400',
};

const short = (s?: string) => (s && s.length > 12 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s || '—');

export const LoRaExcelImport: React.FC<Props> = ({
  moduleType, isConnected, isBusy, maxDevices, loraFwVersion,
  importSingleChDevices, importEightChDevices, cancelImport,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [statuses, setStatuses] = useState<(ImportRowStatus | undefined)[]>([]);
  const [running, setRunning] = useState(false);
  const [templateBusy, setTemplateBusy] = useState(false);

  // A file parsed for the other module type no longer applies
  const current = parsed && parsed.kind === moduleType ? parsed : null;

  // Row errors = format errors from parsing + checks against the module and other rows
  const rowErrors = useMemo<string[][]>(() => {
    if (!current) return [];
    const extra = current.kind === 'Single Channel'
      ? validateSingleChRows(current.data.rows, maxDevices, loraFwVersion)
      : validateEightChRows(current.data.rows);
    return current.data.rows.map((r, i) => [...r.errors, ...extra[i]]);
  }, [current, maxDevices, loraFwVersion]);

  const rowCount = current?.data.rows.length ?? 0;
  const errorCount = rowErrors.filter(e => e.length > 0).length;
  const finished = statuses.filter(s => s && s.state !== 'working').length;

  const handleTemplate = async () => {
    setTemplateBusy(true);
    try {
      await downloadLoRaTemplate();
    } catch (err) {
      setFileError(`Could not create the template: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTemplateBusy(false);
    }
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setFileError(null);
    setStatuses([]);
    setParsed(null);
    try {
      if (moduleType === 'Single Channel') {
        setParsed({ kind: moduleType, data: await parseSingleChFile(file) });
      } else {
        setParsed({ kind: moduleType, data: await parseEightChFile(file) });
      }
    } catch (err) {
      setFileError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleWrite = async () => {
    if (!current || errorCount > 0) return;
    setRunning(true);
    setStatuses([]);
    const onStatus = (i: number, s: ImportRowStatus) =>
      setStatuses(prev => { const next = [...prev]; next[i] = s; return next; });
    try {
      if (current.kind === 'Single Channel') {
        await importSingleChDevices(current.data.rows.map(r => r.device!), overwrite, onStatus);
      } else {
        await importEightChDevices(current.data.rows.map(r => r.device!), overwrite, onStatus);
      }
    } finally {
      setRunning(false);
    }
  };

  const handleClear = () => {
    setParsed(null);
    setStatuses([]);
    setFileError(null);
  };

  const btn = 'flex items-center gap-2 px-4 py-2 rounded-lg font-medium text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-800';

  return (
    <div className="bg-slate-800/50 p-6 rounded-2xl border border-slate-700 backdrop-blur-sm space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="p-2 bg-emerald-600/20 rounded-lg border border-emerald-500/30">
            <TableCellsIcon className="w-5 h-5 text-emerald-400" />
          </div>
          <h2 className="text-lg font-bold text-white">Import Devices from Excel</h2>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={handleTemplate} disabled={templateBusy} className={`${btn} bg-slate-700 hover:bg-slate-600 text-slate-100 focus-visible:ring-slate-400`}>
            <ArrowDownTrayIcon className="w-4 h-4" />
            Download Template
          </button>
          <button onClick={() => fileInputRef.current?.click()} disabled={running} className={`${btn} bg-emerald-600 hover:bg-emerald-500 text-white focus-visible:ring-emerald-500`}>
            <ArrowUpTrayIcon className="w-4 h-4" />
            Choose File
          </button>
          <input ref={fileInputRef} type="file" accept=".xlsx,.csv" className="hidden" onChange={handleFile} />
        </div>
      </div>

      <p className="text-sm text-slate-400">
        Fill the <span className="text-slate-200 font-medium">"{moduleType}"</span> sheet of the template, then choose the file.
        Rows are checked here first; nothing is sent to the module until you click <span className="text-slate-200 font-medium">Write to Module</span>.
        {moduleType === 'Single Channel' && (
          <> This module has slots 0-{maxDevices - 1}{loraFwVersion ? ` (LoRa FW ${loraFwVersion})` : isConnected ? '' : '; connect to read the LoRa firmware version'}.</>
        )}
      </p>

      {fileError && (
        <div className="flex items-start gap-2 p-3 bg-red-900/20 border border-red-800/50 rounded-lg">
          <ExclamationTriangleIcon className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <p className="text-sm text-red-300">{fileError}</p>
        </div>
      )}

      {current && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <div className="text-slate-300">
              <span className="font-medium text-white">{current.data.fileName}</span>
              <span className="text-slate-500"> · sheet "{current.data.sheetName}"</span>
              <span> · {rowCount} device{rowCount === 1 ? '' : 's'}</span>
              {errorCount > 0 && <span className="text-red-400"> · {errorCount} with errors</span>}
              {current.data.ignoredBlankRows > 0 && <span className="text-slate-500"> · {current.data.ignoredBlankRows} empty rows ignored</span>}
            </div>
            <button onClick={handleClear} disabled={running} className="flex items-center gap-1 text-slate-400 hover:text-slate-200 disabled:opacity-50">
              <XMarkIcon className="w-4 h-4" /> Clear
            </button>
          </div>

          {rowCount > 0 && (
            <div className="overflow-x-auto max-h-96 overflow-y-auto rounded-lg border border-slate-700">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-800 text-slate-400 text-xs uppercase tracking-wide">
                  <tr>
                    <th className="px-3 py-2 text-left">Row</th>
                    {current.kind === 'Single Channel' ? (
                      <><th className="px-3 py-2 text-left">Index</th><th className="px-3 py-2 text-left">Device ID</th><th className="px-3 py-2 text-left">OTAA</th></>
                    ) : (
                      <><th className="px-3 py-2 text-left">DevEUI</th><th className="px-3 py-2 text-left">DevAddr</th><th className="px-3 py-2 text-left">Mode</th></>
                    )}
                    <th className="px-3 py-2 text-left">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-700/60">
                  {current.data.rows.map((r, i) => {
                    const errs = rowErrors[i] ?? [];
                    const st = statuses[i];
                    return (
                      <tr key={r.rowNumber} className={errs.length ? 'bg-red-900/10' : ''}>
                        <td className="px-3 py-2 text-slate-500">{r.rowNumber}</td>
                        {current.kind === 'Single Channel' ? (() => {
                          const d = r.device as LoRaDevice;
                          return (<>
                            <td className="px-3 py-2 font-mono text-slate-200">{d.idx === 'NaN' ? '—' : d.idx}</td>
                            <td className="px-3 py-2 font-mono text-slate-200">{d.id || '—'}</td>
                            <td className="px-3 py-2 text-slate-300">{d.otaaMode ? 'Yes' : '—'}</td>
                          </>);
                        })() : (() => {
                          const d = r.device as EightChDevice;
                          return (<>
                            <td className="px-3 py-2 font-mono text-slate-200" title={d.devEUI}>{short(d.devEUI)}</td>
                            <td className="px-3 py-2 font-mono text-slate-200">{d.devAddr || '—'}</td>
                            <td className="px-3 py-2 text-slate-300">{d.mode}</td>
                          </>);
                        })()}
                        <td className="px-3 py-2">
                          {errs.length > 0 ? (
                            <ul className="text-red-300 text-xs space-y-0.5">{errs.map((e, k) => <li key={k}>{e}</li>)}</ul>
                          ) : st ? (
                            <span className={`text-xs ${STATUS_STYLE[st.state]}`}>{st.message}</span>
                          ) : (
                            <span className="text-xs text-slate-400">Ready</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {rowCount > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-sm text-slate-300">
                <input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} disabled={running} className="rounded border-slate-600 bg-slate-900" />
                Overwrite existing devices
                <span className="text-slate-500">
                  ({moduleType === 'Single Channel' ? 'a slot that already holds another device is replaced' : 'an existing DevEUI is deleted, then added again'}; otherwise it is skipped)
                </span>
              </label>
              <div className="flex items-center gap-3">
                {running && <span className="text-sm text-slate-400">{finished}/{rowCount}</span>}
                {running ? (
                  <button onClick={cancelImport} className={`${btn} bg-red-600 hover:bg-red-500 text-white focus-visible:ring-red-500`}>Stop</button>
                ) : (
                  <button
                    onClick={handleWrite}
                    disabled={!isConnected || isBusy || errorCount > 0}
                    title={!isConnected ? 'Connect to the dongle first' : errorCount > 0 ? 'Fix the rows with errors, then choose the file again' : undefined}
                    className={`${btn} bg-green-600 hover:bg-green-500 text-white focus-visible:ring-green-500`}
                  >
                    Write to Module ({rowCount})
                  </button>
                )}
              </div>
            </div>
          )}

          {errorCount > 0 && (
            <p className="text-xs text-red-300">Fix the {errorCount} row{errorCount === 1 ? '' : 's'} with errors in Excel, save, and choose the file again.</p>
          )}
          {!isConnected && rowCount > 0 && errorCount === 0 && (
            <p className="text-xs text-slate-400">Click Serial Connect to write these devices to the module.</p>
          )}
          {running && (
            <p className="text-xs text-slate-500">Each device takes several seconds over the dongle link.</p>
          )}
        </>
      )}
    </div>
  );
};
