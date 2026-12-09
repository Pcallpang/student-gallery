// 실제 서버의 잠금 규칙을 두드려 보는 시험. 환경변수 GALLERY_TEST_* 가 필요하다(값은 출력하지 않는다).
// 실행: node --test --test-concurrency=1 server-check.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';

const { GALLERY_TEST_URL: URL_, GALLERY_TEST_ANON: ANON, GALLERY_TEST_TEACHER_EMAIL: EMAIL, GALLERY_TEST_TEACHER_PASS: PASS } = process.env;
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const anon = createClient(URL_, ANON, opts);
const teacher = createClient(URL_, ANON, opts);
const klass = `9학년 ${100 + (Date.now() % 800)}반`;          // 시험마다 새 반
const klassAlt = klass.replace('학년 ', '-').replace('반', '');   // 같은 반을 "9-123"처럼 적어도 같은 반
const A = { p_klass: klass, p_no: '1', p_name: '시험가' + Date.now() };
const B = { p_klass: klass, p_no: '2', p_name: '시험나' + Date.now() };
const made = [];
const jpg = () => new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });
const submit = (who, pin = '1234', extra = {}) => anon.rpc('submit_work', { p_type: 'drawing', p_title: '시험', p_author: '시험작가', p_about: '', p_url: null, p_pin: pin, ...who, ...extra });
const mine = k => anon.rpc('my_works', { p_klass: k });
const check = (id, k, pin) => anon.rpc('check_work_pin', { p_id: id, p_klass: k, p_pin: pin });

before(async () => {
  const { error } = await teacher.auth.signInWithPassword({ email: EMAIL, password: PASS });
  assert.ifError(error);
  assert.equal((await teacher.rpc('claim_teacher')).data, true, '시험 계정이 선생님이어야 한다');
});
after(async () => {
  for (const id of made) {
    for (const b of ['inbox', 'gallery']) {
      const { data } = await teacher.storage.from(b).list(id);
      if (data?.length) await teacher.storage.from(b).remove(data.map(f => `${id}/${f.name}`));
    }
    await teacher.from('works').delete().eq('id', id);
  }
  await teacher.from('settings').update({ accepting: false }).eq('id', 1);
});

test('아무나 가입은 막혀 있다', async () => {
  const { error } = await anon.auth.signUp({ email: `x${Date.now()}@example.com`, password: 'abcdefgh12345' });
  assert.ok(error, '가입이 거절되어야 한다');
});
test('받기 꺼짐 → 올리기 거절', async () => {
  await teacher.from('settings').update({ accepting: false }).eq('id', 1);
  assert.equal((await submit(A)).data.why, 'closed');
});
test('받기 켜짐 → 올리기 · 대기함 업로드 · 전시에는 안 보임', async () => {
  await teacher.from('settings').update({ accepting: true }).eq('id', 1);
  const r = (await submit(A)).data; assert.equal(r.ok, true); made.push(r.id);
  assert.ifError((await anon.storage.from('inbox').upload(`${r.id}/r1-thumb.jpg`, jpg(), { contentType: 'image/jpeg' })).error);
  assert.ok((await anon.storage.from('inbox').upload(`${r.id}/r9-thumb.jpg`, jpg(), { contentType: 'image/jpeg' })).error, '다른 판 경로는 막힘');
  assert.ok((await anon.storage.from('gallery').upload(`${r.id}/r1-thumb.jpg`, jpg(), { contentType: 'image/jpeg' })).error, '전시실에 바로 넣기는 막힘');
  assert.equal((await anon.from('works').select('id').eq('id', r.id)).data.length, 0);
});
test('로그인 없이 학생 정보·대기함 못 읽음', async () => {
  const s = await anon.from('students').select('*');
  assert.ok(s.error || s.data.length === 0);
  assert.ok((await anon.storage.from('inbox').download(`${made[0]}/r1-thumb.jpg`)).error);
});
test('같은 반 친구가 쓰는 비밀번호는 거절, 내 비밀번호 다시 쓰기는 허용', async () => {
  assert.equal((await submit(B, '1234')).data.why, 'pintaken');
  const r = (await submit(B, '5678')).data; assert.equal(r.ok, true); made.push(r.id);
  const again = (await submit(A, '1234')).data; assert.equal(again.ok, true); made.push(again.id);
});
test('대기 4개째는 거절', async () => {
  made.push((await submit(A, '1234')).data.id);
  assert.equal((await submit(A, '1234')).data.why, 'limit');
});
test('우리 반 작품: 학년·반만으로 보인다(반 적는 모양이 달라도), 실명은 없다', async () => {
  const a = (await mine(klass)).data;
  assert.equal(a.ok, true); assert.equal(a.works.length, 4);
  assert.equal((await mine(klassAlt)).data.works.length, 4);
  assert.ok(!JSON.stringify(a).includes(A.p_name), '실명은 안 나온다');
});
test('고치기 전 비밀번호 확인: 맞으면 ok, 남의 것이면 nomatch, 8번 틀리면 잠김', async () => {
  assert.equal((await check(made[1], klass, '5678')).data.ok, true);
  assert.equal((await check(made[1], klass, '1234')).data.why, 'nomatch');
  const other = `9학년 ${900 + (Date.now() % 90)}반`;
  const c = (await submit({ p_klass: other, p_no: '3', p_name: '시험다' + Date.now() }, '1111')).data; made.push(c.id);
  for (let i = 0; i < 8; i++) assert.equal((await check(c.id, other, '0000')).data.why, 'nomatch');
  assert.equal((await check(c.id, other, '1111')).data.why, 'locked');
});
test('고치기·내리기도 학년·반 + 비밀번호로', async () => {
  const id = made[1];   // B의 작품
  assert.equal((await anon.rpc('edit_work', { p_id: id, p_klass: klass, p_pin: '1234', p_title: '남의 것', p_author: 'x', p_about: '', p_url: null, p_new_file: false })).data.why, 'nomatch');
  const e = (await anon.rpc('edit_work', { p_id: id, p_klass: klass, p_pin: '5678', p_title: '고친 제목', p_author: 'x', p_about: '', p_url: null, p_new_file: true })).data;
  assert.equal(e.ok, true); assert.equal(e.rev, 2);
  assert.equal((await anon.rpc('withdraw_work', { p_id: id, p_klass: klass, p_pin: '1234' })).data.why, 'nomatch');
});
test('6MB 파일은 보관 칸이 거절', async () => {
  const big = new Blob([new Uint8Array(6e6)], { type: 'text/plain' });
  assert.ok((await anon.storage.from('inbox').upload(`${made[2]}/r1-work.txt`, big, { contentType: 'text/plain' })).error);
});
test('선생님 승인 → 전시실로 옮겨지고 공개', async () => {
  const id = made[0];
  assert.ifError((await teacher.storage.from('inbox').move(`${id}/r1-thumb.jpg`, `${id}/r1-thumb.jpg`, { destinationBucket: 'gallery' })).error);
  assert.ifError((await teacher.from('works').update({ status: 'approved', files_in: 'gallery', reviewed_at: new Date().toISOString() }).eq('id', id)).error);
  assert.equal((await anon.from('works').select('id').eq('id', id)).data.length, 1);
  const res = await fetch(`${URL_}/storage/v1/object/public/gallery/${id}/r1-thumb.jpg`);
  assert.equal(res.status, 200);
});
test('선생님 정보 읽기 · 저장 공간', async () => {
  const s = await teacher.from('students').select('work_id,name').in('work_id', made);
  assert.ifError(s.error); assert.ok(s.data.length >= 4);
  assert.ok(Number((await teacher.rpc('storage_usage')).data) > 0);
});
test('학생은 선생님 일을 못 한다', async () => {
  assert.ok((await anon.rpc('purge_names')).error);
  assert.ok((await anon.rpc('reset_pin', { p_id: made[1], p_pin: '0000' })).error);
  assert.ok((await anon.rpc('storage_usage')).error);
  assert.ok((await anon.rpc('_pin_result', { p_key: 'x', p_ok: true })).error);
  assert.ok((await anon.rpc('claim_teacher')).error);
  const u = await anon.from('settings').update({ accepting: false }).eq('id', 1).select();
  assert.ok(u.error || u.data.length === 0);
  const w = await anon.from('works').update({ status: 'approved' }).eq('id', made[2]).select();
  assert.ok(w.error || w.data.length === 0);
});
test('선생님이 비밀번호를 다시 정할 때도 같은 반과 겹치면 거절', async () => {
  assert.ok((await teacher.rpc('reset_pin', { p_id: made[1], p_pin: '1234' })).error, 'A가 쓰는 1234는 안 됨');
  assert.ifError((await teacher.rpc('reset_pin', { p_id: made[1], p_pin: '2468' })).error);
  assert.equal((await check(made[1], klass, '2468')).data.ok, true);
});
test('두 번째 로그인 계정은 선생님이 될 수 없다(선생님 자리는 하나)', async () => {
  const { count } = await teacher.from('teachers').select('*', { count: 'exact', head: true });
  assert.equal(count, 1);
});
