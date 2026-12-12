/**
 * Importação de escala por IA (Groq): monta o pedido, chama a API e valida a resposta.
 * A IA só SUGERE; quem confirma é a pessoa, numa prévia na tela.
 */

const GROQ_URL = process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1/chat/completions';
// Testados em 2026-12 com a chave do projeto. A Groq troca modelos de tempos em tempos:
// se um sumir, defina GROQ_MODEL_TEXT / GROQ_MODEL_VISION na Vercel (sem mexer no código).
const DEFAULT_MODEL_TEXT = 'qwen/qwen3.8-27b';
const DEFAULT_MODEL_VISION = 'qwen/qwen3.8-27b';
const REQUEST_TIMEOUT_MS = 45_000;

export const TEAMS = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA'];
const TEAM_ALIASES = { ALFA: 'ALPHA', ALPHA: 'ALPHA', BRAVO: 'BRAVO', CHARLIE: 'CHARLIE', CHARLEY: 'CHARLIE', DELTA: 'DELTA' };

/** Converte "Alfa", "alpha", "Equipe Bravo"… para ALPHA/BRAVO/CHARLIE/DELTA ('' se não reconhecer). */
export function normalizeTeam(raw) {
    const words = normalizeName(raw).split(' ');
    for (const w of words) if (TEAM_ALIASES[w]) return TEAM_ALIASES[w];
    return '';
}

export const MAX_IMAGES = 5;
export const MAX_TEXT_CHARS = 60_000;

const TYPE_HINTS = {
    ordinaria: 'Escala ordinária: normalmente todos os dias do mês, 2 agentes por dia.',
    ordinaria_nelson: 'Escala ordinária: normalmente todos os dias do mês, 2 agentes por dia.',
    fimdesemana: 'Escala de fim de semana/feriado: só sábados, domingos e feriados, 2 agentes por dia.',
    extraordinaria_viagem: 'Escala extraordinária de viagem: apenas as datas específicas listadas, 2 agentes por data.'
};

const MONTHS_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

export const stripAccents = (value) =>
    String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '');

export const normalizeName = (value) =>
    stripAccents(value).toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

function levenshtein(a, b) {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
        }
    }
    return dp[a.length][b.length];
}

/** Casa um nome lido pela IA com a lista oficial de agentes. */
export function matchAgentName(raw, agents) {
    const wanted = normalizeName(raw);
    if (!wanted) return { name: '', status: 'empty' };

    const table = agents.map((name) => ({ name, key: normalizeName(name) }));

    const exact = table.find((a) => a.key === wanted);
    if (exact) return { name: exact.name, status: 'exact' };

    // "JOAO" ou "PEDRO" para "JOÃO PEDRO" só vale se for inequívoco
    const partial = table.filter((a) => a.key.split(' ').includes(wanted) || wanted.split(' ').includes(a.key));
    if (partial.length === 1) return { name: partial[0].name, status: 'fuzzy' };

    // Abreviações: "EDU" → EDUARDO (só com 3+ letras e um único candidato)
    if (wanted.length >= 3) {
        const prefix = table.filter((a) => a.key.startsWith(wanted));
        if (prefix.length === 1) return { name: prefix[0].name, status: 'fuzzy' };
    }

    const scored = table
        .map((a) => ({ ...a, dist: levenshtein(wanted, a.key) }))
        .sort((x, y) => x.dist - y.dist);
    const best = scored[0];
    const tolerance = wanted.length <= 4 ? 1 : 2;
    if (best && best.dist <= tolerance && (!scored[1] || scored[1].dist > best.dist)) {
        return { name: best.name, status: 'fuzzy' };
    }
    return { name: '', status: 'unknown' };
}

const isValidISODate = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/**
 * Valida o JSON devolvido pela IA. Retorna { days: {data: [a, b]}, warnings: [] }.
 * Nomes fora da lista viram '' e geram aviso; datas inválidas são descartadas.
 */
export function normalizeAiResult(parsed, agents, { year, month, startDate, endDate } = {}) {
    const warnings = [];
    const days = {};
    const teams = {};
    const rawDays = parsed && typeof parsed === 'object' ? (parsed.dias || parsed.days || {}) : {};

    if (!rawDays || typeof rawDays !== 'object' || Array.isArray(rawDays)) {
        return { days, teams, warnings: ['A IA não devolveu nenhum dia em formato reconhecível.'] };
    }

    for (const [date, value] of Object.entries(rawDays)) {
        if (!isValidISODate(date)) {
            warnings.push(`Data ignorada (formato inválido): "${String(date).slice(0, 30)}".`);
            continue;
        }
        let rawTeam = '';
        let list;
        if (Array.isArray(value)) list = value;
        else if (value && typeof value === 'object') {
            rawTeam = value.equipe || value.team || '';
            list = Array.isArray(value.agentes) ? value.agentes : Object.entries(value).filter(([k]) => !['equipe', 'team', 'agentes'].includes(k)).map(([, v]) => v);
        } else list = [value];
        if (rawTeam) {
            const team = normalizeTeam(rawTeam);
            if (team) teams[date] = team;
        }
        const names = [];
        for (const raw of list.slice(0, 2)) {
            const match = matchAgentName(raw, agents);
            if (match.status === 'unknown') {
                warnings.push(`${date.split('-').reverse().join('/')}: nome não reconhecido "${String(raw).slice(0, 40)}" (deixei em branco).`);
            } else if (match.status === 'fuzzy') {
                warnings.push(`${date.split('-').reverse().join('/')}: "${String(raw).slice(0, 40)}" interpretado como ${match.name}.`);
            }
            names.push(match.name);
        }
        while (names.length < 2) names.push('');
        if (names.every((n) => !n) && !teams[date]) continue;
        days[date] = names;
    }

    const rawTeams = parsed && typeof parsed === 'object' ? (parsed.equipes || parsed.teams) : null;
    if (rawTeams && typeof rawTeams === 'object' && !Array.isArray(rawTeams)) {
        for (const [date, raw] of Object.entries(rawTeams)) {
            if (!isValidISODate(date)) continue;
            const team = normalizeTeam(raw);
            if (team) {
                teams[date] = team;
                if (!days[date]) days[date] = ['', ''];
            }
        }
    }

    if (startDate && endDate) {
        const toMs = (iso) => Date.parse(`${iso}T00:00:00Z`);
        const slack = 3 * 86_400_000;
        const outside = Object.keys(days).filter((d) => toMs(d) < toMs(startDate) - slack || toMs(d) > toMs(endDate) + slack);
        if (outside.length > 0) {
            warnings.push(`${outside.length} data(s) fora do período desta escala (${startDate.split('-').reverse().join('/')} a ${endDate.split('-').reverse().join('/')}), ex.: ${outside[0].split('-').reverse().join('/')}. Confira se o arquivo é do período certo.`);
        }
    } else if (Number.isInteger(year) && Number.isInteger(month)) {
        const outside = Object.keys(days).filter((d) => {
            const [y, m] = d.split('-').map(Number);
            const diff = (y - year) * 12 + (m - 1 - month);
            return Math.abs(diff) > 1;
        });
        if (outside.length > 0) {
            warnings.push(`${outside.length} data(s) bem fora do período selecionado (ex.: ${outside[0]}). Confira o mês/ano.`);
        }
    }

    if (parsed && Array.isArray(parsed.observacoes)) {
        parsed.observacoes.slice(0, 5).forEach((o) => warnings.push(`IA: ${String(o).slice(0, 200)}`));
    }
    return { days, teams, warnings };
}

export function buildMessages({ agents, year, month, startDate, endDate, scheduleType, text, images }) {
    const monthName = MONTHS_PT[month] || '';
    const system = [
        'Você lê escalas de plantão (calendários ou tabelas) e as converte em JSON.',
        `Os únicos nomes de agentes válidos são: ${agents.join(', ')}.`,
        'Cada dia tem no máximo 2 agentes. Use exatamente a grafia da lista; se um nome estiver ilegível ou não existir na lista, use "" em vez de inventar.',
        'Nunca invente dias nem nomes. Se a escala não tiver ninguém num dia, omita o dia.',
        'Datas no formato ISO AAAA-MM-DD. Se o documento mostrar só o número do dia, use o período informado pelo usuário para descobrir mês e ano.',
        `Se o documento tiver uma coluna/indicação de EQUIPE por dia (Alfa/Alpha, Bravo, Charlie, Delta), informe-a em "equipes" usando exatamente ${TEAMS.join(', ')} ("Alfa" = ALPHA). Texto em negrito ou comum não muda a equipe. Omita o dia em "equipes" se não houver equipe indicada.`,
        'Responda APENAS com JSON no formato: {"dias": {"AAAA-MM-DD": ["NOME1", "NOME2"]}, "equipes": {"AAAA-MM-DD": "ALPHA"}, "observacoes": ["dúvidas ou trechos ilegíveis"]}.'
    ].join('\n');

    const intro = [
        startDate && endDate
            ? `Período desta escala: de ${startDate.split('-').reverse().join('/')} até ${endDate.split('-').reverse().join('/')} (o período pode atravessar dois meses; se o documento mostrar só o número do dia, associe-o ao mês correto dentro desse intervalo).`
            : `Período esperado: ${monthName} de ${year}.`,
        TYPE_HINTS[scheduleType] || '',
        'Extraia a escala do documento abaixo.'
    ].filter(Boolean).join(' ');

    if (images && images.length > 0) {
        return [
            { role: 'system', content: system },
            {
                role: 'user',
                content: [
                    { type: 'text', text: intro },
                    ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
                ]
            }
        ];
    }
    return [
        { role: 'system', content: system },
        { role: 'user', content: `${intro}\n\n--- DOCUMENTO ---\n${text}\n--- FIM ---` }
    ];
}

export async function callGroq({ messages, vision }) {
    const apiKey = (process.env.GROQ_API_KEY || '').trim();
    if (!apiKey) {
        const err = new Error('Importação por IA não configurada (falta GROQ_API_KEY no servidor).');
        err.status = 503;
        throw err;
    }
    const model = vision
        ? (process.env.GROQ_MODEL_VISION || DEFAULT_MODEL_VISION)
        : (process.env.GROQ_MODEL_TEXT || DEFAULT_MODEL_TEXT);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res;
    try {
        res = await fetch(GROQ_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
                model,
                messages,
                temperature: 0,
                max_tokens: 4096,
                response_format: { type: 'json_object' }
            }),
            signal: controller.signal
        });
    } catch (error) {
        const err = new Error(error?.name === 'AbortError' ? 'A IA demorou demais para responder. Tente de novo.' : 'Não foi possível falar com a IA.');
        err.status = 504;
        throw err;
    } finally {
        clearTimeout(timer);
    }

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error('Groq erro', res.status, body.slice(0, 300));
        const modelGone = (res.status === 404 || res.status === 400) && /model/i.test(body) && /(not found|does not exist|decommission|no longer|access)/i.test(body);
        const err = new Error(
            res.status === 429 ? 'Limite de uso da IA atingido. Aguarde um minuto e tente de novo.'
                : res.status === 401 ? 'Chave da IA inválida no servidor.'
                    : modelGone ? `O modelo de IA "${model}" não está mais disponível. Peça ao administrador para definir GROQ_MODEL_TEXT/GROQ_MODEL_VISION na Vercel.`
                        : `A IA recusou o pedido (${res.status}).`
        );
        err.status = res.status === 429 ? 429 : 502;
        throw err;
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    try {
        return JSON.parse(content);
    } catch {
        const err = new Error('A IA devolveu uma resposta que não consegui entender. Tente de novo ou use "Ler como imagem".');
        err.status = 502;
        throw err;
    }
}
