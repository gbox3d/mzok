import assert from "node:assert/strict";
import test from "node:test";
import { parseLoginQr } from "../webui/login-qr.js";

const url = "MZOK_URL=https://example.test/";
const token = "MZOK_TOKEN=dummy_token-123=";

test("로그인 QR 하나에서 두 값을 함께 읽고 토큰의 끝 문자도 보존한다", () => {
  for (const text of [url + "\n" + token, token + "\r\n" + url + "\r\n"]) {
    assert.deepEqual(parseLoginQr(text), { base: "https://example.test", token: "dummy_token-123=" });
  }
});

test("누락되거나 중복된 값으로 이전 로그인 정보 일부를 덮어쓸 수 없다", () => {
  for (const text of [url, token, url + "\nMZOK_TOKEN=", [url, token, token].join("\n"), [url, url, token].join("\n")]) {
    assert.equal(parseLoginQr(text), null);
  }
});

test("로그인 QR의 서버 주소는 HTTPS 출처만 허용한다", () => {
  for (const base of ["http://example.test", "https://a@b.test", "https://example.test/path",
    "https://example.test?query", "https://example.test#fragment"]) {
    assert.equal(parseLoginQr("MZOK_URL=" + base + "\n" + token), null);
  }
});
