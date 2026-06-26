# ESP32 在线烧录工具

一个基于浏览器 Web Serial API 和 esptool-js 的 ESP32 在线烧录工作台。

## 在线访问

https://flasher.welinklab.com/

推荐使用桌面版 Chrome 或 Edge 打开。

## 功能

- 在线选择 USB 串口并识别 ESP 芯片
- 支持多固件文件和自定义 Flash 偏移量
- 支持上传波特率设置：115200 到 2000000
- 支持 Flash mode、frequency、size 设置
- 支持烧录前整片擦除
- 支持写入后 MD5 校验
- 支持自动复位、USB 复位、手动下载模式
- 支持打开芯片串口监视器、文本/HEX 模式、发送串口命令和放大监视器窗口
- 提供烧录进度、烧录日志和浏览器环境提示

## 兼容性

推荐使用桌面版 Chrome 或 Edge。Web Serial API 需要 HTTPS 或 localhost 环境。

常见 USB 串口芯片如 CH340、CP210x、FTDI，以及 ESP32-S2/S3/C3 等原生 USB CDC/JTAG 设备，通常都可以通过系统驱动暴露给浏览器。

## 开发

```bash
npm install
npm run dev
```

默认开发地址：

```text
http://127.0.0.1:5173/
```

## 构建

```bash
npm run build
```

构建产物在 `dist/` 目录。正式部署时请使用 HTTPS，否则浏览器会禁用串口访问。

## 使用建议

- 合并固件通常写入 `0x0`
- ESP32 常见 ESP-IDF 四文件偏移量：`0x1000`、`0x8000`、`0xE000`、`0x10000`
- ESP32-C3/S3/C6 常见三文件偏移量：`0x0`、`0x8000`、`0x10000`
- 如果 921600 或更高波特率不稳定，改用 460800 或 115200
- 如果自动复位失败，按住 BOOT 后选择“手动下载模式”再连接
