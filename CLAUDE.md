# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # Start Vite dev server (hot reload)
npm run build      # TypeScript compile + Vite production build
npm run preview    # Preview production build locally
```

No test runner is configured. TypeScript strict mode (`"strict": true`, `"noUnusedLocals": true`, `"noUnusedParameters": true`) enforces correctness at build time — run `npm run build` to type-check.

## Architecture

**Hestia Control Suite** is a single-page React 18 / TypeScript / Vite app that configures and monitors IoT hardware (NTN satellite dongles and LoRa modules) over USB serial. It requires a browser with Web Serial API support (Chrome/Edge on HTTPS or localhost).

### Protocol stack

```
Browser UI → Web Serial API (native or polyfill) → Modbus RTU (CRC16) → Hardware
                                                  → MDFU UART (firmware update)
```

- **Modbus RTU** encoding/decoding: [utils/modbus.ts](utils/modbus.ts) (`buildReadInputRegisters`, `buildWriteMultipleRegisters`, `parseMbResponse`, `crc16`)
- **MDFU firmware update**: [utils/ntnUpdate.ts](utils/ntnUpdate.ts) orchestrates two phases; [utils/mdfu.ts](utils/mdfu.ts) holds pure MDFU protocol functions (ported from pymdfu); [utils/mdfuTransport.ts](utils/mdfuTransport.ts) handles UART framing (`encodeFrame`, `decodeFrame`)

### LoRa Excel import

`LoRaExcelImport` (LoRa Configuration tab, both module types) imports devices from .xlsx/.csv. [utils/loraExcel.ts](utils/loraExcel.ts) is pure: `downloadLoRaTemplate()` builds the template in the browser with `write-excel-file` (sheets *Single Channel*, *8 Channels*, *Instructions*; key columns use Text format so Excel keeps leading zeros), `parseSingleChFile()` / `parseEightChFile()` read it with `read-excel-file` (numeric cells keep Excel's stored text so lost leading zeros are re-padded; values Excel rounded are rejected), and `validateSingleChRows()` adds checks that depend on the module (slot count, OTAA needs FW >= V1.3.0) and on duplicates. Writing is `importSingleChDevices()` / `importEightChDevices()` in useLoRaConnection: each row's slot is read first; a slot holding a different device is skipped unless *overwrite* is set. Single channel overwrites the slot in place (no delete needed), clears stale OTAA keys, and sends `AT+BISS` once at the end; 8 channels deletes the existing DevEUI (`AT+BISDEV=<DevEUI>:::`) before adding it again.

### Data upload

`UplinkPanel` (full-width row above the Satellite Modem panel on the NTN Dongle tab) calls `sendUplinkData()` in useDongleConnection, ported from Hestia-sample-Python `--ud_data`: check 0xEA7D == 0 (uplink buffer free), write the UTF-8 payload as hex text + CRLF from 0xC550 (64 registers per FC 0x10 write), then wait up to 60 s for the ACK on 0xF060/0xF061 (`pollNtnReply()`, shared with `sendNtnModuleCommand()`), with polling paused.

### UDP service mode

The tool (and the current SIM) only supports UDP service mode. `ensureUdpServiceMode()` in useDongleConnection runs in `initDongle()` right after the unlock, ported from smg-ntn-modbus `ntn_modbus_master.py`: read input register 0xEB29 (`1`=NIDD, `2`=UDP); if not UDP, switch to UDP mode, wait 30 s, unlock again and re-read. Init aborts if the switch fails; an unreadable register only logs a warning. The three writes are kept out of the serial log (`hideFramesInLogRef` suppresses TX/RX lines; error labels are generic `step 1/2/3`) because this silently fixes units shipped with the wrong setting and users should not see these commands.

### Hardware model variants

`DongleModel` (`'A1' | 'A2' | 'A1+' | 'A2+'`) and `LoraModuleType` (`'single-ch' | '8-ch'`) are selected in [components/DongleModelPanel.tsx](components/DongleModelPanel.tsx) and persisted to `localStorage`. Both are passed as parameters to `useDongleConnection(dongleModel, loraModule)`.

- **A2 mode** has a different App.tsx layout: Serial Log moves to the right column and a LoRa Data panel (full-width row above Data Upload) appears listing the data read with `AT+BISULGET` (8-ch) or `AT+BISGET=?` (single-ch), one row per device ID: replies are `<device ID>,<data>,<RSSI>,<SNR>`, and `mergeLoRaData()` in types.ts adds a row for a new ID or updates the existing one (`data.loraDevices`); the *Original Data* column shows the whole reply.
- **A1+ / A2+** use the Nordic nRF9151 modem. Use `isNordicModel()` / `hasLoraModel()` from DongleModelPanel.tsx instead of comparing model strings (A2+ behaves like A2 for LoRa). Nordic models show `NordicPanel` (full-width row on the NTN Dongle tab): network mode (NSTATE + SGP4/NTN/GNSS/TN triggers), modem readiness (NCHECK), auto-MO queue (MOBUF/MOCOUNT), LEO satellite config (SET_TARGET_ID + SET_TLE; TLE pasted or found by searching CelesTrak for `SATELIOT`, the only supported name) and Advanced Diagnostics (any query + raw commands). NVER and NSTATE are read on connect; the NVER provider suffix (`getFirmwareOrbit()`: `-GEO`/`-LEO`) strikes out the unavailable mode, and readiness, the MO queue and *Send to Dongle* are enabled only on LEO firmware (`leoFirmware`). All go through `sendNtnModuleCommand()` in useDongleConnection: write ASCII+CRLF to 0x9C40 (FC 0x10), then poll 0xF060 (reply length in registers) and read 0xF061, with polling paused (`runWithPollingPaused`). Pure protocol helpers (reply parsing, TLE validation) are in [utils/nrf9151.ts](utils/nrf9151.ts), ported from Hestia-sample-Python.
- **8-ch** LoRa module uses `AT+BISULGET` instead of `AT+BISGET=?`. The `EightChDevice` type in [types.ts](types.ts) represents its device format.

### State management

No global store. Two independent custom hooks own all hardware state:

- **[hooks/useDongleConnection.ts](hooks/useDongleConnection.ts)** — NTN dongle: serial port lifecycle, read loop, Modbus request queue, device data polling (STATUS every 10 s, RSRP/SINR per CSQ/GPS interval, LoRa every 30 s), NTN config apply. Takes `(dongleModel, loraModule)` params.
- **[hooks/useLoRaConnection.ts](hooks/useLoRaConnection.ts)** — LoRa module: independent serial port, PCIE2 AT command wrapper, LoRa device list. The slot count follows the LoRa FW version read with `AT+VER=?` on connect (`getLoRaMaxDevices()` in types.ts, from Hestia-sample-Python): 31 slots (0-30) on FW >= V1.3.2, otherwise 16 (0-15).
- **[hooks/useDongleConnectionAT.ts](hooks/useDongleConnectionAT.ts)** — *NTN Dongle - AT* tab: switches the dongle to UART passthrough over Modbus (password + 0xC350 = 3) and runs a line-based AT session. The session *Disconnect* (`stopReadLoop()`), *Serial Disconnect* and leaving the tab (`disconnect()`) all call `switchToModbusMode()`, which writes the escape `MODBUS_MODE_SEQUENCE` (`01 02 05 01 02`, in [utils/modbus.ts](utils/modbus.ts)) to return the dongle to Modbus mode, but only if an AT session put it (or found it) in passthrough on the open port.
- **[hooks/useFirmwareUpdate.ts](hooks/useFirmwareUpdate.ts)** — Firmware update: opens its own serial port via `WebSerialAdapter` (buffered pump loop to avoid lost bytes on timeout), calls `runUpdate()` from ntnUpdate.ts.
- **[hooks/useFirmwareUpdate9151.ts](hooks/useFirmwareUpdate9151.ts)** — *Firmware Update - 9151* tab (nRF9151 modem FOTA): reuses `WebSerialAdapter`, calls `runNrf9151Update()` from [utils/nrf9151Fota.ts](utils/nrf9151Fota.ts), which switches the dongle to UART passthrough over Modbus (password + 0xC350 = 3, like the AT tab; skipped with *Skip Modbus phase*) and then runs the `AT!OTAVER?` / `AT!OTABEGIN` / `AT!OTADATA` (256 B hex chunks) / `AT!OTAEND` / `AT!OTAREB` sequence ported from `9151_ota/fota_test/fota_test.py`. The version is not read back after `AT!OTAREB`: the modem takes ~3 min to boot the new image. Afterwards it waits 2.5 min, writes the raw escape `01 02 05 01 02` to return the dongle to Modbus mode, and sets the Modbus password; the update completes only if the password is acked.

All hooks use refs (`portRef`, `readerRef`, `keepReadingRef`, `responseBufferRef`, `responseResolveQueueRef`) so serial state survives re-renders without stale closure issues.

### Request/response pattern (critical)

Modbus is synchronous request/response over a shared byte stream. The read loop in `useDongleConnection` accumulates bytes in `responseBufferRef` until a complete frame arrives, then dispatches it to the **FIFO promise queue** (`responseResolveQueueRef`). Callers `await sendRequest(frame)` which pushes a resolver onto the queue and waits (2 s timeout).

`lastExpectedResponseBytesRef` tracks the expected byte count of the in-flight request so the read loop can discard stale responses that arrive with the wrong length (avoids mismatched frames from previous timed-out requests).

`lastCommandRef` still exists and tracks the last sent command type; `pollCurrentConfig` now parses responses inline rather than relying on it, but other paths still use it.

### Tab switching behavior

[App.tsx](App.tsx) has two tabs (NTN Dongle | LoRa Configuration). Each hook owns its own independent serial port — NTN and LoRa cannot hold ports simultaneously.

Tab switching is coordinated via an **async `handleTabSwitch`** function in App.tsx, which `await`s the appropriate `disconnect()` before calling `setActiveTab`:

- **NTN → LoRa:** calls `disconnect()` from `useDongleConnection` (stops read loop → clears poll interval → closes port), then switches tab.
- **LoRa → NTN:** calls the LoRa disconnect function registered via the `onRegisterDisconnect` prop, then switches tab.

`LoRaConfig` exposes its `disconnect` to App.tsx through a mount-time callback registration pattern — `onRegisterDisconnect` prop receives the function and stores it in a `loraDisconnectRef`. This avoids lifting the hook instantiation and allows App.tsx to `await` cleanup before the tab switch renders.

### Key type definitions ([types.ts](types.ts))

- `ConnectionState` enum: `DISCONNECTED | CONNECTING | CONNECTED | ERROR`
- `DriverMode` enum: `AUTO | NATIVE | POLYFILL` (auto tries native first, falls back to WebUSB polyfill)
- `DongleData`, `DongleStatus`, `NTNConfig` — NTN dongle runtime data and config
- `PCIE2CommandResult`, `DongleConnectionHandle` — PCIE2 AT command interface
- `LoRaDevice` (includes `otaaAppKey` for OTAA mode), `LoRaConfig`, `EightChDevice` — LoRa types
- `LoRaSetupProgress` — progress reporting during LoRa bulk setup
- `MODBUS_CONSTANTS` — all register addresses as named constants

### CSQ/GPS refresh interval

Holding register `0xC35B` (`ADDR_CSQ_GPS_INTERVAL`, FC 0x06 write, saved to dongle EEPROM) sets how often the dongle firmware refreshes CSQ (RSRP/SINR) and GPS from the NTN module: `0`=off, `1/2/3/4`=1/10/30/60 min, `0xFE`=default ~0.9 s; other values return exception 0x03. It is read in `pollCurrentConfig` and set from `CsqGpsIntervalPanel`. `pollStatus` ticks every 10 s (`STATUS_POLL_MS`) for STATUS; A2 LoRa data is read every 30 s (`LORA_POLL_MS`); RSRP/SINR are only re-read at the rate given by `getSignalPollMs()` in [types.ts](types.ts) (never when off). The read loop also frames FC 0x06 echoes (8 B) and exception responses (5 B).

### Configuration persistence

The following are saved to `localStorage` (no backend):
- NTN config (APN, remote IP/port) — key `ntn-dongle-config`
- Serial log, LoRa log, firmware log — capped at 500 entries each
- `DongleModel` selection — key `ntn-dongle-model`
- `LoraModuleType` selection — key `ntn-lora-module`

### Styling

Tailwind CSS 3 with two custom colors in `tailwind.config.js` (`slate-850`, `slate-900`). Use `clsx` + `tailwind-merge` for conditional classes.

### PWA

[vite-plugin-pwa](vite.config.ts) generates `manifest.webmanifest` and a Workbox service worker that precaches the build, so the app installs and works offline. `registerType: 'prompt'`: [components/PwaUpdatePrompt.tsx](components/PwaUpdatePrompt.tsx) shows a toast and only reloads when the user clicks *Reload*, so an open serial session is never interrupted. Icons in `public/` are generated from `public/favicon.svg` with `npm run generate-pwa-assets` ([pwa-assets.config.ts](pwa-assets.config.ts)).

### Deployment

`vite.config.ts` sets `base: './'` for GitHub Pages relative-path compatibility. Build output goes to `dist/`.

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool. Route only to skills in the session's available-skills list; answer directly for quick questions or small scoped edits.

Key routing rules:
- Product ideas/brainstorming → invoke /office-hours
- QA/testing site behavior → invoke /qa
- Code review/diff check → invoke /review
- Ship/deploy/PR → invoke /ship

Do not suggest or auto-invoke other gstack skills: they run when the user types them, or when a running skill hands off to them (`gstack-config set proactive all` routes every skill).
