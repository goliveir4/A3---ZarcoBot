-- Criação das tabelas base
CREATE TABLE IF NOT EXISTS linhas (
    id SERIAL PRIMARY KEY,
    numero VARCHAR(10) NOT NULL,
    nome VARCHAR(100) NOT NULL
);

CREATE TABLE IF NOT EXISTS terminais (
    id SERIAL PRIMARY KEY,
    nome VARCHAR(100) NOT NULL,
    latitude DECIMAL(10, 8),
    longitude DECIMAL(11, 8),
    bairro VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS horarios (
    id SERIAL PRIMARY KEY,
    id_linha INTEGER REFERENCES linhas(id),
    id_terminal_saida INTEGER REFERENCES terminais(id),
    hora_saida TIME NOT NULL,
    tipo_dia VARCHAR(20) NOT NULL -- 'Dias Úteis', 'Sábados', 'Domingos'
);

CREATE TABLE IF NOT EXISTS itinerarios (
    id SERIAL PRIMARY KEY,
    id_linha INTEGER REFERENCES linhas(id),
    id_terminal INTEGER REFERENCES terminais(id),
    ordem INTEGER NOT NULL
);

-- Índices para performance (essencial para a busca por GPS ser rápida)
CREATE INDEX IF NOT EXISTS idx_linhas_numero ON linhas(numero);
CREATE INDEX IF NOT EXISTS idx_horarios_linha_terminal ON horarios(id_linha, id_terminal_saida);
CREATE INDEX IF NOT EXISTS idx_itinerarios_linha ON itinerarios(id_linha);

-- INSERT INTO terminais (nome, latitude, longitude, bairro) 
-- VALUES ('Terminal Central', -26.3023, -48.8475, 'Centro');

-- INSERT INTO linhas (numero, nome) 
-- VALUES ('0200', 'NORTE/SUL');

-- INSERT INTO horarios (id_linha, id_terminal_saida, hora_saida, tipo_dia) 
-- VALUES (1, 1, '06:00:00', 'Dias Úteis');