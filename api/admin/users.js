import { isClaimsSyncEnabled, syncRoleClaim } from '../../lib/firebase-claims.js';
import {
    FIREBASE_PROJECT_ID,
    extractBearerToken,
    formatPresetUsersForVercel,
    getServerTursoClient,
    mapDbUserRow,
    normalizeText,
    parseAdminUsersEnv,
    parsePresetUsersEnv,
    readJsonBody,
    resolveEmailFromInput,
    resolveUserAuthorization,
    toUsernameSlug,
    VALID_ROLES,
    verifyFirebaseIdToken
} from '../../lib/auth-server.js';

async function requireAdmin(req, res) {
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
    if (!authInfo.authorized || !authInfo.isAdmin) {
        res.status(403).json({ error: 'Acesso restrito a administradores.' });
        return null;
    }

    return { verified, authInfo };
}

async function syncClaimSafely(uid, role) {
    if (!uid || !isClaimsSyncEnabled()) return;
    try {
        // currentRole desconhecido aqui: força a gravação.
        await syncRoleClaim({ uid, projectId: FIREBASE_PROJECT_ID, currentRole: '__unknown__', desiredRole: role });
    } catch (err) {
        console.error('Erro ao atualizar perfil no Firebase:', err);
    }
}

export default async function handler(req, res) {
    const caller = await requireAdmin(req, res);
    if (!caller) return;

    const turso = await getServerTursoClient();
    const serverDbEnabled = Boolean(turso);
    const presetUsers = parsePresetUsersEnv();
    const adminUsers = parseAdminUsersEnv();

    try {
        if (req.method === 'GET') {
            let dbUsers = [];
            if (turso) {
                const result = await turso.execute('SELECT * FROM authorized_users ORDER BY id DESC');
                dbUsers = result.rows.map(mapDbUserRow);
            }

            const seenEmails = new Set(dbUsers.map((u) => u.email));
            const merged = [...dbUsers];
            presetUsers.forEach((p) => {
                if (!seenEmails.has(p.email)) {
                    merged.push(p);
                }
            });

            return res.status(200).json({
                serverDbEnabled,
                adminUsers,
                presetUsers,
                users: merged,
                vercelPresetValue: formatPresetUsersForVercel(merged)
            });
        }

        if (!turso) {
            return res.status(503).json({
                error: 'Banco de usuários não configurado nas variáveis do servidor.',
                serverDbEnabled: false
            });
        }

        const body = await readJsonBody(req);

        if (req.method === 'POST') {
            const displayName = String(body?.displayName || '').trim();
            const rawEmail = String(body?.email || '').trim();
            const requestedRole = String(body?.role || 'viewer').trim().toLowerCase();
            const role = VALID_ROLES.has(requestedRole) ? requestedRole : 'viewer';

            if (!displayName) {
                return res.status(400).json({ error: 'Informe o nome autorizado.' });
            }

            const email = resolveEmailFromInput(displayName, rawEmail);
            if (!email || !email.includes('@')) {
                return res.status(400).json({ error: 'Não foi possível gerar um identificador de login válido.' });
            }

            const normalizedName = normalizeText(displayName);
            const username = toUsernameSlug(rawEmail && !rawEmail.includes('@') ? rawEmail : displayName);

            const existing = await turso.execute({
                sql: 'SELECT id FROM authorized_users WHERE lower(email) = ? LIMIT 1',
                args: [email]
            });
            if (existing.rows.length > 0) {
                return res.status(409).json({ error: 'Já existe um usuário pré-cadastrado com este e-mail/identificador.' });
            }

            await turso.execute({
                sql: `INSERT INTO authorized_users
                      (display_name, normalized_name, email, username, role, active, registered, created_by)
                      VALUES (?, ?, ?, ?, ?, 1, 0, ?)`,
                args: [displayName, normalizedName, email, username, role, caller.verified.email]
            });

            const createdRes = await turso.execute({
                sql: 'SELECT * FROM authorized_users WHERE lower(email) = ? LIMIT 1',
                args: [email]
            });
            const createdUser = createdRes.rows[0] ? mapDbUserRow(createdRes.rows[0]) : null;
            return res.status(201).json({ user: createdUser });
        }

        if (req.method === 'PATCH') {
            const id = Number(body?.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ error: 'ID de usuário inválido.' });
            }

            const existingRes = await turso.execute({
                sql: 'SELECT * FROM authorized_users WHERE id = ? LIMIT 1',
                args: [id]
            });
            if (existingRes.rows.length === 0) {
                return res.status(404).json({ error: 'Usuário não encontrado.' });
            }
            const current = mapDbUserRow(existingRes.rows[0]);

            const nextRole = body?.role !== undefined
                ? (VALID_ROLES.has(String(body.role).toLowerCase()) ? String(body.role).toLowerCase() : current.role)
                : current.role;
            const nextActive = body?.active !== undefined ? Boolean(body.active) : current.active;
            const nextName = body?.displayName !== undefined && String(body.displayName).trim()
                ? String(body.displayName).trim()
                : current.displayName;

            await turso.execute({
                sql: `UPDATE authorized_users
                      SET display_name = ?, normalized_name = ?, role = ?, active = ?
                      WHERE id = ?`,
                args: [nextName, normalizeText(nextName), nextRole, nextActive ? 1 : 0, id]
            });

            const updatedRes = await turso.execute({
                sql: 'SELECT * FROM authorized_users WHERE id = ? LIMIT 1',
                args: [id]
            });
            const updatedUser = mapDbUserRow(updatedRes.rows[0]);
            await syncClaimSafely(updatedUser.firebaseUid, updatedUser.active ? updatedUser.role : null);
            return res.status(200).json({ user: updatedUser });
        }

        if (req.method === 'DELETE') {
            const id = Number(body?.id ?? req.query?.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ error: 'ID de usuário inválido.' });
            }

            const toDelete = await turso.execute({
                sql: 'SELECT * FROM authorized_users WHERE id = ? LIMIT 1',
                args: [id]
            });
            await turso.execute({
                sql: 'DELETE FROM authorized_users WHERE id = ?',
                args: [id]
            });
            if (toDelete.rows[0]) {
                await syncClaimSafely(mapDbUserRow(toDelete.rows[0]).firebaseUid, null);
            }
            return res.status(200).json({ deleted: true, id });
        }

        res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
        return res.status(405).json({ error: 'Método não permitido.' });
    } catch (error) {
        console.error('Erro em /api/admin/users:', error);
        return res.status(500).json({ error: 'Erro interno ao gerenciar usuários.' });
    }
}
