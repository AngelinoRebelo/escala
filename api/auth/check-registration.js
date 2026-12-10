import {
    getServerTursoClient,
    isAdminEnvMatch,
    mapDbUserRow,
    matchesIdentifier,
    parseAdminUsersEnv,
    parsePresetUsersEnv,
    readJsonBody,
    toUsernameSlug,
    SHORT_EMAIL_DOMAIN
} from '../../lib/auth-server.js';

const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;

function isRateLimited(ip) {
    const now = Date.now();
    const record = rateLimitMap.get(ip);
    if (!record || now > record.resetAt) {
        rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
        return false;
    }
    record.count += 1;
    return record.count > RATE_LIMIT_MAX;
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Método não permitido.' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    if (isRateLimited(ip)) {
        return res.status(429).json({ error: 'Muitas tentativas. Aguarde um minuto e tente novamente.' });
    }

    try {
        const body = await readJsonBody(req);
        const identifier = String(body?.identifier || '').trim();
        if (!identifier) {
            return res.status(400).json({ error: 'Informe um nome ou e-mail.' });
        }

        const adminEntries = parseAdminUsersEnv();
        const presetUsers = parsePresetUsersEnv();
        const turso = await getServerTursoClient();
        const serverDbEnabled = Boolean(turso);

        const lowerIdentifier = identifier.toLowerCase();
        const slugIdentifier = toUsernameSlug(identifier);
        const candidateEmail = lowerIdentifier.includes('@')
            ? lowerIdentifier
            : (slugIdentifier ? `${slugIdentifier}@${SHORT_EMAIL_DOMAIN}` : '');

        if (isAdminEnvMatch(candidateEmail, adminEntries) || adminEntries.some((a) => !a.includes('@') && toUsernameSlug(a) === slugIdentifier)) {
            const matchedAdminEmail = lowerIdentifier.includes('@')
                ? lowerIdentifier
                : (adminEntries.find((a) => a.includes('@') && a.split('@')[0] === slugIdentifier) || candidateEmail);
            return res.status(200).json({
                found: true,
                allowed: true,
                blocked: false,
                registered: true,
                email: matchedAdminEmail,
                displayName: matchedAdminEmail.split('@')[0],
                role: 'admin',
                serverDbEnabled
            });
        }

        if (turso) {
            const result = await turso.execute('SELECT * FROM authorized_users ORDER BY id DESC');
            const rows = result.rows.map(mapDbUserRow);
            const match = rows.find((u) => matchesIdentifier(u, identifier));
            if (match) {
                return res.status(200).json({
                    found: true,
                    allowed: match.active,
                    blocked: !match.active,
                    registered: match.registered,
                    email: match.email,
                    displayName: match.displayName,
                    role: match.role,
                    serverDbEnabled: true
                });
            }
        }

        const presetMatch = presetUsers.find((u) => matchesIdentifier(u, identifier));
        if (presetMatch) {
            return res.status(200).json({
                found: true,
                allowed: true,
                blocked: false,
                registered: false,
                email: presetMatch.email,
                displayName: presetMatch.displayName,
                role: presetMatch.role,
                serverDbEnabled
            });
        }

        return res.status(200).json({
            found: false,
            allowed: false,
            blocked: false,
            registered: false,
            email: candidateEmail,
            displayName: '',
            role: 'viewer',
            serverDbEnabled
        });
    } catch (error) {
        console.error('Erro em check-registration:', error);
        return res.status(500).json({ error: 'Erro ao verificar pré-cadastro.' });
    }
}
