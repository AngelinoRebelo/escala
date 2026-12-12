import { isClaimsSyncEnabled, syncRoleClaim } from '../../lib/firebase-claims.js';
import {
    FIREBASE_PROJECT_ID,
    extractBearerToken,
    getServerTursoClient,
    readJsonBody,
    resolveUserAuthorization,
    verifyFirebaseIdToken
} from '../../lib/auth-server.js';

export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ error: 'Método não permitido.' });
    }

    const token = extractBearerToken(req);
    if (!token) {
        return res.status(401).json({ error: 'Sessão não autenticada.' });
    }

    try {
        const verified = await verifyFirebaseIdToken(token);
        const authInfo = await resolveUserAuthorization(verified.email);

        if (req.method === 'POST') {
            const body = await readJsonBody(req);
            if (body?.markRegistered === true && authInfo.serverDbEnabled && authInfo.authorized) {
                const turso = await getServerTursoClient();
                await turso?.execute({
                    sql: `UPDATE authorized_users
                          SET registered = 1,
                              firebase_uid = COALESCE(firebase_uid, ?),
                              registered_at = COALESCE(registered_at, CURRENT_TIMESTAMP)
                          WHERE lower(email) = ?`,
                    args: [verified.uid, verified.email]
                });
            }
        }

        // Mantém o perfil no token do Firebase para as regras do Firestore.
        let claimsUpdated = false;
        if (isClaimsSyncEnabled()) {
            try {
                claimsUpdated = await syncRoleClaim({
                    uid: verified.uid,
                    projectId: FIREBASE_PROJECT_ID,
                    currentRole: verified.role,
                    desiredRole: authInfo.authorized ? authInfo.role : null
                });
            } catch (err) {
                console.error('Erro ao sincronizar perfil no Firebase:', err);
            }
        }

        return res.status(200).json({
            ...authInfo,
            claimsSync: isClaimsSyncEnabled(),
            claimsUpdated,
            uid: verified.uid,
            email: verified.email
        });
    } catch (error) {
        return res.status(401).json({ error: error?.message || 'Sessão inválida.' });
    }
}
