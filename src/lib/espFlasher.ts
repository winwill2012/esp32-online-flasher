import SparkMD5 from "spark-md5";
import { ESPLoader, Transport } from "esptool-js/bundle.js";
import type {
  After,
  Before,
  FlashFreqValues,
  FlashModeValues,
  FlashOptions,
  FlashSizeValues,
  IEspLoaderTerminal,
} from "esptool-js";
import { formatPortLabel, isFlashSizeValue, normalizeError } from "./format";

export type LogLevel = "info" | "success" | "warning" | "error" | "debug";

export interface LogEvent {
  level: LogLevel;
  message: string;
}

export interface ProgressEvent {
  fileIndex: number;
  fileWritten: number;
  fileTotal: number;
  overallWritten: number;
  overallTotal: number;
}

export interface FirmwareImage {
  name: string;
  data: Uint8Array;
  address: number;
}

export interface ConnectOptions {
  baudRate: number;
  resetMode: Before;
  debugLogging: boolean;
  enableTracing: boolean;
}

export type FlashSizeSetting = "auto" | FlashSizeValues;

export interface FlashSettings {
  flashMode: FlashModeValues;
  flashFreq: FlashFreqValues;
  flashSize: FlashSizeSetting;
  eraseAll: boolean;
  verify: boolean;
  afterMode: After;
}

export interface ChipInfo {
  chipName: string;
  description: string;
  features: string[];
  macAddress: string;
  crystalFrequency?: number;
  detectedFlashSize?: string;
  portInfo: string;
}

export interface EspFlasherCallbacks {
  onLog: (event: LogEvent) => void;
  onProgress: (event: ProgressEvent) => void;
  onDeviceLost?: () => void;
}

export interface SerialMonitorOptions {
  baudRate: number;
  onData: (chunk: Uint8Array) => void;
  onClose?: () => void;
}

function getSerialApi(): Serial {
  if (!("serial" in navigator)) {
    throw new Error("当前浏览器不支持串口访问，请使用桌面版 Chrome 或 Edge。");
  }

  return navigator.serial;
}

const PORT_PREFERENCE_KEY = "esp32-flasher-last-port";

function storePortPreference(info: SerialPortInfo): void {
  if (!info.usbVendorId || !info.usbProductId) {
    return;
  }

  localStorage.setItem(
    PORT_PREFERENCE_KEY,
    JSON.stringify({
      usbVendorId: info.usbVendorId,
      usbProductId: info.usbProductId,
    }),
  );
}

function pickPreferredPort(ports: SerialPort[]): SerialPort | null {
  if (ports.length === 0) {
    return null;
  }

  if (ports.length === 1) {
    return ports[0];
  }

  try {
    const raw = localStorage.getItem(PORT_PREFERENCE_KEY);

    if (!raw) {
      return null;
    }

    const preference = JSON.parse(raw) as { usbVendorId?: number; usbProductId?: number };

    return (
      ports.find((port) => {
        const info = port.getInfo();
        return info.usbVendorId === preference.usbVendorId && info.usbProductId === preference.usbProductId;
      }) ?? null
    );
  } catch {
    return null;
  }
}

function isPortSelectionCancelled(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

function createPortNotFoundMessage(authorizedCount: number, pickerShown = false): string {
  const reuseHint =
    authorizedCount > 0
      ? `浏览器仍记住 ${authorizedCount} 个已授权串口，但当前无法打开，可能被其他程序占用。`
      : pickerShown
        ? "浏览器串口选择窗口中没有列出任何设备。"
        : "浏览器没有检测到任何可用串口。";

  return [
    reuseHint,
    "请依次检查：",
    "1. 使用桌面版 Chrome 或 Edge 直接打开本页面（不要用 IDE 内置浏览器预览）",
    "2. 关闭 Arduino IDE、串口助手等占用 COM 口的程序",
    "3. 重新插拔 USB，等待设备管理器出现 COM 口后再点「连接芯片」",
    "4. 在 chrome://settings/content/serialPorts 中清除本站权限后重试",
    "5. 确认 CH340 / CP210x / FTDI 驱动安装正常",
  ].join("\n");
}

async function forgetUnavailablePorts(ports: SerialPort[]): Promise<number> {
  let forgotten = 0;

  for (const port of ports) {
    if (await tryOpenPort(port)) {
      continue;
    }

    try {
      await port.forget();
      forgotten += 1;
    } catch {
      // Best effort cleanup for stale authorizations.
    }
  }

  return forgotten;
}

async function tryOpenPort(port: SerialPort, baudRate = 115200): Promise<boolean> {
  try {
    await port.open({ baudRate, bufferSize: 65536 });
    await port.close();
    return true;
  } catch {
    return false;
  }
}

async function pickAvailableAuthorizedPort(ports: SerialPort[]): Promise<SerialPort | null> {
  const preferred = pickPreferredPort(ports);
  const ordered = preferred ? [preferred, ...ports.filter((port) => port !== preferred)] : ports;

  for (const port of ordered) {
    if (await tryOpenPort(port)) {
      return port;
    }
  }

  return null;
}

function createMd5(image: Uint8Array): string {
  const exactBuffer = (image.buffer as ArrayBuffer).slice(
    image.byteOffset,
    image.byteOffset + image.byteLength,
  );

  return SparkMD5.ArrayBuffer.hash(exactBuffer);
}

function createBufferedTerminal(onLog: (event: LogEvent) => void): IEspLoaderTerminal {
  let pending = "";

  const emit = (message: string) => {
    const text = message.trim();

    if (!text) {
      return;
    }

    const level: LogLevel = text.startsWith("Error:")
      ? "error"
      : text.startsWith("Warning:") || text.startsWith("WARNING:")
        ? "warning"
        : text.startsWith("Debug:")
          ? "debug"
          : "info";

    onLog({ level, message: text });
  };

  const flushPending = () => {
    if (pending.trim()) {
      emit(pending);
    }

    pending = "";
  };

  return {
    clean: () => {
      pending = "";
    },
    writeLine: (data: string) => {
      flushPending();
      data.split(/\r?\n/).forEach(emit);
    },
    write: (data: string) => {
      pending += data;

      if (pending.includes("\n")) {
        const parts = pending.split(/\r?\n/);
        pending = parts.pop() ?? "";
        parts.forEach(emit);
      }

      if (pending.length > 80) {
        flushPending();
      }
    },
  };
}

async function safeCall<T>(fallback: T, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    return fallback;
  }
}

export class EspFlasherSession {
  private port: SerialPort | null = null;
  private transport: Transport | null = null;
  private loader: ESPLoader | null = null;
  private detectedFlashSize: string | undefined;
  private monitorReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private monitorWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private monitorReadTask: Promise<void> | null = null;
  private monitorStopRequested = false;

  constructor(private readonly callbacks: EspFlasherCallbacks) {}

  async getAuthorizedPorts(): Promise<SerialPortInfo[]> {
    const serial = getSerialApi();
    const ports = await serial.getPorts();

    return ports.map((port) => port.getInfo());
  }

  async selectPort(forceRequest = false): Promise<SerialPortInfo> {
    const serial = getSerialApi();

    if (!forceRequest && this.port) {
      const info = this.port.getInfo();
      this.emit("info", `复用当前串口：${formatPortLabel(this.port)}`);
      return info;
    }

    let selectedPort: SerialPort | null = null;
    let authorizedPorts: SerialPort[] = [];
    let pickerShown = false;

    if (!forceRequest) {
      authorizedPorts = await serial.getPorts();

      if (authorizedPorts.length > 0) {
        this.emit("info", `发现 ${authorizedPorts.length} 个已授权串口，正在尝试连接…`);
        selectedPort = await pickAvailableAuthorizedPort(authorizedPorts);

        if (!selectedPort) {
          const forgotten = await forgetUnavailablePorts(authorizedPorts);
          this.emit(
            "warning",
            forgotten > 0
              ? `已授权串口均无法打开，已清除 ${forgotten} 个失效授权，请在弹窗中重新选择设备。`
              : "已授权串口均无法打开，请在弹窗中重新选择设备。",
          );
        }
      }
    } else {
      this.port = null;
    }

    if (!selectedPort) {
      pickerShown = true;

      try {
        selectedPort = await serial.requestPort();
      } catch (error) {
        if (isPortSelectionCancelled(error)) {
          const fallbackPorts = await serial.getPorts();
          const fallbackPort = fallbackPorts.length ? await pickAvailableAuthorizedPort(fallbackPorts) : null;

          if (fallbackPort) {
            selectedPort = fallbackPort;
            this.emit("info", `未从列表选择新串口，改用已授权串口：${formatPortLabel(fallbackPort)}`);
          } else {
            throw new Error(createPortNotFoundMessage(fallbackPorts.length, pickerShown));
          }
        } else {
          throw error;
        }
      }
    }

    if (!selectedPort) {
      throw new Error(createPortNotFoundMessage(authorizedPorts.length, pickerShown));
    }

    await this.ensurePortClosed();
    this.port = selectedPort;

    const info = this.port.getInfo();
    storePortPreference(info);
    this.emit("success", `已选择串口：${formatPortLabel(this.port)}`);
    return info;
  }

  async probeChipInfo(options: ConnectOptions, monitorOptions: SerialMonitorOptions): Promise<ChipInfo> {
    if (!this.port) {
      throw new Error("没有可用串口。");
    }

    this.emit("info", "正在识别芯片信息…");
    await this.closeSerialMonitor(true);

    const info = await this.connectLoader(options);

    await this.exitLoaderAndReconnectSerial(monitorOptions.baudRate, true, monitorOptions);
    this.emit("success", `芯片识别完成：${info.description}`);

    return info;
  }

  async connectLoader(options: ConnectOptions): Promise<ChipInfo> {
    if (!this.port) {
      await this.selectPort();
    }

    if (!this.port) {
      throw new Error("没有可用串口。");
    }

    await this.closeSerialMonitor(true);
    await this.disconnectTransportOnly();

    this.transport = new Transport(this.port, false);
    this.transport.setDeviceLostCallback(() => {
      this.emit("error", "串口设备已断开。");
      this.callbacks.onDeviceLost?.();
    });

    const terminal = createBufferedTerminal(this.callbacks.onLog);
    this.loader = new ESPLoader({
      transport: this.transport,
      baudrate: options.baudRate,
      terminal,
      debugLogging: options.debugLogging,
      enableTracing: options.enableTracing,
      serialOptions: {
        bufferSize: 65536,
      },
    });

    this.emit("info", `正在进入下载模式，ROM 阶段使用 115200，烧录阶段目标波特率 ${options.baudRate}。`);
    const chipName = await this.loader.main(options.resetMode);
    const chip = this.loader.chip;

    const [description, features, macAddress, crystalFrequency, detectedFlashSize] = await Promise.all([
      safeCall(chipName, () => chip.getChipDescription(this.loader!)),
      safeCall<string[]>([], () => chip.getChipFeatures(this.loader!)),
      safeCall("未知", () => chip.readMac(this.loader!)),
      safeCall<number | undefined>(undefined, () => chip.getCrystalFreq(this.loader!)),
      safeCall<string | undefined>(undefined, () => this.loader!.detectFlashSize()),
    ]);

    this.detectedFlashSize = detectedFlashSize;
    const portInfo = formatPortLabel(this.port);

    this.emit("success", `下载模式已就绪：${description}`);

    return {
      chipName,
      description,
      features,
      macAddress,
      crystalFrequency,
      detectedFlashSize,
      portInfo,
    };
  }

  async eraseFlash(): Promise<void> {
    const loader = this.requireLoader();
    this.emit("warning", "开始整片擦除 Flash，这可能需要几十秒。");
    await loader.eraseFlash();
    this.emit("success", "整片擦除完成。");
  }

  async flash(images: FirmwareImage[], settings: FlashSettings): Promise<void> {
    const loader = this.requireLoader();
    const fileTotals = images.map((image) => image.data.length);
    const fileWritten = images.map(() => 0);
    const flashSize = await this.resolveFlashSize(settings.flashSize);

    const options: FlashOptions = {
      fileArray: images.map((image) => ({
        data: image.data,
        address: image.address,
      })),
      flashMode: settings.flashMode,
      flashFreq: settings.flashFreq,
      flashSize,
      eraseAll: settings.eraseAll,
      compress: true,
      calculateMD5Hash: settings.verify ? createMd5 : undefined,
      reportProgress: (fileIndex, written, total) => {
        fileWritten[fileIndex] = written;
        fileTotals[fileIndex] = total;

        this.callbacks.onProgress({
          fileIndex,
          fileWritten: written,
          fileTotal: total,
          overallWritten: fileWritten.reduce((sum, value) => sum + value, 0),
          overallTotal: fileTotals.reduce((sum, value) => sum + value, 0),
        });
      },
    };

    this.emit("info", `准备写入 ${images.length} 个固件分区，压缩写入已启用。`);
    await loader.writeFlash(options);

    if (settings.afterMode !== "no_reset") {
      await loader.after(settings.afterMode);
    }

    this.emit("success", "烧录流程完成。");
  }

  async disconnect(resetApplication = true): Promise<void> {
    if (resetApplication && this.loader) {
      await this.resetToApplication();
    }

    await this.ensurePortClosed();
    this.emit("info", "串口已断开。");
  }

  async exitLoaderAndReconnectSerial(
    baudRate: number,
    resetApplication: boolean,
    monitorOptions: Omit<SerialMonitorOptions, "baudRate">,
  ): Promise<SerialPortInfo> {
    if (resetApplication) {
      await this.resetToApplication();
    }

    await this.disconnectTransportOnly();

    if (!this.port) {
      throw new Error("没有可用串口。");
    }

    return this.openSerialMonitor({
      baudRate,
      ...monitorOptions,
    });
  }

  async releasePort(): Promise<void> {
    if (this.loader) {
      await this.resetToApplication();
    }

    await this.ensurePortClosed();
    this.port = null;
    this.emit("info", "已清除串口选择，下次连接需重新选择。");
  }

  get isLoaderConnected(): boolean {
    return Boolean(this.loader && this.transport);
  }

  get hasPort(): boolean {
    return Boolean(this.port);
  }

  getPort(): SerialPort | null {
    return this.port;
  }

  get isMonitorOpen(): boolean {
    return Boolean(this.monitorReader || this.monitorWriter);
  }

  async openSerialMonitor(options: SerialMonitorOptions): Promise<SerialPortInfo> {
    if (!this.port) {
      await this.selectPort();
    }

    if (!this.port) {
      throw new Error("没有可用串口。");
    }

    if (this.isMonitorOpen) {
      return this.port.getInfo();
    }

    await this.disconnectTransportOnly();
    await this.closeSerialMonitor(true);

    await this.port.open({
      baudRate: options.baudRate,
      bufferSize: 65536,
    });

    if (!this.port.readable || !this.port.writable) {
      await this.port.close();
      throw new Error("当前串口不支持读写流。");
    }

    const reader = this.port.readable.getReader();
    const writer = this.port.writable.getWriter();
    const info = this.port.getInfo();

    this.monitorReader = reader;
    this.monitorWriter = writer;
    this.monitorStopRequested = false;
    this.emit("success", `串口监视器已打开：${options.baudRate} 波特率`);

    this.monitorReadTask = (async () => {
      try {
        while (!this.monitorStopRequested) {
          const { value, done } = await reader.read();

          if (done) {
            break;
          }

          if (value?.length) {
            options.onData(value);
          }
        }
      } catch (error) {
        if (!this.monitorStopRequested) {
          this.emit("error", `串口监视器已停止：${normalizeError(error)}`);
        }
      } finally {
        if (this.monitorReader === reader) {
          try {
            reader.releaseLock();
          } catch {
            // The stream may already be released after a device disconnect.
          }
          this.monitorReader = null;
        }

        if (!this.monitorStopRequested && this.monitorWriter === writer) {
          try {
            writer.releaseLock();
          } catch {
            // The stream may already be released after a device disconnect.
          }
          this.monitorWriter = null;
        }

        options.onClose?.();
      }
    })();

    return info;
  }

  async writeSerialMonitor(text: string): Promise<void> {
    if (!this.monitorWriter) {
      throw new Error("串口监视器尚未打开。");
    }

    await this.monitorWriter.write(new TextEncoder().encode(text));
  }

  async writeSerialMonitorBytes(data: Uint8Array): Promise<void> {
    if (!this.monitorWriter) {
      throw new Error("串口监视器尚未打开。");
    }

    await this.monitorWriter.write(data);
  }

  async closeSerialMonitor(silent = false): Promise<void> {
    if (!this.monitorReader && !this.monitorWriter) {
      return;
    }

    this.monitorStopRequested = true;

    if (this.monitorReader) {
      try {
        await this.monitorReader.cancel();
      } catch {
        // Closing should be best-effort because USB disconnects can race here.
      }
    }

    if (this.monitorReadTask) {
      try {
        await this.monitorReadTask;
      } catch {
        // The read task reports non-user-facing details through the log callback.
      }
    }

    if (this.monitorWriter) {
      try {
        this.monitorWriter.releaseLock();
      } catch {
        // The stream may already be gone.
      }
      this.monitorWriter = null;
    }

    if (this.port) {
      try {
        await this.port.close();
      } catch (error) {
        if (!silent) {
          this.emit("warning", `关闭串口监视器时遇到问题：${normalizeError(error)}`);
        }
      }
    }

    this.monitorReadTask = null;

    if (!silent) {
      this.emit("info", "串口监视器已关闭。");
    }
  }

  private async resolveFlashSize(setting: FlashSizeSetting): Promise<FlashSizeValues> {
    if (setting !== "auto") {
      return setting;
    }

    const loader = this.requireLoader();
    const detected = this.detectedFlashSize ?? (await safeCall<string | undefined>(undefined, () => loader.detectFlashSize()));

    if (detected && isFlashSizeValue(detected)) {
      this.detectedFlashSize = detected;
      this.emit("info", `使用自动检测到的闪存容量：${detected}`);
      return detected;
    }

    this.emit("warning", "无法确认闪存容量，本次保持固件头部原设置。");
    return "keep";
  }

  private async resetToApplication(mode: After = "hard_reset"): Promise<void> {
    if (!this.loader) {
      return;
    }

    try {
      await this.loader.after(mode);
      this.emit("info", "芯片已复位，固件将继续运行。");
    } catch (error) {
      this.emit("warning", `复位芯片时遇到问题：${normalizeError(error)}`);
    }
  }

  private async ensurePortClosed(): Promise<void> {
    await this.closeSerialMonitor(true);
    await this.disconnectTransportOnly();

    if (!this.port) {
      return;
    }

    try {
      await this.port.close();
    } catch (error) {
      const message = normalizeError(error);

      if (!/InvalidState|already|closed|lost/i.test(message)) {
        this.emit("debug", `关闭串口时：${message}`);
      }
    }
  }

  private requireLoader(): ESPLoader {
    if (!this.loader) {
      throw new Error("请先开始烧录或整片擦除以进入下载模式。");
    }

    return this.loader;
  }

  private async disconnectTransportOnly(): Promise<void> {
    if (!this.transport) {
      this.loader = null;
      return;
    }

    try {
      await this.transport.disconnect();
    } catch (error) {
      this.emit("warning", `断开串口时遇到问题：${normalizeError(error)}`);
    } finally {
      this.transport = null;
      this.loader = null;
    }
  }

  private emit(level: LogLevel, message: string): void {
    this.callbacks.onLog({ level, message });
  }
}
