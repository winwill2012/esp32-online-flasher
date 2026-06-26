import type { ChipInfo } from "./espFlasher";

export interface ChipHints {
  macAddress?: string;
  detectedFlashSize?: string;
}

const MAC_PATTERN = /\bMAC(?: address)?:\s*([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\b/;
const EMBEDDED_FLASH_PATTERN = /Embedded Flash\s+(\d+(?:\.\d+)?\s*[KMGT]B)/i;
const DETECTED_FLASH_PATTERN = /Detected flash size:\s*(\d+(?:\.\d+)?\s*[KMGT]B)/i;
const FLASH_SIZE_PATTERN = /Flash size:\s*(\d+(?:\.\d+)?\s*[KMGT]B)/i;
const EXTERNAL_FLASH_PATTERN = /(\d+(?:\.\d+)?\s*[KMGT]B)\s+external flash/i;

function normalizeMac(mac: string): string {
  return mac.toLowerCase();
}

function normalizeFlashSize(raw: string): string {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([KMGT]B)$/i);

  if (!match) {
    return raw.trim().toUpperCase().replace(/\s+/g, "");
  }

  return `${match[1]}${match[2].toUpperCase()}`;
}

function isMissingMac(value: string | undefined): boolean {
  if (!value) {
    return true;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "未知" || normalized === "unknown" || normalized === "n/a";
}

function isMissingFlash(value: string | undefined): boolean {
  return !value || value.trim() === "";
}

export function parseChipHintsFromText(text: string): ChipHints {
  const hints: ChipHints = {};
  const macMatch = text.match(MAC_PATTERN);

  if (macMatch) {
    hints.macAddress = normalizeMac(macMatch[1]);
  }

  const flashMatch =
    text.match(EMBEDDED_FLASH_PATTERN) ??
    text.match(DETECTED_FLASH_PATTERN) ??
    text.match(FLASH_SIZE_PATTERN) ??
    text.match(EXTERNAL_FLASH_PATTERN);

  if (flashMatch) {
    hints.detectedFlashSize = normalizeFlashSize(flashMatch[1]);
  }

  return hints;
}

export function enrichChipInfo(profile: ChipInfo, hints: ChipHints): ChipInfo {
  const macAddress = hints.macAddress && isMissingMac(profile.macAddress) ? hints.macAddress : profile.macAddress;
  const detectedFlashSize =
    hints.detectedFlashSize && isMissingFlash(profile.detectedFlashSize)
      ? hints.detectedFlashSize
      : profile.detectedFlashSize;

  if (macAddress === profile.macAddress && detectedFlashSize === profile.detectedFlashSize) {
    return profile;
  }

  return {
    ...profile,
    macAddress,
    detectedFlashSize,
  };
}

export function enrichChipInfoFromText(profile: ChipInfo, text: string): ChipInfo {
  return enrichChipInfo(profile, parseChipHintsFromText(text));
}

export function mergeChipInfoWithTexts(profile: ChipInfo, texts: string[]): ChipInfo {
  return texts.reduce((current, text) => enrichChipInfoFromText(current, text), profile);
}
