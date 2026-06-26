import type { ChipInfo } from "./espFlasher";

export type AutoPresetId = "esp32-idf" | "usb-idf";

const USB_IDF_CHIP_PATTERN =
  /ESP32-(?:C3|S3|C6|S2|H2|C5|C61|H21|P4)(?:$|[^A-Z0-9])|ESP32-C3|ESP32-S3|ESP32-C6/i;

const CLASSIC_ESP32_PATTERN =
  /(?:^|\b)ESP32(?:$|[^A-Z0-9-])|ESP32-D0WD|ESP32-D0WQ|ESP32-PICO|ESP32-SOLO|ESP32-WROVER|ESP32-WROOM/i;

export function resolvePresetIdForChip(info: ChipInfo): AutoPresetId | null {
  const combined = `${info.chipName} ${info.description}`;

  if (USB_IDF_CHIP_PATTERN.test(combined)) {
    return "usb-idf";
  }

  if (CLASSIC_ESP32_PATTERN.test(combined)) {
    return "esp32-idf";
  }

  return null;
}
