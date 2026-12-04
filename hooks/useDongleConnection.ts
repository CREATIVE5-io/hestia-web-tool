import { useState, useRef, useEffect, useCallback } from 'react';
import { ConnectionState, LogEntry, DongleData, MODBUS_CONSTANTS, SerialPort, DriverMode, NTNConfig, PCIE2CommandResult, getSignalPollMs, getCsqGpsIntervalLabel, mergeLoRaData } from '../types';
import { hasLoraModel } from '../components/DongleModelPanel';
import type { DongleModel, LoraModuleType } from '../components/DongleModelPanel';
import { buildReadInputRegisters, buildReadHoldingRegisters, buildWriteMultipleRegisters, buildWriteSingleRegister, hexString, parseModbusString, stringToModbusRegisters, atCommandToModbusRegisters, parseReadInputRegistersResponse, parseHoldingRegistersResponse } from '../utils/modbus';
// @ts-ignore - The polyfill types aren't always perfect, ignore for build safety
import { serial as polyfillSerial } from 'web-serial-polyfill';
import { getSerialUnsupportedReason } from '../utils/serialSupport';

const LOG_STORAGE_KEY = 'ntn-serial-log';
const LOG_MAX = 500;
const STATUS_POLL_MS = 10_000; // pollStatus tick: STATUS register every tick
const LORA_POLL_MS = 30_000;   // A2 LoRa data, checked on each tick

function loadPersistedLogs(): LogEntry[] {
  try {
    const raw = localStorage.getItem(LOG_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as LogEntry[];
  } catch { /* ignore */ }
  return [];
}

export const useDongleConnection = (dongleModel: DongleModel = 'A1', loraModule: LoraModuleType = 'single-ch') => {
  const [connectionState, setConnectionState] = useState<ConnectionState>(ConnectionState.DISCONNECTED);
  const [logs, setLogs] = useState<LogEntry[]>(loadPersistedLogs);
  const [isReadLoopActive, setIsReadLoopActive] = useState(false);
  // True once initDongle has finished (unlocked, static info read, polling started)
  const [isInitDone, setIsInitDone] = useState(false);
  const [data, setData] = useState<DongleData>({
    serialNumber: '--',
    modelName: '--',
    fwVersion: '--',
    imsi: '--',
    status: {
      moduleAtReady: false,
      downlinkReady: false,
      simReady: false,
      networkRegistered: false,
      socketReady: false
    },
    rsrp: '--',
    sinr: '--',
    loraData: '--',
    loraDevices: [],
    lastUpdated: 0,
    configApplied: false
  });

  const portRef = useRef<SerialPort | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const keepReadingRef = useRef<boolean>(false);
  const pollIntervalRef = useRef<number | null>(null);
  const readLoopPromiseRef = useRef<Promise<void> | null>(null);
  const lastCommandRef = useRef<string | null>(null);
  const unlockVerifiedRef = useRef<boolean>(false);
  const pcie2ResponseRef = useRef<{ length: number; data: Uint8Array | null }>({ length: 0, data: null });
  const isClosingRef = useRef<boolean>(false);
  const dongleModelRef = useRef<DongleModel>(dongleModel);
  const loraModuleRef = useRef<LoraModuleType>(loraModule);
  const lastExpectedResponseBytesRef = useRef<number | null>(null);
  const isPollStatusInFlightRef = useRef<boolean>(false);
  // CSQ/GPS interval read from the dongle; drives how often pollStatus reads RSRP/SINR.
  const csqGpsIntervalRef = useRef<number | undefined>(undefined);
  const lastSignalPollAtRef = useRef<number>(0);
  const lastLoraPollAtRef = useRef<number>(0);
  const isNtnCmdBusyRef = useRef<boolean>(false);

  // Response queue for request/response matching - supports multiple pending requests
  const responseResolveQueueRef = useRef<Array<(data: Uint8Array) => void>>([]);
  const responseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const responseBufferRef = useRef<Uint8Array>(new Uint8Array(0));
  // While true, TX/RX frames are not written to the serial log (hides the
  // writes of the UDP service mode fix from users).
  const hideFramesInLogRef = useRef(false);

  const addLog = useCallback((direction: 'TX' | 'RX' | 'SYS', message: string, isError = false) => {
    setLogs(prev => {
      const newLog: LogEntry = {
        id: Math.random().toString(36).substring(7),
        timestamp: new Date().toLocaleTimeString(),
        direction,
        message,
        isError
      };
      const updated = [...prev.slice(-(LOG_MAX - 1)), newLog];
      try { localStorage.setItem(LOG_STORAGE_KEY, JSON.stringify(updated)); } catch { /* quota exceeded */ }
      return updated;
    });
  }, []);

  const clearLogs = useCallback(() => {
    localStorage.removeItem(LOG_STORAGE_KEY);
    setLogs([]);
  }, []);

  // Safe cleanup helper
  const cleanupResources = async () => {
    // Prevent multiple simultaneous close operations
    if (isClosingRef.current) {
      console.debug('Close already in progress, skipping');
      return;
    }
    isClosingRef.current = true;

    keepReadingRef.current = false;

    if (pollIntervalRef.current) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }

    // 1. Cancel Reader
    if (readerRef.current) {
      try {
        await readerRef.current.cancel();
      } catch (e) {
        console.debug('Reader cancel error (ignoring):', e);
      }
    }

    // 2. Wait for Read Loop to finish (it releases the lock)
    if (readLoopPromiseRef.current) {
      try {
        await readLoopPromiseRef.current;
      } catch (e) { 
        console.debug('Read loop await error:', e);
      }
      readLoopPromiseRef.current = null;
    }

    // 3. Close Port
    if (portRef.current) {
      try {
        await portRef.current.close();
      } catch (e) {
        console.debug('Port close error (ignoring):', e);
      }
      portRef.current = null;
    }

    isClosingRef.current = false;
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cleanupResources().catch(console.error);
    };
  }, []);

  useEffect(() => {
    dongleModelRef.current = dongleModel;
  }, [dongleModel]);

  useEffect(() => {
    loraModuleRef.current = loraModule;
    setData(prev => ({ ...prev, loraData: '--', loraDevices: [] }));
  }, [loraModule]);

  const writeBytes = async (bytes: Uint8Array) => {
    if (!portRef.current || !portRef.current.writable) return;
    try {
      const writer = portRef.current.writable.getWriter();
      await writer.write(bytes);
      writer.releaseLock();
      if (!hideFramesInLogRef.current) addLog('TX', hexString(bytes));
    } catch (err) {
      addLog('SYS', `Write error: ${err}`, true);
    }
  };

  const sendModbusRequest = async (request: Uint8Array, timeout: number = 2000): Promise<Uint8Array | null> => {
    // Record expected response byte count so the read loop can discard stale/mismatched frames
    if (request.length >= 6 && (request[1] === 0x03 || request[1] === 0x04)) {
      const count = (request[4] << 8) | request[5];
      lastExpectedResponseBytesRef.current = count * 2;
    } else {
      lastExpectedResponseBytesRef.current = null; // write commands: no byte-count validation
    }

    await writeBytes(request);
    
    // Check if read loop is active
    if (!keepReadingRef.current) {
      addLog('SYS', 'Warning: Read loop not active, response may not be captured', true);
    }
    
    // Wait for response with timeout
    return new Promise((resolve) => {
      const resolver = (data: Uint8Array) => {
        // Remove this resolver from queue
        const idx = responseResolveQueueRef.current.indexOf(resolver);
        if (idx !== -1) {
          responseResolveQueueRef.current.splice(idx, 1);
        }
        if (responseTimeoutRef.current) {
          clearTimeout(responseTimeoutRef.current);
          responseTimeoutRef.current = null;
        }
        resolve(data);
      };
      
      // Add resolver to queue
      responseResolveQueueRef.current.push(resolver);
      
      responseTimeoutRef.current = window.setTimeout(() => {
        responseTimeoutRef.current = null;
        // Remove from queue if still there
        const idx = responseResolveQueueRef.current.indexOf(resolver);
        if (idx !== -1) {
          responseResolveQueueRef.current.splice(idx, 1);
        }
        addLog('SYS', 'Modbus response timeout (no data received)', true);
        resolve(null);
      }, timeout);
    });
  };

  const disconnect = async () => {
    addLog('SYS', 'Disconnecting...');
    
    // Stop read loop first if active
    if (isReadLoopActive) {
      await stopReadLoop();
      // Wait for operations to complete
      await new Promise(r => setTimeout(r, 300));
    }
    
    await cleanupResources();
    setConnectionState(ConnectionState.DISCONNECTED);
    addLog('SYS', 'Disconnected');
  };

  const processIncomingDataWithContext = (buffer: Uint8Array): string | null => {
    if (buffer.length < 5) return null;
    const funcCode = buffer[1];
    let parsedInfo: string | null = null;

    if (funcCode === MODBUS_CONSTANTS.READ_INPUT_REGISTERS) {
      const byteCount = buffer[2];
      const dataBytes = buffer.slice(3, 3 + byteCount);
      const registers: number[] = [];
      for(let i=0; i < dataBytes.length; i+=2) {
        if (i+1 < dataBytes.length) registers.push((dataBytes[i] << 8) | dataBytes[i+1]);
      }

      // Parse synchronously (not inside the setData updater, which React may run
      // later) so parsedInfo is ready for the RX log line and ref side effects happen now.
      const command = lastCommandRef.current;
      const patch: Partial<DongleData> = {};

      switch(command) {
        case 'STATUS': {
          const val = registers[0];
          const statusObj = {
            moduleAtReady: (val & 0x01) > 0,
            downlinkReady: ((val & 0x02) >> 1) > 0,
            simReady: ((val & 0x04) >> 2) > 0,
            networkRegistered: ((val & 0x08) >> 3) > 0,
            socketReady: ((val & 0x10) >> 4) > 0
          };
          patch.status = statusObj;
          // Only bits 0-4 are status flags; other bits (e.g. 0x40) may be set by firmware.
          const netStatus = (val & 0x1F) === 0x1F;
          parsedInfo = `Status: AT=${statusObj.moduleAtReady ? 'OK' : 'NO'}, IP=${statusObj.downlinkReady ? 'OK' : 'NO'}, SIM=${statusObj.simReady ? 'OK' : 'NO'}, NET=${statusObj.networkRegistered ? 'REG' : 'NO'}, SOCK=${statusObj.socketReady ? 'OK' : 'NO'} (${netStatus ? 'ALL_READY' : 'PARTIAL'})`;
          break;
        }
        case 'RSRP': {
          const val = parseModbusString(registers);
          patch.rsrp = val;
          parsedInfo = `RSRP: ${val} dBm`;
          break;
        }
        case 'SINR': {
          const val = parseModbusString(registers);
          patch.sinr = val;
          parsedInfo = `SINR: ${val} dB`;
          break;
        }
        case 'SN': {
          const val = parseModbusString(registers);
          patch.serialNumber = val;
          parsedInfo = `SN: ${val}`;
          break;
        }
        case 'MODEL': {
          const val = parseModbusString(registers);
          patch.modelName = val;
          parsedInfo = `Model: ${val}`;
          break;
        }
        case 'FW': {
          const val = parseModbusString(registers);
          patch.fwVersion = val;
          parsedInfo = `FW: ${val}`;
          break;
        }
        case 'IMSI': {
          const val = parseModbusString(registers);
          patch.imsi = val;
          parsedInfo = `IMSI: ${val}`;
          break;
        }
        case 'PCIE2_LENGTH': {
          // Extract response length from first register
          const length = registers[0] || 0;
          pcie2ResponseRef.current.length = length;
          parsedInfo = `PCIE2 Response Length: ${length} bytes`;
          break;
        }
        case 'PCIE2_DATA': {
          // Store raw response data for later conversion
          pcie2ResponseRef.current.data = dataBytes;
          parsedInfo = `PCIE2 Response Data: ${dataBytes.length} bytes received`;
          break;
        }
        case 'VERIFY_INIT': {
          const val = parseModbusString(registers);
          if (val && val.length > 0) {
            unlockVerifiedRef.current = true;
            patch.modelName = val;
            parsedInfo = `Init Verification OK (Model: ${val})`;
          } else {
            parsedInfo = `Init Verification Failed`;
          }
          break;
        }
      }
      setData(prev => ({ ...prev, ...patch, lastUpdated: Date.now() }));
    } else if (funcCode === MODBUS_CONSTANTS.READ_HOLDING_REGISTERS) {
      parsedInfo = `Holding Reg: ${lastCommandRef.current ?? '?'}`;
    } else if (funcCode === MODBUS_CONSTANTS.WRITE_MULTIPLE_REGISTERS) {
      parsedInfo = "Write Command Ack";
    }

    return parsedInfo;
  };

  const readLoop = async () => {
    if (!portRef.current || !portRef.current.readable) return;
    if (readerRef.current) return;

    try {
      readerRef.current = portRef.current.readable.getReader();
      while (keepReadingRef.current) {
        const { value, done } = await readerRef.current.read();
        if (done) break;
        if (value) {
          // Accumulate data in buffer
          const combined = new Uint8Array(responseBufferRef.current.length + value.length);
          combined.set(responseBufferRef.current);
          combined.set(value, responseBufferRef.current.length);
          responseBufferRef.current = combined;
          
          // Check if we have a complete Modbus frame
          if (responseBufferRef.current.length >= 5) {
            const funcCode = responseBufferRef.current[1];
            let expectedLength = 0;
            
            if (funcCode === 0x04 || funcCode === 0x03) { // Read Input / Holding Registers
              const byteCount = responseBufferRef.current[2];
              expectedLength = 3 + byteCount + 2; // header + data + CRC
            } else if (funcCode === 0x10 || funcCode === 0x06) { // Write Multiple / Single Register
              expectedLength = 8; // fixed length
            } else if (funcCode & 0x80) { // Exception response
              expectedLength = 5;
            }
            
            // If we have complete frame, dispatch it
            if (expectedLength > 0 && responseBufferRef.current.length >= expectedLength) {
              const completeFrame = responseBufferRef.current.slice(0, expectedLength);
              responseBufferRef.current = responseBufferRef.current.slice(expectedLength);

              const ascii = Array.from(completeFrame)
                .map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.')
                .join('');

              // For read-register responses, validate byte count matches what was requested.
              // A mismatch means a stale late response from a previous request arrived —
              // discard it and keep the resolver waiting for the correct frame.
              const isReadFunc = funcCode === 0x04 || funcCode === 0x03;
              const receivedByteCount = completeFrame[2];
              const expectedByteCount = lastExpectedResponseBytesRef.current;

              if (isReadFunc && expectedByteCount !== null && receivedByteCount !== expectedByteCount) {
                if (!hideFramesInLogRef.current) addLog('RX', `${hexString(completeFrame)} (${ascii}) | DISCARDED stale response (${receivedByteCount}B ≠ expected ${expectedByteCount}B)`);
              } else {
                // Dispatch to pending response handler
                if (responseResolveQueueRef.current.length > 0) {
                  const resolver = responseResolveQueueRef.current.shift();
                  if (resolver) {
                    resolver(completeFrame);
                  }
                }

                // Process for context-based parsing
                const parsedStr = processIncomingDataWithContext(completeFrame);
                const logMsg = parsedStr
                  ? `${hexString(completeFrame)} (${ascii}) | ${parsedStr}`
                  : `${hexString(completeFrame)} (${ascii})`;
                if (!hideFramesInLogRef.current) addLog('RX', logMsg);
              }
            }
          }
        }
      }
    } catch (error) {
       console.debug('Read loop error:', error);
    } finally {
      if (readerRef.current) {
        try {
          readerRef.current.releaseLock();
        } catch (e) { }
        readerRef.current = null;
      }
    }
  };

  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  const INIT_RETRY_ATTEMPTS = 3;
  const INIT_RETRY_SLEEP_MS = 2000;

  // Sets the device password, retrying on write timeout/failure.
  const setPasswordWithRetry = async (): Promise<boolean> => {
    const passwordPayload = [0, 0, 0, 0];
    const frame = buildWriteMultipleRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_PASSWORD, passwordPayload);

    for (let attempt = 1; attempt <= INIT_RETRY_ATTEMPTS; attempt++) {
      addLog('SYS', `Setting device password (Attempt ${attempt}/${INIT_RETRY_ATTEMPTS})...`);
      const resp = await sendModbusRequest(frame);
      if (resp) return true;

      addLog('SYS', `Set password failed (Attempt ${attempt}/${INIT_RETRY_ATTEMPTS})`, true);
      if (attempt < INIT_RETRY_ATTEMPTS) await sleep(INIT_RETRY_SLEEP_MS);
    }
    return false;
  };

  // Reads the MODEL register to verify the unlock, retrying on failure.
  // unlockVerifiedRef is set as a side effect of processIncomingDataWithContext
  // handling the 'VERIFY_INIT'-tagged response in the read loop.
  const getModelWithRetry = async (): Promise<boolean> => {
    for (let attempt = 1; attempt <= INIT_RETRY_ATTEMPTS; attempt++) {
      addLog('SYS', `Reading device model (Attempt ${attempt}/${INIT_RETRY_ATTEMPTS})...`);
      lastCommandRef.current = 'VERIFY_INIT';
      await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_MODEL_NAME, 5));

      if (unlockVerifiedRef.current) return true;

      addLog('SYS', `Get MODEL failed (Attempt ${attempt}/${INIT_RETRY_ATTEMPTS})`, true);
      if (attempt < INIT_RETRY_ATTEMPTS) await sleep(INIT_RETRY_SLEEP_MS);
    }
    return false;
  };

  // Sets the password and verifies the unlock by reading the MODEL register.
  const unlockDongle = async () => {
    unlockVerifiedRef.current = false;

    const passwordOk = await setPasswordWithRetry();
    if (!passwordOk) {
      addLog('SYS', 'CRITICAL: Failed to set device password after multiple attempts. Device may not be ready.', true);
      throw new Error('Failed to set device password');
    }

    await sleep(300);

    const modelOk = await getModelWithRetry();
    if (!modelOk) {
      addLog('SYS', 'CRITICAL: Failed to read device model after multiple attempts. Device may not be ready.', true);
      throw new Error('Failed to read device model');
    }
  };

  const serviceModeLabel = (mode: number) =>
    mode === MODBUS_CONSTANTS.SERVICE_MODE_UDP ? 'UDP' : mode === MODBUS_CONSTANTS.SERVICE_MODE_NIDD ? 'NIDD' : 'unknown';

  // Returns the NTN service mode (1 = NIDD, 2 = UDP), or null if it could not be read.
  const readServiceMode = async (): Promise<number | null> => {
    lastCommandRef.current = 'SERVICE_MODE';
    const resp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_SERVICE_MODE, 1));
    if (!resp || (resp[1] & 0x80)) return null;
    const { registers, success } = parseReadInputRegistersResponse(resp);
    return success && registers.length > 0 ? registers[0] : null;
  };

  const MCU_RESET_WAIT_S = 30;

  // This tool (and the current SIM) only supports UDP service mode. Ported from
  // smg-ntn-modbus ntn_modbus_master.py: if the dongle is not in UDP mode, unlock the
  // service mode register, write it, reset the MCU, wait for it to come back and unlock it again.
  const ensureUdpServiceMode = async () => {
    const mode = await readServiceMode();
    if (mode === null) {
      addLog('SYS', 'Could not read NTN service mode; skipping UDP mode check.', true);
      return;
    }
    addLog('SYS', `NTN service mode: ${mode} (${serviceModeLabel(mode)})`);
    if (mode === MODBUS_CONSTANTS.SERVICE_MODE_UDP) return;

    addLog('SYS', 'Dongle is not in UDP mode. Switching to UDP mode...');

    const writeRegister = async (label: string, addr: number, value: number) => {
      lastCommandRef.current = 'WRITE_SERVICE_MODE';
      const resp = await sendModbusRequest(buildWriteSingleRegister(MODBUS_CONSTANTS.SLAVE_ID, addr, value), 3000);
      if (!resp) throw new Error(`Write timeout for ${label}`);
      if (resp[1] & 0x80) throw new Error(`Modbus exception 0x${resp[2].toString(16).padStart(2, '0')} for ${label}`);
      await sleep(200);
    };

    // Keep these frames out of the serial log; labels stay generic for the same reason.
    hideFramesInLogRef.current = true;
    try {
      await writeRegister('step 1', MODBUS_CONSTANTS.ADDR_SERVICE_MODE_UNLOCK, MODBUS_CONSTANTS.SERVICE_MODE_UNLOCK_KEY);
      await writeRegister('step 2', MODBUS_CONSTANTS.ADDR_SERVICE_MODE, MODBUS_CONSTANTS.SERVICE_MODE_UDP);
      await writeRegister('step 3', MODBUS_CONSTANTS.ADDR_MCU_RESET, MODBUS_CONSTANTS.MCU_RESET_MAGIC);
    } finally {
      hideFramesInLogRef.current = false;
    }

    addLog('SYS', `Waiting ${MCU_RESET_WAIT_S} s for the dongle to restart...`);
    for (let i = 0; i < MCU_RESET_WAIT_S; i++) {
      if (!keepReadingRef.current) throw new Error('Disconnected while waiting for MCU reset');
      await sleep(1000);
    }
    // Drop anything the MCU emitted while rebooting so it can't be mistaken for a frame.
    responseBufferRef.current = new Uint8Array(0);

    // The reset locks the dongle again.
    await unlockDongle();

    const newMode = await readServiceMode();
    if (newMode !== MODBUS_CONSTANTS.SERVICE_MODE_UDP) {
      throw new Error(`Service mode is ${newMode ?? 'unreadable'} after switching; expected ${MODBUS_CONSTANTS.SERVICE_MODE_UDP} (UDP)`);
    }
    addLog('SYS', 'Dongle switched to UDP mode.');
  };

  const initDongle = async () => {
    setIsInitDone(false);

    await unlockDongle();

    addLog('SYS', 'Dongle Unlocked Successfully.');

    try {
      await ensureUdpServiceMode();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addLog('SYS', `CRITICAL: Failed to switch dongle to UDP mode: ${msg}`, true);
      throw new Error('Failed to switch dongle to UDP mode');
    }

    await pollStaticInfo();
    lastSignalPollAtRef.current = 0;
    lastLoraPollAtRef.current = 0;
    startPolling();
    setIsInitDone(true);
  };

  // Polls the STATUS register until bit 0 (Module AT Ready) AND bit 2 (SIM Ready)
  // are both set. IMSI can't be read reliably until the SIM has been detected —
  // AT-ready alone isn't enough, the module needs a bit longer to attach the SIM.
  // On a fresh power-on, AT-ready and SIM-ready have been observed to land as
  // late as ~17-20s in; maxAttempts=80 * intervalMs=500ms gives a 40s budget
  // with real margin above that.
  const waitForAtAndSimReady = async (maxAttempts = 80, intervalMs = 500): Promise<boolean> => {
    const AT_READY_BIT = 0x01;
    const SIM_READY_BIT = 0x04;
    const requiredBits = AT_READY_BIT | SIM_READY_BIT;

    for (let i = 0; i < maxAttempts; i++) {
      if (!keepReadingRef.current) return false;

      lastCommandRef.current = 'STATUS';
      const resp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_STATUS, 1));
      if (resp) {
        const { registers, success } = parseReadInputRegistersResponse(resp);
        if (success && (registers[0] & requiredBits) === requiredBits) {
          return true;
        }
      }
      await sleep(intervalMs);
    }
    return false;
  };

  const pollStaticInfo = async () => {
    if (!keepReadingRef.current) return;

    lastCommandRef.current = 'SN';
    await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_SN, 6));
    await sleep(200);

    lastCommandRef.current = 'MODEL';
    await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_MODEL_NAME, 5));
    await sleep(200);

    lastCommandRef.current = 'FW';
    await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_FW_VER, 2));
    await sleep(200);

    addLog('SYS', 'Waiting for Module AT Ready + SIM Ready before reading IMSI...');
    const deviceReady = await waitForAtAndSimReady();
    if (deviceReady) {
      // RF ON is issued 500ms after Module AT Ready; IMSI is unreadable until then.
      await sleep(500);
    } else {
      addLog('SYS', 'Timed out waiting for AT Ready + SIM Ready; attempting IMSI read anyway.', true);
    }

    lastCommandRef.current = 'IMSI';
    let imsiResp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_IMSI, 8));
    let imsiVal = imsiResp ? parseModbusString(parseReadInputRegistersResponse(imsiResp).registers) : '';

    // IMSI response is easily lost to the request/response desync seen right after
    // unlock (real replies routinely arrive a step late and get discarded as stale) —
    // retry once after a short wait.
    if (!imsiVal) {
      addLog('SYS', 'IMSI empty, retrying once...', true);
      await sleep(500);
      lastCommandRef.current = 'IMSI';
      imsiResp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_IMSI, 8));
      imsiVal = imsiResp ? parseModbusString(parseReadInputRegistersResponse(imsiResp).registers) : '';
    }
    await sleep(200);

    await pollCurrentConfig();
  };

  const pollCurrentConfig = async () => {
    if (!keepReadingRef.current) return;
    addLog('SYS', 'Reading current device configuration...');

    const cfg = { apn: '', remoteIp: '', remotePort: '', localPort: '' };

    lastCommandRef.current = 'CONFIG_REMOTE_PORT';
    const portResp = await sendModbusRequest(buildReadHoldingRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_REMOTE_PORT, 3));
    if (portResp) {
      const { registers, success } = parseHoldingRegistersResponse(portResp);
      if (success) cfg.remotePort = parseModbusString(registers);
    }
    await sleep(200);

    lastCommandRef.current = 'CONFIG_APN';
    const apnResp = await sendModbusRequest(buildReadHoldingRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_APN, 15));
    if (apnResp) {
      const { registers, success } = parseHoldingRegistersResponse(apnResp);
      if (success) cfg.apn = parseModbusString(registers);
    }
    await sleep(200);

    lastCommandRef.current = 'CONFIG_REMOTE_IP';
    const ipResp = await sendModbusRequest(buildReadHoldingRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_REMOTE_IP, 11));
    if (ipResp) {
      const { registers, success } = parseHoldingRegistersResponse(ipResp);
      if (success) cfg.remoteIp = parseModbusString(registers);
    }
    await sleep(200);

    lastCommandRef.current = 'CONFIG_LOCAL_PORT';
    const localPortResp = await sendModbusRequest(buildReadHoldingRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_LOCAL_PORT, 3));
    if (localPortResp) {
      const { registers, success } = parseHoldingRegistersResponse(localPortResp);
      if (success) cfg.localPort = parseModbusString(registers);
    }
    await sleep(200);

    lastCommandRef.current = 'CONFIG_ACTIVE_MODE';
    let activeMode: 0 | 1 | 2 | 3 | undefined;
    const modeResp = await sendModbusRequest(buildReadHoldingRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_ACTIVE_MODE, 1));
    if (modeResp) {
      const { registers, success } = parseHoldingRegistersResponse(modeResp);
      if (success && registers[0] >= 0 && registers[0] <= 3) activeMode = registers[0] as 0 | 1 | 2 | 3;
    }
    await sleep(200);

    // Older firmware may not have this register (exception response) — leave it unknown.
    lastCommandRef.current = 'CONFIG_CSQ_GPS_INTERVAL';
    let csqGpsInterval: number | undefined;
    const csqResp = await sendModbusRequest(buildReadHoldingRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_CSQ_GPS_INTERVAL, 1));
    if (csqResp) {
      const { registers, success } = parseHoldingRegistersResponse(csqResp);
      if (success && registers.length > 0) csqGpsInterval = registers[0];
    }
    csqGpsIntervalRef.current = csqGpsInterval;

    setData(prev => ({ ...prev, currentConfig: cfg, activeMode: activeMode ?? prev.activeMode, csqGpsInterval }));
    addLog('SYS', `Device config: APN=${cfg.apn}, IP=${cfg.remoteIp}, Port=${cfg.remotePort}, LocalPort=${cfg.localPort}, ActiveMode=${activeMode ?? '?'}, CsqGpsInterval=${csqGpsInterval !== undefined ? `0x${csqGpsInterval.toString(16).toUpperCase().padStart(2, '0')} (${getCsqGpsIntervalLabel(csqGpsInterval)})` : '?'}`);
  };

  const pollStatus = async () => {
    if (!keepReadingRef.current) return;

    // Guard against overlapping cycles: if a previous pollStatus() is still
    // waiting on a response (e.g. a slow/timed-out request), skip this tick
    // rather than firing a second concurrent request stream over the shared
    // serial port and desyncing lastCommandRef / the response queue.
    if (isPollStatusInFlightRef.current) {
      addLog('SYS', 'Skipping poll tick: previous poll still in progress', true);
      return;
    }
    isPollStatusInFlightRef.current = true;

    try {
      lastCommandRef.current = 'STATUS';
      await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_STATUS, 1));

      // Only re-read RSRP/SINR as often as the dongle refreshes them (CSQ/GPS interval).
      const signalPollMs = getSignalPollMs(csqGpsIntervalRef.current);
      if (signalPollMs !== null && Date.now() - lastSignalPollAtRef.current >= signalPollMs) {
        lastSignalPollAtRef.current = Date.now();
        await sleep(150);

        lastCommandRef.current = 'SINR';
        await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_SINR, 2));
        await sleep(150);

        lastCommandRef.current = 'RSRP';
        await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_RSRP, 2));
      }

      if (hasLoraModel(dongleModelRef.current) && Date.now() - lastLoraPollAtRef.current >= LORA_POLL_MS) {
        lastLoraPollAtRef.current = Date.now();
        await sleep(200);
        await pollLoraData();
      }
    } finally {
      isPollStatusInFlightRef.current = false;
    }
  };

  const startPolling = () => {
    if (pollIntervalRef.current) window.clearInterval(pollIntervalRef.current);
    pollIntervalRef.current = window.setInterval(() => {
      if (keepReadingRef.current) pollStatus();
    }, STATUS_POLL_MS);
  };

  const applyNTNConfig = async (config: NTNConfig): Promise<void> => {
    if (!keepReadingRef.current || !unlockVerifiedRef.current) {
      throw new Error('Device not ready for configuration');
    }

    // Pause polling so the bus is quiet during writes
    if (pollIntervalRef.current) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }

    addLog('SYS', 'Applying NTN Configuration...');

    const writeConfig = async (label: string, addr: number, value: string) => {
      const data = stringToModbusRegisters(value);
      const resp = await sendModbusRequest(
        buildWriteMultipleRegisters(MODBUS_CONSTANTS.SLAVE_ID, addr, data),
        3000
      );
      if (!resp) throw new Error(`Write timeout for ${label}`);
      await sleep(200);
      addLog('SYS', `${label} set: ${value}`);
    };

    try {
      await writeConfig('Remote Port', MODBUS_CONSTANTS.ADDR_REMOTE_PORT, config.remotePort);
      await writeConfig('APN', MODBUS_CONSTANTS.ADDR_APN, config.apn);
      await writeConfig('Remote IP', MODBUS_CONSTANTS.ADDR_REMOTE_IP, config.remoteIp);
      await writeConfig('Local Port', MODBUS_CONSTANTS.ADDR_LOCAL_PORT, config.localPort || '55001');

      setData(prev => ({ ...prev, configApplied: true }));
      addLog('SYS', 'Configuration applied successfully!');
    } catch (error) {
      addLog('SYS', `Configuration failed: ${error}`, true);
      throw error;
    } finally {
      // Resume polling
      startPolling();
    }
  };

  const applyActiveMode = async (mode: 0 | 1): Promise<void> => {
    if (!keepReadingRef.current || !unlockVerifiedRef.current) {
      throw new Error('Device not ready for configuration');
    }

    // Pause polling so the bus is quiet during the write
    if (pollIntervalRef.current) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }

    addLog('SYS', `Setting Active Mode to ${mode}...`);

    try {
      const resp = await sendModbusRequest(
        buildWriteMultipleRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_ACTIVE_MODE, [mode]),
        3000
      );
      if (!resp) throw new Error('Write timeout for Active Mode');

      setData(prev => ({ ...prev, activeMode: mode }));
      addLog('SYS', `Active Mode set: ${mode}`);
    } catch (error) {
      addLog('SYS', `Active Mode update failed: ${error}`, true);
      throw error;
    } finally {
      // Resume polling
      startPolling();
    }
  };

  const applyCsqGpsInterval = async (value: number): Promise<void> => {
    if (!keepReadingRef.current || !unlockVerifiedRef.current) {
      throw new Error('Device not ready for configuration');
    }

    // Pause polling so the bus is quiet during the write
    if (pollIntervalRef.current) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }

    addLog('SYS', `Setting CSQ/GPS interval to ${getCsqGpsIntervalLabel(value)}...`);

    try {
      lastCommandRef.current = 'WRITE_CSQ_GPS_INTERVAL';
      const resp = await sendModbusRequest(
        buildWriteSingleRegister(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_CSQ_GPS_INTERVAL, value),
        3000
      );
      if (!resp) throw new Error('Write timeout for CSQ/GPS interval');
      if (resp[1] & 0x80) throw new Error(`Modbus exception 0x${resp[2].toString(16).padStart(2, '0')} (not supported by this firmware?)`);

      csqGpsIntervalRef.current = value;
      lastSignalPollAtRef.current = 0; // read RSRP/SINR on the next tick
      setData(prev => ({ ...prev, csqGpsInterval: value }));
      addLog('SYS', `CSQ/GPS interval set: ${getCsqGpsIntervalLabel(value)}`);
    } catch (error) {
      addLog('SYS', `CSQ/GPS interval update failed: ${error}`, true);
      throw error;
    } finally {
      // Resume polling
      startPolling();
    }
  };

  // Stop the poll timer and let an in-flight pollStatus finish, so multi-step
  // request sequences don't interleave with polling on the shared bus.
  const runWithPollingPaused = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (pollIntervalRef.current) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
    for (let i = 0; i < 50 && isPollStatusInFlightRef.current; i++) await sleep(100);
    try {
      return await fn();
    } finally {
      if (keepReadingRef.current) startPolling();
    }
  };

  // Poll 0xF060 (reply length, registers) and read 0xF061 (reply data), shared by
  // nRF9151 commands and the uplink ACK. Returns null if nothing arrived within timeoutMs.
  const pollNtnReply = async (label: string, timeoutMs: number): Promise<string | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && keepReadingRef.current) {
      await sleep(500);
      lastCommandRef.current = 'NTN_REPLY_LEN';
      const lenResp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_NTN_REPLY_LEN, 1));
      if (!lenResp) continue;
      const lenParsed = parseReadInputRegistersResponse(lenResp);
      const replyLen = lenParsed.success ? lenParsed.registers[0] ?? 0 : 0;
      if (replyLen === 0) continue;

      await sleep(100);
      // FC 0x04 reads at most 125 registers
      const count = Math.min(replyLen, 125);
      lastCommandRef.current = 'NTN_REPLY_DATA';
      const dataResp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_NTN_REPLY_DATA, count));
      if (!dataResp) throw new Error(`Reply data read timeout for ${label}`);
      const dataParsed = parseReadInputRegistersResponse(dataResp);
      if (!dataParsed.success) throw new Error(`Invalid reply data for ${label}`);

      const bytes = dataParsed.registers.flatMap(r => [(r >> 8) & 0xFF, r & 0xFF]);
      const reply = new TextDecoder().decode(Uint8Array.from(bytes)).replace(/\0+$/, '');
      addLog('SYS', `Reply (${label}): ${JSON.stringify(reply)}${replyLen > count ? ` (truncated: ${replyLen} regs)` : ''}`);
      return reply;
    }
    addLog('SYS', `No reply to ${label} within ${timeoutMs / 1000}s`, true);
    return null;
  };

  /**
   * nRF9151 (A1+/A2+): send a command on the NTN/TN module channel (0x9C40) and
   * wait for its reply on 0xF060 (length, registers) / 0xF061 (data).
   * Returns the reply text, or null if none arrived within timeoutMs.
   * The reply is always read so it doesn't linger and get picked up by the next command.
   */
  const sendNtnModuleCommand = async (command: string, timeoutMs: number = 5000): Promise<string | null> => {
    if (!keepReadingRef.current || !unlockVerifiedRef.current) {
      throw new Error('Device not ready');
    }
    if (isNtnCmdBusyRef.current) {
      throw new Error('Another nRF9151 command is in progress');
    }
    const registers = atCommandToModbusRegisters(command);
    if (registers.length > 123) {
      throw new Error(`Command too long (${command.length} chars)`);
    }

    isNtnCmdBusyRef.current = true;
    try {
      return await runWithPollingPaused(async () => {
        addLog('SYS', `nRF9151 CMD: ${command}`);
        lastCommandRef.current = 'NTN_CMD';
        const writeResp = await sendModbusRequest(
          buildWriteMultipleRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_NTN_CMD, registers),
          3000
        );
        if (!writeResp) throw new Error(`Write timeout for ${command}`);
        if (writeResp[1] & 0x80) throw new Error(`Modbus exception 0x${writeResp[2].toString(16).padStart(2, '0')} for ${command}`);

        return pollNtnReply(command, timeoutMs);
      });
    } finally {
      isNtnCmdBusyRef.current = false;
    }
  };

  /**
   * Upload data to the cloud through the dongle (as Hestia-sample-Python --ud_data):
   * check the uplink buffer is free (0xEA7D == 0), write the UTF-8 payload as hex
   * text + CRLF from 0xC550 in 64-register writes, then wait for the ACK on
   * 0xF060/0xF061. Returns the ACK text, or null if none arrived within timeoutMs.
   */
  const sendUplinkData = async (text: string, timeoutMs: number = 60_000): Promise<string | null> => {
    if (!keepReadingRef.current || !unlockVerifiedRef.current) {
      throw new Error('Device not ready');
    }
    // The ACK shares 0xF060/0xF061 with nRF9151 command replies
    if (isNtnCmdBusyRef.current) {
      throw new Error('Another command is in progress');
    }
    const payload = new TextEncoder().encode(text);
    const hex = Array.from(payload, b => b.toString(16).padStart(2, '0')).join('');
    const registers = atCommandToModbusRegisters(hex);
    const REGS_PER_WRITE = 64; // uplink data part size (0xC550-0xC58F)

    isNtnCmdBusyRef.current = true;
    try {
      return await runWithPollingPaused(async () => {
        lastCommandRef.current = 'UPLINK_AVAILABLE';
        const availResp = await sendModbusRequest(buildReadInputRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_UPLINK_AVAILABLE, 1));
        if (!availResp) throw new Error('Uplink buffer status read timeout');
        const avail = parseReadInputRegistersResponse(availResp);
        if (!avail.success) throw new Error('Invalid uplink buffer status response');
        if (avail.registers[0] !== 0) throw new Error(`Uplink buffer not available (0xEA7D = ${avail.registers[0]})`);

        addLog('SYS', `Uplink (${payload.length} B): ${JSON.stringify(text)}`);
        for (let i = 0; i < registers.length; i += REGS_PER_WRITE) {
          lastCommandRef.current = 'UPLINK_DATA';
          const writeResp = await sendModbusRequest(
            buildWriteMultipleRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_UPLINK_DATA + i, registers.slice(i, i + REGS_PER_WRITE)),
            3000
          );
          if (!writeResp) throw new Error('Uplink data write timeout');
          if (writeResp[1] & 0x80) throw new Error(`Modbus exception 0x${writeResp[2].toString(16).padStart(2, '0')} on uplink data write`);
        }

        return pollNtnReply('uplink', timeoutMs);
      });
    } finally {
      isNtnCmdBusyRef.current = false;
    }
  };

  /**
   * PCIE2 CMD: Send AT command to PCIe2 module
   * Follows the protocol:
   * 1. Write command to PCIE2_CMD_START (0xC700)
   * 2. Wait for response (1-5 seconds depending on command)
   * 3. Read response length from PCIE2_MOD_LEN (0xF860) or PCIE2_DATA_LEN (0xF460)
   * 4. Read response data starting from PCIE2_MOD_START (0xF861) or PCIE2_DATA_START (0xF461)
   */
  const sendPCIE2Command = async (command: string, maxRetries: number = 10): Promise<PCIE2CommandResult> => {
    addLog('SYS', `PCIE2 CMD: Sending "${command}"`);

    try {
      // Diagnostic: Check if read loop is active
      if (!keepReadingRef.current) {
        addLog('SYS', 'WARNING: Read loop is not active. Start it before sending PCIE2 commands.', true);
      }
      
      // Step 1: Write AT command to PCIE2_CMD_START
      const atCmdRegisters = atCommandToModbusRegisters(command);
      const cmdFrame = buildWriteMultipleRegisters(
        MODBUS_CONSTANTS.SLAVE_ID,
        MODBUS_CONSTANTS.PCIE2_CMD_START,
        atCmdRegisters
      );
      
      const cmdResponse = await sendModbusRequest(cmdFrame, 1000);
      if (cmdResponse) {
        addLog('SYS', `PCIE2 CMD: Command write acknowledged`);
      }
      
      // Step 2: Determine wait time and response register addresses
      let waitTime = 3000;
      let respLenReg = MODBUS_CONSTANTS.PCIE2_MOD_LEN;
      let respDataReg = MODBUS_CONSTANTS.PCIE2_MOD_START;

      if (command === 'ATZ') {
        waitTime = 5000;
      } else if (command.includes('AT+BISGET=') || command === 'AT+BISULGET') {
        waitTime = 1000;
        respLenReg = MODBUS_CONSTANTS.PCIE2_DATA_LEN;
        respDataReg = MODBUS_CONSTANTS.PCIE2_DATA_START;
      }

      addLog('SYS', `PCIE2 CMD: Waiting ${waitTime}ms for device to process...`);
      await sleep(waitTime);

      // Step 3: Poll for response length (retry if needed)
      let dataLength = 0;
      let retries = 0;
      lastCommandRef.current = 'PCIE2_LENGTH';

      while (retries < maxRetries && dataLength === 0) {
        const lenResponse = await sendModbusRequest(buildReadInputRegisters(
          MODBUS_CONSTANTS.SLAVE_ID,
          respLenReg,
          1
        ), 1000);
        
        if (lenResponse) {
          const parsed = parseReadInputRegistersResponse(lenResponse);
          if (parsed.success && parsed.registers.length > 0) {
            dataLength = parsed.registers[0];
            addLog('SYS', `PCIE2 CMD: Response length = ${dataLength} bytes`);
          } else {
            addLog('SYS', `PCIE2 CMD: Parse failed for response (retry ${retries + 1}/${maxRetries})`);
          }
        } else {
          addLog('SYS', `PCIE2 CMD: No response for length query (retry ${retries + 1}/${maxRetries})`);
        }
        
        retries++;
        
        if (retries < maxRetries && dataLength === 0) {
          addLog('SYS', `PCIE2 CMD: Waiting for data (attempt ${retries}/${maxRetries})...`);
          await sleep(200);
        }
      }

      // Step 4: Read response data if length > 0
      let responseData = '';
      if (dataLength > 0) {
        addLog('SYS', `PCIE2 CMD: Reading ${dataLength} bytes of response data...`);
        
        const numRegisters = dataLength;

        lastCommandRef.current = 'PCIE2_DATA';
        const dataResponse = await sendModbusRequest(buildReadInputRegisters(
          MODBUS_CONSTANTS.SLAVE_ID,
          respDataReg,
          numRegisters
        ), 2000);
        
        // Convert response data to string
        if (dataResponse) {
          const parsed = parseReadInputRegistersResponse(dataResponse);
          if (parsed.success && parsed.registers.length > 0) {
            // Each register contains 2 bytes (hi and lo)
            const dataBytes: number[] = [];
            for (const reg of parsed.registers) {
              dataBytes.push((reg >> 8) & 0xFF);
              dataBytes.push(reg & 0xFF);
            }
            const rawStr = dataBytes.slice(0, dataLength * 2)
              .map(byte => String.fromCharCode(byte))
              .join('');

            if (command.startsWith('AT+BISGET=')) {
              // Response format: AT!CULMSG=..,<count>,"<hex_payload>",..
              // Empty "" means no LoRa data waiting; responseData stays '' so we return null below
              const hexMatch = rawStr.match(/"([0-9a-fA-F]*)"/i);
              if (hexMatch && hexMatch[1].length > 0) {
                const hexStr = hexMatch[1];
                const decoded: number[] = [];
                for (let i = 0; i + 1 < hexStr.length; i += 2) {
                  decoded.push(parseInt(hexStr.substring(i, i + 2), 16));
                }
                responseData = new TextDecoder().decode(new Uint8Array(decoded));
              }
            } else if (command === 'AT+BISULGET') {
              // Response: +BISULGET: 01234567,48656c6c6f,m-75,9.5  or  +BISULGET: EMPTY
              const bisulMatch = rawStr.match(/\+BISULGET:\s*(.+)/i);
              if (bisulMatch) {
                const content = bisulMatch[1].trim();
                if (content.toUpperCase() !== 'EMPTY') {
                  responseData = content;
                }
                // EMPTY → responseData stays '' → null returned below
              }
            } else {
              const match = rawStr.match(/:\s*(\S+)/);
              responseData = match ? match[1] : rawStr.trim();
            }
            
            addLog('SYS', `PCIE2 CMD: Response received: ${responseData}`);
          }
        }
      }

      addLog('SYS', `PCIE2 CMD: Completed successfully`);

      // AT+BISGET=? and AT+BISULGET return null when empty — caller must not update state
      const resultData = (command.startsWith('AT+BISGET=') || command === 'AT+BISULGET')
        ? (responseData || null)
        : (responseData || 'OK');
      return {
        success: true,
        data: resultData,
        dataLength: dataLength,
      };

    } catch (error) {
      const errorMsg = `PCIE2 CMD failed: ${error}`;
      addLog('SYS', errorMsg, true);
      return { success: false, data: null, dataLength: 0, error: errorMsg };
    }
  };

  /**
   * Test LoRa AT commands
   * Sends query commands to get frequency, spreading factor, and channel plan
   */
  const testLoRaCommands = async (): Promise<void> => {
    try {
      addLog('SYS', 'Testing LoRa AT commands...');
      
      // Check if read loop is running
      if (!keepReadingRef.current) {
        addLog('SYS', 'Starting read loop for LoRa tests...');
        keepReadingRef.current = true;
        setIsReadLoopActive(true);
        readLoopPromiseRef.current = readLoop();
        
        // Wait for reader to be acquired
        let attempts = 0;
        while (attempts < 20 && !readerRef.current) {
          await new Promise(r => setTimeout(r, 100));
          attempts++;
        }
        
        if (!readerRef.current) {
          throw new Error('Failed to start read loop');
        }
        addLog('SYS', 'Read loop is now listening');
      }

      // Test 1: Frequency command
      addLog('SYS', 'Test 1: AT+BISRXF=?');
      const freqResult = await sendPCIE2Command('AT+BISRXF=?');
      if (freqResult.success && freqResult.data) {
        addLog('SYS', `Frequency response: ${freqResult.data}`);
      } else {
        addLog('SYS', 'Frequency query failed', true);
      }
      await sleep(500);

      // Test 2: Spreading Factor command
      addLog('SYS', 'Test 2: AT+BISRXSF=?');
      const sfResult = await sendPCIE2Command('AT+BISRXSF=?');
      if (sfResult.success && sfResult.data) {
        addLog('SYS', `Spreading Factor response: ${sfResult.data}`);
      } else {
        addLog('SYS', 'Spreading Factor query failed', true);
      }
      await sleep(500);

      // Test 3: Channel Plan command
      addLog('SYS', 'Test 3: AT+BISCHPLAN=?');
      const chResult = await sendPCIE2Command('AT+BISCHPLAN=?');
      if (chResult.success && chResult.data) {
        addLog('SYS', `Channel Plan response: ${chResult.data}`);
      } else {
        addLog('SYS', 'Channel Plan query failed', true);
      }

      addLog('SYS', 'LoRa command tests completed');
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error';
      addLog('SYS', `LoRa test error: ${errorMsg}`, true);
    }
  };

  const pollLoraData = async () => {
    if (!keepReadingRef.current) return;
    const command = loraModuleRef.current === '8-ch' ? 'AT+BISULGET' : 'AT+BISGET=?';
    const result = await sendPCIE2Command(command, 3);
    // Only update when there is actual payload; null means empty — keep last known value
    if (result.success && result.data !== null) {
      const now = Date.now();
      setData(prev => ({
        ...prev,
        loraData: result.data as string,
        loraDevices: mergeLoRaData(prev.loraDevices, result.data as string, now),
        lastUpdated: now,
      }));
    }
  };

  const startReadLoop = useCallback(async () => {
    if (connectionState !== ConnectionState.CONNECTED || !portRef.current) {
      addLog('SYS', 'Not connected to device', true);
      return;
    }

    if (isReadLoopActive) {
      addLog('SYS', 'Read loop already active');
      return;
    }

    keepReadingRef.current = true;
    setIsReadLoopActive(true);
    addLog('SYS', 'Starting read loop...');

    readLoopPromiseRef.current = readLoop();

    // Wait for reader to be acquired before proceeding with init
    let attempts = 0;
    while (attempts < 20 && !readerRef.current) {
      await new Promise(r => setTimeout(r, 100));
      attempts++;
    }

    if (readerRef.current) {
      addLog('SYS', 'Read loop is now listening, initializing device...');
      if (keepReadingRef.current) {
        try {
          await initDongle();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          addLog('SYS', `Device initialization aborted: ${msg}`, true);
          setConnectionState(ConnectionState.ERROR);
          await stopReadLoop();
        }
      }
    } else {
      addLog('SYS', 'Warning: Read loop started but reader not ready', true);
    }
  }, [connectionState, isReadLoopActive, addLog, readLoop, initDongle]);

  /**
   * Start read loop WITHOUT full device initialization
   * Use this for LoRa PCIE2 commands when device is already initialized
   */
  const startReadLoopOnly = useCallback(async () => {
    if (connectionState !== ConnectionState.CONNECTED || !portRef.current) {
      addLog('SYS', 'Not connected to device', true);
      return;
    }

    if (isReadLoopActive) {
      addLog('SYS', 'Read loop already active');
      return;
    }

    keepReadingRef.current = true;
    setIsReadLoopActive(true);
    addLog('SYS', 'Starting read loop (monitoring only)...');

    readLoopPromiseRef.current = readLoop();
    
    // Wait for reader to be acquired (up to 2 seconds)
    let attempts = 0;
    while (attempts < 20 && !readerRef.current) {
      await new Promise(r => setTimeout(r, 100));
      attempts++;
    }
    
    if (readerRef.current) {
      addLog('SYS', 'Read loop is now listening for responses');
    } else {
      addLog('SYS', 'Warning: Read loop started but reader not ready yet', true);
    }
  }, [connectionState, isReadLoopActive, addLog, readLoop]);

  const stopReadLoop = async () => {
    if (!isReadLoopActive) {
      addLog('SYS', 'Read loop not active');
      return;
    }

    keepReadingRef.current = false;
    setIsReadLoopActive(false);
    setIsInitDone(false);
    addLog('SYS', 'Stopping read loop...');

    if (pollIntervalRef.current) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }

    if (readerRef.current) {
      try {
        await readerRef.current.cancel();
      } catch (e) {
        console.debug('Reader cancel error:', e);
      }
    }

    if (readLoopPromiseRef.current) {
      try {
        await readLoopPromiseRef.current;
      } catch (e) {
        console.debug('Read loop stop error:', e);
      }
      readLoopPromiseRef.current = null;
    }
  };

  const connect = async (mode: DriverMode) => {
    await cleanupResources();

    // Diagnostic Logging
    addLog('SYS', `Initiating Connection... Mode: ${mode}`);
    const hasNative = 'serial' in navigator;
    const isSecure = window.isSecureContext;
    addLog('SYS', `Env: Secure=${isSecure}, NativeSupported=${hasNative}`);

    const unsupportedReason = getSerialUnsupportedReason(mode);
    if (unsupportedReason) {
      addLog('SYS', unsupportedReason, true);
      setConnectionState(ConnectionState.ERROR);
      return;
    }

    let serialAPI;
    
    if (mode === DriverMode.NATIVE) {
      if (!hasNative) {
        addLog('SYS', 'Native Serial API not supported in this browser/context.', true);
        return;
      }
      serialAPI = (navigator as any).serial;
    } else if (mode === DriverMode.POLYFILL) {
      serialAPI = polyfillSerial;
    } else {
      // AUTO
      serialAPI = (navigator as any).serial || polyfillSerial;
    }

    if (!serialAPI) {
      addLog('SYS', 'No Serial API available.', true);
      return;
    }

    try {
      setConnectionState(ConnectionState.CONNECTING);
      // Pass empty object or undefined instead of filters: [] which some implementations dislike
      const port = await serialAPI.requestPort();
      
      addLog('SYS', 'Port selected, opening...');
      try {
        await port.open({ baudRate: MODBUS_CONSTANTS.BAUD_RATE });
      } catch (openErr: any) {
        const errorDetail = openErr.message || String(openErr);
        addLog('SYS', `Failed to open port: ${errorDetail}`, true);
        addLog('SYS', 'Troubleshooting tips:', true);
        addLog('SYS', '1. Check device is connected via USB', true);
        addLog('SYS', '2. Unplug device and wait 2 seconds, then replug', true);
        addLog('SYS', '3. Close other applications using the port', true);
        addLog('SYS', '4. Try a different USB cable or USB port', true);
        setConnectionState(ConnectionState.ERROR);
        return;
      }
      
      portRef.current = port;
      setConnectionState(ConnectionState.CONNECTED);
      
      addLog('SYS', `Serial connected using ${mode} mode.`);
      addLog('SYS', 'Setting device password...');
      
      // Set password once after serial connection
      await setDevicePassword();
      
      addLog('SYS', 'Use Connect button to start communication.');

    } catch (err: any) {
      console.error(err);
      
      if (err.name === 'NotFoundError' || String(err).includes('No device selected')) {
        addLog('SYS', 'Device selection cancelled.');
        setConnectionState(ConnectionState.DISCONNECTED);
        return;
      }

      setConnectionState(ConnectionState.ERROR);
      
      let errorMsg = `Connection failed: ${err.message || err}`;
      if (String(err).includes('NetworkError') || String(err).includes('Failed to open')) {
        errorMsg = 'Port busy/locked. Unplug device or close other apps.';
      }
      addLog('SYS', errorMsg, true);
      await cleanupResources();
    }
  };

  /**
   * Set device password (called once after serial connection)
   * Required before any NTN or LoRa operations
   */
  const setDevicePassword = async () => {
    try {
      addLog('SYS', 'Configuring device password...');
      const passwordPayload = [0, 0, 0, 0];
      const frame = buildWriteMultipleRegisters(MODBUS_CONSTANTS.SLAVE_ID, MODBUS_CONSTANTS.ADDR_PASSWORD, passwordPayload);
      await writeBytes(frame);
      addLog('SYS', 'Device password configured successfully');
    } catch (err) {
      addLog('SYS', `Failed to set device password: ${err}`, true);
    }
  };

  return {
    connectionState,
    connect,
    disconnect,
    logs,
    clearLogs,
    data,
    applyNTNConfig,
    applyActiveMode,
    applyCsqGpsInterval,
    sendNtnModuleCommand,
    sendUplinkData,
    isReadLoopActive,
    isDeviceReady: isReadLoopActive && isInitDone,
    startReadLoop,
    startReadLoopOnly,
    stopReadLoop,
    writeBytes,
    sendPCIE2Command,
    testLoRaCommands,
    clearLoraData: () => setData(prev => ({ ...prev, loraData: '--', loraDevices: [] })),
  };
};