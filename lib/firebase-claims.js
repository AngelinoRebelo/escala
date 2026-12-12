import crypto from 'crypto';

/**
 * Grava o perfil do usuário (viewer/editor/admin) como custom claim no Firebase Auth,
 * para que as regras do Firestore possam bloquear gravações de quem não é editor.
 *
 * Usa a REST API do Identity Toolkit com a conta de serviço em FIREBASE_SERVICE_ACCOUNT
 * (JSON da chave, cru ou em base64). Sem essa variável, nada é feito.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform';

let cachedAccessToken = null;
let cachedAccessTokenExpiresAt = 0;

function readServiceAccount() {
    const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
    if (!raw) return null;
    try {
        const json = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
        const parsed = JSON.parse(json);
        if (!parsed.client_email || !parsed.private_key) return null;
        return parsed;
    } catch {
        console.error('FIREBASE_SERVICE_ACCOUNT inválida (esperado JSON da chave ou base64 dele).');
        return null;
    }
}

export function isClaimsSyncEnabled() {
    return Boolean(readServiceAccount());
}

async function getAccessToken(sa) {
    const now = Math.floor(Date.now() / 1000);
    if (cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt) return cachedAccessToken;

    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
        iss: sa.client_email,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat: now,
        exp: now + 3600
    })).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const signature = signer.sign(sa.private_key).toString('base64url');

    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${header}.${claims}.${signature}`
        })
    });
    if (!res.ok) throw new Error(`Falha ao autenticar conta de serviço (${res.status}).`);
    const data = await res.json();
    cachedAccessToken = data.access_token;
    cachedAccessTokenExpiresAt = Date.now() + (Number(data.expires_in || 3600) - 120) * 1000;
    return cachedAccessToken;
}

/**
 * Garante que o token do usuário carregue { role } (ou nenhum role, se não autorizado).
 * Retorna true se a claim mudou (o cliente deve renovar o ID token).
 */
export async function syncRoleClaim({ uid, projectId, currentRole, desiredRole }) {
    const sa = readServiceAccount();
    if (!sa || !uid) return false;
    const normalizedDesired = desiredRole || null;
    if ((currentRole || null) === normalizedDesired) return false;

    const accessToken = await getAccessToken(sa);
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:update`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
            localId: uid,
            customAttributes: JSON.stringify(normalizedDesired ? { role: normalizedDesired } : {})
        })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Falha ao gravar perfil no Firebase (${res.status}): ${text.slice(0, 200)}`);
    }
    return true;
}
