import React, { useState, useEffect } from 'react';
import { NTNConfig } from '../types';
import { CogIcon, ExclamationTriangleIcon, ArrowDownTrayIcon } from '@heroicons/react/24/outline';

interface ConfigPanelProps {
  onApplyConfig: (config: NTNConfig) => Promise<void>;
  isConnected: boolean;
  configApplied?: boolean;
  deviceConfig?: NTNConfig;
  className?: string;
}

const CONFIG_STORAGE_KEY = 'ntn-dongle-config';

// Field sizes on the dongle: APN 15 registers (30 bytes), Remote IP 11 registers (22 bytes)
const APN_MAX_LEN = 30;

type ConfigErrors = Partial<Record<keyof NTNConfig, string>>;

const validatePort = (value: string): string | undefined => {
  if (!/^\d+$/.test(value)) return 'Digits only';
  const n = Number(value);
  if (n < 1 || n > 65535) return 'Must be 1-65535';
  return undefined;
};

/** Checks each field; an empty required field is not reported here (Apply stays disabled). */
export const validateNtnConfig = (config: NTNConfig): ConfigErrors => {
  const errors: ConfigErrors = {};
  const apn = config.apn.trim();
  if (apn) {
    if (apn.length > APN_MAX_LEN) {
      errors.apn = `Max ${APN_MAX_LEN} characters`;
    } else if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(apn)) {
      errors.apn = 'Letters, digits, "-", "_" and "." only; no empty labels';
    }
  }
  const ip = config.remoteIp.trim();
  if (ip) {
    const parts = ip.split('.');
    const valid = parts.length === 4 && parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
    if (!valid) errors.remoteIp = 'Must be an IPv4 address (e.g. 192.168.1.100)';
  }
  const remotePort = config.remotePort.trim();
  if (remotePort) errors.remotePort = validatePort(remotePort);
  const localPort = (config.localPort || '').trim();
  if (localPort) errors.localPort = validatePort(localPort);
  return errors;
};

const trimConfig = (config: NTNConfig): NTNConfig => ({
  apn: config.apn.trim(),
  remoteIp: config.remoteIp.trim(),
  remotePort: config.remotePort.trim(),
  localPort: (config.localPort || '').trim() || '55001',
});

const DEFAULT_CONFIG: NTNConfig = {
  apn: 'vpnus.mono',
  remoteIp: '172.31.79.129',
  remotePort: '7000',
  localPort: '55001',
};


export const ConfigPanel: React.FC<ConfigPanelProps> = ({
  onApplyConfig,
  isConnected,
  deviceConfig,
  className = '',
}) => {
  const [config, setConfig] = useState<NTNConfig>({
    apn: '',
    remoteIp: '',
    remotePort: '',
    localPort: '55001'
  });
  const [isApplying, setIsApplying] = useState(false);
  const [showReconnectPrompt, setShowReconnectPrompt] = useState(false);
  const [useDefault, setUseDefault] = useState(false);
  const [savedConfig, setSavedConfig] = useState<NTNConfig | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [deviceConfigLoaded, setDeviceConfigLoaded] = useState(false);

  useEffect(() => {
    const saved = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (saved) {
      try {
        const parsedConfig = JSON.parse(saved);
        setSavedConfig(parsedConfig);
        if (!useDefault) {
          setConfig(parsedConfig);
        }
      } catch (e) {
        console.warn('Failed to load saved config');
      }
    }
  }, [useDefault]);

  useEffect(() => {
    if (!isConnected) {
      setDeviceConfigLoaded(false);
      setShowReconnectPrompt(false);
    } else {
      setUseDefault(false);
    }
  }, [isConnected]);

  // Populate form with values read from the device after Connect
  useEffect(() => {
    if (!deviceConfig) return;
    const hasValues = deviceConfig.apn || deviceConfig.remoteIp || deviceConfig.remotePort;
    if (!hasValues) return;
    setConfig({
      apn: deviceConfig.apn || '',
      remoteIp: deviceConfig.remoteIp || '',
      remotePort: deviceConfig.remotePort || '',
      localPort: deviceConfig.localPort || '55001',
    });
    setDeviceConfigLoaded(true);
  }, [deviceConfig]);

  const saveConfig = (newConfig: NTNConfig) => {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(newConfig));
  };

  const handleDefaultToggle = (checked: boolean) => {
    setUseDefault(checked);
    if (checked) {
      setConfig(DEFAULT_CONFIG);
    } else if (savedConfig) {
      setConfig(savedConfig);
    }
  };

  const errors = validateNtnConfig(config);
  const hasErrors = Object.values(errors).some(Boolean);
  const isComplete = !!(config.apn.trim() && config.remoteIp.trim() && config.remotePort.trim());

  const handleApply = async () => {
    setApplyError(null);
    if (!isComplete) {
      setApplyError('Please fill in APN, Remote IP, and Remote Port');
      return;
    }
    if (hasErrors) {
      setApplyError('Please fix the highlighted fields');
      return;
    }

    const cleaned = trimConfig(config);
    setIsApplying(true);
    try {
      await onApplyConfig(cleaned);
      setConfig(cleaned);
      if (!useDefault) {
        saveConfig(cleaned);
      }
      setShowReconnectPrompt(true);
    } catch (error) {
      console.error('Config apply failed:', error);
    } finally {
      setIsApplying(false);
    }
  };

  const isFormValid = isComplete && !hasErrors;

  const inputClass = (field: keyof NTNConfig) =>
    `w-full border rounded px-2 py-1.5 text-sm focus:ring-1 focus:border-transparent ${
      errors[field] ? 'border-red-500 focus:ring-red-500' : 'border-slate-600 focus:ring-blue-500'
    } ${useDefault ? 'bg-slate-700 text-slate-500 cursor-not-allowed' : 'bg-slate-900 text-white'}`;

  const fieldError = (field: keyof NTNConfig) =>
    errors[field] ? <p className="text-xs text-red-400 mt-1">{errors[field]}</p> : null;

  return (
    <div className={`bg-slate-800/50 p-4 rounded-2xl border border-slate-700 backdrop-blur-sm ${className}`}>
      <div className="flex items-center gap-2 mb-4">
        <div className="p-1.5 bg-orange-600/20 rounded border border-orange-500/30">
          <CogIcon className="w-4 h-4 text-orange-400" />
        </div>
        <div className="flex-1">
          <h2 className="text-lg font-bold text-white">NTN Configuration</h2>
          <p className="text-slate-400 text-xs">Configure APN and connection settings</p>
        </div>
        {deviceConfigLoaded && (
          <div className="flex items-center gap-1 px-2 py-1 bg-green-900/30 border border-green-700/40 rounded text-xs text-green-400">
            <ArrowDownTrayIcon className="w-3 h-3" />
            <span>From device</span>
          </div>
        )}
      </div>

      {showReconnectPrompt && (
        <div className="mb-4 bg-yellow-900/20 border border-yellow-800/50 rounded p-3 flex items-start gap-2">
          <ExclamationTriangleIcon className="w-5 h-5 text-yellow-400 shrink-0 mt-0.5" />
          <div className="text-xs text-yellow-200">
            <strong className="block mb-1">Configuration Applied!</strong>
            Please unplug the NTN dongle and plug it back in to apply the new settings, then reconnect.
          </div>
        </div>
      )}

      <div className="mb-3">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={useDefault}
            onChange={(e) => handleDefaultToggle(e.target.checked)}
            className="rounded border-slate-600 bg-slate-900 text-blue-600 focus:ring-blue-500"
          />
          <span className="text-xs text-slate-300">Use Default APN Settings</span>
        </label>
      </div>

      <div className="space-y-3 mb-4">
        <div>
          <label className="block text-xs font-medium text-slate-300 mb-1">
            APN <span className="text-red-400">*</span>
          </label>
          <input
            type="text"
            value={config.apn}
            onChange={(e) => setConfig(prev => ({ ...prev, apn: e.target.value }))}
            className={inputClass('apn')}
            placeholder="e.g., internet"
            maxLength={APN_MAX_LEN}
            disabled={isApplying || useDefault}
          />
          {fieldError('apn')}
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-300 mb-1">
            Remote IP <span className="text-red-400">*</span>
          </label>
          <input
            type="text"
            value={config.remoteIp}
            onChange={(e) => setConfig(prev => ({ ...prev, remoteIp: e.target.value }))}
            className={inputClass('remoteIp')}
            placeholder="192.168.1.100"
            maxLength={15}
            inputMode="decimal"
            disabled={isApplying || useDefault}
          />
          {fieldError('remoteIp')}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Remote Port <span className="text-red-400">*</span>
            </label>
            <input
              type="text"
              value={config.remotePort}
              onChange={(e) => setConfig(prev => ({ ...prev, remotePort: e.target.value }))}
              className={inputClass('remotePort')}
              placeholder="8080"
              maxLength={5}
              inputMode="numeric"
              disabled={isApplying || useDefault}
            />
            {fieldError('remotePort')}
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Local Port
            </label>
            <input
              type="text"
              value={config.localPort || ''}
              onChange={(e) => setConfig(prev => ({ ...prev, localPort: e.target.value }))}
              className={inputClass('localPort')}
              placeholder="55001"
              maxLength={5}
              inputMode="numeric"
              disabled={isApplying || useDefault}
            />
            {fieldError('localPort')}
          </div>
        </div>
      </div>

      <button
        onClick={handleApply}
        disabled={!isConnected || !isFormValid || isApplying}
        className={`w-full px-3 py-2 rounded font-semibold text-sm transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-800 ${
          !isConnected || !isFormValid || isApplying
            ? 'bg-slate-700 text-slate-500 cursor-not-allowed focus-visible:ring-slate-600'
            : 'bg-orange-600 text-white hover:bg-orange-500 active:scale-95 focus-visible:ring-orange-500'
        }`}
      >
        {isApplying ? 'Applying...' : 'Apply Configuration'}
      </button>

      {applyError && (
        <p className="text-xs text-red-400 mt-2 text-center">{applyError}</p>
      )}

      {!isConnected && (
        <p className="text-xs text-slate-500 mt-2 text-center">
          Connect to dongle first
        </p>
      )}
    </div>
  );
};
