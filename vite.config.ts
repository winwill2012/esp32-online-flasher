import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSerialPortsPlugin } from "./viteSerialPortsPlugin";

export default defineConfig({
  plugins: [react(), viteSerialPortsPlugin()],
  optimizeDeps: {
    include: ["esptool-js/bundle.js"],
  },
  server: {
    port: 5173,
  },
});
