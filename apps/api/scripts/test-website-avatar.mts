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

test('named pictures and independent titles on split or multilingual profile cards', () => {
  const split = '<div><div><img src="/a.jpg" alt="Ada Example | Example"></div>' +
    '<div><span>Ada Example</span></div><div><span>Commercial</span> <span>Director</span></div></div>';
  const director = person({ title: 'Commercial Director' });
  assert.equal(candidate(split, { ...director })?.evidence, 'named_image');
  assert.equal(candidate(split.replace('<span>Commercial</span> <span>Director</span>', 'Commercial<br>Director'),
    { ...director })?.evidence, 'named_image');
  const jp = person({ fullName: '山田 太郎', title: '営業部 部長' });
  const profile = '<div><div><img src="/b.jpg" alt="山田 太郎"></div>' +
    '<div><div><span>営業部</span> <span>部長</span></div><h3>山田 太郎</h3>' +
    '<dl><dd><p>日本の営業チームで製品の企画と導入のサポートを担当しています。</p></dd></dl>' +
    '<p>保有資格</p><p>第一種電気工事士</p></div></div>';
  assert.equal(candidate(profile, { ...jp })?.evidence, 'named_image');
  assert.equal(candidate(profile.replace('<dd>', '<dd><h3>山本 健</h3>'), { ...jp }), undefined);
  for (const alt of ['Ada Example and John Doe', 'NotAda Example | Example', 'Ada Example (Other Name)']) {
    assert.equal(candidate(split.replace('Ada Example | Example', alt), { ...director }), undefined);
  }
  assert.equal(candidate(split.replace('Commercial</span>', 'Finance</span>'), director), undefined);
});

test('off-origin pictures need an exact independent channel and a named image', () => {
  const remote = 'https://media.example.org/images/company/project/f4.jpg?w=256&q=80&auto=format';
  const strong = '<div><div><img src="' + remote + '" alt="Ada Example, Director at Example"></div>' +
    '<div><h3>Ada Example</h3><p>Director</p><a href="https://ca.linkedin.com/in/ada-example/">Profile</a>' +
    '<p>Responsible for National Energy Projects and customer relationships.</p></div></div>';
  assert.equal(candidate(strong, person({ linkedin }))?.imageUrl, remote);
  assert.equal(candidate(strong, person({ linkedin }))?.evidence, 'personal_channel');
  for (const html of [
    strong.replace('alt="Ada Example, Director at Example"', ''), strong.replace('Ada Example,', 'Jane Doe,'),
    strong.replace('Ada Example,', 'Ada Example Jr,'), strong.replace('ada-example/', 'somebody/'),
    strong.replace('Director at Example', 'Director at Other Firm'), strong.replace('</a>', '</a><h3>Jane Doe</h3>'),
    strong.replace('q=80', 'url=https://other.example.com'), strong.replace('auto=format', 'auto=javascript'),
    strong.replace('<h3>', '<h3 hidden>'), strong.replace('<div><h3>', '<div><h3>Other Name</h3><h3>'),
    strong.replace('</a>', '</a><a href="https://linkedin.com/in/another">Other</a>'),
    strong.replace('Ada Example, Director at Example', 'Ada Example (Other Name)'),
    strong.replace('Ada Example, Director at Example', 'Ada Example & Eve Other'),
  ]) assert.equal(candidate(html, person({ linkedin })), undefined, html);
  assert.equal(candidate(strong), undefined);
  assert.equal(candidate(strong.replace('https://ca.linkedin.com/in/ada-example/', 'mailto:' + email),
    person({ email }))?.evidence, 'personal_channel');
});

test('a named photo cannot borrow channels or be shared by another profile', () => {
  const im = '<img alt="Ada Example" src="https://assets.example.org/people/2026/a.png">';
  const body = '<h3>Ada Example</h3><p>Director</p><a href="' + linkedin + '">Profile</a>';
  assert.equal(candidate('<div><div>' + im + '</div><article>' + body + '</article></div>', person({ linkedin })), undefined);
  const other = im.replace('Ada Example','Eve Other') + '<h3>Eve Other</h3>';
  assert.equal(candidate('<article>' + im + body + '</article><article>' + other + '</article>', person({ linkedin })), undefined);
  assert.equal(candidate('<article>' + im + body + '<img src="/b.jpg"></article>', person({ linkedin })), undefined);
});

test('a single direct figure caption plus the entire name in a hashed image asset can identify a portrait', () => {
  const photo = '<figure><img src="/ada-example.8ba199cd-200.jpg" alt=""><figcaption><h3>Ada Example</h3></figcaption></figure>';
  assert.equal(candidate('<div>' + photo + '<p>Director</p></div>')?.evidence, 'named_image');
  assert.equal(candidate(photo.replace('ada-example.8ba199cd-200', 'AdaExample-portrait-400x300'))?.evidence, 'named_image');
  for (const bad of [
    photo.replace('ada-example.', 'ada-example-junior.'), photo.replace('ada-example.', 'zoe-example.'),
    photo.replace('ada-example.', 'portrait.'), photo.replace('ada-example.', 'ada-example-and-bob.'),
    photo.replace('alt=""', 'alt="Zoe Example"'), photo.replace('figcaption>', 'figcaption hidden>'),
    photo.replace('Ada Example', 'Ada Example and Partner'), photo.replace('</figure>', '<figcaption>Another Person</figcaption></figure>'),
    photo.replace('<img', '<img src="/else.jpg"><img'), photo.replace('src="/', 'src="https://other.example.org/media/site/'),
  ]) assert.equal(candidate(bad), undefined, bad);
});

test('reject competing compact names; distinguish a biography from an additional profile', () => {
  const html = '<div><img src="/img/a.jpg" alt="Ada Example | Example"><span>Ada Example</span><p>Director</p>';
  for (const other of ['<p>Jean Dupont</p>', '<div>BOB WILSON</div>', '<div><p>王大明</p></div>']) {
    assert.equal(candidate(html + other + '</div>'), undefined);
  }
  const remote = '<div><img src="https://static.example.org/p/team/ada.jpg" alt="Ada Example">' +
    '<h3>Ada Example</h3><p>Director</p><a href="' + linkedin + '">Profile</a>';
  assert.equal(candidate(remote + '<span class="badge">Business Development</span></div>', person({ linkedin }))?.evidence, 'personal_channel');
  assert.equal(candidate(remote + '<span class="name">Taylor Smith</span></div>', person({ linkedin })), undefined);
  assert.equal(candidate(remote + '<p>BOB WILSON</p></div>', person({ linkedin })), undefined);
});

test('figure asset variants accept only complete names and understood CMS transformations', () => {
  const fig = (file: string) => '<figure><img alt="" src="/team/' + file + '.png"><figcaption>Ada Example</figcaption></figure>';
  for (const file of ['Ada_Example2.width-240', 'ada-example-headshot1.height-400',
    'ada-example-example-photo-500x500', 'ada-example-director.width_300']) {
    assert.equal(candidate(fig(file))?.evidence, 'named_image', file);
  }
  for (const file of ['Adan_Example.width-240', 'ada-example-other-person.width-100',
    'ada-example-factory.width-240', 'Ada_Example_Jr-2026']) assert.equal(candidate(fig(file)), undefined, file);
});

test('hidden contact details and a second unlabelled name cannot substantiate an external portrait', () => {
  const remote = '<img src="https://static.example.org/p/team/ada.jpg" alt="Ada Example">';
  const link = '<a href="mailto:' + email + '">Mail</a>';
  for (const text of [
    '<div hidden>' + link + '</div>',
    '<span aria-hidden="true">' + email + '</span>',
    '<div style="display: none">' + link + '</div>',
    '<template>' + link + '</template>',
    link + '<span>Bob Other</span>',
    link + '<p><span>Bob Other</span></p>',
  ]) assert.equal(candidate(card(remote, name, text), person({ email })), undefined, text);
  const visible = card(remote, name, '<div style="color: black">' + link + '</div>');
  assert.equal(candidate(visible, person({ email }))?.evidence, 'personal_channel');
  assert.equal(candidate(visible, person({ email: 'another@example.com' })), undefined);
});

test('other channels, multiline profiles and lazy portraits veto otherwise convincing cards', () => {
  const img = '<img src="https://static.example.org/p/team/ada.jpg" alt="Ada Example">';
  const mail = '<a href="mailto:' + email + '">Mail</a>';
  const profile = '<a href="' + linkedin + '">Profile</a>';
  const caption = '<h3>Ada Example</h3><p>Director</p>';
  const layout = (own: string, other: string) =>
    '<div><div>' + img + '</div><div>' + caption + own + '</div><div>' + other + '</div></div>';
  const another = '<p>Jean Dupont<br>Sales Manager</p>';
  const foreignProfile = '<a href="https://www.linkedin.com/in/jean-dupont">Profile</a>';
  const foreignMail = '<a href="mailto:jean.dupont@example.com">Mail</a>';
  for (const other of [another, foreignProfile, another + foreignProfile, '<span>Bob Wilson</span>' + foreignProfile,
    '<img src="icon.svg" data-src="/second.jpg" width="20">', '<img src="icon.svg" data-lazy-src="/second.jpg">']) {
    assert.equal(candidate(layout(mail, other), person({ email })), undefined, other);
  }
  for (const other of [foreignMail, another + foreignMail]) {
    assert.equal(candidate(layout(profile, other), person({ linkedin })), undefined, other);
  }
  const bound = candidate(card(generic, name, mail), person({ email }));
  assert.equal(bound?.matchedChannel?.value, email);
  assert.ok(!JSON.stringify(bound).includes(email));
});

test('a card may have one layout wrapper around a dedicated versioned same-site avatar', () => {
  const html = '<div class="card"><div><div><h3>Ada Example</h3><p>Director</p></div>' +
    '<div><div class="avatar"><img src="/thumbnails/100/a.webp?x-version=2" alt=""></div></div></div></div>';
  assert.equal(candidate(html)?.imageUrl, 'https://example.com/thumbnails/100/a.webp?x-version=2');
  for (const bad of [
    html.replace('class="card"', ''), html.replace('class="avatar"', ''), html.replace('Director', 'Owner'),
    html.replace('alt=""', 'alt="Other Person"'), html.replace('x-version=2', 'x-version=2&amp;x-version=3'),
    html.replace('x-version=2', 'x-version=photo'), html.replace('/thumbnails/', 'https://cdn.example.org/thumbnails/'),
    html.replace('<div class="card">', '<div class="card"><p>Bob Wilson</p>'),
    html.replace('</h3>', '</h3><p>Jane Other</p>'),
    html.replace('</h3>', '</h3><p>This photograph shows Bob Other, who leads the office and has been responsible for international finance operations for ten years.</p>'),
  ]) assert.equal(candidate(bad), undefined, bad);
});

test('a rejected contact channel cannot identify an anonymous picture', () => {
  const c = person({ pageBinding: { status: 'CURRENT', rejected: ['email'] } as ProviderContactRecord['pageBinding'] });
  assert.equal(candidate(card(generic), { ...c }), undefined);
  assert.equal(candidate(card(portrait), { ...c })?.evidence, 'named_image');
});

test('a copied staff card cannot keep the previous employee’s personal mailbox and anonymous photo', () => {
  const stale = card(generic, name, '<a href="mailto:bob.wilson@example.com">Mail</a>');
  assert.equal(candidate(stale), undefined);
  assert.equal(candidate(stale, person({ inferredEmail: 'bob.wilson@example.com' })), undefined);
  assert.equal(candidate(stale.replace('href=', 'hidden href='))?.evidence, 'same_card');
  assert.equal(candidate(card(generic, name, '<span>bob.wilson@example.com</span>')), undefined);
});

const socialPortraitUrl = 'https://static.example.org/p/team/a-2026.jpg';
const socialPortrait = '<img src="' + socialPortraitUrl + '" alt="Ada Example">';
const regionalSocialProfile = 'https://ca.linkedin.com/in/ada-example/';
const socialIcon = '<svg aria-hidden="true"><path d="M0 0"></path></svg>';
const socialList = (items: string) => '<ul class="social-links">' + items + '</ul>';
const socialLink = (label: string, href = regionalSocialProfile) => '<a href="' + href + '">' + label + '</a>';

test('a LinkedIn social list can substantiate a named external portrait', async (t) => {
  for (const [label, content] of [
    ['icon only', socialIcon],
    ['visible LinkedIn label', 'LinkedIn'],
    ['icon and screen reader label', socialIcon + '<span class="sr-only">LinkedIn</span>'],
  ]) {
    await t.test(label, () => {
      const list = socialList('<li>' + socialLink(content) + '</li>');
      const hint = candidate(card(socialPortrait, name, list), person({ linkedin }));
      assert.equal(hint?.evidence, 'personal_channel');
      assert.equal(hint?.imageUrl, socialPortraitUrl);
      assert.deepEqual(hint?.matchedChannel, { type: 'linkedin', value: linkedin });
    });
  }
});

test('a social list cannot override another employee boundary or rely on email alone', () => {
  const own = socialLink('LinkedIn');
  const otherName = 'Tess Vale';
  const other = socialLink('LinkedIn', 'https://www.linkedin.com/in/tess-vale');
  for (const [label, items] of [
    ['another person’s visible name', '<li>' + otherName + ' ' + own + '</li>'],
    ['another person’s screen reader name', '<li>' + socialLink(socialIcon + '<span class="sr-only">' + otherName + '</span>') + '</li>'],
    ['a different LinkedIn profile', '<li>' + other + '</li>'],
    ['a second LinkedIn profile in the same list', '<li>' + own + '</li><li>' + other + '</li>'],
    ['an embedded employee heading', '<li><h4>' + otherName + '</h4>' + own + '</li>'],
    ['an embedded employee card', '<li><article><h4>' + otherName + '</h4><p>Sales Director</p>' + own + '</article></li>'],
  ]) {
    assert.equal(candidate(card(socialPortrait, name, socialList(items)), person({ linkedin })), undefined, label);
  }

  const emailOnly = socialList('<li><a href="mailto:' + email + '">Email</a></li>');
  assert.equal(candidate(card(socialPortrait, name, emailOnly), person({ email })), undefined);
});
