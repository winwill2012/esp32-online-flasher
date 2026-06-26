/// <reference types="vite/client" />

declare module "esptool-js/bundle.js" {
  export {
    ESPLoader,
    Transport,
    ClassicReset,
    CustomReset,
    HardReset,
    UsbJtagSerialReset,
    ROM,
    decodeBase64Data,
    getStubJsonByChipName,
  } from "esptool-js";
}
