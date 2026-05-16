// grafo.js — Grafo de rotas do ZarcoBot
const pool = require('./database');


class GrafoOnibus {
    constructor() {
        this.adjacencia = new Map(); // nó -> lista de vizinhos (arestas)
        this.carregado = false;
    }


    adicionarAresta(origem, destino, linha, custo = 1) {
        if (!this.adjacencia.has(origem)) {
            this.adjacencia.set(origem, []);
        }
        this.adjacencia.get(origem).push({ destino, linha, custo });
    }


    async carregar() {
        console.log("🔄 Carregando grafo de rotas do banco de dados...");


        try {
            const res = await pool.query(`
                SELECT
                    i.id_linha,
                    l.numero AS linha_num,
                    l.nome   AS linha_nome,
                    i.ordem,
                    t.id     AS terminal_id,
                    t.nome   AS terminal_nome
                FROM itinerarios i
                JOIN linhas l ON l.id = i.id_linha
                JOIN terminais t ON t.id = i.id_terminal
                ORDER BY i.id_linha, i.ordem ASC
            `);


            const porLinha = new Map();
            for (const row of res.rows) {
                if (!porLinha.has(row.id_linha)) {
                    porLinha.set(row.id_linha, []);
                }
                porLinha.get(row.id_linha).push(row);
            }


            for (const [idLinha, paradas] of porLinha) {
                for (let i = 0; i < paradas.length - 1; i++) {
                    const atual = paradas[i];
                    const proxima = paradas[i + 1];


                    const nomOrigem = atual.terminal_nome.toLowerCase().trim();
                    const nomDestino = proxima.terminal_nome.toLowerCase().trim();


                    this.adicionarAresta(
                        `${nomOrigem}|${atual.id_linha}`,
                        `${nomDestino}|${proxima.id_linha}`,
                        atual.linha_num,
                        1
                    );


                    const ehPontoDeIntegracao = atual.terminal_nome.toLowerCase().includes('terminal') ||
                                                atual.terminal_nome.toLowerCase().includes('estação');


                    if (ehPontoDeIntegracao) {
                        const outrasLinhasNoMesmoTerminal = res.rows.filter(r =>
                            r.terminal_id === atual.terminal_id &&
                            r.id_linha !== atual.id_linha
                        );


                        for (const outra of outrasLinhasNoMesmoTerminal) {
                            this.adicionarAresta(
                                `${nomOrigem}|${atual.id_linha}`,
                                `${nomOrigem}|${outra.id_linha}`,
                                'BALDEAÇÃO',
                                15
                            );
                        }
                    }
                }
            }


            this.carregado = true;
            console.log(`✅ Grafo carregado com sucesso: ${this.adjacencia.size} nós mapeados.`);
        } catch (error) {
            console.error("❌ Erro ao carregar o grafo:", error);
        }
    }


    /**
     * Implementação do Algoritmo de Dijkstra com Busca por Aproximação (Subsequência)
     */
    buscarRota(nomeOrigem, nomeDestino) {
        const origem = nomeOrigem.toLowerCase().trim();
        const destino = nomeDestino.toLowerCase().trim();


        const fila = [];
        const visitados = new Set();
        const custos = new Map();


        // 🚀 MELHORIA: Inicia a busca em todos os nós que CONTÊM a origem digitada
        for (const no of this.adjacencia.keys()) {
            const [nomeNo] = no.split('|');
            if (nomeNo.includes(origem)) {
                fila.push({ no, custo: 0, caminho: [], linhas: [] });
                custos.set(no, 0);
            }
        }


        while (fila.length > 0) {
            fila.sort((a, b) => a.custo - b.custo);
            const { no, custo, caminho, linhas } = fila.shift();


            if (visitados.has(no)) continue;
            visitados.add(no);


            const [nomeNo] = no.split('|');


            // 🚀 MELHORIA: Checa se o destino digitado está contido no nome do nó atual
            if (nomeNo.includes(destino)) {
                return this.formatarInstrucoes([...caminho, nomeNo], linhas);
            }


            const vizinhos = this.adjacencia.get(no) || [];
            for (const { destino: viz, linha, custo: custoAresta } of vizinhos) {
                if (!visitados.has(viz)) {
                    const novoCusto = custo + custoAresta;
                    if (!custos.has(viz) || novoCusto < custos.get(viz)) {
                        custos.set(viz, novoCusto);
                        fila.push({
                            no: viz,
                            custo: novoCusto,
                            caminho: [...caminho, nomeNo],
                            linhas: [...linhas, linha]
                        });
                    }
                }
            }
        }


        return null;
    }


    formatarInstrucoes(paradas, linhas) {
        const trechos = [];
        let trechoAtual = null;


        for (let i = 0; i < linhas.length; i++) {
            const linha = linhas[i];


            if (linha === 'BALDEAÇÃO') continue;


            if (!trechoAtual || trechoAtual.linha !== linha) {
                if (trechoAtual) {
                    trechoAtual.desembarque = paradas[i];
                    trechos.push(trechoAtual);
                }
               
                trechoAtual = {
                    linha: linha,
                    embarque: paradas[i],
                    desembarque: null
                };
            }
        }


        if (trechoAtual) {
            trechoAtual.desembarque = paradas[paradas.length - 1];
            trechos.push(trechoAtual);
        }


        return trechos;
    }
}


module.exports = new GrafoOnibus();