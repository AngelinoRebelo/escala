import crypto from 'crypto';
import { createClient } from '@libsql/client';

const FIREBASE_PROJECT_ID = 'escala-26e73';
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const SHORT_EMAIL_DOMAIN = 'escala.app';
const DEFAULT_ADMIN_EMAILS = ['machaddoo@gmail.com'];
const VALID_ROLES = new Set(['viewer', 'editor', 'admin']);

let cachedCerts = null;
let cachedCertsExpiresAt = 0;
let serverTursoClient = null;
let serverTursoUrl = null;
let tableInitialized = false;

export function normalizeText(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

export function toUsernameSlug(value) {
    const slug = normalizeText(value)
        .replace(/[^a-z0-9._-]+/g, '.')
        .replace(/\.+/g, '.')
        .replace(/^\.|\.$/g, '');
    return slug;
}

export function resolveEmailFromInput(displayName, rawEmail) {
    const trimmedEmail = String(rawEmail || '').trim().toLowerCase();
    if (trimmedEmail && trimmedEmail.includes('@')) {
        return trimmedEmail;
    }
    const slug = toUsernameSlug(trimmedEmail || displayName);
    return slug ? `${slug}@${SHORT_EMAIL_DOMAIN}` : '';
}

export function parseAdminUsersEnv() {
    const raw = process.env.ADMIN_USERS || process.env.ADMIN_EMAIL || '';
    const entries = raw
        .split(/[,\n]+/)
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);

    if (entries.length === 0) {
        return [...DEFAULT_ADMIN_EMAILS];
    }
    return entries;
}

export function isAdminEnvMatch(email, adminEntries) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail) return false;
    return adminEntries.some((entry) => {
        if (entry.includes('@')) return normalizedEmail === entry;
        const slug = toUsernameSlug(entry);
        return slug && normalizedEmail === `${slug}@${SHORT_EMAIL_DOMAIN}`;
    });
}

export function parsePresetUsersEnv() {
    const raw = process.env.PRESET_USERS || '';
    const lines = raw
        .split(/[,\n]+/)
        .map((item) => item.trim())
        .filter(Boolean);

    const parsed = [];
    for (const line of lines) {
        const parts = line.includes('|')
            ? line.split('|').map((p) => p.trim())
            : line.split(':').map((p) => p.trim());

        let displayName = '';
        let email = '';
        let role = 'viewer';

        if (parts.length >= 2) {
            if (parts[0].includes('@') && !parts[1].includes('@')) {
                email = parts[0].toLowerCase();
                displayName = parts[1];
                if (parts[2] && VALID_ROLES.has(parts[2].toLowerCase())) {
                    role = parts[2].toLowerCase();
                }
            } else {
                displayName = parts[0];
                email = resolveEmailFromInput(parts[0], parts[1]);
                if (parts[2] && VALID_ROLES.has(parts[2].toLowerCase())) {
                    role = parts[2].toLowerCase();
                }
            }
        } else if (line.includes('@')) {
            email = line.toLowerCase();
            displayName = email.split('@')[0].replace(/[._-]+/g, ' ').toUpperCase();
        } else {
            displayName = line;
            email = resolveEmailFromInput(line, '');
        }

        if (!email) continue;
        parsed.push({
            id: `vercel:${email}`,
            displayName: displayName || email,
            normalizedName: normalizeText(displayName || email),
            email,
            username: toUsernameSlug(displayName || email.split('@')[0]),
            role: VALID_ROLES.has(role) ? role : 'viewer',
            active: true,
            registered: false,
            source: 'vercel'
        });
    }
    return parsed;
}

async function getGooglePublicCerts() {
    const now = Date.now();
    if (cachedCerts && now < cachedCertsExpiresAt) {
        return cachedCerts;
    }

    const res = await fetch(GOOGLE_CERTS_URL);
    if (!res.ok) {
        throw new Error(`Falha ao obter chaves públicas do Firebase (${res.status}).`);
    }
    const cacheControl = res.headers.get('cache-control') || '';
    const maxAgeMatch = /max-age=(\d+)/.exec(cacheControl);
    const maxAgeMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600 * 1000;

    cachedCerts = await res.json();
    cachedCertsExpiresAt = now + maxAgeMs;
    return cachedCerts;
}

export async function verifyFirebaseIdToken(idToken) {
    if (!idToken || typeof idToken !== 'string') {
        throw new Error('Token de autenticação ausente.');
    }

    const segments = idToken.split('.');
    if (segments.length !== 3) {
        throw new Error('Token JWT inválido.');
    }

    const [headerB64, payloadB64, signatureB64] = segments;
    let header;
    let payload;
    try {
        header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
        payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
        throw new Error('Token JWT malformado.');
    }

    if (header.alg !== 'RS256' || !header.kid) {
        throw new Error('Algoritmo de token inválido.');
    }

    const certs = await getGooglePublicCerts();
    let cert = certs[header.kid];
    if (!cert) {
        cachedCertsExpiresAt = 0;
        const freshCerts = await getGooglePublicCerts();
        cert = freshCerts[header.kid];
    }
    if (!cert) {
        throw new Error('Chave de assinatura não reconhecida.');
    }

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();

    const signatureValid = verifier.verify(cert, Buffer.from(signatureB64, 'base64url'));
    if (!signatureValid) {
        throw new Error('Assinatura do token inválida.');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.aud !== FIREBASE_PROJECT_ID) {
        throw new Error('Token não pertence a este projeto.');
    }
    if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
        throw new Error('Emissor do token inválido.');
    }
    if (!payload.sub || typeof payload.sub !== 'string') {
        throw new Error('Identificador de usuário ausente no token.');
    }
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
        throw new Error('Sessão expirada. Faça login novamente.');
    }
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
        throw new Error('Token com timestamp inválido.');
    }
    if (payload.firebase?.sign_in_provider === 'anonymous') {
        throw new Error('Acesso anônimo não permitido.');
    }

    const email = String(payload.email || '').trim().toLowerCase();
    if (!email) {
        throw new Error('E-mail ausente na sessão.');
    }

    return {
        uid: payload.sub,
        email,
        name: String(payload.name || '').trim(),
        role: typeof payload.role === 'string' ? payload.role : null
    };
}

export async function getServerTursoClient() {
    const url = (process.env.TURSO_DATABASE_URL || '').trim();
    const authToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
    if (!url || !authToken) return null;

    if (!serverTursoClient || serverTursoUrl !== url) {
        serverTursoClient = createClient({ url, authToken });
        serverTursoUrl = url;
        tableInitialized = false;
    }

    if (!tableInitialized) {
        await serverTursoClient.execute(`
            CREATE TABLE IF NOT EXISTS authorized_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                display_name TEXT NOT NULL,
                normalized_name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE,
                username TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'viewer',
                active INTEGER NOT NULL DEFAULT 1,
                registered INTEGER NOT NULL DEFAULT 0,
                firebase_uid TEXT,
                created_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                registered_at DATETIME
            )
        `);
        await serverTursoClient.execute(`
            CREATE TABLE IF NOT EXISTS scale_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                filename TEXT,
                content TEXT,
                mime_type TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await serverTursoClient.execute(`
            CREATE TABLE IF NOT EXISTS schedule_backups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT,
                payload TEXT NOT NULL,
                period_count INTEGER DEFAULT 0,
                created_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await serverTursoClient.execute(`
            CREATE TABLE IF NOT EXISTS schedule_doc_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                doc_id TEXT NOT NULL,
                reason TEXT,
                payload TEXT NOT NULL,
                created_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        tableInitialized = true;
    }

    return serverTursoClient;
}

export function extractBearerToken(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
        return null;
    }
    return authHeader.slice(7).trim();
}

export function mapDbUserRow(row) {
    return {
        id: Number(row.id),
        displayName: String(row.display_name || ''),
        normalizedName: String(row.normalized_name || ''),
        email: String(row.email || '').toLowerCase(),
        username: String(row.username || ''),
        role: VALID_ROLES.has(row.role) ? row.role : 'viewer',
        active: Number(row.active) === 1,
        registered: Number(row.registered) === 1,
        firebaseUid: row.firebase_uid || null,
        createdBy: row.created_by || null,
        createdAt: row.created_at || null,
        registeredAt: row.registered_at || null,
        source: 'database'
    };
}

export function formatPresetUsersForVercel(users) {
    return users
        .filter((u) => u.active !== false && u.email)
        .map((u) => `${u.displayName}|${u.email}|${u.role || 'viewer'}`)
        .join(',');
}

export function matchesIdentifier(user, rawIdentifier) {
    const trimmed = String(rawIdentifier || '').trim().toLowerCase();
    const norm = normalizeText(rawIdentifier);
    const slug = toUsernameSlug(rawIdentifier);
    if (!trimmed && !norm) return false;
    return (
        user.email === trimmed ||
        user.normalizedName === norm ||
        user.username === slug ||
        (slug && user.email === `${slug}@${SHORT_EMAIL_DOMAIN}`)
    );
}

export async function readJsonBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string') {
        try { return JSON.parse(req.body); } catch { return {}; }
    }
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

export async function resolveUserAuthorization(email) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const adminEntries = parseAdminUsersEnv();
    const presetUsers = parsePresetUsersEnv();
    const turso = await getServerTursoClient();
    const serverDbEnabled = Boolean(turso);

    if (isAdminEnvMatch(normalizedEmail, adminEntries)) {
        return {
            authorized: true,
            isAdmin: true,
            role: 'admin',
            displayName: normalizedEmail.split('@')[0],
            email: normalizedEmail,
            active: true,
            source: 'env-admin',
            serverDbEnabled
        };
    }

    if (turso) {
        const result = await turso.execute({
            sql: 'SELECT * FROM authorized_users WHERE lower(email) = ? LIMIT 1',
            args: [normalizedEmail]
        });
        if (result.rows.length > 0) {
            const dbUser = mapDbUserRow(result.rows[0]);
            return {
                authorized: dbUser.active,
                isAdmin: dbUser.active && dbUser.role === 'admin',
                role: dbUser.role,
                displayName: dbUser.displayName,
                email: dbUser.email,
                active: dbUser.active,
                registered: dbUser.registered,
                source: 'database',
                serverDbEnabled
            };
        }
    }

    const presetMatch = presetUsers.find((u) => u.email === normalizedEmail);
    if (presetMatch) {
        return {
            authorized: true,
            isAdmin: presetMatch.role === 'admin',
            role: presetMatch.role,
            displayName: presetMatch.displayName,
            email: presetMatch.email,
            active: true,
            source: 'vercel',
            serverDbEnabled
        };
    }

    return {
        authorized: false,
        isAdmin: false,
        role: 'viewer',
        displayName: '',
        email: normalizedEmail,
        active: false,
        source: null,
        serverDbEnabled
    };
}

/**
 * Valida o Bearer token e o perfil do usuário. Responde 401/403 e retorna null se não puder.
 * `roles`: perfis aceitos (padrão: qualquer usuário autorizado).
 */
export async function requireUser(req, res, { roles = ['viewer', 'editor', 'admin'] } = {}) {
    const token = extractBearerToken(req);
    if (!token) {
        res.status(401).json({ error: 'Autenticação obrigatória.' });
        return null;
    }

    let verified;
    try {
        verified = await verifyFirebaseIdToken(token);
    } catch (err) {
        res.status(401).json({ error: err?.message || 'Token inválido.' });
        return null;
    }

    const authInfo = await resolveUserAuthorization(verified.email);
    if (!authInfo.authorized) {
        res.status(403).json({ error: 'Usuário não autorizado.' });
        return null;
    }
    if (!roles.includes(authInfo.role)) {
        res.status(403).json({ error: 'Sua conta não tem permissão para esta ação.' });
        return null;
    }

    return { verified, authInfo };
}

export { SHORT_EMAIL_DOMAIN, VALID_ROLES, FIREBASE_PROJECT_ID };

