// 두 값이 모두 유효할 때만 입력 폼에 전달한다.
function credentials(url, token) {
  if (typeof url !== "string" || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(url)) {
    throw new Error("HTTPS 서버 주소를 확인하세요.");
  }
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("토큰을 확인하세요.");
  }
  return { base: new URL(url).origin, token };
}

export function loginQrImage(qrcode, url, token) {
  const pair = credentials(url, token);
  const qr = qrcode(0, "M");
  qr.addData("MZOK_URL=" + pair.base + "\nMZOK_TOKEN=" + pair.token, "Byte");
  qr.make();
  return qr.createDataURL(10);
}

export function parseLoginQr(text) {
  const values = {};
  for (const line of text.trim().split(/\r?\n/)) {
    const match = /^(MZOK_URL|MZOK_TOKEN)\s*=\s*(\S+)$/.exec(line.trim());
    if (!match || Object.hasOwn(values, match[1])) return null;
    values[match[1]] = match[2];
  }
  try {
    return credentials(values.MZOK_URL, values.MZOK_TOKEN);
  } catch {
    return null;
  }
}
