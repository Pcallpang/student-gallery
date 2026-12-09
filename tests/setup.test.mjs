import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../setup.html', import.meta.url), 'utf8');
const m = src.match(/\/\* 순수 도구 시작[^*]*\*\/([\s\S]*?)\/\* 순수 도구 끝 \*\//);
assert.ok(m, '순수 도구 블록이 있어야 한다');
const T = vm.createContext({ atob, Buffer });
vm.runInContext(m[1], T);
const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const block = s => s.match(/id="gallery-config">(.*?)<\/script>/)[1];
const jwt = role => 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ role, ref: 'abc' })).toString('base64url') + '.sig';

test('setup.html 스크립트 안에 </script> 글자가 없다(있으면 브라우저가 스크립트를 끊는다)', () => {
  assert.equal(src.split('</script>').length - 1, 1);
});
test('injectConfig: 선생님 이메일 모양 검사', () => {
  assert.throws(() => T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: jwt('anon'), name: 'x', teacherEmail: 'abc' }), /이메일/);
});
test('injectConfig: 설정 블록과 제목만 바뀐다', () => {
  const out = T.injectConfig(page, { url: 'https://abc.supabase.co/', anonKey: jwt('anon'), name: '청북고 전시관', teacherEmail: 'Teacher@School.kr' });
  const cfg = JSON.parse(block(out));
  assert.deepEqual(cfg, { url: 'https://abc.supabase.co', anonKey: jwt('anon'), name: '청북고 전시관', teacherEmail: 'teacher@school.kr' });
  const rest = s => s.replace(/id="gallery-config">.*?<\/script>/, '').replace(/<title>[^<]*<\/title>/, '');
  assert.equal(rest(out), rest(page));
});
test('injectConfig: 이름에 </script>를 넣어도 블록을 못 깬다', () => {
  const out = T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: jwt('anon'), name: '</script><script>alert(1)</script>' });
  assert.equal(out.split('<script>alert(1)').length, 1);
  assert.equal(JSON.parse(block(out)).name, '</script><script>alert(1)</script>');
});
test('injectConfig: 주소 모양 검사', () => {
  assert.throws(() => T.injectConfig(page, { url: 'http://evil.com', anonKey: jwt('anon'), name: 'x' }), /supabase\.co/);
});
test('injectConfig: 비밀 열쇠는 거절', () => {
  assert.throws(() => T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: jwt('service_role'), name: 'x' }), /비밀 열쇠/);
  assert.throws(() => T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: 'sb_secret_abc', name: 'x' }), /비밀 열쇠/);
});
test('injectConfig: 빈 열쇠 거절, 새 공개 열쇠 허용', () => {
  assert.throws(() => T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: ' ', name: 'x' }), /공개 열쇠/);
  assert.doesNotThrow(() => T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: 'sb_publishable_abc', name: 'x' }));
});
test('injectConfig: 설정 자리가 없는 파일은 거절', () => {
  assert.throws(() => T.injectConfig('<html></html>', { url: 'https://abc.supabase.co', anonKey: jwt('anon'), name: 'x' }), /설정 자리/);
});
test('injectConfig: 이름이 비면 기본 이름, 페이지 제목도 바뀐다', () => {
  const out = T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: jwt('anon'), name: '' });
  assert.equal(JSON.parse(block(out)).name, '학생 작품 전시관');
  const out2 = T.injectConfig(page, { url: 'https://abc.supabase.co', anonKey: jwt('anon'), name: '청북고 <전시관>' });
  assert.match(out2, /<title>청북고 &lt;전시관&gt;<\/title>/);
});
