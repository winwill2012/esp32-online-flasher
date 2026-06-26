import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Connect } from "vite";
import type { Plugin } from "vite";

const execFileAsync = promisify(execFile);

interface WindowsSerialPort {
  name: string;
  pnpId: string;
  com: string;
}

async function listWindowsSerialPorts(): Promise<WindowsSerialPort[]> {
  const script = [
    "Get-CimInstance Win32_PnPEntity",
    "| Where-Object { $_.PNPDeviceID -match 'VID_' -and $_.Name -match '\\(COM\\d+\\)' }",
    "| ForEach-Object {",
    "  [PSCustomObject]@{",
    "    name = $_.Name;",
    "    pnpId = $_.PNPDeviceID;",
    "    com = ([regex]::Match($_.Name, 'COM\\d+', 'IgnoreCase')).Value.ToUpper()",
    "  }",
    "}",
    "| ConvertTo-Json -Compress",
  ].join(" ");

  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], {
    timeout: 8000,
  });

  const trimmed = stdout.trim();

  if (!trimmed) {
    return [];
  }

  const parsed = JSON.parse(trimmed) as WindowsSerialPort | WindowsSerialPort[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function createSerialPortsHandler(): Connect.NextHandleFunction {
  return async (_request, response) => {
    try {
      if (process.platform !== "win32") {
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/json");
        response.setHeader("Cache-Control", "no-store");
        response.end(JSON.stringify({ ports: [] }));
        return;
      }

      const ports = await listWindowsSerialPorts();

      response.statusCode = 200;
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      response.end(JSON.stringify({ ports }));
    } catch (error) {
      response.statusCode = 500;
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ports: [], error: String(error) }));
    }
  };
}

export function viteSerialPortsPlugin(): Plugin {
  const handler = createSerialPortsHandler();

  return {
    name: "vite-serial-ports",
    configureServer(server) {
      server.middlewares.use("/api/serial-ports", handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/api/serial-ports", handler);
    },
  };
}
