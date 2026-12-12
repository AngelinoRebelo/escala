import { readJsonBody, requireUser } from '../../lib/auth-server.js';
import { MAX_IMAGES, MAX_TEXT_CHARS, buildMessages, callGroq, normalizeAiResult } from '../../lib/escala-ia.js';

/**
 * POST { year, month (0-11), scheduleType, agents: [..], text? | images?: [dataUrl jpeg/png] }
 * → { days: { 'AAAA-MM-DD': [a, b] }, warnings: [] }
 * Só editor/admin. Não grava nada: a prévia e a confirmação acontecem na tela.
 */

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 6;
const rateMap = new Map();

function isRateLimited(key) {
    const now = Date.now();
    const rec = rateMap.get(key);
    if (!rec || now > rec.resetAt) {
        rateMap.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
        return false;
    }
    rec.count += 1;
    return rec.count > RATE_MAX;
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Método não permitido.' });
    }

    const caller = await requireUser(req, res, { roles: ['editor', 'admin'] });
    if (!caller) return;

    if (isRateLimited(caller.verified.uid)) {
        return res.status(429).json({ error: 'Muitas importações seguidas. Aguarde um minuto.' });
    }

    const body = await readJsonBody(req);
    const year = Number(body?.year);
    const month = Number(body?.month);
    const scheduleType = String(body?.scheduleType || '');
    const isoOrNull = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    const startDate = isoOrNull(body?.startDate);
    const endDate = isoOrNull(body?.endDate);
    const agents = Array.isArray(body?.agents)
        ? body.agents.map((a) => String(a).trim()).filter((a) => a && a.length <= 40 && a !== 'ESCALA').slice(0, 60)
        : [];
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const images = Array.isArray(body?.images)
        ? body.images.filter((u) => typeof u === 'string' && /^data:image\/(jpeg|png);base64,/.test(u)).slice(0, MAX_IMAGES)
        : [];

    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 0 || month > 11) {
        return res.status(400).json({ error: 'Período inválido.' });
    }
    if (agents.length === 0) return res.status(400).json({ error: 'Lista de agentes ausente.' });
    if (!text && images.length === 0) return res.status(400).json({ error: 'Nenhum conteúdo para ler.' });
    if (text.length > MAX_TEXT_CHARS) return res.status(413).json({ error: 'Documento muito grande. Envie menos páginas.' });

    const useImages = images.length > 0;
    try {
        const messages = buildMessages({
            agents, year, month, startDate, endDate, scheduleType,
            text: useImages ? '' : text,
            images: useImages ? images : null
        });
        const parsed = await callGroq({ messages, vision: useImages });
        const result = normalizeAiResult(parsed, agents, { year, month, startDate, endDate });
        return res.status(200).json({ ...result, mode: useImages ? 'imagem' : 'texto' });
    } catch (error) {
        return res.status(error?.status || 500).json({ error: error?.message || 'Erro ao ler a escala.' });
    }
}
