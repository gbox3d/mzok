import { loginQrImage, parseLoginQr } from "./login-qr.js";

const scanner = document.getElementById("scanner");
const preview = document.getElementById("preview");
const status = document.getElementById("scan-status");
const camera = document.getElementById("camera");
const file = document.getElementById("qr-file");
const sharing = document.getElementById("sharing");
const code = document.getElementById("login-code");
const canvas = document.createElement("canvas");

for (const dialog of [scanner, sharing]) {
  dialog.querySelector(".close").onclick = () => dialog.close();
}

export async function showLoginQr(getSession) {
  const { default: qrcode } = await import("./vendor/qrcode.js");
  const session = getSession();
  if (!session || document.hidden) return;
  code.src = loginQrImage(qrcode, session.base, session.token);
  sharing.showModal();
}

sharing.onclose = () => code.removeAttribute("src");

// 닫기나 입력 방식 변경 뒤에 도착한 권한 승인과 사진 판독 결과는 무시한다.
let attempt = 0;
let timer;
function stopScan() {
  attempt++;
  clearTimeout(timer);
  preview.srcObject?.getTracks().forEach(track => track.stop());
  preview.srcObject = null;
  preview.hidden = true;
  canvas.width = 0;
  camera.hidden = !navigator.mediaDevices?.getUserMedia;
}

scanner.onclose = stopScan;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  sharing.close();
  if (scanner.open && camera.hidden && navigator.mediaDevices?.getUserMedia) {
    stopScan();
    status.textContent = "카메라를 다시 열거나 QR 이미지를 선택하세요.";
  }
});
window.addEventListener("pagehide", () => {
  sharing.close();
  scanner.close();
  stopScan();
});

function decode(source, maxSide) {
  const width = source.videoWidth || source.naturalWidth;
  const height = source.videoHeight || source.naturalHeight;
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(source, 0, 0, w, h);
  return window.jsQR(context.getImageData(0, 0, w, h).data, w, h);
}

export function scanLogin(apply) {
  if (scanner.open) return;
  const active = id => scanner.open && id === attempt;
  function finish(result) {
    stopScan();
    const pair = parseLoginQr(result.data);
    if (!pair) {
      status.textContent = "MZOK 로그인 QR을 사용하세요. 서버 주소와 토큰이 모두 필요합니다.";
      return;
    }
    scanner.close();
    apply(pair);
  }

  async function openCamera() {
    stopScan();
    if (!navigator.mediaDevices?.getUserMedia) {
      status.textContent = "이 브라우저에서는 QR 이미지를 선택해 주세요.";
      return;
    }
    camera.hidden = true;
    status.textContent = "카메라를 여는 중입니다…";
    const id = attempt;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } }, audio: false,
      });
      if (!active(id)) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      preview.srcObject = stream;
      stream.getVideoTracks()[0].onended = () => {
        if (!active(id)) return;
        stopScan();
        status.textContent = "카메라가 중지됐습니다. 다시 열거나 QR 이미지를 선택하세요.";
      };
      preview.hidden = false;
      await preview.play();
      await import("./vendor/jsQR.js");
      if (!active(id)) return;
      status.textContent = "QR 전체가 카메라에 보이도록 맞춰 주세요.";
      function nextFrame() {
        if (!active(id)) return;
        try {
          const result = decode(preview, 900);
          if (result) return finish(result);
          timer = setTimeout(nextFrame, 150);
        } catch {
          stopScan();
          status.textContent = "카메라 영상을 읽지 못했습니다. QR 이미지를 선택해 주세요.";
        }
      }
      nextFrame();
    } catch {
      if (!active(id)) return;
      stopScan();
      status.textContent = "카메라 권한을 확인하거나 QR 이미지를 선택해 주세요.";
    }
  }

  camera.onclick = openCamera;
  document.getElementById("choose-image").onclick = () => {
    stopScan();
    status.textContent = "로그인 QR이 담긴 이미지를 선택하세요.";
    file.click();
  };
  file.onchange = async () => {
    const imageFile = file.files[0];
    file.value = "";
    if (!imageFile || !scanner.open) return;
    stopScan();
    const id = attempt;
    status.textContent = "이미지에서 QR을 읽는 중입니다…";
    const image = new Image();
    image.src = URL.createObjectURL(imageFile);
    try {
      await Promise.all([image.decode(), import("./vendor/jsQR.js")]);
      if (!active(id)) return;
      const result = decode(image, 1800);
      if (result) finish(result);
      else status.textContent = "QR을 찾지 못했습니다. QR 전체가 선명하게 나온 이미지를 선택하세요.";
    } catch {
      if (active(id)) status.textContent = "이미지를 읽지 못했습니다. 다른 사진을 선택하세요.";
    } finally {
      URL.revokeObjectURL(image.src);
    }
  };

  scanner.showModal();
  openCamera();
}
