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

// SISTEMA DE RETENTATIVA ANTI-QUEDA (ERRO 503)
async function analisarMensagemComIA(texto, maxTentativas = 3) {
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

    for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
        try {
            const result = await model.generateContent(prompt);
            let respostaTexto = result.response.text();
            const jsonLimpo = respostaTexto.replace(/```json/g, '').replace(/```/g, '').trim();
            return JSON.parse(jsonLimpo);
        } catch (e) {
            if (e.message.includes('503') && tentativa < maxTentativas) {
                console.log(`⚠️ IA ocupada (Erro 503). Tentativa ${tentativa} de ${maxTentativas}. Aguardando 2s...`);
                await new Promise(resolve => setTimeout(resolve, 2000));
                continue;
            }
            console.error("❌ Erro no Parse da IA:", e.message);
            return { intencao: "erro_api", parametroExtraido: null };
        }
    }
}

const MENSAGENS = {
    boasVindas: 'Olá! Sou o *ZarcoBot* 🚌\n\nSou seu guia de ônibus em Joinville.\n\nVocê pode me pedir:\n▫️ O número de uma linha (ex: *0200*)\n▫️ Ver o que passa num lugar (ex: *Iririu*)\n▫️ O caminho entre dois lugares (ex: *Como ir do Itaum para o Aventureiro*)\n▫️ Descobrir o próximo ônibus perto de você (Envie sua *Localização Atual* 📎)\n\n❓ Não sabe o número da linha? Digite *Ajuda*.',
    linhaNaoEncontrada: (l) => `Poxa, não encontrei a linha *${l}* no sistema. Verifique o número e tente de novo.`,
    menuConsulta: (l, n) => `🚌 *Linha ${l} - ${n}*\n\nComo posso te ajudar?\n\n*1* - 🏢 Ver próximos horários (Saindo do Terminal)\n*2* - 📍 Ver previsão no seu ponto (GPS)`,
    pedirLocalizacao: 'Para isso, preciso que você me envie sua *Localização Atual* (📎 > Localização).',
    erroDb: 'Tive um probleminha ao consultar o banco. Tente de novo em segundos! 🔧',
    sessaoExpirada: 'Sua sessão expirou. Mande um *Oi* para começar de novo.'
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

// ─── LÓGICA DE ROTAS COM FILTRO DE BAIRRO RIGOROSO ──────────────────────────
async function calcularRotaEHorarios(origemStr, destinoStr) {
    try {
        const limparNome = (nome) => nome.replace(/(terminal|estação|estacao|bairro|rua)\s*/gi, '').trim();
        const buscaOrigem = limparNome(origemStr);
        const buscaDestino = limparNome(destinoStr);
        const diaAtual = tipoDiaAtual(); 

        // O SQL agora retorna a coluna 'bairro' para fazermos o filtro rigoroso
        const queryLocal = `
            SELECT id, nome, bairro,
                   CASE 
                     WHEN nome ILIKE '%Terminal%' OR nome ILIKE '%Estação%' OR nome ILIKE '%Estacao%' OR nome ILIKE '%Plataforma%' THEN 1 
                     WHEN nome ILIKE 'Itaum%' OR nome ILIKE 'Iririu%' OR nome ILIKE 'Iririú%' OR nome ILIKE 'Vila Nova%' OR nome ILIKE 'Pirabeiraba%' OR nome ILIKE 'Centro%' OR nome ILIKE 'Central%' THEN 1
                     WHEN bairro ILIKE $1 THEN 2
                     WHEN nome ILIKE 'Rua %' THEN 4
                     ELSE 3 
                   END as prioridade
            FROM terminais 
            WHERE nome ILIKE $1 OR bairro ILIKE $1
            ORDER BY prioridade ASC, LENGTH(nome) ASC
        `;
        const tOrigem = await pool.query(queryLocal, [`%${buscaOrigem}%`]);
        const tDestino = await pool.query(queryLocal, [`%${buscaDestino}%`]);

        if (tOrigem.rows.length === 0 || tDestino.rows.length === 0) {
            const faltante = tOrigem.rows.length === 0 ? origemStr : destinoStr;
            return { principal: `🤔 Poxa, não consegui identificar "${faltante}" no meu mapa de pontos. Tente usar o nome de um bairro mais central ou terminal!`, alternativa: null };
        }

        // Função interna para separar o joio do trigo (Rigoroso!)
        const processarPontos = (linhas, busca) => {
            const melhor = linhas[0];
            const p = parseInt(melhor.prioridade, 10);
            let ids = [];
            let nomeExibicao = "";

            if (p === 1) { 
                // Terminal: pega as plataformas
                const nomeBase = melhor.nome.split(' - ')[0];
                ids = linhas.filter(r => r.nome.startsWith(nomeBase)).map(r => r.id);
                nomeExibicao = nomeBase;
            } else if (p === 2) { 
                // Bairro: FILTRA APENAS PONTOS QUE TÊM O BAIRRO CORRETO! 
                // Adeus, Rua Paranaguamirim perdida no Centro!
                ids = linhas.filter(r => r.bairro && r.bairro.toLowerCase().includes(busca.toLowerCase())).map(r => r.id);
                nomeExibicao = busca.trim().replace(/(^\w|\s\w)/g, m => m.toUpperCase());
            } else { 
                // Ruas / Outros
                const nomeBase = melhor.nome.split(',')[0];
                ids = linhas.filter(r => r.nome.startsWith(nomeBase)).map(r => r.id);
                nomeExibicao = nomeBase;
            }
            
            // Segurança: Se o filtro for duro demais, volta a mapear tudo
            if (ids.length === 0) ids = linhas.map(r => r.id);

            return { ids, nomeExibicao, p };
        };

        const procOrigem = processarPontos(tOrigem.rows, buscaOrigem);
        const idsOrigem = procOrigem.ids;
        const nomeOrigem = procOrigem.nomeExibicao;

        const procDestino = processarPontos(tDestino.rows, buscaDestino);
        const idsDestino = procDestino.ids;
        const nomeDestino = procDestino.nomeExibicao;
        const pDestino = procDestino.p;

        const ehTerminal = (nome) => {
            const n = nome.toLowerCase();
            return n.includes('terminal') || n.includes('estação') || n.includes('estacao') || 
                   ['itaum', 'iririu', 'vila nova', 'pirabeiraba', 'centro', 'central', 'norte', 'sul', 'tupy', 'nova brasília'].some(t => n.includes(t));
        };

        const msgDestinoFinal = (pDestino === 1 || ehTerminal(nomeDestino)) 
            ? `Desça no(a) *${nomeDestino}*` 
            : `Desça na primeira parada de *${nomeDestino}*`;

        const getProximosHorarios = async (idLinha) => {
            const res = await pool.query(`
                SELECT hora_saida FROM horarios 
                WHERE id_linha = $1 AND tipo_dia = $2 AND hora_saida >= CURRENT_TIME 
                ORDER BY hora_saida ASC LIMIT 3
            `, [idLinha, diaAtual]);
            if (res.rows.length === 0) return "Sem mais saídas hoje";
            return res.rows.map(h => h.hora_saida.substring(0, 5)).join(', ');
        };

        let rotasAtivas = [];
        let rotasMortas = [];

        // 1. BUSCA ROTAS DIRETAS
        const queryDireta = `
            SELECT l.id, l.numero, l.nome 
            FROM itinerarios i1
            JOIN itinerarios i2 ON i1.id_linha = i2.id_linha AND i1.sentido = i2.sentido
            JOIN linhas l ON i1.id_linha = l.id
            WHERE i1.id_terminal = ANY($1::int[]) 
              AND i2.id_terminal = ANY($2::int[]) 
              AND i1.ordem < i2.ordem
            ORDER BY 
              CASE WHEN EXISTS (
                  SELECT 1 FROM horarios h 
                  WHERE h.id_linha = l.id AND h.tipo_dia = $3 AND h.hora_saida >= CURRENT_TIME
              ) THEN 0 ELSE 1 END ASC,
              CASE WHEN l.nome ILIKE '%Madrugadão%' THEN 1 ELSE 0 END ASC,
              CASE WHEN l.numero LIKE '0%' THEN 0 ELSE 1 END ASC,
              l.numero ASC
            LIMIT 5;
        `;
        const resDireta = await pool.query(queryDireta, [idsOrigem, idsDestino, diaAtual]);
        
        for (const rota of resDireta.rows) {
            const horarios = await getProximosHorarios(rota.id);
            const msgDireta = `🗺️ *Rota Encontrada: ${nomeOrigem} ➔ ${nomeDestino}*\n\n` +
                              `Você não precisa de baldeação! Pegue direto a linha:\n` +
                              `🚌 *${rota.numero} - ${rota.nome}*\n` +
                              `⏰ Próximos: ${horarios}\n\n` +
                              `📍 ${msgDestinoFinal}.`;

            if (horarios !== "Sem mais saídas hoje") {
                if (!rotasAtivas.some(r => r.includes(rota.numero))) rotasAtivas.push(msgDireta);
            } else {
                if (!rotasMortas.some(r => r.includes(rota.numero))) rotasMortas.push(msgDireta);
            }
            if (rotasAtivas.length >= 2) break; 
        }

        // 2. BUSCA BALDEAÇÃO (se precisar preencher as 2 opções)
        if (rotasAtivas.length < 2) {
            const queryBaldeacao = `
                SELECT 
                    l1.id AS id_linha_1, l1.numero AS num_linha_1, l1.nome AS nome_linha_1,
                    SPLIT_PART(t1_conexao.nome, ' - ', 1) AS terminal_conexao,
                    l2.id AS id_linha_2, l2.numero AS num_linha_2, l2.nome AS nome_linha_2
                FROM itinerarios i1_origem
                JOIN itinerarios i1_conexao ON i1_origem.id_linha = i1_conexao.id_linha AND i1_origem.sentido = i1_conexao.sentido
                JOIN terminais t1_conexao ON i1_conexao.id_terminal = t1_conexao.id
                
                JOIN terminais t2_conexao ON SPLIT_PART(t1_conexao.nome, ' - ', 1) = SPLIT_PART(t2_conexao.nome, ' - ', 1)
                JOIN itinerarios i2_conexao ON t2_conexao.id = i2_conexao.id_terminal
                
                JOIN itinerarios i2_destino ON i2_conexao.id_linha = i2_destino.id_linha AND i2_conexao.sentido = i2_destino.sentido
                JOIN linhas l1 ON i1_origem.id_linha = l1.id
                JOIN linhas l2 ON i2_destino.id_linha = l2.id
                WHERE i1_origem.id_terminal = ANY($1::int[])
                  AND i2_destino.id_terminal = ANY($2::int[])
                  AND i1_origem.ordem < i1_conexao.ordem
                  AND i2_conexao.ordem < i2_destino.ordem
                  AND (t1_conexao.nome ILIKE '%Terminal%' OR t1_conexao.nome ILIKE '%Estação%')
                ORDER BY 
                  CASE WHEN EXISTS (
                      SELECT 1 FROM horarios h WHERE h.id_linha = l1.id AND h.tipo_dia = $3 AND h.hora_saida >= CURRENT_TIME
                  ) AND EXISTS (
                      SELECT 1 FROM horarios h WHERE h.id_linha = l2.id AND h.tipo_dia = $3 AND h.hora_saida >= CURRENT_TIME
                  ) THEN 0 ELSE 1 END ASC,
                  CASE WHEN t1_conexao.nome ILIKE '%Central%' THEN 0 ELSE 1 END ASC,
                  CASE WHEN l1.nome ILIKE '%Madrugadão%' THEN 1 ELSE 0 END ASC,
                  CASE WHEN l1.numero LIKE '0%' THEN 0 ELSE 1 END ASC,
                  l1.numero ASC, 
                  l2.numero ASC
                LIMIT 5;
            `;
            const resBaldeacao = await pool.query(queryBaldeacao, [idsOrigem, idsDestino, diaAtual]);

            for (const rota of resBaldeacao.rows) {
                const horariosL1 = await getProximosHorarios(rota.id_linha_1);
                const msgBaldeacao = `🗺️ *Rota Encontrada: ${nomeOrigem} ➔ ${nomeDestino}*\n\n` +
                                     `1️⃣ Pegue a linha *${rota.num_linha_1} - ${rota.nome_linha_1}*\n` +
                                     `⏰ Próximos: ${horariosL1}\n\n` +
                                     `🔄 Faça baldeação no(a) *${rota.terminal_conexao}*\n\n` +
                                     `2️⃣ Pegue a linha *${rota.num_linha_2} - ${rota.nome_linha_2}*\n` +
                                     `📍 ${msgDestinoFinal}.`;

                const isDuplicated = rotasAtivas.some(r => r.includes(rota.num_linha_1) && r.includes(rota.num_linha_2));

                if (!isDuplicated) {
                    if (horariosL1 !== "Sem mais saídas hoje") {
                        rotasAtivas.push(msgBaldeacao);
                    } else {
                        rotasMortas.push(msgBaldeacao);
                    }
                }
                if (rotasAtivas.length >= 2) break;
            }
        }

        if (rotasAtivas.length > 0) {
            return { principal: rotasAtivas[0], alternativa: rotasAtivas[1] || null };
        }

        if (rotasMortas.length > 0) {
            return { principal: rotasMortas[0], alternativa: rotasMortas[1] || null };
        }

        return { principal: `Infelizmente não consegui encontrar uma rota rápida de *${nomeOrigem}* para *${nomeDestino}*. 😞`, alternativa: null };

    } catch (e) {
        console.error("Erro no cálculo da rota:", e);
        return { principal: "Ops, ocorreu um erro no servidor ao tentar traçar essa rota. Tente novamente mais tarde.", alternativa: null };
    }
}

// ─── LÓGICA DO GPS E ETA ────────────────────────────────────────────────────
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

        let queryProximos = `
            SELECT 
                l.numero, l.nome as linha_nome, h.hora_saida, 
                t_saida.nome as terminal_origem, t_saida.latitude as term_lat, t_saida.longitude as term_lon
            FROM itinerarios i
            JOIN linhas l ON i.id_linha = l.id
            JOIN horarios h ON h.id_linha = l.id
            JOIN terminais t_saida ON h.id_terminal_saida = t_saida.id
            WHERE i.id_terminal = $1 
              AND h.tipo_dia = $2 
              AND h.hora_saida >= (current_time - interval '90 minutes')
              AND h.hora_saida <= (current_time + interval '30 minutes')
            ORDER BY h.hora_saida ASC`;

        const res = await pool.query(queryProximos, [pUsuario.id, tipoDiaAtual()]);

        if (res.rows.length > 0) {
            let encontrados = [];
            for (let bus of res.rows) {
                let tempoTrajeto = 15; 
                if (bus.term_lat && bus.term_lon) {
                    const distToUser = calcularDistancia(bus.term_lat, bus.term_lon, pUsuario.latitude, pUsuario.longitude);
                    tempoTrajeto = Math.round(distToUser * 5.5); 
                }

                const diffSaida = calcularMinutosRestantes(bus.hora_saida);
                const tempoFaltante = tempoTrajeto - diffSaida;

                if (tempoFaltante > -5 && tempoFaltante < 60) {
                    encontrados.push({ ...bus, tempoFaltante: Math.max(0, tempoFaltante) });
                }
            }

            if (encontrados.length > 0) {
                encontrados.sort((a, b) => a.tempoFaltante - b.tempoFaltante);
                const oMaisPerto = encontrados[0];
                let msg = `📍 Perto de: *${pUsuario.nome}*\n`;
                msg += `🚌 Próximo ônibus: *${oMaisPerto.numero} - ${oMaisPerto.linha_nome}*\n`;
                msg += `🏢 Saída do terminal: *${oMaisPerto.hora_saida.slice(0, 5)}*\n`;
                msg += `⏳ Chegada em: *${oMaisPerto.tempoFaltante} min*.\n\n`;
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

    if (estado?.passo === 'ver_rota_alternativa') {
        if (texto === '1') {
            const rotaAlt = estado.rotaAlternativa;
            estadoConversa.delete(numero); 
            return message.reply(rotaAlt);
        } else {
            estadoConversa.delete(numero);
        }
    }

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
        
        if (ai.intencao === 'erro_api') return message.reply("🧠 Opa, meu cérebro está muito requisitado neste exato momento e deu uma pequena travada! Me dê uns 10 segundinhos e mande a mensagem de novo. 🔄");
        if (ai.intencao === 'saudacao') return message.reply(MENSAGENS.boasVindas);
        
        if (ai.intencao === 'buscar_rota') {
            if (!ai.origem || !ai.destino) {
                return message.reply("Preciso saber exatamente de onde você quer sair e para onde vai! Tente algo como: *Como ir do Itaum para o Iririu?*");
            }
            const respostaRota = await calcularRotaEHorarios(ai.origem, ai.destino);
            
            if (respostaRota.alternativa) {
                setEstado(numero, { passo: 'ver_rota_alternativa', rotaAlternativa: respostaRota.alternativa });
                return message.reply(respostaRota.principal + "\n\n🔄 *Ou digite 1 para receber uma outra opção de rota.*");
            } else {
                return message.reply(respostaRota.principal);
            }
        }
        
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