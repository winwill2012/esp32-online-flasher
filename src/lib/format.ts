import type { FlashSizeValues } from "esptool-js";
import { lookupComPortByUsbId } from "./serialPortLookup";

export const BAUD_RATES = [115200, 230400, 460800, 921600, 1500000, 2000000] as const;

export const FLASH_MODES = [
  { value: "keep", label: "保持固件设置" },
  { value: "dio", label: "双线输出" },
  { value: "qio", label: "四线输出" },
  { value: "dout", label: "双线输出（向下）" },
  { value: "qout", label: "四线输出（向下）" },
] as const;

export const FLASH_FREQUENCIES = [
  { value: "keep", label: "保持固件设置" },
  { value: "40m", label: "40 MHz" },
  { value: "80m", label: "80 MHz" },
  { value: "26m", label: "26 MHz" },
  { value: "20m", label: "20 MHz" },
] as const;

export const FLASH_SIZES = [
  { value: "auto", label: "自动检测" },
  { value: "keep", label: "保持固件设置" },
  { value: "2MB", label: "2MB" },
  { value: "4MB", label: "4MB" },
  { value: "8MB", label: "8MB" },
  { value: "16MB", label: "16MB" },
  { value: "32MB", label: "32MB" },
  { value: "64MB", label: "64MB" },
  { value: "128MB", label: "128MB" },
  { value: "1MB", label: "1MB" },
  { value: "512KB", label: "512KB" },
  { value: "256KB", label: "256KB" },
] as const;

const FLASH_SIZE_VALUES = new Set<string>([
  "keep",
  "256KB",
  "512KB",
  "1MB",
  "2MB",
  "2MB-c1",
  "4MB",
  "4MB-c1",
  "8MB",
  "16MB",
  "32MB",
  "64MB",
  "128MB",
]);

export function isFlashSizeValue(value: string): value is FlashSizeValues {
  return FLASH_SIZE_VALUES.has(value);
}

export function parseFlashAddress(value: string): number {
  const raw = value.trim().toLowerCase().replace(/_/g, "");

  if (!raw) {
    throw new Error("偏移量不能为空");
  }

  if (/^0x[0-9a-f]+$/.test(raw)) {
    return Number.parseInt(raw.slice(2), 16);
  }

  if (/^[0-9a-f]+$/.test(raw)) {
    return Number.parseInt(raw, 16);
  }

  throw new Error("偏移量需要是十六进制，例如 0x10000");
}

export function formatHexAddress(address: number): string {
  return `0x${address.toString(16).toUpperCase()}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) {
    return "-";
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unitIndex]}`;
}

const USB_SERIAL_DEVICES: Record<string, string> = {
  "1a86:7523": "CH340",
  "1a86:7522": "CH340",
  "1a86:55d4": "CH9102",
  "10c4:ea60": "CP2102",
  "10c4:ea70": "CP2105",
  "0403:6001": "FT232",
  "0403:6010": "FT2232",
  "303a:1001": "ESP32-S2",
  "303a:0002": "ESP32-S3",
  "303a:1002": "ESP32-C3",
  "303a:4001": "ESP32-JTAG",
  "2341:0043": "Arduino",
};

function extractComNumber(text: string): string | null {
  const match = text.match(/\b(COM\d+)\b/i);
  return match ? match[1].toUpperCase() : null;
}

function extractComFromExtendedInfo(info: SerialPortInfo): string | null {
  const extended = info as SerialPortInfo & Record<string, unknown>;

  for (const key of ["path", "portName", "name", "label"]) {
    const value = extended[key];

    if (typeof value === "string") {
      const com = extractComNumber(value);

      if (com) {
        return com;
      }
    }
  }

  return null;
}

export function getPortDeviceName(info?: SerialPortInfo): string {
  if (!info) {
    return "串口设备";
  }

  if (info.usbVendorId !== undefined && info.usbProductId !== undefined) {
    const key = `${info.usbVendorId.toString(16)}:${info.usbProductId.toString(16)}`.toLowerCase();
    return USB_SERIAL_DEVICES[key] ?? "USB 串口";
  }

  return "系统串口";
}

export async function resolvePortDisplayName(port: SerialPort): Promise<string> {
  const info = port.getInfo();
  const comFromInfo = extractComFromExtendedInfo(info);

  if (comFromInfo) {
    return comFromInfo;
  }

  if (info.usbVendorId !== undefined && info.usbProductId !== undefined) {
    const com = await lookupComPortByUsbId(info.usbVendorId, info.usbProductId);

    if (com) {
      return com;
    }
  }

  return getPortDeviceName(info);
}

export function formatPortLabel(port: SerialPort): string {
  const info = port.getInfo();
  const comFromInfo = extractComFromExtendedInfo(info);

  if (comFromInfo) {
    return comFromInfo;
  }

  return getPortDeviceName(info);
}

export function getBrowserSupport() {
  const hasSerial = typeof navigator !== "undefined" && "serial" in navigator;
  const isSecure = typeof window !== "undefined" && window.isSecureContext;
  const isLocalhost =
    typeof window !== "undefined" &&
    ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);

  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isMobile = /Android|iPhone|iPad|iPod/i.test(userAgent);
  const isChromium = /Chrome|Chromium|Edg/i.test(userAgent);

  const issues: string[] = [];

  if (!hasSerial) {
    issues.push("当前浏览器不支持串口访问，请使用桌面版 Chrome 或 Edge。");
  }

  if (!isSecure && !isLocalhost) {
    issues.push("串口访问需要在 HTTPS 或本地环境下使用。");
  }

  if (isMobile) {
    issues.push("移动端浏览器通常无法稳定访问 USB 串口，建议使用桌面系统。");
  }

  if (!isChromium) {
    issues.push("建议使用桌面版 Chrome 或 Edge 以获得最佳兼容性。");
  }

  const isEmbeddedPreview =
    typeof window !== "undefined" &&
    (window.location.protocol === "http:" || window.location.protocol === "https:") &&
    /Cursor|VSCode|Electron/i.test(userAgent) &&
    !/Edg\/|Chrome\/\d/i.test(userAgent);

  if (isEmbeddedPreview) {
    issues.push("检测到 IDE 内置预览浏览器，通常无法访问 USB 串口。请复制地址到 Chrome 或 Edge 打开。");
  }

  return {
    hasSerial,
    isSecure,
    isLocalhost,
    isMobile,
    isChromium,
    isReady: hasSerial && (isSecure || isLocalhost) && !isMobile,
    issues,
  };
}

export function normalizeError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotFoundError") {
      return "未选择串口，或浏览器未列出任何可用设备。请关闭占用 COM 口的程序后重试。";
    }

    if (error.name === "InvalidStateError") {
      return "串口正被占用或状态异常，请断开其他程序后重试。";
    }

    if (error.name === "NetworkError") {
      return "串口连接中断，请检查数据线、驱动和开发板供电。";
    }

    return `${error.name}: ${error.message}`;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
