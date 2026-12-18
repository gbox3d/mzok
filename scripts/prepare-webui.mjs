import { copyFile, mkdir } from "node:fs/promises";

// Serve both libraries from Pages. Only the two browser assets and the license are public.
await mkdir("webui/vendor", { recursive: true });
await copyFile("node_modules/jsqr/dist/jsQR.js", "webui/vendor/jsQR.js");
await copyFile("node_modules/jsqr/LICENSE", "webui/vendor/jsQR-LICENSE.txt");
await copyFile("node_modules/qrcode-generator/dist/qrcode.mjs", "webui/vendor/qrcode.js");
