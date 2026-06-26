export interface OsSerialPort {
  name: string;
  pnpId: string;
  com: string;
}

let cachedPorts: OsSerialPort[] | null = null;
let cacheTime = 0;

const CACHE_MS = 2000;

async function fetchOsSerialPorts(): Promise<OsSerialPort[]> {
  const now = Date.now();

  if (cachedPorts && now - cacheTime < CACHE_MS) {
    return cachedPorts;
  }

  try {
    const response = await fetch("/api/serial-ports", { cache: "no-store" });

    if (!response.ok) {
      return [];
    }

    const data = (await response.json()) as { ports?: OsSerialPort[] };
    cachedPorts = data.ports ?? [];
    cacheTime = now;
    return cachedPorts;
  } catch {
    return [];
  }
}

export function clearSerialPortLookupCache(): void {
  cachedPorts = null;
  cacheTime = 0;
}

export async function getSystemSerialPortHint(): Promise<string | null> {
  const ports = await fetchOsSerialPorts();

  if (ports.length === 0) {
    return null;
  }

  const summary = ports.map((port) => `${port.com}`).join("、");

  return `系统设备管理器可见 ${summary}，但浏览器未列出该串口。请关闭占用 COM 口的程序，并使用桌面版 Chrome / Edge 打开本页面后重试。`;
}

export async function lookupComPortByUsbId(vendorId: number, productId: number): Promise<string | null> {
  const ports = await fetchOsSerialPorts();
  const vid = vendorId.toString(16).padStart(4, "0");
  const pid = productId.toString(16).padStart(4, "0");
  const pattern = new RegExp(`VID_${vid}&PID_${pid}`, "i");
  const matches = ports.filter((port) => pattern.test(port.pnpId));

  if (matches.length === 1) {
    return matches[0].com;
  }

  return null;
}
