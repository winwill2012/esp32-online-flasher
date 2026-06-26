import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Check,
  ChevronDown,
  Cpu,
  Eraser,
  FileUp,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  RotateCcw,
  Send,
  SquareTerminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import type { After, Before, FlashFreqValues, FlashModeValues } from "esptool-js";
import {
  type ChipInfo,
  EspFlasherSession,
  type FirmwareImage,
  type FlashSizeSetting,
  type LogEvent,
  type ProgressEvent,
} from "./lib/espFlasher";
import {
  type BuiltinFirmwareKey,
  BUILTIN_FIRMWARE,
  loadBuiltinFirmware,
} from "./lib/defaultFirmware";
import { enrichChipInfo, mergeChipInfoWithTexts, parseChipHintsFromText } from "./lib/chipInfoParser";
import { resolvePresetIdForChip } from "./lib/presetResolver";
import { clearSerialPortLookupCache, getSystemSerialPortHint } from "./lib/serialPortLookup";
import {
  BAUD_RATES,
  FLASH_FREQUENCIES,
  FLASH_MODES,
  FLASH_SIZES,
  formatBytes,
  formatHexAddress,
  resolvePortDisplayName,
  getBrowserSupport,
  normalizeError,
  parseFlashAddress,
} from "./lib/format";

type Status =
  | "idle"
  | "connecting"
  | "connected"
  | "erasing"
  | "flashing"
  | "monitoring"
  | "finished"
  | "error";

interface FirmwareRow {
  id: string;
  label: string;
  address: string;
  file: File | null;
  builtinKey?: BuiltinFirmwareKey;
  customFile?: boolean;
}

interface LogRow extends LogEvent {
  id: string;
  time: string;
}

interface PresetRow {
  address: string;
  label: string;
  builtinKey?: BuiltinFirmwareKey;
}

interface Preset {
  id: string;
  label: string;
  rows: PresetRow[];
}

type MonitorDirection = "rx" | "tx";
type MonitorStreamFilter = "all" | "rx" | "tx";

interface MonitorEntry {
  id: string;
  direction: MonitorDirection;
  text: string;
  time: string;
}

interface ParsedFirmwareRow {
  row: FirmwareRow;
  address: number;
}

const DEFAULT_PRESET_ID = "esp32-idf";

const PRESETS: Preset[] = [
  {
    id: "merged",
    label: "合并固件：0x0",
    rows: [{ address: "0x0", label: "Merged" }],
  },
  {
    id: "esp32-idf",
    label: "ESP32 常见 IDF 四文件",
    rows: [
      { address: "0x1000", label: "Bootloader", builtinKey: "esp32-bootloader" },
      { address: "0x8000", label: "Partitions" },
      { address: "0xE000", label: "Boot App", builtinKey: "boot-app0" },
      { address: "0x10000", label: "App" },
    ],
  },
  {
    id: "usb-idf",
    label: "ESP32-C3/S3/C6 常见三文件",
    rows: [
      { address: "0x0", label: "Bootloader" },
      { address: "0x8000", label: "Partitions" },
      { address: "0x10000", label: "App" },
    ],
  },
];

interface PresetPickerProps {
  value: string;
  presets: Preset[];
  onChange: (presetId: string) => void;
}

function PresetPicker({ value, presets, onChange }: PresetPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const selected = presets.find((item) => item.id === value) ?? presets[0];

  useEffect(() => {
    if (!open) {
      return;
    }

    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", closeOnEscape);

    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div className="preset-picker" ref={rootRef}>
      <button
        type="button"
        className={`preset-picker-trigger ${open ? "open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="偏移量模板"
        onClick={() => setOpen((current) => !current)}
      >
        <span>{selected.label}</span>
        <ChevronDown size={16} />
      </button>
      {open ? (
        <ul className="preset-picker-menu" role="listbox" aria-label="偏移量模板">
          {presets.map((preset) => (
            <li key={preset.id}>
              <button
                type="button"
                role="option"
                aria-selected={preset.id === value}
                className={preset.id === value ? "active" : undefined}
                onClick={() => {
                  onChange(preset.id);
                  setOpen(false);
                }}
              >
                <span>{preset.label}</span>
                {preset.id === value ? <Check size={16} /> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const MONITOR_BAUD_RATES = [9600, 57600, 74880, 115200, 230400, 460800, 921600] as const;

const WORKSPACE_LOG_WIDTH_KEY = "esp32-flasher-log-width";
const DEFAULT_LOG_COLUMN_WIDTH = 360;
const MIN_LOG_COLUMN_WIDTH = 280;
const MIN_PRIMARY_COLUMN_WIDTH = 360;
const WORKSPACE_SPLITTER_WIDTH = 24;
const WORKSPACE_COLUMN_GAP = 0;

function readStoredLogColumnWidth(): number {
  const saved = localStorage.getItem(WORKSPACE_LOG_WIDTH_KEY);
  const parsed = saved ? Number.parseInt(saved, 10) : DEFAULT_LOG_COLUMN_WIDTH;

  if (!Number.isFinite(parsed)) {
    return DEFAULT_LOG_COLUMN_WIDTH;
  }

  return parsed;
}

function clampLogColumnWidth(width: number, workspaceWidth: number): number {
  const reserved = WORKSPACE_SPLITTER_WIDTH + MIN_PRIMARY_COLUMN_WIDTH;
  const maxWidth = Math.max(MIN_LOG_COLUMN_WIDTH, workspaceWidth - reserved);

  return Math.min(Math.max(width, MIN_LOG_COLUMN_WIDTH), maxWidth);
}

function createId(): string {
  return crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);
}

function createRow(address = "0x10000", label = "Firmware"): FirmwareRow {
  return {
    id: createId(),
    label,
    address,
    file: null,
  };
}

function createPresetSkeleton(preset: Preset): FirmwareRow[] {
  return preset.rows.map((entry) => ({
    ...createRow(entry.address, entry.label),
    builtinKey: entry.builtinKey,
  }));
}

async function createRowsFromPreset(preset: Preset): Promise<FirmwareRow[]> {
  return Promise.all(
    preset.rows.map(async (entry) => {
      const row = createRow(entry.address, entry.label);

      if (entry.builtinKey) {
        row.builtinKey = entry.builtinKey;
        row.file = await loadBuiltinFirmware(entry.builtinKey);
        row.customFile = false;
      }

      return row;
    }),
  );
}

function formatHexChunk(chunk: Uint8Array): string {
  return `${Array.from(chunk, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(" ")} `;
}

function MonitorLineContent({ text, hexMode }: { text: string; hexMode: boolean }) {
  if (hexMode) {
    return <pre className="monitor-line-text">{text}</pre>;
  }

  const lines = text.split("\n");

  return (
    <div className="monitor-line-body">
      {lines.map((line, index) => (
        <div className="monitor-line-row" key={index}>
          {line || "\u00A0"}
        </div>
      ))}
    </div>
  );
}

function parseHexInput(input: string): Uint8Array {
  const withoutPrefixes = input.replace(/0x/gi, "");

  if (/[^0-9a-f\s,;:_-]/i.test(withoutPrefixes)) {
    throw new Error("十六进制输入只能包含 0-9、A-F 和分隔符。");
  }

  const compact = withoutPrefixes.replace(/[^0-9a-f]/gi, "");

  if (!compact) {
    return new Uint8Array();
  }

  if (compact.length % 2 !== 0) {
    throw new Error("十六进制输入需要是完整字节，例如 A5 5A 01。");
  }

  const bytes = new Uint8Array(compact.length / 2);
  for (let index = 0; index < compact.length; index += 2) {
    bytes[index / 2] = Number.parseInt(compact.slice(index, index + 2), 16);
  }

  return bytes;
}

function validateFirmwareRows(rows: FirmwareRow[]): { parsedRows: ParsedFirmwareRow[]; errors: string[] } {
  const errors: string[] = [];
  const selectedRows = rows.filter((row) => row.file);

  if (selectedRows.length === 0) {
    errors.push("至少选择一个固件文件。");
  }

  const ranges: Array<{ start: number; end: number; label: string }> = [];
  const parsedRows = selectedRows.flatMap((row, index): ParsedFirmwareRow[] => {
    try {
      const address = parseFlashAddress(row.address);

      if (address < 0 || !Number.isSafeInteger(address)) {
        throw new Error("偏移量超出有效范围");
      }

      if (!row.file || row.file.size === 0) {
        throw new Error("固件文件为空");
      }

      const end = address + row.file.size;
      ranges.push({ start: address, end, label: row.label.trim() || row.file.name || `固件 ${index + 1}` });

      return [{ row, address }];
    } catch (error) {
      errors.push(`第 ${index + 1} 行：${normalizeError(error)}`);
      return [];
    }
  });

  ranges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < ranges.length; index += 1) {
    const previous = ranges[index - 1];
    const current = ranges[index];

    if (current.start < previous.end) {
      errors.push(
        `${current.label} 与 ${previous.label} 的地址范围重叠：${formatHexAddress(current.start)} < ${formatHexAddress(
          previous.end,
        )}`,
      );
    }
  }

  if (errors.length) {
    return { parsedRows: [], errors };
  }

  return { parsedRows, errors };
}

async function readFirmwareImages(parsedRows: ParsedFirmwareRow[]): Promise<FirmwareImage[]> {
  return Promise.all(
    parsedRows.map(async ({ row, address }) => {
      const buffer = await row.file!.arrayBuffer();

      return {
        name: row.file!.name,
        data: new Uint8Array(buffer),
        address,
      };
    }),
  );
}

function App() {
  const support = useMemo(() => getBrowserSupport(), []);
  const logConsoleRef = useRef<HTMLDivElement | null>(null);
  const logStickToBottomRef = useRef(true);
  const primaryColumnRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const workspaceDragRef = useRef(false);
  const monitorConsoleRef = useRef<HTMLDivElement | null>(null);
  const monitorStickToBottomRef = useRef(true);
  const monitorDecoderRef = useRef(new TextDecoder());
  const serialHintTextsRef = useRef<string[]>([]);
  const autoPresetChipKeyRef = useRef("");

  const LOG_TAIL_THRESHOLD = 48;

  const [status, setStatus] = useState<Status>("idle");
  const defaultPreset = PRESETS.find((item) => item.id === DEFAULT_PRESET_ID) ?? PRESETS[0];
  const [rows, setRows] = useState<FirmwareRow[]>(() => createPresetSkeleton(defaultPreset));
  const [activePresetId, setActivePresetId] = useState(DEFAULT_PRESET_ID);
  const [chip, setChip] = useState<ChipInfo | null>(null);
  const [chipProfile, setChipProfile] = useState<ChipInfo | null>(null);
  const [portInfo, setPortInfo] = useState<string | null>(null);
  const [portDeviceInfo, setPortDeviceInfo] = useState<SerialPortInfo | null>(null);
  const [portDisplayName, setPortDisplayName] = useState("");
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const [baudRate, setBaudRate] = useState<number>(460800);
  const [resetMode, setResetMode] = useState<Before>("default_reset");
  const [afterMode, setAfterMode] = useState<After>("hard_reset");
  const [flashMode, setFlashMode] = useState<FlashModeValues>("keep");
  const [flashFreq, setFlashFreq] = useState<FlashFreqValues>("keep");
  const [flashSize, setFlashSize] = useState<FlashSizeSetting>("auto");
  const [eraseAll, setEraseAll] = useState(false);
  const [verify, setVerify] = useState(true);
  const [debugLogging, setDebugLogging] = useState(false);
  const [releaseAfterFlash, setReleaseAfterFlash] = useState(true);

  const [monitorOpen, setMonitorOpen] = useState(false);
  const [monitorActive, setMonitorActive] = useState(false);
  const [monitorExpanded, setMonitorExpanded] = useState(false);
  const [monitorBaudRate, setMonitorBaudRate] = useState<number>(115200);
  const [monitorHexMode, setMonitorHexMode] = useState(false);
  const [monitorEntries, setMonitorEntries] = useState<MonitorEntry[]>([]);
  const [monitorFilter, setMonitorFilter] = useState<MonitorStreamFilter>("all");
  const [monitorInput, setMonitorInput] = useState("");
  const [restartPromptOpen, setRestartPromptOpen] = useState(false);
  const [logPanelHeight, setLogPanelHeight] = useState<number | null>(null);
  const [logColumnWidth, setLogColumnWidth] = useState(readStoredLogColumnWidth);

  const rememberSerialHintText = useCallback((text: string) => {
    if (!text.trim()) {
      return;
    }

    serialHintTextsRef.current = [...serialHintTextsRef.current.slice(-500), text];
  }, []);

  const mergeProfileWithSerialHints = useCallback((profile: ChipInfo): ChipInfo => {
    return mergeChipInfoWithTexts(profile, serialHintTextsRef.current);
  }, []);

  const applyChipHintsFromText = useCallback(
    (text: string) => {
      rememberSerialHintText(text);

      const hints = parseChipHintsFromText(text);

      if (!hints.macAddress && !hints.detectedFlashSize) {
        return;
      }

      setChipProfile((current) => (current ? enrichChipInfo(current, hints) : current));
      setChip((current) => (current ? enrichChipInfo(current, hints) : current));
    },
    [rememberSerialHintText],
  );

  const appendLog = useCallback(
    (event: LogEvent) => {
      applyChipHintsFromText(event.message);
      setLogs((current) => [
        ...current.slice(-399),
        {
          ...event,
          id: createId(),
          time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
        },
      ]);
    },
    [applyChipHintsFromText],
  );

  const appendSerialPortDiagnostics = useCallback(async () => {
    const hint = await getSystemSerialPortHint();

    if (hint) {
      appendLog({ level: "warning", message: hint });
    }
  }, [appendLog]);

  const appendMonitorEntry = useCallback(
    (direction: MonitorDirection, text: string) => {
      if (!text) {
        return;
      }

      if (direction === "rx") {
        applyChipHintsFromText(text);
      }

      const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });

      setMonitorEntries((current) => {
        const last = current[current.length - 1];

        if (direction === "rx" && last?.direction === "rx") {
          const merged = `${last.text}${text}`.slice(-120000);
          return [...current.slice(0, -1), { ...last, text: merged }];
        }

        return [
          ...current.slice(-499),
          {
            id: createId(),
            direction,
            text: text.slice(-120000),
            time,
          },
        ];
      });
    },
    [applyChipHintsFromText],
  );

  const appendMonitorData = useCallback(
    (chunk: Uint8Array) => {
      const next = monitorHexMode ? formatHexChunk(chunk) : monitorDecoderRef.current.decode(chunk, { stream: true });
      appendMonitorEntry("rx", next);
    },
    [appendMonitorEntry, monitorHexMode],
  );

  const filteredMonitorEntries = useMemo(() => {
    if (monitorFilter === "all") {
      return monitorEntries;
    }

    return monitorEntries.filter((entry) => entry.direction === monitorFilter);
  }, [monitorEntries, monitorFilter]);

  const sessionRef = useRef<EspFlasherSession | null>(null);

  const handleDeviceLost = useCallback(() => {
    setChip(null);
    setChipProfile(null);
    setPortInfo(null);
    setPortDeviceInfo(null);
    setPortDisplayName("");
    setMonitorActive(false);
    setStatus("error");
  }, []);

  const applyPort = useCallback(async (port: SerialPort) => {
    clearSerialPortLookupCache();
    const displayName = await resolvePortDisplayName(port);
    setPortDeviceInfo(port.getInfo());
    setPortDisplayName(displayName);
    setPortInfo(displayName);
  }, []);

  const connectionButtonLabel = useMemo(() => {
    if (status === "connecting") {
      return "连接中…";
    }

    if (chip) {
      return "下载模式";
    }

    if (monitorActive && portDisplayName) {
      return `已连接${portDisplayName}`;
    }

    return "连接芯片";
  }, [chip, monitorActive, portDisplayName, status]);

  if (!sessionRef.current) {
    sessionRef.current = new EspFlasherSession({
      onLog: appendLog,
      onProgress: setProgress,
      onDeviceLost: handleDeviceLost,
    });
  }

  const selectedFileCount = rows.filter((row) => row.file).length;
  const totalFileBytes = rows.reduce((sum, row) => sum + (row.file?.size ?? 0), 0);
  const isPortSessionActive = monitorActive || Boolean(chip);
  const isOperationBusy = ["connecting", "erasing", "flashing"].includes(status);
  const isMonitorConnecting = status === "monitoring" && !monitorActive;
  const isSerialBusy = isOperationBusy || isMonitorConnecting;

  const monitorCallbacks = useMemo(
    () => ({
      onData: appendMonitorData,
      onClose: () => {
        setMonitorActive(false);
        setStatus((current) => (current === "monitoring" || current === "connected" ? "idle" : current));
      },
    }),
    [appendMonitorData],
  );

  const loaderOptions = useMemo(
    () => ({
      baudRate,
      resetMode,
      debugLogging,
      enableTracing: false,
    }),
    [baudRate, resetMode, debugLogging],
  );

  const ensureLoader = async (): Promise<ChipInfo> => {
    if (!sessionRef.current) {
      throw new Error("会话未初始化。");
    }

    if (sessionRef.current.isLoaderConnected && chip) {
      return chip;
    }

    const info = mergeProfileWithSerialHints(await sessionRef.current.connectLoader(loaderOptions));
    setChip(info);
    setChipProfile(info);
    setMonitorActive(false);

    const port = sessionRef.current.getPort();

    if (port) {
      await applyPort(port);
    } else {
      setPortInfo(info.portInfo);
    }

    return info;
  };
  const progressPercent =
    progress && progress.overallTotal > 0 ? Math.min(100, Math.round((progress.overallWritten / progress.overallTotal) * 100)) : 0;

  const handleLogScroll = useCallback(() => {
    const element = logConsoleRef.current;

    if (!element) {
      return;
    }

    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    logStickToBottomRef.current = distance <= LOG_TAIL_THRESHOLD;
  }, []);

  const handleMonitorScroll = useCallback(() => {
    const element = monitorConsoleRef.current;

    if (!element) {
      return;
    }

    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    monitorStickToBottomRef.current = distance <= LOG_TAIL_THRESHOLD;
  }, []);

  const updateLogColumnWidth = useCallback((nextWidth: number) => {
    const workspaceWidth = workspaceRef.current?.offsetWidth ?? 0;
    setLogColumnWidth(clampLogColumnWidth(nextWidth, workspaceWidth));
  }, []);

  const handleSplitterPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    workspaceDragRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add("workspace-resizing");
  }, []);

  const handleSplitterPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!workspaceDragRef.current || !workspaceRef.current) {
        return;
      }

      const rect = workspaceRef.current.getBoundingClientRect();
      const nextWidth = rect.right - event.clientX;
      updateLogColumnWidth(nextWidth);
    },
    [updateLogColumnWidth],
  );

  const handleSplitterPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!workspaceDragRef.current) {
      return;
    }

    workspaceDragRef.current = false;
    document.body.classList.remove("workspace-resizing");

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    setLogColumnWidth((current) => {
      const workspaceWidth = workspaceRef.current?.offsetWidth ?? 0;
      const clamped = clampLogColumnWidth(current, workspaceWidth);
      localStorage.setItem(WORKSPACE_LOG_WIDTH_KEY, String(clamped));
      return clamped;
    });
  }, []);

  const handleSplitterKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }

      event.preventDefault();
      const delta = event.key === "ArrowLeft" ? 24 : -24;

      setLogColumnWidth((current) => {
        const workspaceWidth = workspaceRef.current?.offsetWidth ?? 0;
        const clamped = clampLogColumnWidth(current + delta, workspaceWidth);
        localStorage.setItem(WORKSPACE_LOG_WIDTH_KEY, String(clamped));
        return clamped;
      });
    },
    [],
  );

  useEffect(() => {
    const handleResize = () => {
      setLogColumnWidth((current) => clampLogColumnWidth(current, workspaceRef.current?.offsetWidth ?? 0));
    };

    window.addEventListener("resize", handleResize);
    handleResize();

    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(() => {
    const element = logConsoleRef.current;

    if (!element || !logStickToBottomRef.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
  }, [logs]);

  useEffect(() => {
    const element = primaryColumnRef.current;

    if (!element) {
      return;
    }

    const syncHeight = () => {
      setLogPanelHeight(element.offsetHeight);
    };

    syncHeight();

    const observer = new ResizeObserver(syncHeight);
    observer.observe(element);

    return () => observer.disconnect();
  }, [rows.length, chip, chipProfile, progress, validationErrors.length]);

  useEffect(() => {
    void createRowsFromPreset(defaultPreset)
      .then(setRows)
      .catch((error) => {
        appendLog({ level: "error", message: `加载内置固件失败：${normalizeError(error)}` });
      });
  }, [appendLog, defaultPreset]);

  useEffect(() => {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);

      if (key?.startsWith("esp32-flasher-port-alias:")) {
        localStorage.removeItem(key);
      }
    }
  }, []);

  useEffect(() => {
    if (!("serial" in navigator)) {
      return;
    }

    const handleSerialConnect = () => {
      appendLog({ level: "info", message: "检测到串口设备已连接，可点击「连接芯片」选择。" });
    };

    const handleSerialDisconnect = () => {
      appendLog({ level: "warning", message: "串口设备已断开，请检查 USB 连接。" });
    };

    navigator.serial.addEventListener("connect", handleSerialConnect);
    navigator.serial.addEventListener("disconnect", handleSerialDisconnect);

    return () => {
      navigator.serial.removeEventListener("connect", handleSerialConnect);
      navigator.serial.removeEventListener("disconnect", handleSerialDisconnect);
    };
  }, [appendLog]);

  useEffect(() => {
    const element = monitorConsoleRef.current;

    if (!element || !monitorStickToBottomRef.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
  }, [filteredMonitorEntries, monitorOpen, monitorFilter]);

  const updateRow = (id: string, update: Partial<FirmwareRow>) => {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...update } : row)));
  };

  const addRow = () => {
    setRows((current) => [...current, createRow()]);
  };

  const removeRow = (id: string) => {
    setRows((current) => {
      const target = current.find((row) => row.id === id);

      if (!target || target.builtinKey || current.length <= 1) {
        return current;
      }

      return current.filter((row) => row.id !== id);
    });
  };

  const applyPreset = useCallback(
    (presetId: string, options?: { auto?: boolean }) => {
      const preset = PRESETS.find((item) => item.id === presetId);

      if (!preset) {
        return Promise.resolve();
      }

      return createRowsFromPreset(preset)
        .then((nextRows) => {
          setRows(nextRows);
          setActivePresetId(presetId);
          setValidationErrors([]);
          setProgress(null);
          appendLog({
            level: "info",
            message: options?.auto ? `已根据芯片型号自动选择模板：${preset.label}` : `已套用偏移量模板：${preset.label}`,
          });
        })
        .catch((error) => {
          appendLog({ level: "error", message: `套用模板失败：${normalizeError(error)}` });
        });
    },
    [appendLog],
  );

  useEffect(() => {
    if (!chipProfile) {
      autoPresetChipKeyRef.current = "";
      return;
    }

    const chipKey = `${chipProfile.chipName}|${chipProfile.description}`;

    if (autoPresetChipKeyRef.current === chipKey) {
      return;
    }

    const presetId = resolvePresetIdForChip(chipProfile);

    if (!presetId) {
      return;
    }

    autoPresetChipKeyRef.current = chipKey;
    void applyPreset(presetId, { auto: true });
  }, [applyPreset, chipProfile]);

  const displayedChip = chip ?? chipProfile;

  const connect = async () => {
    if (monitorActive || chip) {
      return;
    }

    if (!support.isReady || !sessionRef.current) {
      appendLog({ level: "error", message: "当前环境不支持串口访问。" });
      return;
    }

    try {
      setStatus("connecting");
      setProgress(null);
      monitorDecoderRef.current = new TextDecoder();
      await sessionRef.current.selectPort();

      try {
        const profile = mergeProfileWithSerialHints(
          await sessionRef.current.probeChipInfo(loaderOptions, {
            baudRate: monitorBaudRate,
            ...monitorCallbacks,
          }),
        );
        setChipProfile(profile);
      } catch (error) {
        appendLog({
          level: "warning",
          message: `芯片识别失败：${normalizeError(error)}。已切换为串口监视，烧录时会再次尝试识别。`,
        });
        await sessionRef.current.openSerialMonitor({
          baudRate: monitorBaudRate,
          ...monitorCallbacks,
        });
      }

      const port = sessionRef.current.getPort();

      if (port) {
        await applyPort(port);
      }

      setMonitorActive(true);
      setStatus("connected");
    } catch (error) {
      setStatus("error");
      appendLog({ level: "error", message: normalizeError(error) });
      await appendSerialPortDiagnostics();
    }
  };

  const eraseFlash = async () => {
    if (!sessionRef.current) {
      return;
    }

    try {
      setStatus("erasing");
      await ensureLoader();
      await sessionRef.current.eraseFlash();
      await sessionRef.current.exitLoaderAndReconnectSerial(monitorBaudRate, true, monitorCallbacks);
      setChip(null);

      const port = sessionRef.current.getPort();

      if (port) {
        await applyPort(port);
      }

      setMonitorActive(true);
      setStatus("connected");
    } catch (error) {
      setStatus("error");
      appendLog({ level: "error", message: normalizeError(error) });
    }
  };

  const flashFirmware = async () => {
    if (!sessionRef.current) {
      return;
    }

    const prepared = validateFirmwareRows(rows);
    setValidationErrors(prepared.errors);

    if (prepared.errors.length) {
      appendLog({ level: "error", message: prepared.errors[0] });
      return;
    }

    try {
      setStatus("flashing");
      setProgress(null);
      await ensureLoader();

      const images = await readFirmwareImages(prepared.parsedRows);
      setProgress({
        fileIndex: 0,
        fileWritten: 0,
        fileTotal: images[0]?.data.length ?? 0,
        overallWritten: 0,
        overallTotal: images.reduce((sum, image) => sum + image.data.length, 0),
      });

      await sessionRef.current.flash(images, {
        flashMode,
        flashFreq,
        flashSize,
        eraseAll,
        verify,
        afterMode,
      });

      if (releaseAfterFlash) {
        await sessionRef.current.disconnect(afterMode !== "no_reset");
        setChip(null);
        setPortInfo(null);
        setMonitorActive(false);
        setStatus("idle");
      } else {
        setStatus("connected");
      }

      appendLog({ level: "success", message: "烧录完成。" });
      setStatus("finished");
      setRestartPromptOpen(true);
    } catch (error) {
      setStatus("error");
      appendLog({ level: "error", message: normalizeError(error) });
    }
  };

  const showMonitorWindow = () => {
    if (!support.isReady) {
      appendLog({ level: "error", message: "当前环境不支持串口访问。" });
      return;
    }

    setMonitorOpen(true);
  };

  const connectMonitor = async (baudRateOverride?: number) => {
    if (!support.isReady || !sessionRef.current) {
      appendLog({ level: "error", message: "当前环境不支持串口访问。" });
      return;
    }

    if (monitorActive) {
      return;
    }

    const baud = baudRateOverride ?? monitorBaudRate;

    try {
      setStatus("monitoring");
      monitorDecoderRef.current = new TextDecoder();
      await sessionRef.current.selectPort();
      await sessionRef.current.openSerialMonitor({
        baudRate: baud,
        ...monitorCallbacks,
      });

      const port = sessionRef.current.getPort();

      if (port) {
        await applyPort(port);
      }

      setMonitorActive(true);
      if (!chip) {
        setStatus("connected");
      }
    } catch (error) {
      setMonitorActive(false);
      setStatus("error");
      appendLog({ level: "error", message: normalizeError(error) });
      await appendSerialPortDiagnostics();
    }
  };

  const handleMonitorBaudChange = async (nextRate: number) => {
    if (nextRate === monitorBaudRate) {
      return;
    }

    setMonitorBaudRate(nextRate);

    if (monitorActive) {
      await closeMonitor();
      await connectMonitor(nextRate);
    }
  };

  const closeMonitor = async () => {
    if (!sessionRef.current) {
      return;
    }

    await sessionRef.current.closeSerialMonitor();
    setMonitorActive(false);
    monitorDecoderRef.current = new TextDecoder();
    setStatus("idle");
  };

  const sendMonitorInput = async () => {
    if (!sessionRef.current || !monitorInput) {
      return;
    }

    const payload = monitorInput;

    try {
      if (monitorHexMode) {
        const bytes = parseHexInput(payload);
        await sessionRef.current.writeSerialMonitorBytes(bytes);
        appendMonitorEntry("tx", formatHexChunk(bytes).trimEnd());
      } else {
        await sessionRef.current.writeSerialMonitor(`${payload}\r\n`);
        appendMonitorEntry("tx", `${payload}\r\n`);
      }
      setMonitorInput("");
    } catch (error) {
      appendLog({ level: "error", message: normalizeError(error) });
    }
  };

  const disconnect = async () => {
    if (!sessionRef.current) {
      return;
    }

    await sessionRef.current.disconnect(Boolean(chip));
    setChip(null);
    setChipProfile(null);
    setPortInfo(null);
    setPortDeviceInfo(null);
    setPortDisplayName("");
    setMonitorActive(false);
    setProgress(null);
    setStatus("idle");
  };

  const clearLogs = () => {
    logStickToBottomRef.current = true;
    setLogs([]);
  };

  const clearMonitor = () => {
    monitorStickToBottomRef.current = true;
    monitorDecoderRef.current = new TextDecoder();
    setMonitorEntries([]);
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand">
          <a className="brand-mark" href="https://code.welinklab.com" target="_blank" rel="noopener noreferrer" title="微联编程">
            <img src="/logo.png" alt="微联编程" width={52} height={52} />
          </a>
          <div>
            <h1>ESP32 在线烧录工具</h1>
          </div>
        </div>
      </header>

      {!support.isReady && (
        <section className="support-alert">
          <AlertTriangle size={18} />
          <div>
            <strong>当前环境可能无法烧录</strong>
            {support.issues.map((issue) => (
              <p key={issue}>{issue}</p>
            ))}
          </div>
        </section>
      )}

      <section
        className="workspace"
        ref={workspaceRef}
        style={{ "--log-column-width": `${logColumnWidth}px` } as React.CSSProperties}
      >
        <div className="primary-column" ref={primaryColumnRef}>
          <section className="tool-panel connection-panel">
            <div className="connection-actions">
              <button
                className={isPortSessionActive ? "primary-button connected-button" : "primary-button"}
                type="button"
                onClick={connect}
                disabled={!support.isReady || isSerialBusy || isPortSessionActive}
                title={isPortSessionActive ? (chip ? "已进入下载模式" : `已连接 ${portDisplayName}`) : "连接芯片"}
              >
                {status === "connecting" ? <Loader2 className="spin" size={17} /> : isPortSessionActive ? <CheckCircle2 size={17} /> : <Cpu size={17} />}
                {connectionButtonLabel}
              </button>
              <button className="secondary-button" type="button" onClick={showMonitorWindow} disabled={!support.isReady || isOperationBusy} title="打开串口监视器">
                {status === "monitoring" && !monitorActive ? <Loader2 className="spin" size={17} /> : <SquareTerminal size={17} />}
                {monitorActive ? "监视器已打开" : "串口监视器"}
              </button>
              <button className="icon-button" type="button" onClick={disconnect} disabled={isOperationBusy || !isPortSessionActive} title="断开串口">
                <RotateCcw size={18} />
              </button>
            </div>

            {displayedChip && (
              <dl className="chip-grid">
                <div>
                  <dt>芯片</dt>
                  <dd>{displayedChip.description}</dd>
                </div>
                <div>
                  <dt>Mac地址</dt>
                  <dd>{displayedChip.macAddress}</dd>
                </div>
                <div>
                  <dt>Flash容量</dt>
                  <dd>{displayedChip.detectedFlashSize ?? "未识别"}</dd>
                </div>
                <div>
                  <dt>晶振频率</dt>
                  <dd>{displayedChip.crystalFrequency ? `${displayedChip.crystalFrequency} MHz` : "未知"}</dd>
                </div>
              </dl>
            )}
          </section>

          <section className="tool-panel">
            <div className="panel-heading">
              <div>
                <h2>固件</h2>
                <span>
                  {selectedFileCount} 个文件，{formatBytes(totalFileBytes)}
                </span>
              </div>
              <PresetPicker value={activePresetId} presets={PRESETS} onChange={(presetId) => void applyPreset(presetId)} />
            </div>

            <div className="firmware-table">
              <div className="firmware-header">
                <span>分区</span>
                <span>偏移地址</span>
                <span>固件文件</span>
                <span>大小</span>
                <span />
              </div>
              {rows.map((row, index) => (
                <div className="firmware-row" key={row.id}>
                  <span className="firmware-partition-tag" aria-label={`第 ${index + 1} 行分区`}>
                    {row.label}
                  </span>
                  <input
                    aria-label={`第 ${index + 1} 行偏移地址`}
                    value={row.address}
                    onChange={(event) => updateRow(row.id, { address: event.target.value })}
                    spellCheck={false}
                  />
                  {row.builtinKey ? (
                    <label className="builtin-firmware" title="默认内置固件，点击可选择其他文件">
                      <FileUp size={17} />
                      <span className="builtin-firmware-name">
                        {row.file?.name ?? BUILTIN_FIRMWARE[row.builtinKey].filename}
                      </span>
                      {!row.customFile ? <span className="builtin-tag">默认内置</span> : null}
                      <input
                        type="file"
                        accept=".bin,application/octet-stream"
                        onChange={(event) => {
                          const file = event.target.files?.[0];

                          if (file) {
                            updateRow(row.id, { file, customFile: true });
                          }

                          event.target.value = "";
                        }}
                      />
                    </label>
                  ) : (
                    <label className="file-picker">
                      <FileUp size={17} />
                      <span>{row.file ? row.file.name : "选择固件文件"}</span>
                      <input
                        type="file"
                        accept=".bin,application/octet-stream"
                        onChange={(event) => updateRow(row.id, { file: event.target.files?.[0] ?? null })}
                      />
                    </label>
                  )}
                  <span className="file-size">{row.file ? formatBytes(row.file.size) : "-"}</span>
                  <button
                    className="icon-button danger"
                    type="button"
                    onClick={() => removeRow(row.id)}
                    title="删除此行"
                    disabled={rows.length === 1 || Boolean(row.builtinKey)}
                  >
                    <Trash2 size={17} />
                  </button>
                </div>
              ))}
            </div>

            <button className="ghost-button add-row" type="button" onClick={addRow}>
              <Plus size={17} />
              添加固件
            </button>

            {validationErrors.length > 0 && (
              <div className="validation-box">
                {validationErrors.map((error) => (
                  <p key={error}>{error}</p>
                ))}
              </div>
            )}
          </section>

          <section className="tool-panel">
            <div className="panel-heading">
              <div>
                <h2>烧录参数</h2>
                <span>已启用压缩写入</span>
              </div>
            </div>

            <div className="settings-grid">
              <label>
                <span>上传波特率</span>
                <select value={baudRate} onChange={(event) => setBaudRate(Number(event.target.value))}>
                  {BAUD_RATES.map((rate) => (
                    <option key={rate} value={rate}>
                      {rate}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span>连接复位</span>
                <select value={resetMode} onChange={(event) => setResetMode(event.target.value as Before)}>
                  <option value="default_reset">自动复位</option>
                  <option value="usb_reset">USB 复位</option>
                  <option value="no_reset">手动下载模式</option>
                </select>
              </label>

              <label>
                <span>烧录后</span>
                <select value={afterMode} onChange={(event) => setAfterMode(event.target.value as After)}>
                  <option value="hard_reset">硬复位运行</option>
                  <option value="no_reset">停留下载模式</option>
                  <option value="soft_reset">软复位</option>
                </select>
              </label>

              <label>
                <span>闪存模式</span>
                <select value={flashMode} onChange={(event) => setFlashMode(event.target.value as FlashModeValues)}>
                  {FLASH_MODES.map((mode) => (
                    <option key={mode.value} value={mode.value}>
                      {mode.label}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span>闪存频率</span>
                <select value={flashFreq} onChange={(event) => setFlashFreq(event.target.value as FlashFreqValues)}>
                  {FLASH_FREQUENCIES.map((frequency) => (
                    <option key={frequency.value} value={frequency.value}>
                      {frequency.label}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                <span>闪存容量</span>
                <select value={flashSize} onChange={(event) => setFlashSize(event.target.value as FlashSizeSetting)}>
                  {FLASH_SIZES.map((size) => (
                    <option key={size.value} value={size.value}>
                      {size.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="toggle-grid">
              <label>
                <input type="checkbox" checked={eraseAll} onChange={(event) => setEraseAll(event.target.checked)} />
                <span>烧录前整片擦除</span>
              </label>
              <label>
                <input type="checkbox" checked={verify} onChange={(event) => setVerify(event.target.checked)} />
                <span>写入后 MD5 校验</span>
              </label>
              <label>
                <input type="checkbox" checked={releaseAfterFlash} onChange={(event) => setReleaseAfterFlash(event.target.checked)} />
                <span>烧录后释放串口</span>
              </label>
              <label>
                <input type="checkbox" checked={debugLogging} onChange={(event) => setDebugLogging(event.target.checked)} />
                <span>详细调试日志</span>
              </label>
            </div>

            <div className="flash-actions">
              <button className="secondary-button danger" type="button" onClick={eraseFlash} disabled={isOperationBusy} title="整片擦除">
                <Eraser size={17} />
                整片擦除
              </button>
              <button
                className="primary-button wide"
                type="button"
                onClick={flashFirmware}
                disabled={!support.isReady || isOperationBusy || selectedFileCount === 0}
                title="开始烧录"
              >
                {status === "flashing" ? <Loader2 className="spin" size={18} /> : <Zap size={18} />}
                开始烧录
              </button>
            </div>

            {progress !== null && (
              <div className="flash-progress">
                <div className="flash-progress-head">
                  <div>
                    <strong>烧录进度</strong>
                    <span>{`文件 ${progress.fileIndex + 1}`}</span>
                  </div>
                  <span className="progress-number">{progressPercent}%</span>
                </div>
                <div className="progress-track" aria-label="烧录进度">
                  <div style={{ width: `${progressPercent}%` }} />
                </div>
                <div className="progress-meta">
                  <span>{formatBytes(progress.overallWritten)}</span>
                  <span>{formatBytes(progress.overallTotal)}</span>
                </div>
              </div>
            )}
          </section>
        </div>

        <div
          className="workspace-splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整日志面板宽度"
          aria-valuemin={MIN_LOG_COLUMN_WIDTH}
          aria-valuemax={960}
          aria-valuenow={logColumnWidth}
          tabIndex={0}
          onPointerDown={handleSplitterPointerDown}
          onPointerMove={handleSplitterPointerMove}
          onPointerUp={handleSplitterPointerUp}
          onPointerCancel={handleSplitterPointerUp}
          onKeyDown={handleSplitterKeyDown}
        />

        <aside className="side-column" style={logPanelHeight ? { height: logPanelHeight } : undefined}>
          <section className="tool-panel log-panel">
            <div className="panel-heading">
              <div>
                <h2>日志</h2>
                <span>{logs.length} 条</span>
              </div>
              <button className="icon-button" type="button" onClick={clearLogs} title="清空日志">
                <Trash2 size={17} />
              </button>
            </div>
            <div className="log-console" ref={logConsoleRef} onScroll={handleLogScroll} role="log">
              {logs.length === 0 ? (
                <div className="empty-log">等待串口日志</div>
              ) : (
                logs.map((entry) => (
                  <div className={`log-line ${entry.level}`} key={entry.id}>
                    <span>{entry.time}</span>
                    <p>{entry.message}</p>
                  </div>
                ))
              )}
            </div>
          </section>
        </aside>
      </section>

      <footer className="site-footer">
        <p>Copyright © 2026.微联编程 All rights reserved.</p>
        <p className="site-footer-beian">
          <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">
            滇ICP备2023004556号-1
          </a>
          <span aria-hidden="true"> | </span>
          <a
            href="http://www.beian.gov.cn/portal/registerSystemInfo?recordcode=53010202001818"
            target="_blank"
            rel="noopener noreferrer"
          >
            滇公网安备53010202001818号
          </a>
        </p>
      </footer>

      {restartPromptOpen && (
        <div className="dialog-backdrop" role="presentation" onClick={() => setRestartPromptOpen(false)}>
          <section
            className="dialog-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="flash-success-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="dialog-icon success">
              <CheckCircle2 size={28} />
            </div>
            <h2 id="flash-success-title">烧录完成</h2>
            <p>固件已成功写入，请按开发板上的 RESET 按钮或重新上电，让芯片加载新固件。</p>
            <div className="dialog-actions">
              <button className="primary-button" type="button" onClick={() => setRestartPromptOpen(false)}>
                我知道了
              </button>
            </div>
          </section>
        </div>
      )}

      {monitorOpen && (
        <div className="monitor-backdrop" role="presentation">
          <section className={`monitor-window ${monitorExpanded ? "expanded" : ""}`} role="dialog" aria-modal="true" aria-label="串口监视器">
            <div className="monitor-titlebar">
              <div>
                <h2>串口监视器</h2>
                <span>{monitorActive ? `${monitorBaudRate} 波特率 · 正在监听` : "未打开串口"}</span>
              </div>
              <div className="monitor-title-actions">
                <button className="icon-button" type="button" onClick={() => setMonitorExpanded((value) => !value)} title={monitorExpanded ? "还原窗口" : "放大窗口"}>
                  {monitorExpanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                </button>
                <button className="icon-button" type="button" onClick={() => setMonitorOpen(false)} title="隐藏监视器">
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="monitor-controls">
              <label className="monitor-baud-select">
                <span>监视器波特率</span>
                <select
                  value={monitorBaudRate}
                  onChange={(event) => void handleMonitorBaudChange(Number(event.target.value))}
                  disabled={isMonitorConnecting}
                >
                  {MONITOR_BAUD_RATES.map((rate) => (
                    <option key={rate} value={rate}>
                      {rate}
                    </option>
                  ))}
                </select>
              </label>
              <div className="monitor-stream-filter" aria-label="消息筛选">
                <button className={monitorFilter === "all" ? "active" : ""} type="button" onClick={() => setMonitorFilter("all")}>
                  全部
                </button>
                <button className={monitorFilter === "rx" ? "active" : ""} type="button" onClick={() => setMonitorFilter("rx")}>
                  输出
                </button>
                <button className={monitorFilter === "tx" ? "active" : ""} type="button" onClick={() => setMonitorFilter("tx")}>
                  发送
                </button>
              </div>
              <button className="secondary-button" type="button" onClick={() => void connectMonitor()} disabled={monitorActive || isMonitorConnecting}>
                <SquareTerminal size={17} />
                打开
              </button>
              <button className="secondary-button danger" type="button" onClick={closeMonitor} disabled={!monitorActive}>
                <X size={17} />
                关闭
              </button>
              <button className="ghost-button" type="button" onClick={clearMonitor}>
                <Trash2 size={17} />
                清空
              </button>
            </div>

            <div className="monitor-body">
              <div className="monitor-console" ref={monitorConsoleRef} onScroll={handleMonitorScroll} role="log">
                {filteredMonitorEntries.length === 0 ? (
                  <div className="empty-monitor">等待芯片串口输出</div>
                ) : (
                  filteredMonitorEntries.map((entry) => (
                    <div className={`monitor-line ${entry.direction}`} key={entry.id}>
                      <div className="monitor-line-meta">
                        <span className="monitor-line-tag">{entry.direction === "tx" ? "发送" : "输出"}</span>
                        <span className="monitor-line-time">{entry.time}</span>
                      </div>
                      <MonitorLineContent text={entry.text} hexMode={monitorHexMode} />
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="monitor-send">
              <input
                value={monitorInput}
                onChange={(event) => setMonitorInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void sendMonitorInput();
                  }
                }}
                placeholder={monitorHexMode ? "十六进制发送，例如 A5 5A 01" : "输入内容，回车发送"}
                disabled={!monitorActive}
              />
              <div className="monitor-mode-toggle" aria-label="串口监视器显示模式">
                <button className={!monitorHexMode ? "active" : ""} type="button" onClick={() => setMonitorHexMode(false)}>
                  文本
                </button>
                <button className={monitorHexMode ? "active" : ""} type="button" onClick={() => setMonitorHexMode(true)}>
                  十六进制
                </button>
              </div>
              <button className="primary-button" type="button" onClick={sendMonitorInput} disabled={!monitorActive || !monitorInput}>
                <Send size={17} />
                发送
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

export default App;
