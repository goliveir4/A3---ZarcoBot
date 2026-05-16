require('dotenv').config();
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const pool = require('./database');
const { GoogleGenerativeAI } = require("@google/generative-ai");

// ─── IMPORTA O GRAFO ────────────────────────────────────────────────────────
const grafo = require('./grafo');

const HORA_INICIO_BOT = Math.floor(Date.now() / 1000) - 120;

// ─── CÉREBRO DA IA ──────────────────────────────────────────────────────────
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: {
        temperature: 0.1,
        topP: 0.8,
        topK: 40
    }
});

async function analisarMensagemComIA(texto) {
    const prompt = `
        Você é o cérebro interpretador do ZarcoBot, um bot de ônibus em Joinville.
        Sua única função é ler a mensagem do usuário e categorizá-la.
        Retorne APENAS um JSON puro.

        REGRA CRÍTICA: Nunca deduza regiões. Se o usuário digitar o nome de um bairro ou rua, o "parametroExtraido", "origem" ou "destino" devem ser EXATAMENTE a palavra digitada.

        Formato:
        {
            "intencao": "buscar_linha_numero" | "buscar_palavra_chave" | "buscar_rota" | "saudacao" | "ajuda" | "outros",
            "parametroExtraido": "string ou null",
            "origem": "string ou null",
            "destino": "string ou null"
        }

        Mensagem: "${texto}"
    `;

    try {
        const result = await model.generateContent(prompt);
        let respostaTexto = result.response.text();
        const jsonLimpo = respostaTexto.replace(/```json/g, '').replace(/```/g, '').trim();
        return JSON.parse(jsonLimpo);
    } catch (e) {
        console.error("❌ Erro no Parse da IA:", e.message);
        return { intencao: "outros", parametroExtraido: null };
    }
}

const MENSAGENS = {
    boasVindas: 'Olá! Sou o *ZarcoBot* 🚌\n\nSou seu guia de ônibus em Joinville.\n\nVocê pode me pedir:\n▫️ O número de uma linha (ex: *0200*)\n▫️ Ver o que passa num lugar (ex: *Iririu*)\n▫️ Descobrir o próximo ônibus perto de você (Envie sua *Localização Atual* 📎)\n\n❓ Não sabe o número da linha? Digite *Ajuda*.',
    linhaNaoEncontrada: (l) => `Poxa, não encontrei a linha *${l}* no sistema. Verifique o número e tente de novo.`,
    menuConsulta: (l, n) => `🚌 *Linha ${l} - ${n}*\n\nComo posso te ajudar?\n\n*1* - 🏢 Ver próximos horários (Saindo do Terminal)\n*2* - 📍 Ver previsão no seu ponto (GPS)`,
    pedirLocalizacao: 'Para isso, preciso que você me envie sua *Localização Atual* (📎 > Localização).',
    erroDb: 'Tive um probleminha ao consultar o banco. Tente de novo em segundos! 🔧',
    sessaoExpirada: 'Sua sessão expirou. Mande um *Oi* para começar de novo.',
    rotaDesativada: '🚧 *Em breve:* A função de traçar rotas está em manutenção para melhorias. Por enquanto, você pode consultar horários e linhas próximas!'
};

const estadoConversa = new Map();
const TIMEOUT_SESSAO = 5 * 60 * 1000;

function getEstado(n) { return estadoConversa.get(n) || null; }
function setEstado(n, d) {
    if (estadoConversa.has(n)) clearTimeout(estadoConversa.get(n)._timeout);
    const _timeout = setTimeout(() => estadoConversa.delete(n), TIMEOUT_SESSAO);
    estadoConversa.set(n, { ...d, _timeout });
}

function tipoDiaAtual() {
    const dias = ['Domingos', 'Dias Úteis', 'Dias Úteis', 'Dias Úteis', 'Dias Úteis', 'Dias Úteis', 'Sábados'];
    const hoje = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    return dias[hoje.getDay()];
}

function calcularDistancia(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function calcularMinutosRestantes(horaSaida) {
    const agora = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    const [h, m] = horaSaida.split(':').map(Number);
    const dataSaida = new Date(agora);
    dataSaida.setHours(h, m, 0);
    const diff = (dataSaida - agora) / (1000 * 60);
    return Math.round(diff);
}

async function processarLocalizacao(message, numero, loc, estado) {
    console.log(`📍 Calculando trânsito real para ${numero}...`);
    const { latitude: lat, longitude: lon } = loc;

    try {
        const todosPontos = await pool.query(`SELECT id, nome, latitude, longitude FROM terminais WHERE latitude IS NOT NULL`);
        let pUsuario = null, distMin = Infinity;
        todosPontos.rows.forEach(t => {
            const d = calcularDistancia(lat, lon, t.latitude, t.longitude);
            if (d < distMin) { distMin = d; pUsuario = t; }
        });

        if (!pUsuario) return message.reply("Não consegui localizar pontos próximos.");

        // ✅ AJUSTE: Janela de tempo aumentada para 60min para compensar possíveis atrasos ou fuso horário no clone
        let queryProximos = `
            SELECT 
                l.numero, l.nome as linha_nome, h.hora_saida, 
                t_saida.nome as terminal_origem, i.ordem as ordem_no_ponto,
                (SELECT ordem FROM itinerarios WHERE id_linha = l.id AND id_terminal = h.id_terminal_saida LIMIT 1) as ordem_saida
            FROM itinerarios i
            JOIN linhas l ON i.id_linha = l.id
            JOIN horarios h ON h.id_linha = l.id
            JOIN terminais t_saida ON h.id_terminal_saida = t_saida.id
            WHERE i.id_terminal = $1 
              AND h.tipo_dia = $2 
              AND h.hora_saida >= (current_time - interval '60 minutes')
              AND h.hora_saida <= (current_time + interval '60 minutes')`;

        const params = [pUsuario.id, tipoDiaAtual()];
        if (estado?.linha) {
            queryProximos += ` AND l.numero = $3`;
            params.push(estado.linha);
        }
        queryProximos += ` ORDER BY h.hora_saida ASC`;

        const res = await pool.query(queryProximos, params);

        if (res.rows.length > 0) {
            let encontrados = [];
            for (let bus of res.rows) {
                const numParadas = bus.ordem_no_ponto - bus.ordem_saida;
                if (numParadas <= 0) continue; 
                const tempoTrajeto = numParadas * 2; 
                const diffSaida = calcularMinutosRestantes(bus.hora_saida); 
                const tempoFaltante = diffSaida + tempoTrajeto;
                if (tempoFaltante > 0) {
                    encontrados.push({ ...bus, tempoFaltante });
                }
            }

            if (encontrados.length > 0) {
                encontrados.sort((a, b) => a.tempoFaltante - b.tempoFaltante);
                const oMaisPerto = encontrados[0];
                let msg = `📍 Perto de: *${pUsuario.nome}*\n`;
                msg += `🚌 Próximo ônibus: *${oMaisPerto.numero} - ${oMaisPerto.linha_nome}*\n`;
                msg += `🏢 Saída do terminal: *${oMaisPerto.hora_saida.slice(0, 5)}*\n`;
                msg += `⏳ Chegada prevista: *${oMaisPerto.tempoFaltante} min*.\n\n`;
                if (encontrados.length > 1) {
                    const outras = [...new Set(encontrados.slice(1, 4).map(e => e.numero))];
                    msg += `▫️ _Outras opções: ${outras.join(', ')}_`;
                }
                return message.reply(msg);
            }
        }
        await message.reply(`📍 Perto de *${pUsuario.nome}*, mas sem ônibus previstos passando agora.`);
    } catch (e) {
        console.error("❌ Erro ETA Real:", e);
        await message.reply(MENSAGENS.erroDb);
    }
    estadoConversa.delete(numero);
}

const client = new Client({
    authStrategy: new LocalAuth({ clientId: "zarco_final_fix" }),
    puppeteer: { 
        headless: true, 
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--no-zygote'] 
    }
});

client.on('qr', qr => qrcode.generate(qr, { small: true }));

client.on('ready', async () => {
    console.log('🚀 ZarcoBot de Joinville está ONLINE!');
    try {
        await grafo.carregar(); 
        console.log('🗺️ Grafo pronto!');
    } catch (e) {
        console.error('❌ Erro ao carregar o grafo:', e.message);
    }
});

client.on('message', async message => {
    if (message.timestamp < HORA_INICIO_BOT || message.fromMe || message.from.includes('@g.us')) return;

    const texto = message.body?.trim() || "";
    const numero = message.from;
    const estado = getEstado(numero);

    if (message.type === 'location' || message.location || message._data?.type === 'location') {
        const loc = message.location || { latitude: message.lat, longitude: message.lng };
        return processarLocalizacao(message, numero, loc, estado);
    }

    // ─── AJUDA ──────────────────────────────────
    if (texto.toLowerCase() === 'ajuda') {
        try {
            const res = await pool.query(`SELECT DISTINCT SPLIT_PART(nome, ' - ', 1) as nome_unificado FROM terminais WHERE (nome ILIKE 'Terminal%' OR nome ILIKE 'Estação%' OR nome IN ('Itaum', 'Iririu', 'Vila Nova', 'Pirabeiraba')) ORDER BY nome_unificado ASC`);
            let msgTerminais = `❓ *Menu de Ajuda*\n\nSelecione um terminal para ver as linhas:\n\n`;
            res.rows.forEach((t, i) => { msgTerminais += `*${i + 1}* - ${t.nome_unificado}\n`; });
            setEstado(numero, { passo: 'ajuda_selecionando_terminal', terminaisUnificados: res.rows.map(r => r.nome_unificado) });
            return message.reply(msgTerminais);
        } catch (e) { return message.reply(MENSAGENS.erroDb); }
    }

    if (estado?.passo === 'ajuda_selecionando_terminal') {
        const escolha = parseInt(texto);
        const listaNomes = estado.terminaisUnificados;
        if (!isNaN(escolha) && escolha > 0 && escolha <= listaNomes.length) {
            const nomeTerminal = listaNomes[escolha - 1];
            try {
                const resLinhas = await pool.query(`SELECT DISTINCT l.numero, l.nome FROM linhas l JOIN itinerarios i ON l.id = i.id_linha JOIN terminais t ON i.id_terminal = t.id WHERE t.nome LIKE $1 || '%' ORDER BY l.numero ASC`, [nomeTerminal]);
                let msgLinhas = `🚌 *Linhas no ${nomeTerminal}:*\n\n`;
                resLinhas.rows.forEach(l => { msgLinhas += `▫️ *${l.numero}* - ${l.nome}\n`; });
                msgLinhas += `\n👉 Digite o *número* da linha para consultar.`;
                estadoConversa.delete(numero);
                return message.reply(msgLinhas);
            } catch (e) { return message.reply(MENSAGENS.erroDb); }
        }
    }

    // ─── CONSULTA DIRETA ──────────────────────────
    if (estado?.passo === 'escolhendo_tipo_consulta') {
        if (texto === '1') {
            const res = await pool.query(`SELECT DISTINCT t.id, t.nome FROM horarios h JOIN terminais t ON h.id_terminal_saida = t.id JOIN linhas l ON h.id_linha = l.id WHERE l.numero = $1 AND h.tipo_dia = $2`, [estado.linha, tipoDiaAtual()]);
            if (res.rows.length === 0) return message.reply(`Sem saídas para a linha ${estado.linha} hoje.`);
            setEstado(numero, { ...estado, passo: 'escolhendo_terminal_horario', terminaisDisponiveis: res.rows });
            let msgTerminais = `🏢 Terminais de saída (Linha ${estado.linha}):\n\n`;
            res.rows.forEach((r, i) => { msgTerminais += `*${i + 1}* - ${r.nome}\n`; });
            return message.reply(msgTerminais);
        } else if (texto === '2') {
            setEstado(numero, { ...estado, passo: 'aguardando_localizacao' });
            return message.reply(MENSAGENS.pedirLocalizacao);
        }
    }

    if (estado?.passo === 'escolhendo_terminal_horario') {
        const escolha = parseInt(texto);
        const terminais = estado.terminaisDisponiveis;
        if (!isNaN(escolha) && escolha > 0 && escolha <= terminais.length) {
            const term = terminais[escolha - 1];
            const agoraTime = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
            const horaAgora = agoraTime.toLocaleTimeString('pt-BR', { hour12: false, hour: '2-digit', minute: '2-digit' });
            try {
                const resH = await pool.query(`SELECT h.hora_saida FROM horarios h JOIN linhas l ON h.id_linha = l.id WHERE l.numero = $1 AND h.id_terminal_saida = $2 AND h.tipo_dia = $3 AND h.hora_saida >= $4 ORDER BY h.hora_saida ASC LIMIT 10`, [estado.linha, term.id, tipoDiaAtual(), horaAgora]);
                if (resH.rows.length > 0) {
                    const lista = resH.rows.map(r => r.hora_saida.slice(0, 5)).join('  -  ');
                    await message.reply(`⌚ *Próximos Horários (${estado.linha} - ${term.nome}):*\n\n${lista}\n\n_Exibindo as próximas 10 saídas._`);
                } else { await message.reply(`Não há mais saídas hoje.`); }
            } catch (e) { await message.reply(MENSAGENS.erroDb); }
            return estadoConversa.delete(numero);
        }
    }

    if (/^\d{4}$/.test(texto)) {
        const res = await pool.query('SELECT nome, numero FROM linhas WHERE numero = $1', [texto]);
        if (res.rows.length > 0) {
            setEstado(numero, { passo: 'escolhendo_tipo_consulta', linha: texto, nomeLinha: res.rows[0].nome });
            return message.reply(MENSAGENS.menuConsulta(texto, res.rows[0].nome));
        }
    }

    try {
        const ai = await analisarMensagemComIA(texto);
        if (ai.intencao === 'saudacao') return message.reply(MENSAGENS.boasVindas);
        if (ai.intencao === 'buscar_rota') return message.reply(MENSAGENS.rotaDesativada);
        if (ai.intencao === 'buscar_linha_numero') {
            const res = await pool.query('SELECT nome, numero FROM linhas WHERE numero = $1', [ai.parametroExtraido]);
            if (res.rows.length > 0) {
                setEstado(numero, { passo: 'escolhendo_tipo_consulta', linha: ai.parametroExtraido, nomeLinha: res.rows[0].nome });
                return message.reply(MENSAGENS.menuConsulta(ai.parametroExtraido, res.rows[0].nome));
            }
        }
        if (ai.intencao === 'buscar_palavra_chave') {
            const res = await pool.query(`SELECT DISTINCT l.numero, l.nome, CASE WHEN l.nome ILIKE $1 THEN 0 ELSE 1 END as prioridade FROM linhas l LEFT JOIN itinerarios i ON l.id = i.id_linha LEFT JOIN terminais t ON i.id_terminal = t.id WHERE l.nome ILIKE $1 OR t.nome ILIKE $1 OR t.bairro ILIKE $1 ORDER BY prioridade ASC, l.numero ASC LIMIT 10`, [`%${ai.parametroExtraido}%`]);
            if (res.rows.length > 0) {
                const list = res.rows.map(r => `▫️ *${r.numero}* - ${r.nome}`).join('\n');
                return message.reply(`📍 Encontrei estas linhas para "${ai.parametroExtraido}":\n\n${list}`);
            }
        }
    } catch (e) { console.error("❌ Erro Geral:", e); }
});

client.initialize();