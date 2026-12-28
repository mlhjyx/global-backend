/** Offline regression: TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx --test apps/api/scripts/test-website-avatar.mts */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderContactRecord } from '../src/discovery/provider-contract';
import { attachWebsiteAvatarCandidates } from '../src/discovery/providers/website-avatar';
import { bindWebsitePeople } from '../src/discovery/providers/website-page-binding';
import { websiteObservationDigest } from '../src/discovery/website-observation';

const page = 'https://example.com/team/';
const name = 'Ada Example';
const email = 'ada.example@example.com';
const linkedin = 'https://www.linkedin.com/in/ada-example';
function person(args: Partial<ProviderContactRecord> = {}): ProviderContactRecord {
  return { externalId: 'one', fullName: name, affiliationStatus: 'CURRENT', title: 'Director', ...args };
}
function card(image: string, heading = name, other = '') {
  return `<article>${image}<h3>${heading}</h3><p>Director</p>${other}</article>`;
}
const portrait = '<img src="/ada-example.jpg" alt="Ada Example">';
const generic = '<img src="/media/012.jpg">';
function candidate(html: string, contact = person(), url = page) {
  const original = { ...contact };
  attachWebsiteAvatarCandidates(html, url, [contact]);
  const { avatarCandidate, ...after } = contact;
  assert.deepEqual(after, original);
  return avatarCandidate;
}

test('website binding keeps the verified person and original digest, with an optional separate candidate', t => {
  const html = '<html><body>' + card(portrait) + '</body></html>';
  const bind = () => bindWebsitePeople({ url: page, text: name + ' Director', html },
    [person({roleStatus: 'CONFIRMED'})], { domain: 'example.com' });
  const previous = process.env.CONTACT_AVATAR_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.CONTACT_AVATAR_ENABLED;
    else process.env.CONTACT_AVATAR_ENABLED = previous;
  });
  delete process.env.CONTACT_AVATAR_ENABLED;
  const control = bind();
  assert.equal(control[0]?.avatarCandidate, undefined);
  process.env.CONTACT_AVATAR_ENABLED = 'true';
  const result = bind();
  assert.equal(result.length, 1);
  assert.equal(result[0]!.pageBinding?.status, 'CURRENT');
  assert.equal(result[0]!.pageBinding?.observationDigest, websiteObservationDigest(result[0]!));
  const { avatarCandidate, ...rest } = result[0]!;
  assert.deepEqual(rest, control[0]);
  assert.equal(avatarCandidate?.source, 'website');
  assert.equal(avatarCandidate?.imageUrl, 'https://example.com/ada-example.jpg');
  assert.equal(avatarCandidate?.pageUrl, page);
  assert.equal(avatarCandidate?.evidence, 'named_image');
  assert.doesNotMatch(JSON.stringify(result), /ada-example\.jpg/);
});

test('resolves one image from picture, width descriptors, lazy attributes and relative paths', () => {
  const img = '<img src="tiny.jpg" data-srcset="tiny.jpg 20w, medium.jpg 320w, full.jpg 1024w" />';
  assert.equal(candidate(card(img))?.imageUrl, page + 'medium.jpg');
  assert.equal(candidate(card('<img data-lazy-src="/real.png" src="placeholder.gif">'))?.imageUrl, 'https://example.com/real.png');
  assert.equal(candidate(card('<picture><source srcset="person.webp 2x"><img src="tiny.jpg"></picture>'))?.imageUrl, page + 'person.webp');
  assert.equal(candidate(card('<img src="photo.jpg?width=250&amp;v=23">'))?.evidence, 'same_card');
});

test('personal evidence needs the exact channel inside the card, never a guessed email or a neighbouring link', () => {
  const mail = `<a href="mailto:${email}">Mail</a>`;
  const link = `<a href="${linkedin}/">Profile</a>`;
  assert.equal(candidate(card(generic, name, mail), person({ email }))?.evidence, 'personal_channel');
  assert.equal(candidate(card(generic, name, link), person({ linkedin }))?.evidence, 'personal_channel');
  assert.equal(candidate(card(generic) + mail, person({ email }))?.evidence, 'same_card');
  assert.equal(candidate(card(generic, name, mail), person({ inferredEmail: email }))?.evidence, 'same_card');
  assert.equal(candidate(card(generic, name, link), person({ linkedin: linkedin + '-other' })), undefined);
});

test('a second person not in our contacts sharing the same image disqualifies it, repeated responsive card does not', () => {
  const html = card(portrait);
  assert.equal(candidate(html + card('<img src="/ada-example.jpg?w=250">', 'Zoe Example')), undefined);
  assert.equal(candidate(html + html)?.evidence, 'named_image');
  assert.equal(candidate(html + card(generic)), undefined);
  assert.equal(candidate(html + '<footer><img src="/ada-example.jpg"></footer>'), undefined);
});

test('do not cross card boundaries, attach group photos, or infer ownership of conflicting names', () => {
  for (const html of [
    '<main><img src="/unrelated.png">' + card('') + '</main>',
    '<div>' + card('') + card(generic, 'Zoe Example') + '</div>',
    '<div><img src="/123.jpg"><h3>Ada Example</h3><h3>Zoe Example</h3><p>Director</p></div>',
    card('<img alt="Zoe Example" src="/123.jpg">'),
    card('<img src="/abc.jpg" alt="Team photo">'),
    card('<img src="/default-avatar.png">'), card('<img src="/company-logo.jpg">'),
    card('<img src="/group.jpg">'), card(generic + portrait),
    card('<img src="/portrait.png" width="16" height="16">'),
    '<nav>' + card(portrait) + '</nav>', '<div hidden>' + card(portrait) + '</div>',
    '<script>' + card(portrait) + '</script>',
  ]) assert.equal(candidate(html), undefined, html);
});

test('same name collisions, pending identities and former jobs stay empty', () => {
  const people = [person(), person({ externalId: 'two' })];
  attachWebsiteAvatarCandidates(card(portrait), page, people);
  assert.ok(people.every(c => !c.avatarCandidate));
  assert.equal(candidate(card(portrait), person({ affiliationStatus: 'FORMER_SUSPECTED' })), undefined);
  assert.equal(candidate(card(portrait), person({ identityReview: 'PENDING' })), undefined);
  assert.equal(candidate(card(portrait), person({ sourcePage: 'https://example.com/elsewhere' })), undefined);
});

test('ignore offsite URLs, local origins, credentials, opaque media and malformed or oversized pages', () => {
  for (const src of ['http://example.com/a.jpg', '//other.example.com/a.png', 'https://example.com.evil.org/x.png',
    'https://user@example.com/a.png', 'https://example.com:2000/a.png', 'data:image/jpeg;base64,AAAA',
    '/a.jpg?token=123', '/a.jpg#frag', '/a.svg', '/a.jpg%00.png', '/a%zz.jpg']) {
    assert.equal(candidate(card(`<img src="${src}">`)), undefined, src);
  }
  for (const url of ['https://localhost/team', 'https://127.0.0.1/team', 'https://example.com/team?session=abc']) {
    assert.equal(candidate(card(portrait), person(), url), undefined);
  }
  assert.equal(candidate('<base href="https://other.example.com/">' + card(portrait)), undefined);
  assert.equal(candidate(''), undefined);
  assert.equal(candidate(card(portrait) + ' '.repeat(3_000_001)), undefined);
});

test('both website providers propagate the in-memory hint without disclosing it in JSON', async t => {
  const { buildPublicContacts } = await import('../src/discovery/providers/public-web.provider');
  const { DecisionMakerProvider } = await import('../src/discovery/providers/decision-maker.provider');
  const previous = process.env.CONTACT_AVATAR_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.CONTACT_AVATAR_ENABLED;
    else process.env.CONTACT_AVATAR_ENABLED = previous;
  });
  const html = '<html><body>' + card(portrait, name, '<a href="mailto:' + email + '">' + email + '</a>')
    .replace('Director', 'Managing Director') + '</body></html>';
  const create = () => buildPublicContacts('example.com', [{
    sourceUrl: page, html, value: email, visibleText: [name, 'Managing Director', email].join('\n'),
  }], { observedAt: '2026-01-01T00:00:00.000Z' });
  process.env.CONTACT_AVATAR_ENABLED = 'false';
  const control = create();
  assert.equal(control.length, 1);
  assert.equal(control[0]!.avatarCandidate, undefined);
  process.env.CONTACT_AVATAR_ENABLED = 'true';
  const [{ avatarCandidate, ...contact }] = create();
  assert.deepEqual(contact, control[0]);
  assert.equal(avatarCandidate?.imageUrl, 'https://example.com/ada-example.jpg');
  const projected = DecisionMakerProvider.toContactRecords([{
    ...contact, isTargetRole: true, personalData: true, sourcePage: page, contentHash: 'abc',
    parserVersion: 'test', avatarCandidate,
  }]);
  assert.equal(projected[0]?.avatarCandidate?.imageUrl, avatarCandidate?.imageUrl);
  assert.doesNotMatch(JSON.stringify(projected), /ada-example\.jpg/);
});

test('portrait wrappers, bare email, and additional contact icons can share a card', () => {
  const img = '<figure>' + generic + '</figure>';
  assert.equal(candidate(card(img, name, '<p>' + email + '</p>'), person({ email }))?.evidence, 'personal_channel');
  const icon = '<a href="' + linkedin + '"><img width="16" src="/in.svg"></a>';
  assert.equal(candidate(card(generic, name, icon), person({ linkedin }))?.evidence, 'personal_channel');
  assert.equal(candidate(card(generic, name, '<p>prefix' + email + '</p>'), person({ email })), undefined);
});

test('reject unbound images across neighbouring lists, hidden elements, news or legal disclosures', () => {
  for (const html of [
    '<section><div><img src="/person.jpg"><p>Zoe Example</p></div><div><p>Ada Example</p><p>Director</p></div></section>',
    card('<img style="display:none" src="/ada-example.jpg">'),
    '<div style="visibility:hidden">' + card(generic) + '</div>',
    card('<img alt="Ada Example and Zoe Example" src="/pair.jpg">'),
    card('<img src="/ada-example.jpg"><img src="/another.jpg">'),
  ]) assert.equal(candidate(html), undefined, html);
  for (const suffix of ['news/appointment', 'impressum']) {
    assert.equal(candidate(card(portrait), person(), 'https://example.com/' + suffix), undefined);
  }
});

test('an unlisted neighbour cannot lend the target their image through any shared grid', () => {
  const onlyAda = person({fullName: 'Ada Johnson'});
  const bob = '<img src="/media/01.jpg"><p>Bob Wilson</p><p>HR Manager</p>';
  const ada = '<p>Ada Johnson</p><p>Director</p>';
  for (const tag of ['a', 'dl', 'div', 'span', 'section', 'staff-entry']) {
    const wrap = (id: string, content: string) =>
      '<' + tag + (tag === 'a' ? ' href="/team/' + id + '"' : '') + '>' + content + '</' + tag + '>';
    const employee = wrap('bob', bob);
    for (const placeholder of ['', '<img src="/empty.svg">']) {
      const target = wrap('ada', placeholder + ada);
      assert.equal(candidate('<div class="team-grid">' + employee + target + '</div>', onlyAda), undefined, tag);
      assert.equal(candidate('<div>' + target + employee + '</div>', onlyAda), undefined, tag);
    }
    const actual = wrap('ada', '<img src="/media/02.jpg">' + ada);
    const testPerson = person({ fullName: 'Ada Johnson' });
    const enclosed = '<div>' + employee + actual + '</div>';
    assert.equal(candidate(enclosed, { ...testPerson })?.imageUrl,
      ['a', 'dl'].includes(tag) ? 'https://example.com/media/02.jpg' : undefined);
    assert.equal(candidate(enclosed.replace('src="/media/02.jpg"', 'src="/media/02.jpg" alt="Ada Johnson"'),
      { ...testPerson })?.imageUrl, 'https://example.com/media/02.jpg');
  }
  assert.equal(candidate('<div>' + bob + ada + '</div>', onlyAda), undefined);
});

test('image ownership stops before separate cards and flat team grids', () => {
  const ada = person({ fullName: 'Ada Johnson', title: 'Sales Director', email: 'ada.johnson@example.com' });
  const bio = '<h3>Ada Johnson</h3><p>Sales Director</p><a href="mailto:ada.johnson@example.com">Mail</a>';
  const decoration = '<img src="/uploads/contact-us.jpg" alt="Contact our sales team">';
  const upper = '<div class="photo"><img src="/media/01.jpg"></div>' +
    '<div class="bio"><p>BOB WILSON</p><p>HR Manager</p></div>';
  for (const html of [
    '<div class="row"><div>' + decoration + '</div><div><article class="person card">' + bio + '</article></div></div>',
    '<div class="team-grid">' + upper + '<div class="bio">' + bio + '</div></div>',
  ]) assert.equal(candidate(html, { ...ada }), undefined, html);
});

test('keep explicit multilingual cards and require exact image names in generic layout', () => {
  const french = person({ fullName: 'Jean Dupont', title: 'Responsable' });
  const chinese = person({ fullName: '王小明', title: '采购经理' });
  assert.equal(candidate('<li class="staff-member"><img src="/media/88.jpg"><h3>JEAN DUPONT</h3><p>Responsable</p></li>', { ...french })?.evidence,
    'same_card');
  assert.equal(candidate('<div><img src="/media/99.jpg" alt="王小明"><h3>王小明</h3><p>采购经理</p></div>', chinese)?.evidence,
    'named_image');
  assert.equal(candidate('<div><img src="/media/jean-dupont-family.jpg"><h3>Jean Dupont</h3><p>Responsable</p></div>', french),
    undefined);
  assert.equal(candidate('<article><figure><img src="/media/89.jpg"></figure><p>JEAN DUPONT</p><p>Responsable</p>' +
    '<h3>Ada Example</h3><p>Director</p></article>'), undefined);
});

test('supplied excluded personnel veto assignment without changing the verified record', t => {
  const previous = process.env.CONTACT_AVATAR_ENABLED;
  process.env.CONTACT_AVATAR_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.CONTACT_AVATAR_ENABLED;
    else process.env.CONTACT_AVATAR_ENABLED = previous;
  });
  const html = '<html><body>' + card(portrait, name, '<p>hugo petit</p>') + '</body></html>';
  const input = { url: page, text: name + ' Director hugo petit', html };
  const [control] = bindWebsitePeople(input, [person({ roleStatus: 'CONFIRMED' })], { domain: 'example.com' });
  const [checked] = bindWebsitePeople(input, [person({ roleStatus: 'CONFIRMED' })], { domain: 'example.com' }, undefined,
    false, [], { avatarExcludedNames: ['Hugo Petit'] });
  const { avatarCandidate, ...rest } = control;
  assert.ok(avatarCandidate);
  assert.deepEqual(checked, rest);
});
