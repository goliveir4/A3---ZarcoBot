require('dotenv').config();
const pool = require('./database');
const axios = require('axios'); 

// ─── O DISFARCE NINJA PARA O AXIOS ──────────────────────────────────────────
axios.defaults.headers.common['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
axios.defaults.headers.common['Accept'] = 'application/json, text/plain, */*';
axios.defaults.headers.common['Referer'] = 'https://onibus.info/';

const DELAY_MS = 1000; 
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function limparBanco() {
    console.log('🧹 Limpando dados antigos do banco...');
    await pool.query('DELETE FROM horarios');
    await pool.query('DELETE FROM itinerarios');
    await pool.query('DELETE FROM terminais');
    await pool.query('DELETE FROM linhas');
    
    await pool.query('ALTER SEQUENCE linhas_id_seq RESTART WITH 1');
    await pool.query('ALTER SEQUENCE terminais_id_seq RESTART WITH 1');
    console.log('✅ Banco zerado e pronto para os dados frescos!');
}

// ─── A FUNÇÃO LENDÁRIA: RASPA TUDO ───
async function rasparTudo() {
    console.log('🚀 Iniciando o Raspa Tudo do ZarcoBot nas APIs do onibus.info...');

    try {
        await limparBanco();

        // 1. Coleta a lista mestre de linhas
        console.log('📡 Coletando lista geral de linhas...');
        const responseRoutes = await axios.get('https://onibus.info/api/routes/group');
        const dadosDaAPI = responseRoutes.data;
        
        let listaLinhas = []; 
        
        dadosDaAPI.forEach(grupo => {
            if (grupo.routes && Array.isArray(grupo.routes)) {
                grupo.routes.forEach(rota => {
                    if (rota.route_id) {
                        listaLinhas.push(rota.route_id);
                    }
                });
            }
        });
        
        listaLinhas = [...new Set(listaLinhas)].filter(Boolean);
        console.log(`🚌 Encontrei ${listaLinhas.length} linhas para processar.\n`);

        const terminaisMap = new Map();

        // 2. Loop principal por cada linha
        for (const numeroLinha of listaLinhas) {
            console.log(`🔎 Farejando dados da Linha: ${numeroLinha}...`);
            try {
                // A. Puxa os dados detalhados da rota
                const resTrips = await axios.get(`https://onibus.info/api/routetrips/${numeroLinha}`);
                const nomeLinha = resTrips.data[0]?.route_long_name || `Linha ${numeroLinha}`;

                const insertLinha = await pool.query(
                    'INSERT INTO linhas (numero, nome) VALUES ($1, $2) RETURNING id',
                    [numeroLinha, nomeLinha]
                );
                const idLinha = insertLinha.rows[0].id;

                // B. Busca os pontos de GPS (shapestops) E EXTRAI O BAIRRO
                for (let sentido = 0; sentido <= 1; sentido++) {
                    const resStops = await axios.get(`https://onibus.info/api/shapestops/${numeroLinha}-${sentido}`).catch(() => null);
                    
                    if (resStops && resStops.data && resStops.data.length > 0) {
                        let ordem = 1;
                        for (const ponto of resStops.data) {
                            const nomePonto = ponto.stop_name || 'Ponto Genérico';
                            const lat = ponto.stop_lat;
                            const lon = ponto.stop_lon;

                            // 🕵️ LÓGICA DE EXTRAÇÃO DO BAIRRO
                            let bairroExtraido = null;
                            
                            // Tentativa 1: O bairro vem direto da API em outro campo?
                            if (ponto.bairro) bairroExtraido = ponto.bairro;
                            else if (ponto.stop_desc) bairroExtraido = ponto.stop_desc;
                            
                            // Tentativa 2: O bairro vem colado no nome? Ex: "Rua Tuiuti - Aventureiro"
                            else if (nomePonto.includes(' - ')) {
                                const partesNome = nomePonto.split(' - ');
                                bairroExtraido = partesNome[partesNome.length - 1].trim(); 
                            }

                            // X-9 para depuração na primeira linha se o bairro vier nulo
                            if (ordem === 1 && !bairroExtraido && numeroLinha === listaLinhas[0]) {
                                console.log(`\n🧐 Analisando a estrutura do ponto para achar o bairro. JSON bruto do ponto:`, ponto);
                            }

                            let idTerminal;
                            if (terminaisMap.has(nomePonto)) {
                                idTerminal = terminaisMap.get(nomePonto);
                            } else {
                                // 👇 AQUI INSERIMOS O BAIRRO NO BANCO DE DADOS
                                const insertTerm = await pool.query(
                                    'INSERT INTO terminais (nome, latitude, longitude, bairro) VALUES ($1, $2, $3, $4) RETURNING id',
                                    [nomePonto, lat, lon, bairroExtraido]
                                );
                                idTerminal = insertTerm.rows[0].id;
                                terminaisMap.set(nomePonto, idTerminal);
                            }

                            await pool.query(
                                `INSERT INTO itinerarios (id_linha, id_terminal, sentido, ordem) 
                                 VALUES ($1, $2, $3, $4) 
                                 ON CONFLICT DO NOTHING`,
                                [idLinha, idTerminal, sentido, ordem]
                            );
                            ordem++;
                        }
                    }
                    await sleep(300); 
                }

                // C. Busca os Horários de Saída (NOVA LÓGICA DE CAIXAS + TRADUTOR CORUJÃO)
                const resHorarios = await axios.get(`https://onibus.info/api/timetable/${numeroLinha}`).catch(() => null);
                
                if (resHorarios && resHorarios.data && Array.isArray(resHorarios.data)) {
                    for (const direcao of resHorarios.data) {
                        if (direcao.stop_data && direcao.stop_data.length > 0) {
                            const pontoSaida = direcao.stop_data[0];
                            const nomeTerminalSaida = pontoSaida.stop_name || 'Terminal Central';

                            let idTerminalSaida;
                            if (terminaisMap.has(nomeTerminalSaida)) {
                                idTerminalSaida = terminaisMap.get(nomeTerminalSaida);
                            } else {
                                const insertTerm = await pool.query(
                                    'INSERT INTO terminais (nome) VALUES ($1) RETURNING id',
                                    [nomeTerminalSaida]
                                );
                                idTerminalSaida = insertTerm.rows[0].id;
                                terminaisMap.set(nomeTerminalSaida, idTerminalSaida);
                            }

                            if (pontoSaida.service_data && Array.isArray(pontoSaida.service_data)) {
                                for (const servico of pontoSaida.service_data) {
                                    let tipoDia = servico.service_name || servico.service_id || 'Dias Úteis';
                                    if (tipoDia === 'DU') tipoDia = 'Dias Úteis';
                                    if (tipoDia === 'SAB') tipoDia = 'Sábados';
                                    if (tipoDia === 'DOM') tipoDia = 'Domingos';

                                    if (servico.time_data && Array.isArray(servico.time_data)) {
                                        for (const bloco of servico.time_data) {
                                            if (Array.isArray(bloco)) {
                                                for (const viagem of bloco) {
                                                    if (viagem.departure_time) {
                                                        let horaLimpa = viagem.departure_time;
                                                        let [h, m] = horaLimpa.split(':');
                                                        let horaInt = parseInt(h, 10);
                                                        
                                                        if (horaInt >= 24) {
                                                            horaLimpa = `${String(horaInt - 24).padStart(2, '0')}:${m}`;
                                                        }

                                                        // 👇 BLINDAGEM AQUI: ON CONFLICT DO NOTHING ignora os repetidos da prefeitura
                                                        await pool.query(
                                                            `INSERT INTO horarios (id_linha, id_terminal_saida, tipo_dia, hora_saida) 
                                                             VALUES ($1, $2, $3, $4) 
                                                             ON CONFLICT DO NOTHING`,
                                                            [idLinha, idTerminalSaida, tipoDia, horaLimpa]
                                                        );
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                console.log(`   ✅ Linha ${numeroLinha} salva com sucesso!`);

            } catch (errLinha) {
                console.error(`   ⚠️ Erro na linha ${numeroLinha}:`, errLinha.message);
            }

            await sleep(DELAY_MS); 
        }

        console.log('\n🎉 RASPA TUDO FINALIZADO! Banco de dados atualizado com os horários e bairros!');

    } catch (erro) {
        console.error('❌ Erro crítico no scraping:', erro.message);
    } finally {
        pool.end();
    }
}

rasparTudo();