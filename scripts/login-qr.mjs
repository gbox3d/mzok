import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import qrcode from "qrcode-generator";
import { loginQrImage } from "../webui/login-qr.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDir = join(root, "__localfiles");
const filename = "mzok-login.gif";

async function generate(envFile) {
  const { MZOK_URL, MZOK_TOKEN } = parseEnv(await readFile(envFile, "utf8"));
  const image = loginQrImage(qrcode, MZOK_URL, MZOK_TOKEN);
  const gif = Buffer.from(image.split(",")[1], "base64");

  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const tmpDir = await mkdtemp(join(outputDir, ".qr-"));
  try {
    const tmpFile = join(tmpDir, filename);
    await writeFile(tmpFile, gif, { mode: 0o600 });
    await rename(tmpFile, join(outputDir, filename));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv.length > 3) {
  console.error("사용법: node scripts/login-qr.mjs [환경 파일]");
  process.exitCode = 1;
} else {
  try {
    await generate(process.argv[2] ?? join(root, "deploy", "mzok.env"));
    console.log(`로그인 QR을 __localfiles/${filename}에 저장했습니다.`);
  } catch {
    console.error("로그인 QR 생성에 실패했습니다. 환경 파일의 MZOK_URL과 MZOK_TOKEN, 출력 폴더 쓰기 권한을 확인하세요.");
    process.exitCode = 1;
  }
}
