'use strict';

// Отбор фото, вторая версия: код ученика, места в альбоме, доп. ретушь, пожелание,
// ссылка на оригиналы и «Освободить место»

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JPEG_WIDE, start, client, adminLogin, createClass } = require('./helpers');

async function setup(t) {
  const s = await start();
  t.after(() => s.stop());
  const admin = await adminLogin(s.base);
  const id = await createClass(admin, 'Лицей', '11 «А»');
  let r = await admin.req('GET', '/admin/c/' + id + '/photos');
  const slug = /\/f\/([a-z0-9-]+)/.exec(r.text)[1];
  const up = async p => {
    const a = await admin.upload('/admin/api/media/pk/' + id + '?path=' + encodeURIComponent(p), JPEG_WIDE);
    assert.strictEqual(a.status, 200, a.text);
    const b = await admin.upload('/admin/api/media/pk/' + id + '/' + a.data.id + '/sm', JPEG_WIDE);
    assert.strictEqual(b.status, 200, b.text);
    return a.data.id;
  };
  await admin.post('/admin/c/' + id + '/photos/students', { names: 'Анна\nТимур\nЗарина' });
  const st = s.app.store.db.prepare('SELECT id, name FROM pk_students ORDER BY sort').all();
  return { s, admin, id, slug, up, st };
}

test('код ученика: придумать, войти снова, неверный код, подделка cookie, сброс', async t => {
  const { s, admin, id, slug, st } = await setup(t);
  const anna = st[0].id;

  // Первый вход — без кода нельзя, код только из 4 цифр
  const kid = client(s.base);
  let r = await kid.req('POST', '/f/' + slug + '/me', { json: { student: anna } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.data.pin, 'new');
  r = await kid.req('POST', '/f/' + slug + '/me', { json: { student: anna, newPin: '12a4' } });
  assert.strictEqual(r.status, 400);
  r = await kid.req('POST', '/f/' + slug + '/me', { json: { student: anna, newPin: '4821' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.me.name, 'Анна');

  // На странице у имени замок, сам код никому не отдаётся
  r = await client(s.base).req('GET', '/f/' + slug);
  assert.ok(r.text.indexOf('4821') === -1);
  const data = JSON.parse(/id="pk-data">([\s\S]*?)<\/script>/.exec(r.text)[1]);
  assert.deepStrictEqual(data.students.map(x => x.locked), [true, false, false]);

  // Другой человек выбирает то же имя: придумать новый код уже нельзя, нужен тот самый
  const other = client(s.base);
  r = await other.req('POST', '/f/' + slug + '/me', { json: { student: anna, newPin: '0000' } });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.data.pin, 'ask');
  r = await other.req('POST', '/f/' + slug + '/me', { json: { student: anna, pin: '1111' } });
  assert.strictEqual(r.status, 403);
  assert.match(r.data.error, /Неверный код/);
  r = await other.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.me, null);

  // Подделать cookie нельзя: ни голым номером, как раньше, ни с чужой подписью
  const forged = client(s.base);
  forged.jar['rp' + id] = String(anna);
  r = await forged.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.me, null);
  forged.jar['rp' + id] = anna + '.' + 'A'.repeat(24);
  r = await forged.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.me, null);
  r = await forged.req('POST', '/f/' + slug + '/quote', { json: { text: 'взлом' } });
  assert.strictEqual(r.status, 403);

  // С правильным кодом — входит с другого телефона
  const phone2 = client(s.base);
  r = await phone2.req('POST', '/f/' + slug + '/me', { json: { student: anna, pin: '4821' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.me.name, 'Анна');

  // Подбор: после 10 неверных попыток имя блокируется, даже верный код не пускает
  const bad = client(s.base);
  for (let i = 0; i < 10; i++) {
    r = await bad.req('POST', '/f/' + slug + '/me', { json: { student: anna, pin: String(1000 + i) } });
    assert.strictEqual(r.status, 403);
  }
  r = await bad.req('POST', '/f/' + slug + '/me', { json: { student: anna, pin: '4821' } });
  assert.strictEqual(r.status, 429);
  // а у тех, кто уже вошёл, всё работает
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.me.name, 'Анна');

  // Артур видит коды в админке
  r = await admin.req('GET', '/admin/c/' + id + '/photos');
  assert.match(r.text, /<span class="pk-pin">4821<\/span>/);

  // Сброс кода: старые входы больше не действуют, выбор сохраняется, ученик придумывает новый
  await kid.req('POST', '/f/' + slug + '/quote', { json: { text: 'Моя цитата' } });
  r = await admin.post('/admin/c/' + id + '/photos/resetpin', { student: String(anna) });
  assert.strictEqual(r.status, 303);
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.me, null);
  const fresh = client(s.base);
  r = await fresh.req('POST', '/f/' + slug + '/me', { json: { student: anna, newPin: '7777' } });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.data.quote, 'Моя цитата');

  // Артур из админки входит за ученика без кода
  r = await admin.req('POST', '/f/' + slug + '/me', { json: { student: anna } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.me.name, 'Анна');
  // Без входа в админку сбросить код нельзя
  r = await client(s.base).req('POST', '/admin/c/' + id + '/photos/resetpin', { form: { student: String(anna) } });
  assert.notStrictEqual(r.status, 303);
});

test('два человека одновременно придумывают код для одного имени — код у одного', async t => {
  const { s, id, slug, st } = await setup(t);
  const a = client(s.base), b = client(s.base);
  const [ra, rb] = await Promise.all([
    a.req('POST', '/f/' + slug + '/me', { json: { student: st[1].id, newPin: '1111', telegram: '@first_test' } }),
    b.req('POST', '/f/' + slug + '/me', { json: { student: st[1].id, newPin: '2222', telegram: '@second_test' } })
  ]);
  // второй получает отказ с просьбой ввести код (403, а если запросы совпали совсем впритык — 409)
  const lose = ra.status === 200 ? rb : ra;
  assert.ok([ra.status, rb.status].includes(200));
  assert.ok([403, 409].includes(lose.status));
  assert.strictEqual(lose.data.pin, 'ask');
  const pin = s.app.store.db.prepare('SELECT pin FROM pk_students WHERE id = ?').get(st[1].id).pin;
  const winner = ra.status === 200 ? '1111' : '2222';
  assert.strictEqual(pin, winner);
  assert.strictEqual(s.app.photos.student(id, st[1].id).telegram, ra.status === 200 ? 'first_test' : 'second_test');
});

test('контакты ученика сохраняются при первом входе и доступны только ему и Артуру', async t => {
  const { s, admin, id, slug, st } = await setup(t);
  const base = '/f/' + slug;
  const adminUrl = '/admin/api/c/' + id + '/photos/contacts';
  const kid = client(s.base), other = client(s.base), guest = client(s.base);
  const anna = st[0].id, timur = st[1].id;
  const first = { student: anna, newPin: '4817', phone: '8 (900) 000-00-01', telegram: '@anna_test' };
  let r = await kid.req('POST', base + '/me', { json: { ...first, phone: '+7 bad' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.data.field, 'phone');
  r = await kid.req('POST', base + '/me', { json: { ...first, telegram: 'https://example.org' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.data.field, 'telegram');
  assert.strictEqual(s.app.photos.student(id, anna).pin, '');
  r = await kid.req('POST', base + '/me', { json: first });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.canEditContact, true);
  assert.doesNotMatch(r.text, /anna_test|9000000001/);

  const initial = { student: anna, phone: '+79000000001', telegram: 'anna_test' };
  r = await kid.req('GET', base + '/contact');
  assert.deepStrictEqual(r.data, initial);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  r = await admin.req('GET', adminUrl);
  assert.deepStrictEqual(r.data[anna], { phone: initial.phone, telegram: initial.telegram });
  assert.strictEqual((await guest.req('GET', base + '/contact')).status, 403);
  assert.strictEqual((await guest.req('POST', base + '/contact', { json: { student: anna, phone: '' } })).status, 403);
  assert.strictEqual((await guest.req('GET', adminUrl)).status, 302);
  r = await guest.req('GET', base);
  assert.doesNotMatch(r.text, /anna_test|9000000001/);
  r = await other.req('POST', base + '/me', { json: { student: timur, newPin: '3071' } });
  assert.strictEqual(r.status, 200);
  r = await other.req('POST', base + '/contact', { json: { student: anna, telegram: '@wrong' } });
  assert.strictEqual(r.status, 409);
  r = await other.req('GET', base + '/contact');
  assert.deepStrictEqual(r.data, { student: timur, phone: '', telegram: '' });

  await admin.post('/admin/c/' + id + '/photos/close', {});
  r = await kid.req('POST', base + '/contact', { json: { student: anna, phone: '', telegram: 'new_test' } });
  assert.strictEqual(r.status, 200, r.text);
  const moved = client(s.base);
  r = await moved.req('POST', base + '/me', { json: { student: anna, pin: '4817', telegram: '@ignored' } });
  assert.strictEqual(r.status, 200);
  r = await moved.req('GET', base + '/contact');
  assert.deepStrictEqual(r.data, { student: anna, phone: '', telegram: 'new_test' });
  r = await admin.req('GET', adminUrl);
  assert.deepStrictEqual(r.data[anna], { phone: '', telegram: 'new_test' });
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  r = await admin.req('GET', '/admin/c/' + id + '/photos');
  assert.match(r.text, /Номер \/ Telegram для связи/);
  assert.doesNotMatch(r.text, /new_test/);
  r = await admin.req('GET', '/admin/api/c/' + id + '/photos/export');
  assert.doesNotMatch(r.text, /new_test|"phone"|"telegram"/);
  await admin.post('/admin/c/' + id + '/photos/resetpin', { student: String(anna) });
  assert.strictEqual((await kid.req('GET', base + '/contact')).status, 403);
  r = await kid.req('POST', base + '/me', { json: { student: anna, newPin: '2181' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await kid.req('GET', base + '/contact')).data.telegram, 'new_test');
});

test('админ удаляет ученика с контактами, сохраняя фотографии и общий выбор', async t => {
  const { s, admin, id, slug, up, st } = await setup(t);
  const photos = s.app.photos;
  const anna = st[0], target = st[2];
  const other = await createClass(admin, 'Школа', '11Б');
  const url = '/admin/c/' + id + '/photos';
  const del = url + '/delstudent';
  const kid = client(s.base);
  const base = '/f/' + slug;
  assert.strictEqual((await kid.req('POST', base + '/me', { json: {
    student: target.id, newPin: '4567', phone: '+79000000002', telegram: '@removed_test'
  } })).status, 200);
  const personal = await up('Личные/IMG_1.jpg');
  const group = await up('Групповые/IMG_2.jpg');
  photos.setPersonal(photos.album(id), anna.id, personal, true);
  await kid.req('POST', base + '/pick', { json: { photo: personal, on: true } });
  await kid.req('POST', base + '/group', { json: { photo: group, on: true } });
  await kid.req('POST', base + '/quote', { json: { text: 'Тестовая цитата' } });
  assert.strictEqual((await admin.post(url + '/students', { names: 'Анна\nТимур' })).status, 400);
  const page = await admin.req('GET', url);
  assert.match(page.text, /data-confirm="Удалить ученика «Зарина» из класса/);

  const form = { student: String(target.id), name: target.name };
  assert.strictEqual((await kid.req('POST', del, { form })).status, 403);
  assert.strictEqual((await admin.req('POST', del, { form })).status, 403);
  assert.strictEqual((await admin.post('/admin/c/' + other + '/photos/delstudent', form)).status, 404);
  assert.strictEqual((await admin.post(del, { ...form, name: 'Старое имя' })).status, 409);

  const removed = await admin.post(del, form);
  assert.strictEqual(removed.status, 303);
  assert.match(removed.headers.get('location'), /m=studentremoved#students$/);
  assert.strictEqual(photos.student(id, target.id), null);
  assert.deepStrictEqual(photos.personal(target.id), []);
  assert.deepStrictEqual(photos.personal(anna.id), [personal]);
  assert.deepStrictEqual(photos.group(id).map(r => r.photo_id), [group]);
  assert.strictEqual(photos.log(id)[0].who, 'Удалённый ученик');
  assert.ok(fs.existsSync(photos.file(id, personal + '.jpg')));
  assert.strictEqual((await kid.req('GET', base + '/contact')).status, 403);

  await admin.post(url + '/students', { names: 'Анна\nТимур\nЗарина' });
  const newStudent = photos.students(id).find(row => row.name === target.name);
  assert.notStrictEqual(newStudent.id, target.id);
  photos.setPin(id, newStudent.id, '4567');
  assert.strictEqual((await kid.req('GET', base + '/state')).data.me, null);
  assert.strictEqual((await admin.post(del, form)).status, 404);
  s.app.layout.start(id, { spreads: 1, covers: [] });
  assert.strictEqual((await admin.post(del, { student: String(newStudent.id), name: target.name })).status, 409);
  assert.ok(photos.student(id, newStudent.id));
});

test('ретушь одним действием только для текущих личных выборов класса', async t => {
  const { s, admin, id, up, st } = await setup(t);
  const photos = s.app.photos;
  const url = '/admin/c/' + id + '/photos';
  const read = async () => (await admin.req('GET', url)).text;
  const save = form => admin.req('POST', url + '/retouched', {
    form: { _csrf: admin.csrf, ...form }, headers: { accept: 'application/json' }
  });
  const check = html => /name="check" value="([a-f0-9]+)"/.exec(html)[1];
  assert.doesNotMatch(await read(), /data-retouch-all/);
  const album = photos.album(id);
  const a = await up('Девочки/1.jpg');
  const b = await up('Парни/2.jpg');
  const c = await up('Общие/3.jpg');
  photos.setPersonal(album, st[0].id, a, true);
  photos.setPersonal(album, st[1].id, b, true);
  photos.setPersonal(album, st[2].id, c, true);
  photos.updateAlbum(id, { group_sections: ['Общие'] });
  photos.setRetouch(album, st[0].id, a, 'Поправить волосы');
  const other = await createClass(admin, 'Другая школа', '11 «Б»');
  await admin.req('GET', '/admin/c/' + other + '/photos');
  photos.setStudents(+other, 'Анна');
  const otherStudent = photos.students(+other)[0];
  const page = await read();
  assert.match(page, /Обработано 0 из 2/);
  assert.match(page, /Ждут доп\. ретуши: 1/);
  const work = await admin.req('GET', '/admin/c/' + id + '/work');
  assert.match(work.text, /photos#retouch">отметить в отборе/);
  const all = { student: 'all', on: '1', check: check(page) };
  assert.equal((await admin.post('/admin/c/' + other + '/photos/retouched', all)).status, 409);
  assert.equal((await save({ ...all, check: '' })).status, 409);
  assert.equal((await save({ ...all, on: '0' })).status, 409);
  assert.equal((await save({ ...all, student: otherStudent.id })).status, 409);
  assert.equal((await client(s.base).req('POST', url + '/retouched', { form: all })).status, 403);
  assert.equal((await save({ ...all, _csrf: '' })).status, 403);
  const result = await save(all);
  assert.equal(result.status, 200);
  assert.deepStrictEqual(result.data.done.sort(), [st[0].id, st[1].id].sort());
  assert.equal(photos.student(+other, otherStudent.id).retouch_done_at, null);
  const markedAt = photos.student(id, st[0].id).retouch_done_at;
  assert.ok(markedAt);
  assert.equal((await save(all)).status, 200);
  assert.equal(photos.student(id, st[0].id).retouch_done_at, markedAt);
  assert.match(await read(), /✓ Все обработаны/);
  assert.deepStrictEqual((await save({ ...all, student: st[1].id, on: '0' })).data.done, [st[0].id]);
  photos.setRetouch(album, st[0].id, a, 'Новая просьба');
  assert.equal((await save(all)).status, 409);
  assert.deepStrictEqual(photos.retouchedIds(id), []);
  const updated = await read();
  assert.match(updated, /Ждут доп\. ретуши: 1/);
  const fallback = await admin.post(url + '/retouched', { ...all, check: check(updated) });
  assert.equal(fallback.status, 303);
  assert.match(fallback.headers.get('location'), /#retouch$/);
  assert.doesNotMatch(await read(), /Ждут доп\. ретуши/);
});

test('места в альбоме, доп. ретушь, пожелание и раскладка с именами по местам', async t => {
  const { s, admin, id, slug, up, st } = await setup(t);
  const p = [];
  for (let i = 1; i <= 5; i++) p.push(await up('Парни/IMG_' + i + '.jpg'));
  const g1 = await up('Групповые/G_1.jpg');
  const kid = client(s.base);
  await kid.req('POST', '/f/' + slug + '/me', { json: { student: st[0].id, newPin: '1234' } });
  const pick = (ph, on) => kid.req('POST', '/f/' + slug + '/pick', { json: { photo: ph, on: on !== false } });
  const role = (ph, rl) => kid.req('POST', '/f/' + slug + '/role', { json: { photo: ph, role: rl } });
  const retouch = (ph, text) => kid.req('POST', '/f/' + slug + '/retouch', { json: { photo: ph, text: text } });

  // Место можно отметить только у своего выбранного фото
  let r = await role(p[0], 'cover');
  assert.strictEqual(r.status, 400);
  await pick(p[0]);
  await pick(p[1]);
  await pick(p[2]);
  r = await role(p[0], 'cover');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.data.roles, { [p[0]]: 'cover' });
  r = await role(p[0], 'zzz');
  assert.strictEqual(r.status, 400);
  r = await role(g1, 'cover');
  assert.strictEqual(r.status, 400);

  // Одно место — одно фото: обложка переходит к другому фото
  r = await role(p[1], 'cover');
  assert.deepStrictEqual(r.data.roles, { [p[1]]: 'cover' });
  r = await role(p[0], 'page');
  r = await role(p[2], 'list');
  assert.deepStrictEqual(r.data.roles, { [p[0]]: 'page', [p[1]]: 'cover', [p[2]]: 'list' });
  // Снять место
  r = await role(p[2], '');
  assert.strictEqual(r.data.roles[p[2]], undefined);
  await role(p[2], 'list');

  // Ретушь: только у своего выбранного фото, длинный текст обрезается
  r = await retouch(p[3], 'нос');
  assert.strictEqual(r.status, 400);
  r = await retouch(p[0], '  убрать прыщик на лбу  ');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.data.retouch, { [p[0]]: 'убрать прыщик на лбу' });
  r = await retouch(p[1], 'x'.repeat(900));
  assert.strictEqual(r.data.retouch[p[1]].length, 500);
  await retouch(p[1], '');

  // Цитата в несколько абзацев и пожелание; другие ученики не видят пожелание
  const long = 'Первый абзац.\r\n\r\nВторой абзац. ' + 'а'.repeat(1500);
  r = await kid.req('POST', '/f/' + slug + '/quote', { json: { text: long } });
  assert.strictEqual(r.data.quote, long.replace(/\r\n/g, '\n'));
  r = await kid.req('POST', '/f/' + slug + '/wish', { json: { text: 'Не бросай рисовать' } });
  assert.strictEqual(r.data.wish, 'Не бросай рисовать');
  const kid2 = client(s.base);
  await kid2.req('POST', '/f/' + slug + '/me', { json: { student: st[1].id, newPin: '5555' } });
  r = await kid2.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.wish, '');
  assert.deepStrictEqual(r.data.roles, {});
  assert.deepStrictEqual(r.data.retouch, {});
  r = await client(s.base).req('GET', '/f/' + slug);
  assert.ok(r.text.indexOf('Не бросай рисовать') === -1);
  assert.ok(r.text.indexOf('прыщик') === -1);

  // Админка: место у каждого фото, ретушь, пожелание; Анна закончила (фото, места, цитата, пожелание)
  r = await admin.req('GET', '/admin/c/' + id + '/photos');
  assert.match(r.text, /<b class="">Обложка<\/b>/);
  assert.match(r.text, /✎ убрать прыщик на лбу/);
  assert.match(r.text, /Пожелание себе в будущее/);
  assert.match(r.text, /Не бросай рисовать/);
  assert.match(r.text, /видно дизайнеру/);
  assert.doesNotMatch(r.text, /видите только вы/);
  assert.match(r.text, /Ждут доп\. ретуши: 1/);
  assert.match(r.text, /Ещё не закончили: Тимур, Зарина\./);

  // Артур отметил «обработан»; ученик поменял ретушь — отметка снялась
  const done = () => s.app.store.db.prepare('SELECT retouch_done_at d FROM pk_students WHERE id = ?').get(st[0].id).d;
  r = await admin.post('/admin/c/' + id + '/photos/retouched', { student: String(st[0].id), on: '1' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /#st-\d+$/);
  assert.ok(done());
  r = await admin.req('GET', '/admin/c/' + id + '/photos');
  assert.match(r.text, /✓ Обработан/);
  assert.doesNotMatch(r.text, /Ждут доп\. ретуши/);
  await retouch(p[0], 'убрать прыщик на лбу'); // тот же текст — не изменение
  assert.ok(done());
  await retouch(p[0], 'убрать прыщик и подправить брови');
  assert.strictEqual(done(), null);
  // смена фото — тоже изменение
  await admin.post('/admin/c/' + id + '/photos/retouched', { student: String(st[0].id), on: '1' });
  await role(p[2], 'cover');
  assert.strictEqual(done(), null);
  await role(p[1], 'cover');
  await role(p[2], 'list');

  // Убрал фото — его место и ретушь уходят вместе с ним
  await pick(p[0], false);
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.deepStrictEqual(r.data.roles, { [p[1]]: 'cover', [p[2]]: 'list' });
  assert.deepStrictEqual(r.data.retouch, {});
  await pick(p[0]);
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.roles[p[0]], undefined);
  await role(p[0], 'page');

  // Раскладка: имена по местам, пожелание и ретушь в раскладку не идут
  r = await admin.req('GET', '/admin/api/c/' + id + '/photos/export');
  const anna = r.data.students[0];
  assert.deepStrictEqual(anna.photos, ['Парни/IMG_2.jpg', 'Парни/IMG_3.jpg', 'Парни/IMG_1.jpg']);
  assert.deepStrictEqual(anna.roles, ['Обложка', 'Список класса', 'Личная страница']);
  assert.strictEqual(anna.wish, undefined);
  assert.ok(JSON.stringify(r.data).indexOf('прыщик') === -1);

  // Отбор закрыт — места, ретушь и тексты не меняются
  await admin.post('/admin/c/' + id + '/photos/close');
  for (const [u, b] of [['/role', { photo: p[0], role: 'cover' }], ['/retouch', { photo: p[0], text: 'x' }], ['/wish', { text: 'x' }]]) {
    r = await kid.req('POST', '/f/' + slug + u, { json: b });
    assert.strictEqual(r.status, 409);
  }
});

test('ссылка на оригиналы (wfolio)', async t => {
  const { s, admin, id, slug, st } = await setup(t);
  let r = await admin.post('/admin/c/' + id + '/photos/wfolio', { wfolio: 'javascript:alert(1)' });
  assert.strictEqual(r.status, 400);
  r = await admin.post('/admin/c/' + id + '/photos/wfolio', { wfolio: 'https://rigsarthur.wfolio.pro/disk/11a' });
  assert.strictEqual(r.status, 303);
  const kid = client(s.base);
  r = await kid.req('GET', '/f/' + slug);
  assert.match(r.text, /"wfolio":"https:\/\/rigsarthur\.wfolio\.pro\/disk\/11a"/);
  await kid.req('POST', '/f/' + slug + '/me', { json: { student: st[0].id, newPin: '1234' } });
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.wfolio, 'https://rigsarthur.wfolio.pro/disk/11a');
  r = await admin.req('GET', '/admin/c/' + id + '/photos');
  assert.match(r.text, /Оригиналы: https:\/\/rigsarthur\.wfolio\.pro\/disk\/11a/);
  // Убрать ссылку
  await admin.post('/admin/c/' + id + '/photos/wfolio', { wfolio: '' });
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.strictEqual(r.data.wfolio, '');
});

test('освободить место: невыбранные удаляются, выбор и маленькие копии остаются', async t => {
  const { s, admin, id, slug, up, st } = await setup(t);
  const p = [];
  for (let i = 1; i <= 4; i++) p.push(await up('Парни/IMG_' + i + '.jpg'));
  const g = [await up('Групповые/G_1.jpg'), await up('Групповые/G_2.jpg')];
  const kid = client(s.base);
  await kid.req('POST', '/f/' + slug + '/me', { json: { student: st[0].id, newPin: '1234' } });
  await kid.req('POST', '/f/' + slug + '/pick', { json: { photo: p[1], on: true } });
  await kid.req('POST', '/f/' + slug + '/role', { json: { photo: p[1], role: 'cover' } });
  await kid.req('POST', '/f/' + slug + '/retouch', { json: { photo: p[1], text: 'нос' } });
  await kid.req('POST', '/f/' + slug + '/quote', { json: { text: 'Цитата' } });
  await kid.req('POST', '/f/' + slug + '/group', { json: { photo: g[0], on: true } });
  // Старая отметка: пока «Парни» были групповыми, кто-то отметил там фото — потом раздел снова личный
  const setGroups = list => {
    const f = new URLSearchParams({ _csrf: admin.csrf });
    list.forEach(x => f.append('group', x));
    return admin.req('POST', '/admin/c/' + id + '/photos/sections', { form: f });
  };
  await setGroups(['Групповые', 'Парни']);
  await admin.req('POST', '/f/' + slug + '/group', { json: { photo: p[3], on: true } });
  await setGroups(['Групповые']);
  const dir = path.join(s.dataDir, 'photos', String(+id));

  // Пока отбор открыт — нельзя
  let r = await admin.post('/admin/c/' + id + '/photos/slim');
  assert.strictEqual(r.status, 400);
  assert.strictEqual(fs.readdirSync(dir).length, 12);

  await admin.post('/admin/c/' + id + '/photos/close');
  const before = s.app.photos.usage(+id);
  r = await admin.post('/admin/c/' + id + '/photos/slim');
  assert.strictEqual(r.status, 303);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [p[1] + '-sm.jpg', g[0] + '-sm.jpg'].sort());
  assert.ok(s.app.photos.usage(+id) < before);

  // Выбор на месте, фото показываются (большая ссылка отдаёт маленькую копию)
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.deepStrictEqual(r.data.mine, [p[1]]);
  assert.deepStrictEqual(r.data.roles, { [p[1]]: 'cover' });
  assert.deepStrictEqual(r.data.retouch, { [p[1]]: 'нос' });
  assert.deepStrictEqual(r.data.group.map(x => x[0]), [g[0]]);
  assert.strictEqual(r.data.slim, true);
  r = await kid.req('GET', '/f/' + slug + '/p/' + p[1] + '.jpg');
  assert.strictEqual(r.status, 200);
  r = await kid.req('GET', '/f/' + slug + '/p/' + p[0] + '-sm.jpg');
  assert.strictEqual(r.status, 404);
  r = await kid.req('GET', '/f/' + slug);
  const shown = JSON.parse(/id="pk-data">([\s\S]*?)<\/script>/.exec(r.text)[1]).photos.map(x => x[0]);
  assert.deepStrictEqual(shown.sort(), [p[1], g[0]].sort());

  // Админка: выбор и ретушь видны, раскладка — те же пути оригиналов
  r = await admin.req('GET', '/admin/c/' + id + '/photos');
  assert.match(r.text, /Место освобождено/);
  assert.match(r.text, /✎ нос/);
  r = await admin.req('GET', '/admin/api/c/' + id + '/photos/export');
  assert.deepStrictEqual(r.data.students[0].photos, ['Парни/IMG_2.jpg']);
  assert.deepStrictEqual(r.data.group, ['Групповые/G_1.jpg']);
  // При повторной загрузке папки выбранные уже есть, остальные загрузятся заново
  r = await admin.req('GET', '/admin/api/c/' + id + '/photos/have');
  assert.deepStrictEqual(r.data.paths.sort(), ['Групповые/G_1.jpg', 'Парни/IMG_2.jpg']);
  // Повторная загрузка выбранного фото возвращает ему большую копию, выбор тот же
  assert.strictEqual(await up('Парни/IMG_2.jpg'), p[1]);
  assert.strictEqual(s.app.photos.photo(+id, p[1]).slim, 0);
  r = await kid.req('GET', '/f/' + slug + '/state');
  assert.deepStrictEqual(r.data.roles, { [p[1]]: 'cover' });
});

test('старые таблицы отбора дополняются новыми полями без потери данных', () => {
  const { Store } = require('../lib/db');
  const { Photos } = require('../lib/photos');
  const store = new Store(':memory:');
  const cid = store.createClass({ slug: 'old', school: 'Ш', title: '11', year: 2026 });
  // таблицы в виде первой выложенной версии
  store.db.exec(`
    CREATE TABLE pk_albums (class_id INTEGER PRIMARY KEY REFERENCES classes(id) ON DELETE CASCADE, slug TEXT NOT NULL UNIQUE,
      personal_max INTEGER NOT NULL DEFAULT 3, group_max INTEGER NOT NULL DEFAULT 60, group_sections TEXT NOT NULL DEFAULT '[]',
      closed_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE pk_students (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, quote TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    CREATE TABLE pk_photos (id TEXT PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      section TEXT NOT NULL, path TEXT NOT NULL, w INTEGER NOT NULL DEFAULT 0, h INTEGER NOT NULL DEFAULT 0,
      has_sm INTEGER NOT NULL DEFAULT 0, ver INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (class_id, path));
    CREATE TABLE pk_personal (student_id INTEGER NOT NULL REFERENCES pk_students(id) ON DELETE CASCADE,
      photo_id TEXT NOT NULL REFERENCES pk_photos(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, PRIMARY KEY (student_id, photo_id));
  `);
  store.db.prepare("INSERT INTO pk_albums (class_id, slug, created_at) VALUES (?, 'old-x', 1)").run(cid);
  store.db.prepare("INSERT INTO pk_students (id, class_id, name, quote, created_at) VALUES (5, ?, 'Анна', 'Цитата', 1)").run(cid);
  store.db.prepare("INSERT INTO pk_photos (id, class_id, section, path, has_sm, created_at) VALUES ('aaaaaaaaaaaaaaaa', ?, 'Парни', 'Парни/1.jpg', 1, 1)").run(cid);
  store.db.prepare("INSERT INTO pk_personal (student_id, photo_id, created_at) VALUES (5, 'aaaaaaaaaaaaaaaa', 1)").run();
  const ph = new Photos(store, require('os').tmpdir());
  const a = ph.album(cid);
  assert.strictEqual(a.slug, 'old-x');
  assert.strictEqual(a.wfolio, '');
  assert.strictEqual(a.slim_at, null);
  const s = ph.student(cid, 5);
  assert.deepStrictEqual([s.name, s.quote, s.wish, s.pin, s.retouch_done_at], ['Анна', 'Цитата', '', '', null]);
  assert.deepStrictEqual(ph.personalInfo(5, a), [{ id: 'aaaaaaaaaaaaaaaa', role: '', retouch: '' }]);
  assert.strictEqual(ph.photos(cid)[0].slim, 0);
  // код придумывается один раз: второй раз поверх — нельзя
  assert.strictEqual(ph.setPin(cid, 5, '12345'), false);
  assert.strictEqual(ph.setPin(cid, 5, '1234'), true);
  assert.strictEqual(ph.setPin(cid, 5, '9999'), false);
  assert.strictEqual(ph.student(cid, 5).pin, '1234');
  new Photos(store, require('os').tmpdir()); // повторный запуск ничего не ломает
  store.close();
});

test('конструктор: макеты альбома отдаются, на странице есть школа и класс', async t => {
  const { s, slug } = await setup(t);
  for (const f of ['pk-cover.png', 'pk-page.webp', 'pk-list.webp']) {
    const r = await client(s.base).req('GET', '/admin/static/' + f);
    assert.strictEqual(r.status, 200, f);
  }
  const r = await client(s.base).req('GET', '/f/' + slug);
  const data = JSON.parse(/id="pk-data">([\s\S]*?)<\/script>/.exec(r.text)[1]);
  assert.deepStrictEqual(data.klass, { school: 'Лицей', title: '11 «А»', year: 2026 });
});
