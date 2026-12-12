import { getServerTursoClient, readJsonBody, requireUser } from '../lib/auth-server.js';

/**
 * Acesso ao Turso (arquivos, backups e histórico) feito só pelo servidor.
 * O navegador nunca recebe o token do banco.
 *
 * GET  ?action=latest-file            → qualquer usuário autorizado
 * GET  ?action=file&id=N              → qualquer usuário autorizado
 * GET  ?action=latest-backup          → qualquer usuário autorizado
 * GET  ?action=backups                → editor/admin
 * GET  ?action=backup&id=N            → editor/admin
 * POST { action: 'upload-file' }      → editor/admin
 * POST { action: 'create-backup' }    → editor/admin
 * POST { action: 'history' }          → editor/admin
 */

const EDIT_ROLES = ['editor', 'admin'];
const MAX_FILE_CHARS = 4 * 1024 * 1024; // data URL (~3 MB de arquivo); a Vercel limita o corpo a 4,5 MB
const MAX_PAYLOAD_CHARS = 4 * 1024 * 1024;

const READ_ACTIONS = {
    'latest-file': { roles: undefined },
    file: { roles: undefined },
    'latest-backup': { roles: undefined },
    backups: { roles: EDIT_ROLES },
    backup: { roles: EDIT_ROLES }
};
const WRITE_ACTIONS = new Set(['upload-file', 'create-backup', 'history']);

const toPlainRow = (row) => ({ ...row });

export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ error: 'Método não permitido.' });
    }

    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    const action = String((req.method === 'GET' ? req.query?.action : body?.action) || '');

    if (req.method === 'GET' && !READ_ACTIONS[action]) {
        return res.status(400).json({ error: 'Ação inválida.' });
    }
    if (req.method === 'POST' && !WRITE_ACTIONS.has(action)) {
        return res.status(400).json({ error: 'Ação inválida.' });
    }

    const roles = req.method === 'GET' ? READ_ACTIONS[action].roles : EDIT_ROLES;
    const caller = await requireUser(req, res, roles ? { roles } : undefined);
    if (!caller) return;

    const turso = await getServerTursoClient();
    if (!turso) {
        return res.status(503).json({ error: 'Banco de dados não configurado no servidor.' });
    }

    const userLabel = caller.verified.email || caller.verified.uid;

    try {
        if (action === 'latest-file') {
            const r = await turso.execute('SELECT id, filename, created_at FROM scale_files ORDER BY id DESC LIMIT 1');
            return res.status(200).json({ file: r.rows[0] ? toPlainRow(r.rows[0]) : null });
        }

        if (action === 'file') {
            const id = Number(req.query?.id);
            if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID inválido.' });
            const r = await turso.execute({ sql: 'SELECT id, filename, content, mime_type FROM scale_files WHERE id = ?', args: [id] });
            if (!r.rows[0]) return res.status(404).json({ error: 'Arquivo não encontrado.' });
            return res.status(200).json({ file: toPlainRow(r.rows[0]) });
        }

        if (action === 'latest-backup') {
            const r = await turso.execute('SELECT id, label, period_count, created_at FROM schedule_backups ORDER BY id DESC LIMIT 1');
            return res.status(200).json({ backup: r.rows[0] ? toPlainRow(r.rows[0]) : null });
        }

        if (action === 'backups') {
            const r = await turso.execute('SELECT id, label, period_count, created_by, created_at FROM schedule_backups ORDER BY id DESC LIMIT 30');
            return res.status(200).json({ backups: r.rows.map(toPlainRow) });
        }

        if (action === 'backup') {
            const id = Number(req.query?.id);
            if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID inválido.' });
            const r = await turso.execute({ sql: 'SELECT payload FROM schedule_backups WHERE id = ?', args: [id] });
            if (!r.rows[0]) return res.status(404).json({ error: 'Backup não encontrado.' });
            return res.status(200).json({ payload: String(r.rows[0].payload || '') });
        }

        if (action === 'upload-file') {
            const filename = String(body?.filename || '').trim().slice(0, 255);
            const content = String(body?.content || '');
            const mimeType = String(body?.mimeType || '').slice(0, 120);
            if (!filename || !content.startsWith('data:')) return res.status(400).json({ error: 'Arquivo inválido.' });
            if (content.length > MAX_FILE_CHARS) return res.status(413).json({ error: 'Arquivo muito grande (limite ~3 MB).' });
            await turso.execute({
                sql: 'INSERT INTO scale_files (filename, content, mime_type) VALUES (?, ?, ?)',
                args: [filename, content, mimeType]
            });
            return res.status(201).json({ ok: true });
        }

        if (action === 'create-backup') {
            const label = String(body?.label || '').slice(0, 200);
            const payload = String(body?.payload || '');
            const periodCount = Number(body?.periodCount) || 0;
            if (!payload) return res.status(400).json({ error: 'Backup vazio.' });
            if (payload.length > MAX_PAYLOAD_CHARS) return res.status(413).json({ error: 'Backup muito grande.' });
            try { JSON.parse(payload); } catch { return res.status(400).json({ error: 'Backup não é JSON válido.' }); }
            await turso.execute({
                sql: 'INSERT INTO schedule_backups (label, payload, period_count, created_by) VALUES (?, ?, ?, ?)',
                args: [label, payload, periodCount, userLabel]
            });
            return res.status(201).json({ ok: true });
        }

        if (action === 'history') {
            const docId = String(body?.docId || '').slice(0, 200);
            const reason = String(body?.reason || '').slice(0, 200);
            const payload = String(body?.payload || '');
            if (!docId || !payload) return res.status(400).json({ error: 'Dados incompletos.' });
            if (payload.length > MAX_PAYLOAD_CHARS) return res.status(413).json({ error: 'Registro muito grande.' });
            await turso.execute({
                sql: 'INSERT INTO schedule_doc_history (doc_id, reason, payload, created_by) VALUES (?, ?, ?, ?)',
                args: [docId, reason, payload, userLabel]
            });
            return res.status(201).json({ ok: true });
        }

        return res.status(400).json({ error: 'Ação inválida.' });
    } catch (error) {
        console.error(`Erro em /api/data (${action}):`, error);
        return res.status(500).json({ error: 'Erro interno no banco de dados.' });
    }
}
