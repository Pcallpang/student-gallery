import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const m = html.match(/\/\* 순수 도구 시작[^*]*\*\/([\s\S]*?)\/\* 순수 도구 끝 \*\//);
assert.ok(m, '순수 도구 블록이 있어야 한다');
const T = vm.createContext({ Blob, atob, TextEncoder });
vm.runInContext(m[1] + '\n;globalThis.LIMITS = typeof LIMITS === "undefined" ? undefined : LIMITS;', T);

test('readConfig: 빈 설정이면 null(연습 모드)', () => {
  assert.equal(T.readConfig('{"url":"","anonKey":"","name":"전시관"}'), null);
});
test('readConfig: 주소·열쇠가 있으면 객체', () => {
  const c = T.readConfig('{"url":"https://abc.supabase.co/","anonKey":"k","name":"우리 전시관"}');
  assert.deepEqual({ ...c }, { url: 'https://abc.supabase.co', anonKey: 'k', name: '우리 전시관', teacherEmail: '' });
});
test('readConfig: 선생님 이메일이 있으면 담는다(비밀번호만으로 로그인)', () => {
  const c = T.readConfig('{"url":"https://abc.supabase.co","anonKey":"k","name":"x","teacherEmail":" T@School.kr "}');
  assert.equal(c.teacherEmail, 't@school.kr');
});
test('readConfig: 깨진 글은 null', () => { assert.equal(T.readConfig('{oops'), null); });

test('hasBannedWord: 띄어쓰기·기호로 숨겨도 잡는다', () => {
  assert.equal(T.hasBannedWord('씨 발'), true);
  assert.equal(T.hasBannedWord('ㅅ.ㅂ'), true);
  assert.equal(T.hasBannedWord('FUCK'), true);
  assert.equal(T.hasBannedWord('별빛 고양이'), false);
  assert.equal(T.hasBannedWord('시발점 탐구'), false);
});
test('withCsp: 바깥 전송 차단 meta가 맨 앞에', () => {
  const out = T.withCsp('<html><body>hi</body></html>');
  assert.match(out, /^<meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'">/);
  assert.ok(out.endsWith('<html><body>hi</body></html>'));
});
test('withCsp: doctype 뒤에 넣어 표준 모드를 지킨다', () => {
  const out = T.withCsp('  <!DOCTYPE html><p>x</p>');
  assert.match(out, /^\s*<!DOCTYPE html><meta http-equiv="Content-Security-Policy"/);
  assert.ok(out.endsWith('<p>x</p>'));
});
test('filePaths: 판 번호가 들어간 경로', () => {
  assert.deepEqual({ ...T.filePaths('ab', 2, 'drawing') }, { thumb: 'ab/r2-thumb.jpg', full: 'ab/r2-full.jpg' });
  assert.equal(T.filePaths('ab', 1, 'code').html, 'ab/r1-work.txt');
});
test('dataUrlToBlob: jpeg 형식과 크기', () => {
  const b = T.dataUrlToBlob('data:image/jpeg;base64,' + Buffer.from('abc').toString('base64'));
  assert.equal(b.type, 'image/jpeg'); assert.equal(b.size, 3);
});
test('klassKey: 학년·반을 적는 모양이 달라도 같은 반', () => {
  assert.equal(T.klassKey('2학년 3반'), '2-3');
  assert.equal(T.klassKey('2-03'), '2-3');
  assert.equal(T.klassKey(' 2 학년 3 반 '), '2-3');
  assert.notEqual(T.klassKey('2학년 3반'), T.klassKey('2학년 13반'));
  assert.equal(T.klassKey('미술 A반'), '미술a반');
});
test('LIMITS', () => { assert.equal(T.LIMITS.code, 5e6); assert.equal(T.LIMITS.image, 10e6); assert.equal(T.LIMITS.pending, 3); });
