
export enum ConnectionState {
  DISCONNECTED = 'DISCONNECTED',
  CONNECTING = 'CONNECTING',
  CONNECTED = 'CONNECTED',
  ERROR = 'ERROR'
}

export enum DriverMode {
  AUTO = 'AUTO',
  NATIVE = 'NATIVE',
  POLYFILL = 'POLYFILL'
}

export interface LogEntry {
  id: string;
  timestamp: string;
  direction: 'TX' | 'RX' | 'SYS';
  message: string;
  isError?: boolean;
}

export interface DongleStatus {
  moduleAtReady: boolean;
  downlinkReady: boolean;
  simReady: boolean;
  networkRegistered: boolean;
  socketReady: boolean;
}

export interface DongleData {
  serialNumber: string;
  modelName: string;
  fwVersion: string;
  imsi: string;
  status: DongleStatus;
  rsrp: string;
  sinr: string;
  loraData: string;
  /** One entry per LoRa device ID, in the order first received; updated in place on new data. */
  loraDevices: LoRaDataEntry[];
  lastUpdated: number;
  configApplied?: boolean;
  currentConfig?: NTNConfig;
  activeMode?: 0 | 1 | 2 | 3;
  csqGpsInterval?: number;
}

/** Latest uplink from one LoRa device, as read with AT+BISGET=? (single channel) or AT+BISULGET (8 channels). */
export interface LoRaDataEntry {
  deviceId: string;
  payload: string;
  rssi: string;
  snr: string;
  /** Full reply text, for replies that do not have the usual fields. */
  raw: string;
  updatedAt: number;
  count: number;
}

/**
 * Parse a LoRa data reply. Both modules reply "<device ID>,<data>,<RSSI>,<SNR>"
 * (as in Hestia-IoT-Web hestia_info.py); anything else is kept whole under an empty device ID.
 */
export const parseLoRaData = (raw: string): Omit<LoRaDataEntry, 'updatedAt' | 'count'> => {
  const text = raw.trim();
  const parts = text.split(',').map(p => p.trim());
  if (parts.length >= 2 && parts[0]) {
    return { deviceId: parts[0], payload: parts[1] ?? '', rssi: parts[2] ?? '', snr: parts[3] ?? '', raw: text };
  }
  return { deviceId: '', payload: text, rssi: '', snr: '', raw: text };
};

/** Add the reply as a new device entry, or update the entry with the same device ID. */
export const mergeLoRaData = (entries: LoRaDataEntry[], raw: string, now: number): LoRaDataEntry[] => {
  const parsed = parseLoRaData(raw);
  const key = parsed.deviceId.toLowerCase();
  const i = entries.findIndex(e => e.deviceId.toLowerCase() === key);
  if (i < 0) return [...entries, { ...parsed, updatedAt: now, count: 1 }];
  const next = [...entries];
  next[i] = { ...parsed, updatedAt: now, count: entries[i].count + 1 };
  return next;
};

export interface NTNConfig {
  apn: string;
  remoteIp: string;
  remotePort: string;
  localPort?: string;
}

export interface PCIE2CommandResult {
  success: boolean;
  data: string | null;
  dataLength: number;
  error?: string;
}

export interface DongleConnectionHandle {
  connectionState: ConnectionState;
  connect: (mode: DriverMode) => Promise<void>;
  disconnect: () => Promise<void>;
  logs: LogEntry[];
  clearLogs: () => void;
  data: DongleData;
  applyNTNConfig: (config: NTNConfig) => Promise<boolean>;
  applyActiveMode: (mode: 0 | 1) => Promise<void>;
  applyCsqGpsInterval: (value: number) => Promise<void>;
  sendNtnModuleCommand: (command: string, timeoutMs?: number) => Promise<string | null>;
  sendUplinkData: (text: string, timeoutMs?: number) => Promise<string | null>;
  isReadLoopActive: boolean;
  isDeviceReady: boolean;
  startReadLoop: () => Promise<void>;
  startReadLoopOnly: () => Promise<void>;
  stopReadLoop: () => void;
  writeBytes?: (bytes: Uint8Array) => Promise<void>;
  sendPCIE2Command?: (command: string) => Promise<PCIE2CommandResult>;
  readPCIE2Response?: () => Promise<PCIE2CommandResult>;
  testLoRaCommands?: () => Promise<void>;
}

/**
 * Single-channel LoRa device slots (AT+BISDEV index 0 .. count-1) depend on the LoRa
 * module firmware (AT+VER=?), as in Hestia-sample-Python get_max_node_count():
 * FW >= V1.3.2 has 31 slots (0-30), older or unknown FW has 16 (0-15).
 */
export const LORA_MAX_DEVICES_LEGACY = 16;
export const LORA_MAX_DEVICES_EXTENDED = 31;
const LORA_EXTENDED_SLOTS_MIN_FW: [number, number, number] = [1, 3, 2];

/** Parse a LoRa FW version such as 'V1.3.2' into [1, 3, 2]; null if none is found. */
export const parseLoRaFwVersion = (raw: string | null | undefined): [number, number, number] | null => {
  const m = raw?.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

export const getLoRaMaxDevices = (fwVersion: string | null | undefined): number => {
  const v = parseLoRaFwVersion(fwVersion);
  if (!v) return LORA_MAX_DEVICES_LEGACY;
  for (let i = 0; i < 3; i++) {
    if (v[i] !== LORA_EXTENDED_SLOTS_MIN_FW[i]) {
      return v[i] > LORA_EXTENDED_SLOTS_MIN_FW[i] ? LORA_MAX_DEVICES_EXTENDED : LORA_MAX_DEVICES_LEGACY;
    }
  }
  return LORA_MAX_DEVICES_EXTENDED;
};

export const MODBUS_CONSTANTS = {
  SLAVE_ID: 1,
  BAUD_RATE: 115200,
  READ_HOLDING_REGISTERS: 0x03,
  READ_INPUT_REGISTERS: 0x04,
  WRITE_SINGLE_REGISTER: 0x06,
  WRITE_MULTIPLE_REGISTERS: 0x10,
  
  // Register Addresses
  ADDR_PASSWORD: 0x0000,
  ADDR_SN: 0xEA60,
  ADDR_MODEL_NAME: 0xEA66,
  ADDR_FW_VER: 0xEA6B,
  ADDR_STATUS: 0xEA71,
  ADDR_IMSI: 0xEB00,
  ADDR_SINR: 0xEB13,
  ADDR_RSRP: 0xEB15,

  // Configuration Addresses
  ADDR_REMOTE_PORT: 0xC3B8,
  ADDR_APN: 0xC3BB,
  ADDR_REMOTE_IP: 0xC3CA,
  ADDR_LOCAL_PORT: 0xC3D5,
  ADDR_ACTIVE_MODE: 0xC358,
  // How often the dongle refreshes CSQ (RSRP/SINR) and GPS from the NTN module. Saved to EEPROM.
  ADDR_CSQ_GPS_INTERVAL: 0xC35B,
  // NTN service mode (input register): 1 = NIDD, 2 = UDP. Writing it (FC 0x06) needs
  // SERVICE_MODE_UNLOCK_KEY written to ADDR_SERVICE_MODE_UNLOCK first and takes effect after an
  // MCU reset (MCU_RESET_MAGIC to ADDR_MCU_RESET).
  ADDR_SERVICE_MODE: 0xEB29,
  SERVICE_MODE_NIDD: 1,
  SERVICE_MODE_UDP: 2,
  ADDR_SERVICE_MODE_UNLOCK: 0xFFD0,
  SERVICE_MODE_UNLOCK_KEY: 0xAA55,
  ADDR_MCU_RESET: 0xFD00,
  MCU_RESET_MAGIC: 0xAA55,
  // UART passthrough switch: write 0x03 (MODE 3) to drop the dongle into direct AT command mode.
  ADDR_UART_MODE: 0xC350,

  // nRF9151 (A1+/A2+) NTN/TN module command channel: write ASCII + CRLF to ADDR_NTN_CMD,
  // then poll the reply length (registers) and read the reply data.
  ADDR_NTN_CMD: 0x9C40,
  ADDR_NTN_REPLY_LEN: 0xF060,
  ADDR_NTN_REPLY_DATA: 0xF061,

  // Uplink to the cloud: write the payload as hex text + CRLF from ADDR_UPLINK_DATA (64 registers
  // per write); the ACK comes back on ADDR_NTN_REPLY_LEN / ADDR_NTN_REPLY_DATA.
  // ADDR_UPLINK_AVAILABLE reads 0 when the uplink buffer is free.
  ADDR_UPLINK_DATA: 0xC550,
  ADDR_UPLINK_AVAILABLE: 0xEA7D,

  // PCIE2 CMD Addresses
  PCIE2_CMD_START: 0xC700,
  PCIE2_MOD_LEN: 0xF860,
  PCIE2_MOD_START: 0xF861,
  PCIE2_DATA_LEN: 0xF460,
  PCIE2_DATA_START: 0xF461,
};

// Values accepted by ADDR_CSQ_GPS_INTERVAL; anything else returns Modbus exception 0x03.
export const CSQ_GPS_INTERVAL_OPTIONS: { value: number; label: string }[] = [
  { value: 0xFE, label: 'Default (~0.9 s)' },
  { value: 1, label: '1 min' },
  { value: 2, label: '10 min' },
  { value: 3, label: '30 min' },
  { value: 4, label: '60 min' },
  { value: 0, label: 'Disabled' },
];

export const getCsqGpsIntervalLabel = (value?: number): string =>
  CSQ_GPS_INTERVAL_OPTIONS.find(o => o.value === value)?.label ?? 'Unknown';

// How often the web tool reads RSRP/SINR for a given ADDR_CSQ_GPS_INTERVAL value.
// Reading faster than the dongle refreshes just returns the same cached value.
// null = CSQ disabled (don't read); 0 = every poll tick (10 s).
export const getSignalPollMs = (value?: number): number | null => {
  switch (value) {
    case 0: return null;
    case 1: return 60_000;
    case 2: return 600_000;
    case 3: return 1_800_000;
    case 4: return 3_600_000;
    default: return 0;
  }
};

// Web Serial API Type Definitions
export interface SerialPort {
  open(options: SerialOptions): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}

export interface SerialOptions {
  baudRate: number;
  dataBits?: number;
  stopBits?: number;
  parity?: 'none' | 'even' | 'odd';
  bufferSize?: number;
  flowControl?: 'none' | 'hardware';
}

export interface Serial {
  requestPort(options?: SerialPortRequestOptions): Promise<SerialPort>;
  getPorts(): Promise<SerialPort[]>;
}

export interface SerialPortRequestOptions {
  filters?: SerialPortFilter[];
}

export interface SerialPortFilter {
  usbVendorId?: number;
  usbProductId?: number;
}

// LoRa Configuration Types
export interface LoRaDevice {
  idx: string;
  id: string;
  nsKey: string;
  appKey: string;
  transmit_interval: string;
  otaaMode?: boolean;
  devEUI?: string;
  appEUI?: string;
  otaaAppKey?: string;
}

export interface LoRaConfig {
  frequency: string;
  sf: string;
  ch_plan: string;
  serial_interface: string;
  dongle_id?: string;
}

export interface EightChDevice {
  devEUI: string;
  devAddr: string;
  nwkSKey: string;
  appSKey: string;
  appEUI: string;
  appKey: string;
  mode: 'ABP' | 'OTAA';
}

/** Progress of one row during an Excel device import. */
export interface ImportRowStatus {
  state: 'working' | 'done' | 'skipped' | 'failed';
  message: string;
}

export interface LoRaSetupProgress {
  stage?: string;
  current?: number;
  total?: number;
  percentage?: number;
  message: string;
  setup_status?: string;
  failed_devices?: string[];
  completed?: boolean;
  error?: boolean;
  timestamp?: number;
}

export interface SerialPortInfo {
  device: string;
  description: string;
  hwid: string;
}
