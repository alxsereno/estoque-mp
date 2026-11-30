// ═══════════════════════════════════════════════════════════
// CONECTOR MCP (somente leitura) do Estoque MP
// Endpoint: POST /mcp   (Streamable HTTP, sem sessão)
// Autenticação: Authorization: Bearer <MCP_TOKEN>  ou  /mcp?token=<MCP_TOKEN>  (variável de ambiente no Railway)
// Sem MCP_TOKEN definido, o endpoint fica desligado (503).
// Nenhuma ferramenta grava no banco — só SELECT.
// ═══════════════════════════════════════════════════════════
const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const num = (v) => (v === null || v === undefined ? 0 : parseFloat(v));
const r3 = (v) => Math.round(num(v) * 1000) / 1000;
const r2 = (v) => Math.round(num(v) * 100) / 100;
// DATE do Postgres chega como Date (meia-noite local) — formata com componentes locais
const p2 = (n) => String(n).padStart(2, '0');
const dia = (d) => (!d ? null : d instanceof Date ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` : String(d).slice(0, 10));
const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const erro = (msg) => ({ isError: true, content: [{ type: 'text', text: String(msg) }] });
const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

function tokenValido(req) {
  const esperado = process.env.MCP_TOKEN;
  if (!esperado) return null; // desligado
  const auth = req.headers.authorization || '';
  // Aceita header Bearer (Claude Code, API) ou ?token= na URL (conectores do claude.ai, que não enviam header fixo)
  const dado = auth.startsWith('Bearer ') ? auth.slice(7) : String(req.query.token || '');
  const a = Buffer.from(dado), b = Buffer.from(esperado);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Volumes = saldo atual ÷ fator de conversão do lote, agrupado por embalagem
function volumesTexto(lotes) {
  const mapa = {};
  for (const l of lotes) {
    const f = num(l.fator_conversao);
    if (!l.unidade_compra || !(f > 0) || num(l.quantidade_atual) <= 0) continue;
    const k = `${l.unidade_compra}|${f}|${l.unidade}`;
    mapa[k] = mapa[k] || { un: l.unidade_compra, f, base: l.unidade, qtd: 0 };
    mapa[k].qtd += num(l.quantidade_atual) / f;
  }
  return Object.values(mapa)
    .map((v) => `${r3(v.qtd)} ${v.un}` + (v.f !== 1 && v.un !== v.base ? ` de ${v.f} ${v.base}` : ''))
    .join(' + ') || null;
}

function criarServidor(pool) {
  const server = new McpServer({ name: 'estoque-mp', version: '1.0.0' });
  const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  async function configValidade() {
    let critico = 7, atencao = 30;
    try {
      const r = await pool.query(`SELECT valor FROM configuracoes WHERE chave='validade'`);
      if (r.rows.length) { const v = JSON.parse(r.rows[0].valor); critico = v.critico; atencao = v.atencao; }
    } catch { /* usa padrão */ }
    return { critico, atencao };
  }
  const statusValidade = (dias, cfg) =>
    dias === null ? 'sem_validade' : dias < 0 ? 'vencido' : dias <= cfg.critico ? 'critico' : dias <= cfg.atencao ? 'atencao' : 'ok';

  const LOTES_SQL = `
    SELECT l.id, l.codigo_lote, l.produto_id, l.quantidade_atual, l.unidade, l.unidade_compra, l.fator_conversao,
           l.preco_unitario, l.data_entrada, l.data_validade, (l.data_validade - CURRENT_DATE) AS dias,
           p.codigo AS produto_codigo, p.descricao AS produto_descricao, p.estoque_minimo, p.estoque_maximo,
           p.localizacao_estoque, COALESCE(c.nome,'Sem categoria') AS categoria, COALESCE(c.tipo,'produtivo') AS tipo_categoria,
           f.nome AS fornecedor
    FROM lotes l JOIN produtos p ON p.id = l.produto_id
    LEFT JOIN categorias c ON c.id = p.categoria_id
    LEFT JOIN fornecedores f ON f.id = l.fornecedor_id
    WHERE l.quantidade_atual > 0`;

  server.registerTool('posicao_estoque', {
    title: 'Posição de estoque',
    description: 'Saldo atual do estoque de matéria-prima, agrupado por produto (padrão) ou por lote, com quantidade, volumes, valor e validade. Filtros: busca (código/descrição), categoria, localização, tipo de categoria, status de validade.',
    inputSchema: {
      agrupar: z.enum(['produto', 'lote']).optional().describe('Padrão: produto'),
      busca: z.string().optional().describe('Trecho do código ou descrição'),
      categoria: z.string().optional().describe('Trecho do nome da categoria'),
      localizacao: z.string().optional().describe('Nome exato da localização, ou "sem_localizacao"'),
      tipo_categoria: z.enum(['produtivo', 'nao_produtivo']).optional(),
      status_validade: z.enum(['vencido', 'critico', 'atencao', 'ok', 'sem_validade']).optional(),
      limite: z.number().int().min(1).max(500).optional().describe('Padrão 200'),
    },
    annotations: ro,
  }, async (a) => {
    try {
      const cfg = await configValidade();
      const { rows } = await pool.query(LOTES_SQL + ' ORDER BY p.descricao, l.data_validade NULLS LAST');
      const norm = (s) => String(s || '').toLowerCase();
      let lotes = rows.map((l) => ({ ...l, dias: l.dias === null ? null : Number(l.dias) }))
        .map((l) => ({ ...l, status_validade: statusValidade(l.dias, cfg) }))
        .filter((l) =>
          (!a.busca || norm(l.produto_codigo + ' ' + l.produto_descricao).includes(norm(a.busca))) &&
          (!a.categoria || norm(l.categoria).includes(norm(a.categoria))) &&
          (!a.tipo_categoria || l.tipo_categoria === a.tipo_categoria) &&
          (!a.status_validade || l.status_validade === a.status_validade) &&
          (!a.localizacao || (a.localizacao === 'sem_localizacao' ? !l.localizacao_estoque : l.localizacao_estoque === a.localizacao)));
      const limite = a.limite || 200;
      const valorLote = (l) => num(l.quantidade_atual) * num(l.preco_unitario);
      const valorTotal = r2(lotes.reduce((s, l) => s + valorLote(l), 0));

      if (a.agrupar === 'lote') {
        return ok({
          total_lotes: lotes.length, valor_total: valorTotal, exibindo: Math.min(limite, lotes.length),
          lotes: lotes.slice(0, limite).map((l) => ({
            lote: l.codigo_lote, codigo: l.produto_codigo, produto: l.produto_descricao, categoria: l.categoria,
            localizacao: l.localizacao_estoque, quantidade: r3(l.quantidade_atual), unidade: l.unidade,
            volumes: volumesTexto([l]), validade: dia(l.data_validade), dias_para_vencer: l.dias, status_validade: l.status_validade,
            preco_unitario: r2(l.preco_unitario), valor: r2(valorLote(l)), fornecedor: l.fornecedor, entrada: dia(l.data_entrada),
          })),
        });
      }
      const grupos = new Map();
      for (const l of lotes) { if (!grupos.has(l.produto_id)) grupos.set(l.produto_id, []); grupos.get(l.produto_id).push(l); }
      const lista = [...grupos.values()].map((ls) => {
        const p = ls[0];
        const qtd = ls.reduce((s, l) => s + num(l.quantidade_atual), 0);
        const comData = ls.filter((l) => l.data_validade).sort((x, y) => x.dias - y.dias);
        const min = p.estoque_minimo === null ? null : num(p.estoque_minimo);
        const max = p.estoque_maximo === null ? null : num(p.estoque_maximo);
        return {
          codigo: p.produto_codigo, produto: p.produto_descricao, categoria: p.categoria, tipo_categoria: p.tipo_categoria,
          localizacao: p.localizacao_estoque, quantidade: r3(qtd), unidade: p.unidade, volumes: volumesTexto(ls), lotes: ls.length,
          validade_mais_proxima: comData.length ? dia(comData[0].data_validade) : null,
          status_validade: comData.length ? comData[0].status_validade : 'sem_validade',
          estoque_minimo: min, estoque_maximo: max,
          status_estoque: min !== null && qtd < min ? 'abaixo_do_minimo' : max !== null && qtd > max ? 'acima_do_maximo' : 'ok',
          valor: r2(ls.reduce((s, l) => s + valorLote(l), 0)),
        };
      });
      return ok({ total_produtos: lista.length, valor_total: valorTotal, exibindo: Math.min(limite, lista.length), produtos: lista.slice(0, limite) });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('lotes_a_vencer', {
    title: 'Lotes a vencer',
    description: 'Lotes com saldo cuja validade vence nos próximos N dias (inclui já vencidos). Ordenado do mais urgente ao menos.',
    inputSchema: { dias: z.number().int().min(0).max(365).optional().describe('Padrão: limite de atenção das configurações (30)'), incluir_vencidos: z.boolean().optional().describe('Padrão true') },
    annotations: ro,
  }, async (a) => {
    try {
      const cfg = await configValidade();
      const dias = a.dias ?? cfg.atencao;
      const { rows } = await pool.query(LOTES_SQL + ` AND l.data_validade IS NOT NULL AND l.data_validade <= CURRENT_DATE + ($1 || ' days')::interval ORDER BY l.data_validade`, [dias]);
      const lotes = rows.filter((l) => a.incluir_vencidos !== false || Number(l.dias) >= 0).map((l) => ({
        lote: l.codigo_lote, codigo: l.produto_codigo, produto: l.produto_descricao, localizacao: l.localizacao_estoque,
        quantidade: r3(l.quantidade_atual), unidade: l.unidade, volumes: volumesTexto([l]), validade: dia(l.data_validade),
        dias_para_vencer: Number(l.dias), status: statusValidade(Number(l.dias), cfg), valor: r2(num(l.quantidade_atual) * num(l.preco_unitario)),
      }));
      return ok({ janela_dias: dias, total: lotes.length, valor_em_risco: r2(lotes.reduce((s, l) => s + l.valor, 0)), lotes });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('estoque_abaixo_do_minimo', {
    title: 'Estoque abaixo do mínimo',
    description: 'Produtos ativos com estoque mínimo cadastrado cujo saldo total está abaixo dele (inclui produtos zerados), com a falta para repor.',
    inputSchema: { categoria: z.string().optional() },
    annotations: ro,
  }, async (a) => {
    try {
      const { rows } = await pool.query(
        `SELECT p.codigo, p.descricao, p.unidade, p.estoque_minimo, p.estoque_maximo, p.localizacao_estoque, COALESCE(c.nome,'Sem categoria') AS categoria,
                COALESCE(SUM(l.quantidade_atual),0) AS saldo
         FROM produtos p LEFT JOIN categorias c ON c.id = p.categoria_id
         LEFT JOIN lotes l ON l.produto_id = p.id AND l.quantidade_atual > 0
         WHERE p.ativo = TRUE AND p.estoque_minimo IS NOT NULL AND p.estoque_minimo > 0
         GROUP BY p.id, c.nome HAVING COALESCE(SUM(l.quantidade_atual),0) < p.estoque_minimo
         ORDER BY (COALESCE(SUM(l.quantidade_atual),0) / p.estoque_minimo), p.descricao`);
      const itens = rows.filter((r) => !a.categoria || r.categoria.toLowerCase().includes(a.categoria.toLowerCase())).map((r) => ({
        codigo: r.codigo, produto: r.descricao, categoria: r.categoria, localizacao: r.localizacao_estoque, unidade: r.unidade,
        saldo: r3(r.saldo), minimo: r3(r.estoque_minimo), maximo: r.estoque_maximo === null ? null : r3(r.estoque_maximo),
        falta_para_minimo: r3(num(r.estoque_minimo) - num(r.saldo)),
        repor_ate_maximo: r.estoque_maximo === null ? null : r3(num(r.estoque_maximo) - num(r.saldo)),
      }));
      return ok({ total: itens.length, itens });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('valor_estoque', {
    title: 'Valor do estoque',
    description: 'Valor total do estoque e quebra por categoria e por tipo (produtivo / não produtivo).',
    inputSchema: {},
    annotations: ro,
  }, async () => {
    try {
      const { rows } = await pool.query(
        `SELECT COALESCE(c.nome,'Sem categoria') AS categoria, COALESCE(c.tipo,'produtivo') AS tipo,
                SUM(l.quantidade_atual * COALESCE(l.preco_unitario,0)) AS valor, COUNT(DISTINCT l.produto_id) AS produtos, COUNT(*) AS lotes
         FROM lotes l JOIN produtos p ON p.id = l.produto_id LEFT JOIN categorias c ON c.id = p.categoria_id
         WHERE l.quantidade_atual > 0 GROUP BY c.nome, c.tipo ORDER BY valor DESC`);
      const total = rows.reduce((s, r) => s + num(r.valor), 0);
      const porTipo = {};
      rows.forEach((r) => { porTipo[r.tipo] = (porTipo[r.tipo] || 0) + num(r.valor); });
      return ok({
        valor_total: r2(total),
        por_tipo: Object.fromEntries(Object.entries(porTipo).map(([k, v]) => [k, r2(v)])),
        por_categoria: rows.map((r) => ({ categoria: r.categoria, tipo: r.tipo, valor: r2(r.valor), percentual: total ? r2((num(r.valor) / total) * 100) : 0, produtos: Number(r.produtos), lotes: Number(r.lotes) })),
      });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('movimentacoes', {
    title: 'Movimentações',
    description: 'Entradas, saídas e devoluções de estoque num período, com totais de quantidade e valor. Padrão: últimos 7 dias.',
    inputSchema: {
      de: ISO.optional(), ate: ISO.optional(),
      tipo: z.enum(['entrada', 'saida', 'devolucao']).optional(),
      busca: z.string().optional().describe('Trecho do código ou descrição do produto'),
      destino: z.string().optional().describe('Trecho do destino (saídas)'),
      limite: z.number().int().min(1).max(500).optional().describe('Padrão 100'),
    },
    annotations: ro,
  }, async (a) => {
    try {
      const vals = [a.de || null, a.ate || null];
      let where = `WHERE m.data >= COALESCE($1::date, CURRENT_DATE - 7) AND m.data <= COALESCE($2::date, CURRENT_DATE)`;
      if (a.tipo) { vals.push(a.tipo); where += ` AND m.tipo = $${vals.length}`; }
      if (a.busca) { vals.push('%' + a.busca + '%'); where += ` AND (p.codigo ILIKE $${vals.length} OR m.produto ILIKE $${vals.length})`; }
      if (a.destino) { vals.push('%' + a.destino + '%'); where += ` AND m.destino ILIKE $${vals.length}`; }
      const base = `FROM movimentacoes m LEFT JOIN produtos p ON p.id = m.produto_id ${where}`;
      const tot = await pool.query(`SELECT m.tipo, COUNT(*) AS n, COALESCE(SUM(m.valor_total),0) AS valor ${base} GROUP BY m.tipo ORDER BY m.tipo`, vals);
      const lim = a.limite || 100;
      const { rows } = await pool.query(
        `SELECT m.id, m.data, m.tipo, m.codigo_lote, p.codigo AS produto_codigo, m.produto, m.quantidade, m.unidade, m.preco_unitario, m.valor_total, m.destino, m.obs ${base} ORDER BY m.data DESC, m.id DESC LIMIT ${lim}`, vals);
      return ok({
        periodo: { de: a.de || 'últimos 7 dias', ate: a.ate || 'hoje' },
        totais_por_tipo: tot.rows.map((t) => ({ tipo: t.tipo, registros: Number(t.n), valor: r2(t.valor) })),
        exibindo: rows.length,
        movimentacoes: rows.map((m) => ({ data: dia(m.data), tipo: m.tipo, lote: m.codigo_lote, codigo: m.produto_codigo, produto: m.produto, quantidade: r3(m.quantidade), unidade: m.unidade, valor: r2(m.valor_total), destino: m.destino, obs: m.obs })),
      });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('entradas_saidas_por_dia', {
    title: 'Entradas e saídas por dia',
    description: 'Valor de entradas e de saídas (consumo) por dia, mais saídas por ajuste (perdas/contagem). Padrão: últimos 7 dias corridos.',
    inputSchema: { dias: z.number().int().min(1).max(90).optional() },
    annotations: ro,
  }, async (a) => {
    try {
      const dias = a.dias || 7;
      const mov = await pool.query(
        `SELECT m.data, m.tipo, COALESCE(SUM(m.valor_total),0) AS valor, COUNT(*) AS n FROM movimentacoes m
         WHERE m.data > CURRENT_DATE - $1::int AND m.tipo IN ('entrada','saida') GROUP BY m.data, m.tipo`, [dias]);
      const aj = await pool.query(
        `SELECT a.data::date AS data, COALESCE(SUM(ABS(a.diff) * COALESCE(l.preco_unitario,0)),0) AS valor
         FROM ajustes a LEFT JOIN lotes l ON l.id = a.lote_id WHERE a.diff < 0 AND a.data::date > CURRENT_DATE - $1::int GROUP BY a.data::date`, [dias]);
      const porDia = {};
      const slot = (d) => (porDia[d] = porDia[d] || { data: d, entradas: 0, saidas_consumo: 0, saidas_ajuste: 0 });
      mov.rows.forEach((r) => { slot(dia(r.data))[r.tipo === 'entrada' ? 'entradas' : 'saidas_consumo'] = r2(r.valor); });
      aj.rows.forEach((r) => { slot(dia(r.data)).saidas_ajuste = r2(r.valor); });
      return ok({ dias, por_dia: Object.values(porDia).sort((x, y) => x.data.localeCompare(y.data)) });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('pedidos_compra', {
    title: 'Pedidos de compra',
    description: 'Lista pedidos de compra. Por padrão só os em andamento (aberto/parcial/recebido); use status ou incluir_fechados para ver concluídos/cancelados. Filtros por fornecedor e por data de entrega prevista.',
    inputSchema: {
      status: z.enum(['aberto', 'parcial', 'recebido', 'concluido', 'cancelado']).optional(),
      fornecedor: z.string().optional().describe('Trecho do nome'),
      entrega_de: ISO.optional(), entrega_ate: ISO.optional(),
      incluir_fechados: z.boolean().optional(),
    },
    annotations: ro,
  }, async (a) => {
    try {
      const vals = [];
      let where = 'WHERE 1=1';
      if (a.status) { vals.push(a.status); where += ` AND pc.status = $${vals.length}`; }
      else if (!a.incluir_fechados) where += ` AND pc.status NOT IN ('concluido','cancelado')`;
      if (a.fornecedor) { vals.push('%' + a.fornecedor + '%'); where += ` AND f.nome ILIKE $${vals.length}`; }
      if (a.entrega_de) { vals.push(a.entrega_de); where += ` AND pc.data_entrega_prevista >= $${vals.length}`; }
      if (a.entrega_ate) { vals.push(a.entrega_ate); where += ` AND pc.data_entrega_prevista <= $${vals.length}`; }
      const { rows } = await pool.query(
        `SELECT pc.id, pc.status, pc.data_pedido, pc.data_entrega_prevista, pc.valor_total, pc.obs, f.nome AS fornecedor,
                (SELECT COUNT(*) FROM pedido_itens pi WHERE pi.pedido_id = pc.id) AS itens
         FROM pedidos_compra pc LEFT JOIN fornecedores f ON f.id = pc.fornecedor_id ${where}
         ORDER BY pc.data_entrega_prevista ASC NULLS LAST, pc.id DESC LIMIT 300`, vals);
      const hoje = dia(new Date());
      const pedidos = rows.map((p) => ({
        numero: p.id, fornecedor: p.fornecedor, status: p.status, data_pedido: dia(p.data_pedido), entrega_prevista: dia(p.data_entrega_prevista),
        atrasado: ['aberto', 'parcial'].includes(p.status) && p.data_entrega_prevista && dia(p.data_entrega_prevista) < hoje,
        itens: Number(p.itens), valor_total: r2(p.valor_total), obs: p.obs,
      }));
      return ok({ total: pedidos.length, valor_total: r2(pedidos.filter((p) => p.status !== 'cancelado').reduce((s, p) => s + p.valor_total, 0)), pedidos });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('detalhar_pedido', {
    title: 'Detalhar pedido de compra',
    description: 'Itens de um pedido de compra (quantidade pedida x recebida, volumes, preços).',
    inputSchema: { numero: z.number().int().describe('Número do pedido (ex.: 7 para #0007)') },
    annotations: ro,
  }, async (a) => {
    try {
      const ped = await pool.query(`SELECT pc.*, f.nome AS fornecedor, f.telefone FROM pedidos_compra pc LEFT JOIN fornecedores f ON f.id = pc.fornecedor_id WHERE pc.id = $1`, [a.numero]);
      if (!ped.rows.length) return erro('Pedido não encontrado');
      const it = await pool.query(`SELECT pi.*, p.codigo, p.descricao FROM pedido_itens pi JOIN produtos p ON p.id = pi.produto_id WHERE pi.pedido_id = $1 ORDER BY pi.id`, [a.numero]);
      const p = ped.rows[0];
      return ok({
        numero: p.id, fornecedor: p.fornecedor, telefone: p.telefone, status: p.status, data_pedido: dia(p.data_pedido), entrega_prevista: dia(p.data_entrega_prevista), valor_total: r2(p.valor_total), obs: p.obs,
        itens: it.rows.map((i) => ({
          codigo: i.codigo, produto: i.descricao, pedido: `${r3(i.quantidade_pedida)} ${i.unidade}`,
          volumes: i.quantidade_comprada ? `${r3(i.quantidade_comprada)} ${i.unidade_compra} (1 = ${r3(i.fator_conversao)} ${i.unidade})` : null,
          recebido: `${r3(i.quantidade_recebida)} ${i.unidade}`, preco_unitario: r2(i.preco_unitario), preco_por_volume: i.preco_unidade_compra === null ? null : r2(i.preco_unidade_compra), observacao: i.observacao,
        })),
      });
    } catch (e) { return erro(e.message); }
  });

  server.registerTool('buscar_produto', {
    title: 'Buscar produto',
    description: 'Busca produtos ativos por código, descrição ou código de barras. Retorna cadastro, localização, estoque mínimo/máximo, embalagens/códigos de barras e saldo atual.',
    inputSchema: { busca: z.string().min(1).describe('Código, parte da descrição ou código de barras') },
    annotations: ro,
  }, async (a) => {
    try {
      const { rows } = await pool.query(
        `SELECT p.id, p.codigo, p.descricao, p.unidade, p.estoque_minimo, p.estoque_maximo, p.localizacao_estoque, COALESCE(c.nome,'Sem categoria') AS categoria,
                COALESCE((SELECT SUM(quantidade_atual) FROM lotes WHERE produto_id = p.id AND quantidade_atual > 0),0) AS saldo
         FROM produtos p LEFT JOIN categorias c ON c.id = p.categoria_id
         WHERE p.ativo = TRUE AND (p.codigo ILIKE $1 OR p.descricao ILIKE $1 OR EXISTS (SELECT 1 FROM produto_codigos pc WHERE pc.produto_id = p.id AND pc.codigo_barras = $2))
         ORDER BY p.descricao LIMIT 25`, ['%' + a.busca + '%', a.busca]);
      const ids = rows.map((r) => r.id);
      const cod = ids.length ? await pool.query(`SELECT produto_id, codigo_barras, descricao_embalagem, unidade_compra, fator_conversao FROM produto_codigos WHERE produto_id = ANY($1)`, [ids]) : { rows: [] };
      return ok({
        total: rows.length,
        produtos: rows.map((p) => ({
          codigo: p.codigo, produto: p.descricao, categoria: p.categoria, unidade: p.unidade, localizacao: p.localizacao_estoque,
          saldo: r3(p.saldo), estoque_minimo: p.estoque_minimo === null ? null : r3(p.estoque_minimo), estoque_maximo: p.estoque_maximo === null ? null : r3(p.estoque_maximo),
          embalagens: cod.rows.filter((c) => c.produto_id === p.id).map((c) => ({ codigo_barras: c.codigo_barras, descricao: c.descricao_embalagem, equivalencia: `1 ${c.unidade_compra} = ${r3(c.fator_conversao)} ${p.unidade}` })),
        })),
      });
    } catch (e) { return erro(e.message); }
  });

  return server;
}

module.exports = function montarMcp(app, pool) {
  app.post('/mcp', async (req, res) => {
    const valido = tokenValido(req);
    if (valido === null) return res.status(503).json({ error: 'Conector MCP desligado: defina MCP_TOKEN no Railway' });
    if (!valido) return res.status(401).json({ error: 'Token inválido' });
    const server = criarServidor(pool);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Erro interno' }, id: null });
    }
  });
  // modo sem sessão: GET/DELETE não se aplicam
  const naoSuportado = (_, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Método não suportado' }, id: null });
  app.get('/mcp', naoSuportado);
  app.delete('/mcp', naoSuportado);
};
