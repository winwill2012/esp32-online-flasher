export type BuiltinFirmwareKey = "esp32-bootloader" | "boot-app0";

export interface BuiltinFirmwareSpec {
  url: string;
  filename: string;
}

export const BUILTIN_FIRMWARE: Record<BuiltinFirmwareKey, BuiltinFirmwareSpec> = {
  "esp32-bootloader": {
    url: "/firmware/esp32-bootloader.bin",
    filename: "bootloader.bin",
  },
  "boot-app0": {
    url: "/firmware/boot_app0.bin",
    filename: "boot_app0.bin",
  },
};

const cache = new Map<BuiltinFirmwareKey, File>();

export async function loadBuiltinFirmware(key: BuiltinFirmwareKey): Promise<File> {
  const cached = cache.get(key);

  if (cached) {
    return cached;
  }

  const spec = BUILTIN_FIRMWARE[key];
  const response = await fetch(spec.url, { cache: "no-store" });

  if (!response.ok) {
    throw new Error(`无法加载内置固件 ${spec.filename}`);
  }

  const file = new File([await response.arrayBuffer()], spec.filename, {
    type: "application/octet-stream",
  });

  cache.set(key, file);
  return file;
}

export async function preloadBuiltinFirmware(keys: BuiltinFirmwareKey[]): Promise<void> {
  await Promise.all(keys.map((key) => loadBuiltinFirmware(key)));
}
