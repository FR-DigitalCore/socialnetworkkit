import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { afterEach, test } from 'node:test';
import sharp from 'sharp';
import { calls, overrides } from './setup.ts';

const accounts = await import('../src/accounts.ts');
const posts = await import('../src/posts.ts');
const inbox = await import('../src/inbox.ts');
const media = await import('../src/media.ts');
const { run } = await import('../src/db.ts');
const { sign } = await import('../src/util.ts');
const { littleText } = await import('../src/providers/linkedin.ts');

afterEach(() => { overrides.length = 0; calls.length = 0; });

const profileId = accounts.listProfiles()[0]!.id;
const connect = () => accounts.finishConnection('linkedin', 'code', sign('connect', { platform: 'linkedin', profileId }, 60));
await connect();
const account = () => accounts.listAccounts().find((a) => a.platform === 'linkedin')!;
const picture = async () => {
  const path = media.tempPath();
  await sharp({ create: { width: 9, height: 9, channels: 3, background: '#0a0' } }).png().toFile(path);
  return (await media.importFile(path, 'a.png')).id;
};
const clip = async (brand: string) => {
  const path = media.tempPath();
  await writeFile(path, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(88, 7)]));
  return (await media.importFile(path, 'clip')).id;
};
const draft = (content: string, mediaIds: string[] = []) => posts.createPost({ accountIds: [account().id], content, mediaIds }, 't');
const publish = async (content: string, mediaIds?: string[]) => (await posts.publishPost(draft(content, mediaIds).id)).targets[0]!;
const sentPost = () => calls.find((c) => c.path === '/rest/posts')!;

test('connexion : autorisations demandées et date limite affichée', () => {
  const url = new URL(accounts.authorizeUrl('linkedin', profileId));
  assert.equal(url.searchParams.get('scope'), 'openid profile w_member_social');
  assert.match(url.searchParams.get('redirect_uri')!, /\/connect\/linkedin\/callback$/);
  assert.equal(account().username, 'Atelier Perso');
  assert.equal(Math.round((Date.parse(account().reconnectBefore!) - Date.now()) / 86400_000), 60);
  assert.deepEqual(account().supports, { posts: true, stats: false, comments: false, messages: false, audio: false });
});

test('texte : caractères réservés échappés, hashtags conservés', () => {
  assert.equal(littleText('Vase (PLA) *neuf* @moi'), 'Vase \\(PLA\\) \\*neuf\\* \\@moi');
  assert.equal(littleText('Top ! #impression3d #sur_mesure, #été'), 'Top ! {hashtag|\\#|impression3d} {hashtag|\\#|sur\\_mesure}, {hashtag|\\#|été}');
  assert.equal(littleText('n° #1 https://x.fr/a_b#suite'), 'n° \\#1 https://x.fr/a\\_b\\#suite');
  assert.equal(littleText('C:\\a|b'), 'C:\\\\a\\|b');
});

test('texte seul : auteur, version et lien', async () => {
  const target = await publish('Bonjour (tous)');
  assert.equal(target.status, 'published');
  assert.equal(target.url, 'https://www.linkedin.com/feed/update/urn:li:share:42/');
  const { body, auth, version } = sentPost();
  assert.deepEqual([body.author, body.commentary, body.visibility, body.content], ['urn:li:person:li1', 'Bonjour \\(tous\\)', 'PUBLIC', undefined]);
  assert.equal(auth, 'Bearer li-token');
  assert.match(version!, /^\d{6}$/);
});

test('une image, puis plusieurs dans l’ordre', async () => {
  const [a, b] = [await picture(), await picture()];
  assert.equal((await publish('Une', [a])).status, 'published');
  assert.match(sentPost().body.content.media.id, /^urn:li:image:/);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
  calls.length = 0;
  assert.equal((await publish('Deux', [a, b])).status, 'published');
  const [first, second] = sentPost().body.content.multiImage.images.map((i: any) => Number(i.id.split(':').at(-1)));
  assert.ok(first < second);
});

test('vidéo : morceaux exacts, confirmés avant de publier', async () => {
  const target = await publish('Clip', [await clip('isom')]);
  assert.equal(target.status, 'published');
  assert.match(target.message!, /prépare la vidéo/);
  assert.deepEqual(calls.filter((c) => c.method === 'PUT').map((c) => c.body.length), [60, 40]);
  const finalize = calls.find((c) => c.query.get('action') === 'finalizeUpload')!;
  assert.deepEqual(finalize.body.finalizeUploadRequest, { video: 'urn:li:video:1', uploadToken: 'jeton-envoi', uploadedPartIds: ['part1', 'part2'] });
  assert.equal(sentPost().body.content.media.id, 'urn:li:video:1');
});

test('coupure, erreur serveur ou identifiant absent au moment de publier : à vérifier', async () => {
  for (const reply of ['cut', [503, {}], [201, null]] as const) {
    overrides.length = 0;
    overrides.push({ match: /POST \/rest\/posts/, reply: () => reply as any });
    assert.equal((await publish('x')).status, 'uncertain', JSON.stringify(reply));
  }
});

test('envoi du fichier refusé : échec net, aucun post créé', async () => {
  overrides.push({ match: /PUT \/li-image/, reply: () => 'cut' });
  const target = await publish('x', [await picture()]);
  assert.equal(target.status, 'failed');
  assert.match(target.message!, /Rien n'a été publié/);
  assert.equal(sentPost(), undefined);
});

test('refus de LinkedIn : son message est transmis', async () => {
  overrides.push({ match: /rest\/posts/, reply: () => [422, { status: 422, code: 'UNPROCESSABLE_ENTITY', message: 'Contenu en double' }] });
  const target = await publish('x');
  assert.equal(target.status, 'failed');
  assert.match(target.message!, /Contenu en double/);
});

test('règles vérifiées avant de programmer', async () => {
  const [image, mov, mp4] = [await picture(), await clip('qt  '), await clip('isom')];
  const plan = (content: string, mediaIds: string[] = []) => () =>
    posts.createPost({ accountIds: [account().id], content, mediaIds, scheduledFor: new Date(Date.now() + 3600_000).toISOString() }, 't');
  assert.throws(plan(''), /besoin de texte/);
  assert.throws(plan('x'.repeat(3001)), /3000/);
  assert.throws(plan('x', [mov]), /MP4/);
  assert.throws(plan('x', [mp4, image]), /une seule vidéo/);
  assert.throws(plan('x', Array(21).fill(image)), /20 images/);
});

test('statistiques : non lues, et jamais affichées comme zéro', async () => {
  assert.deepEqual((await inbox.syncAccount(account().id)).problems, []);
  assert.equal(calls.length, 0);
  const row = inbox.getStats().find((a) => a.platform === 'linkedin')! as any;
  assert.deepEqual([row.posts, row.followers], [null, null]);
});

test('accès révoqué ou expiré : compte à reconnecter, rien n’est publié', async () => {
  overrides.push({ match: /rest\/posts/, reply: () => [401, { status: 401, code: 'REVOKED_ACCESS_TOKEN', message: 'Revoked' }] });
  assert.equal((await publish('x')).status, 'failed');
  assert.equal(account().needsReconnect, true);
  overrides.length = 0;
  await connect();
  assert.equal(account().needsReconnect, false);

  const post = draft('x');
  run('UPDATE accounts SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), account().id);
  calls.length = 0;
  const target = (await posts.publishPost(post.id)).targets[0]!;
  assert.equal(target.status, 'failed');
  assert.match(target.message!, /Reconnecte/);
  assert.equal(calls.length, 0);
  assert.equal(account().needsReconnect, true);
});
