import { open } from 'node:fs/promises';
import { config } from '../config.ts';
import { UnavailableError, UserError } from '../errors.ts';
import { call } from './http.ts';
import type { Provider, PublishMedia, Session } from './types.ts';

const NET = 'LinkedIn';
// « Share on LinkedIn » n'accorde que l'écriture : ni statistiques, ni commentaires, ni état d'un média envoyé.
const SCOPES = ['openid', 'profile', 'w_member_social'];
const MAX_TEXT = 3000;
const MAX_IMAGES = 20;
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

const rest = (s: Session, path: string, json: unknown, options: { commits?: boolean; idHeader?: string; emptyOk?: boolean } = {}) =>
  call(NET, `${config.urls.linkedin}/rest/${path}`, {
    json, token: s.token, headers: { 'linkedin-version': config.linkedin.version, 'x-restli-protocol-version': '2.0.0' }, ...options,
  });

/**
 * LinkedIn lit le texte dans son format « little » : sans échappement, une parenthèse ou un tiret bas
 * peut le faire refuser ou le couper. Les hashtags gardent leur lien.
 */
export function littleText(text: string): string {
  const escape = (s: string) => s.replace(/[|{}@[\]()<>#\\*_~]/g, '\\$&');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(/(?<![\p{L}\p{N}\p{M}_&/#])#([\p{N}_]*\p{L}[\p{L}\p{N}\p{M}_]*)/gu)) {
    out += `${escape(text.slice(last, m.index))}{hashtag|\\#|${escape(m[1]!)}}`;
    last = m.index + m[0].length;
  }
  return out + escape(text.slice(last));
}

/** Envoie des octets avant toute publication : un échec ici ne laisse aucun doute, rien n'est en ligne. */
async function put(url: string, body: Buffer, headers: Record<string, string>): Promise<Response> {
  const response = await fetch(url, { method: 'PUT', body: new Uint8Array(body), headers, signal: AbortSignal.timeout(10 * 60_000) }).catch(() => null);
  if (response?.ok) return response;
  const text = `LinkedIn n'a pas reçu le fichier (${response?.status ?? 'connexion coupée'}). Rien n'a été publié.`;
  throw !response || response.status >= 500 || response.status === 429 ? new UnavailableError(text, 502) : new UserError(text, 502);
}

async function read(path: string, start: number, length: number): Promise<Buffer> {
  const file = await open(path);
  try {
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, start);
    return buffer;
  } finally {
    await file.close();
  }
}

async function uploadImage(s: Session, owner: string, image: PublishMedia): Promise<string> {
  const { value } = await rest(s, 'images?action=initializeUpload', { initializeUploadRequest: { owner } });
  await put(value.uploadUrl, await read(image.path, 0, image.bytes), { authorization: `Bearer ${s.token}`, 'content-type': image.mime });
  return value.image;
}

async function uploadVideo(s: Session, owner: string, video: PublishMedia): Promise<string> {
  const { value } = await rest(s, 'videos?action=initializeUpload', {
    initializeUploadRequest: { owner, fileSizeBytes: video.bytes, uploadCaptions: false, uploadThumbnail: false },
  });
  const uploadedPartIds: string[] = [];
  for (const { uploadUrl, firstByte, lastByte } of value.uploadInstructions) {
    const response = await put(uploadUrl, await read(video.path, firstByte, lastByte - firstByte + 1), { 'content-type': 'application/octet-stream' });
    const part = response.headers.get('etag');
    if (!part) throw new UserError("LinkedIn n'a pas confirmé l'envoi de la vidéo. Rien n'a été publié.", 502);
    uploadedPartIds.push(part);
  }
  await rest(s, 'videos?action=finalizeUpload', { finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken ?? '', uploadedPartIds } }, { emptyOk: true });
  return value.video;
}

/** Publie sur le profil personnel. Une page d'entreprise demande un accès que LinkedIn n'accorde que sur dossier. */
export const linkedin: Provider = {
  label: NET,
  configured: () => Boolean(config.linkedin.id && config.linkedin.secret),

  authorizeUrl(state, redirectUri) {
    return `https://www.linkedin.com/oauth/v2/authorization?${new URLSearchParams({
      response_type: 'code', client_id: config.linkedin.id, redirect_uri: redirectUri, state, scope: SCOPES.join(' '),
    })}`;
  },

  // Pas de refresh : LinkedIn réserve le renouvellement automatique à certains partenaires. Le jeton vaut 60 jours.
  async exchange(code, redirectUri) {
    const r = await call(NET, `${config.urls.linkedinAuth}/oauth/v2/accessToken`, {
      form: { grant_type: 'authorization_code', code, client_id: config.linkedin.id, client_secret: config.linkedin.secret, redirect_uri: redirectUri },
    });
    const me = await call(NET, `${config.urls.linkedin}/v2/userinfo`, { token: r.access_token });
    return [{
      externalId: me.sub, username: me.name, avatarUrl: me.picture, accessToken: r.access_token,
      expiresAt: new Date(Date.now() + r.expires_in * 1000).toISOString(),
    }];
  },

  validate({ content, media }) {
    if (!content.trim() && !media.length) throw new UserError('Un post LinkedIn a besoin de texte ou de médias.');
    if (content.length > MAX_TEXT) throw new UserError(`Le texte LinkedIn est limité à ${MAX_TEXT} caractères.`);
    const video = media.find((m) => m.type === 'video');
    if (video && media.length > 1) throw new UserError('Sur LinkedIn, un post contient soit une seule vidéo, soit des images.');
    if (video && video.mime !== 'video/mp4') throw new UserError('LinkedIn n’accepte que les vidéos MP4 : convertis ce fichier MOV.');
    if (video && video.bytes > MAX_VIDEO_BYTES) throw new UserError('LinkedIn accepte les vidéos jusqu’à 500 Mo.');
    if (media.length > MAX_IMAGES) throw new UserError(`${MAX_IMAGES} images au maximum sur LinkedIn.`);
  },

  async publish(s, { content, media }) {
    const author = `urn:li:person:${s.externalId}`;
    const video = media[0]?.type === 'video';
    const ids: string[] = [];
    for (const m of media) ids.push(await (video ? uploadVideo : uploadImage)(s, author, m));

    const { id } = await rest(s, 'posts', {
      author, commentary: littleText(content), visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(ids.length > 1 ? { content: { multiImage: { images: ids.map((image) => ({ id: image })) } } } : ids.length ? { content: { media: { id: ids[0] } } } : {}),
      lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
    }, { commits: true, idHeader: 'x-restli-id' });
    return {
      externalId: id, url: `https://www.linkedin.com/feed/update/${id}/`,
      message: video ? 'LinkedIn a accepté le post et prépare la vidéo : elle peut mettre quelques minutes à apparaître.' : undefined,
    };
  },
};
