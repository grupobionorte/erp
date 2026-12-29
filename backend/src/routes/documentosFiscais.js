const express = require("express");
const prisma = require("../lib/prisma");
const focusNfe = require("../services/focusNfe");
const averbacaoAtm = require("../services/averbacaoAtm");

const asyncHandler = require("../lib/asyncHandler");
const fuso = require("../lib/fuso");
const { ehUf, completarPercurso, problemaDePercurso } = require("../lib/ufs");
const router = express.Router();

// CNPJ da empresa emitente. Cada empresa tem token próprio na Focus, e é por
// este CNPJ que o serviço escolhe qual usar — com o token de outra empresa a
// Focus responde "CNPJ do emitente não autorizado". Vale para todo contato com
// o provedor (emitir, consultar, cancelar, e-mail, carta, encerramento): um
// documento da empresa A nunca pode ser consultado com o token da B.
async function cnpjDoEmitente(empresaId) {
  if (!empresaId) return undefined;
  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { cnpj: true } });
  return empresa?.cnpj;
}

// Averba (ou cancela a averbação de) um CT-e na AT&M e grava o resultado.
// Sem credenciais no Render não faz nada. Nunca impede a autorização nem o
// cancelamento do CT-e: se a AT&M falhar, fica marcado e dá para repetir
// pelo menu do CT-e.
async function averbarCte(documento, { cancelamento = false, forcar = false } = {}) {
  if (documento.tipo !== "CTe") return null;
  const cnpj = await cnpjDoEmitente(documento.empresaId);
  if (!averbacaoAtm.configurada(cnpj)) return null;

  const gravar = (data) => prisma.documentoFiscal.update({ where: { id: documento.id }, data });
  // A tela consulta o status em intervalos: duas consultas juntas veriam o
  // CT-e recém-autorizado e averbariam duas vezes. Só a primeira passa.
  if (!cancelamento && !forcar) {
    const { count } = await prisma.documentoFiscal.updateMany({
      where: { id: documento.id, averbacaoSituacao: null },
      data: { averbacaoSituacao: "enviando" },
    });
    if (!count) return null;
  }
  const situacaoErro = cancelamento ? "erro_cancelamento" : "erro";
  const url = cancelamento ? documento.xmlCancelamentoUrl : documento.xmlUrl;
  if (!url) {
    return gravar({
      averbacaoSituacao: situacaoErro,
      averbacaoMensagem: cancelamento
        ? "A Focus não devolveu o XML do cancelamento: cancele a averbação no portal da AT&M."
        : "CT-e sem XML autorizado para averbar.",
    });
  }
  try {
    const baixado = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!baixado.ok) throw new Error(`não foi possível baixar o XML (HTTP ${baixado.status})`);
    const xml = await baixado.text();
    const r = await averbacaoAtm.averbarXmlCte({ xml, cnpj, ambiente: focusNfe.ambienteDoTipo("CTe") });
    if (!r.ok) return gravar({ averbacaoSituacao: situacaoErro, averbacaoMensagem: r.mensagem });
    if (cancelamento) {
      return gravar({ averbacaoSituacao: "cancelada", averbacaoMensagem: r.protocolo ? `Cancelamento protocolo ${r.protocolo}` : null });
    }
    return gravar({
      averbacaoSituacao: "averbado",
      averbacaoProtocolo: r.protocolo,
      // O número da averbação é o que vai no MDF-e; sem ele, o protocolo.
      averbacaoNumero: r.numero || r.protocolo,
      averbacaoData: new Date(),
      averbacaoMensagem: null,
    });
  } catch (erro) {
    return gravar({ averbacaoSituacao: situacaoErro, averbacaoMensagem: `Falha ao falar com a AT&M: ${erro.message}` });
  }
}

// Referência enviada ao provedor. A primeira tentativa mantém o formato
// antigo ("cte-2") pra não quebrar os documentos já emitidos; a partir da
// segunda o número da tentativa entra no fim ("cte-2-2"). Isso destrava o
// caso em que um envio fica preso em processamento no provedor: a ref
// anterior continua ocupada, mas o documento pode ser mandado de novo.
function refDocumento(documento) {
  const base = `${documento.tipo.toLowerCase()}-${documento.id}`;
  const tentativa = documento.tentativaEnvio || 1;
  return tentativa > 1 ? `${base}-${tentativa}` : base;
}

// Converte um item de "documentosTransportados" (vindo do formulário do
// CTe) no formato que o Prisma espera pra criar um CteDocumento.
function mapCteDocumento(doc) {
  return {
    notaFiscalId: doc.notaFiscalId || undefined,
    tipo: doc.tipo || "Fiscal",
    // Só o tipo Outros leva descrição (descOutros); nos demais, sobra.
    descricaoOutros: doc.tipo === "Outros" ? (String(doc.descricaoOutros || "").trim() || undefined) : undefined,
    chaveAcesso: doc.chaveAcesso || undefined,
    numeroDocumento: doc.numeroDocumento || undefined,
    modelo: doc.modelo || undefined,
    serie: doc.serie || undefined,
    cfopPredominante: doc.cfopPredominante || undefined,
    dataEmissao: doc.dataEmissao ? new Date(doc.dataEmissao) : undefined,
    naturezaMercadoria: doc.naturezaMercadoria || undefined,
    outrasCaracteristicasCarga: doc.outrasCaracteristicasCarga || undefined,
    baseCalculoIcms: doc.baseCalculoIcms ?? undefined,
    valorIcms: doc.valorIcms ?? undefined,
    baseCalculoIcmsSt: doc.baseCalculoIcmsSt ?? undefined,
    valorIcmsSt: doc.valorIcmsSt ?? undefined,
    valorTotalProdutos: doc.valorTotalProdutos ?? undefined,
    valorTotalNota: doc.valorTotalNota ?? undefined,
    pesoBruto: doc.pesoBruto ?? undefined,
    m3: doc.m3 ?? undefined,
    quantidadeVolumes: doc.quantidadeVolumes ?? undefined,
    pesoLiquido: doc.pesoLiquido ?? undefined,
    pinSuframa: doc.pinSuframa || undefined,
    numeroPedido: doc.numeroPedido || undefined,
    numeroRomaneio: doc.numeroRomaneio || undefined,
    valorCargaAverbacao: doc.valorCargaAverbacao ?? undefined,
  };
}

// Busca NFe já autorizadas — usado no CTe pra achar a nota pela chave de
// acesso ou pelo número, sem precisar rolar a lista inteira. Exige pelo
// menos 3 caracteres pra não devolver tudo a cada tecla.
//
// A busca enxerga as empresas do grupo que o usuário pode acessar, não só a
// logada: é comum a NF-e sair pela Comércio e o CT-e pela Transportes, e
// antes era preciso digitar a nota inteira à mão.
router.get("/nfes-autorizadas", asyncHandler(async (req, res) => {
  const busca = (req.query.busca || "").trim();
  if (busca.length < 3) return res.json([]);
  const empresaIds = await empresasComNfeVisivel(req.usuario);

  const somenteDigitos = busca.replace(/\D/g, "");
  // "número" da NFe tem no máximo 9 dígitos — uma chave de acesso inteira
  // (44 dígitos) vira um número gigante que quebra o filtro (Prisma espera
  // um Int de verdade), então só tenta essa comparação quando faz sentido.
  const numeroBusca = somenteDigitos && somenteDigitos.length <= 9 ? Number(somenteDigitos) : NaN;

  const notas = await prisma.documentoFiscal.findMany({
    where: {
      tipo: "NFe",
      status: "autorizado",
      empresaId: { in: empresaIds },
      OR: [
        ...(somenteDigitos ? [{ chaveAcesso: { contains: somenteDigitos } }] : []),
        ...(Number.isSafeInteger(numeroBusca) ? [{ numero: numeroBusca }] : []),
      ],
    },
    include: {
      destinatario: true, itens: { include: { produto: true } },
      empresa: { select: { id: true, razaoSocial: true } },
    },
    orderBy: { dataEmissao: "desc" },
    take: 20,
  });

  res.json(notas);
}));

const digitos = (v) => String(v || "").replace(/\D/g, "");

/**
 * Empresas cujas NF-e o usuário pode trazer para o CT-e: a logada e as
 * outras a que ele tem acesso (admin: todas as ativas), desde que nelas o
 * menu de NF-e esteja liberado. É a mesma regra do login e das permissões
 * por empresa — buscar a nota não pode abrir o que o menu fecha.
 */
async function empresasComNfeVisivel(usuarioSessao) {
  const usuario = await prisma.usuario.findUnique({
    where: { id: usuarioSessao.id },
    select: {
      papel: true, permissoes: true,
      empresas: { where: { ativo: true }, select: { id: true } },
      permissoesPorEmpresa: { select: { empresaId: true, menus: true } },
    },
  });
  const candidatas = usuario?.papel === "admin"
    ? (await prisma.empresa.findMany({ where: { ativo: true }, select: { id: true } })).map((e) => e.id)
    : (usuario?.empresas || []).map((e) => e.id);
  if (usuarioSessao.empresaId && !candidatas.includes(usuarioSessao.empresaId)) candidatas.push(usuarioSessao.empresaId);

  return candidatas.filter((id) => {
    if (id === usuarioSessao.empresaId) return true;
    const daEmpresa = usuario.permissoesPorEmpresa.find((p) => p.empresaId === id);
    const menus = daEmpresa ? daEmpresa.menus || [] : usuario.permissoes || [];
    // Lista vazia é "tudo liberado", como no restante do sistema.
    return !menus.length || menus.includes("notasFiscais");
  });
}

async function copiarEnderecoPara(tx, endereco) {
  if (!endereco) return null;
  const { id: _id, ...dados } = endereco;
  const criado = await tx.endereco.create({ data: dados });
  return criado.id;
}

/**
 * Traz para o CT-e o que a NF-e já sabe: remetente, destinatário, trajeto,
 * veículo e motorista. A nota pode ser de outra empresa do grupo; os
 * cadastros, não — cada empresa tem os seus. Remetente e destinatário são
 * procurados pelo CNPJ/CPF na empresa logada e, se não existirem, copiados
 * (cópia, nunca mudança de dono, como em Copiar cadastros). Veículo é
 * procurado pela placa e não é criado: a frota é cadastro de quem opera.
 */
router.post("/cte/importar-nfe", asyncHandler(async (req, res) => {
  const empresaAtual = req.usuario.empresaId;
  if (!empresaAtual) return res.status(400).json({ erro: "Escolha uma empresa no login antes de emitir CT-e" });

  const nota = await prisma.documentoFiscal.findUnique({
    where: { id: Number(req.body.notaId) },
    include: {
      empresa: { include: { endereco: true } },
      destinatario: { include: { endereco: true } },
      localRetirada: { include: { endereco: true } },
      veiculo: true, veiculoReboque: true, veiculoReboque2: true, veiculoReboque3: true,
    },
  });
  if (!nota || nota.tipo !== "NFe" || nota.status !== "autorizado") {
    return res.status(404).json({ erro: "NF-e autorizada não encontrada" });
  }
  if (!(await empresasComNfeVisivel(req.usuario)).includes(nota.empresaId)) {
    return res.status(403).json({ erro: "Seu usuário não tem acesso às notas dessa empresa" });
  }

  const avisos = [];
  const criados = [];
  const resultado = await prisma.$transaction(async (tx) => {
    const clientePorDocumento = async (documento) => {
      const doc = digitos(documento);
      if (!doc) return null;
      // Inclui os excluídos: o CNPJ é único por empresa e papel, então criar
      // de novo falharia. Achando um excluído, usa e avisa.
      const lista = await tx.pessoa.findMany({ where: { empresaId: empresaAtual, papel: "cliente" } });
      const iguais = lista.filter((p) => digitos(p.documento) === doc);
      const achado = iguais.find((p) => p.ativo) || iguais[0] || null;
      if (achado && !achado.ativo) avisos.push(`${achado.nomeRazaoSocial} está excluído nos clientes desta empresa; reative o cadastro.`);
      return achado;
    };

    // Remetente: quem emitiu a nota. Sendo a própria empresa logada, fica em
    // branco, como no CT-e gerado da NF-e — o emitente é o remetente.
    let remetenteId = null;
    if (nota.empresaId !== empresaAtual) {
      const emitente = nota.empresa;
      let remetente = await clientePorDocumento(emitente.cnpj);
      if (!remetente) {
        remetente = await tx.pessoa.create({
          data: {
            tipo: "pessoa_juridica",
            nomeRazaoSocial: emitente.razaoSocial,
            nomeFantasia: emitente.nomeFantasia || null,
            documento: emitente.cnpj,
            ie: emitente.ie || null,
            // Só afirma "Contribuinte" quando há IE; sem ela, não inventa.
            indicadorIe: emitente.ie ? "Contribuinte" : null,
            eCliente: true,
            papel: "cliente",
            enderecoId: await copiarEnderecoPara(tx, emitente.endereco),
            empresaId: empresaAtual,
          },
        });
        criados.push(`${remetente.nomeRazaoSocial} (remetente)`);
      }
      remetenteId = remetente.id;
    }

    let destinatarioId = null;
    if (nota.destinatario) {
      let destinatario = await clientePorDocumento(nota.destinatario.documento);
      if (!destinatario) {
        const { id: _id, criadoEm: _c, enderecoId: _e, empresaId: _emp, endereco, ...dados } = nota.destinatario;
        destinatario = await tx.pessoa.create({
          data: { ...dados, papel: "cliente", eCliente: true, eFornecedor: false, enderecoId: await copiarEnderecoPara(tx, endereco), empresaId: empresaAtual },
        });
        criados.push(`${destinatario.nomeRazaoSocial} (destinatário)`);
      }
      destinatarioId = destinatario.id;
    }

    // Veículos pela placa, na frota da empresa logada.
    const frota = await tx.veiculo.findMany({ where: { empresaId: empresaAtual, ativo: true }, select: { id: true, placa: true } });
    const placa = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const naFrota = (v) => {
      if (!v) return null;
      const achado = frota.find((f) => placa(f.placa) === placa(v.placa));
      if (!achado) avisos.push(`Placa ${v.placa} não está cadastrada nesta empresa: escolha o veículo à mão ou copie o cadastro.`);
      return achado?.id || null;
    };

    return {
      remetenteId,
      destinatarioId,
      veiculoId: naFrota(nota.veiculo),
      reboquesIds: [naFrota(nota.veiculoReboque), naFrota(nota.veiculoReboque2), naFrota(nota.veiculoReboque3)],
    };
  });

  // Trajeto: começa onde a carga foi retirada (local de retirada da nota) ou
  // no emitente; termina no destinatário.
  const inicio = nota.localRetirada?.endereco || nota.empresa?.endereco;
  const fim = nota.destinatario?.endereco;

  res.json({
    ...resultado,
    nomeMotorista: nota.nomeMotorista || null,
    cpfMotorista: nota.cpfMotorista || null,
    ufInicio: inicio?.uf || null,
    origemPercurso: inicio?.cidade || null,
    ufFim: fim?.uf || null,
    destinoPercurso: fim?.cidade || null,
    empresaDaNota: nota.empresa?.razaoSocial,
    outraEmpresa: nota.empresaId !== empresaAtual,
    criados,
    avisos,
  });
}));

router.get("/", asyncHandler(async (req, res) => {
  const { tipo } = req.query;
  const { empresaId } = req.usuario;

  // A listagem carrega só o que a tela desenha. Antes vinham itens,
  // produtos, documentos transportados e todas as pessoas de cada
  // documento — dezenas de registros por linha para exibir seis colunas, o
  // que ia ficando lento conforme o volume crescia. Para abrir ou editar um
  // documento, a tela busca a versão completa em /documentos-fiscais/:id.
  const limite = Math.min(Number(req.query.limite) || 300, 1000);

  const where = {
    ...(tipo ? { tipo } : {}),
    // Diferente dos outros cadastros, documento fiscal sempre tem uma
    // empresa (é obrigatório desde o início) — não existe "documento
    // sem empresa" pra tratar aqui.
    ...(empresaId ? { empresaId } : {}),
  };

  // Busca por número, cliente ou chave — os três jeitos de procurar uma
  // nota na prática. Feita aqui, e não na tela, para alcançar todas as
  // notas e não só as da página aberta.
  const busca = String(req.query.busca || "").trim();
  if (busca) {
    const digitos = busca.replace(/\D/g, "");
    where.OR = [
      { destinatario: { nomeRazaoSocial: { contains: busca, mode: "insensitive" } } },
      ...(digitos ? [{ chaveAcesso: { contains: digitos } }] : []),
      ...(/^\d{1,9}$/.test(busca) ? [{ numero: Number(busca) }] : []),
    ];
  }

  // Período pela data de emissão, em dias inteiros de Cuiabá. Rascunho
  // entra sempre, qualquer que seja a data: sumir do filtro do mês faria
  // ele ser esquecido.
  const diaValido = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  if (diaValido(req.query.de) || diaValido(req.query.ate)) {
    const { inicio, fim } = fuso.intervaloNoFuso(
      diaValido(req.query.de) ? req.query.de : null,
      diaValido(req.query.ate) ? req.query.ate : null
    );
    where.AND = [{ OR: [{ dataEmissao: { gte: inicio, lte: fim } }, { status: "rascunho" }] }];
  }

  // Situação. No MDF-e, "encerrado" não existe no banco: é o autorizado com
  // data de encerramento. Por isso ali "autorizado" quer dizer o que ainda
  // está em aberto (o que precisa ser encerrado), e "encerrado" o fechado.
  const situacao = String(req.query.status || "");
  const SITUACOES = ["rascunho", "enviado", "autorizado", "rejeitado", "cancelado", "encerrado"];
  if (SITUACOES.includes(situacao)) {
    const filtro = tipo === "MDFe" && situacao === "autorizado" ? { status: "autorizado", dataEncerramento: null }
      : tipo === "MDFe" && situacao === "encerrado" ? { status: "autorizado", dataEncerramento: { not: null } }
      : situacao === "encerrado" ? null
      : { status: situacao };
    if (filtro) where.AND = [...(where.AND || []), filtro];
  }

  // Com "pagina", a resposta vem paginada: { documentos, total, pagina,
  // paginas }. Sem, continua a lista simples — o CT-e e o MDF-e usam esta
  // mesma rota para escolher documentos.
  const paginado = req.query.pagina !== undefined;
  const porPagina = Math.min(Math.max(Number(req.query.porPagina) || 50, 1), 200);
  const pagina = Math.max(Number(req.query.pagina) || 1, 1);

  const documentos = await prisma.documentoFiscal.findMany({
    where,
    include: {
      destinatario: { select: { id: true, nomeRazaoSocial: true, documento: true } },
      // Coluna "Tomador" do CT-e quando quem paga é o "outro tomador".
      outroTomador: { select: { id: true, nomeRazaoSocial: true, documento: true } },
      // Só o que o menu de ações precisa: enviar ao motorista pelo WhatsApp.
      veiculo: {
        select: {
          id: true, placa: true,
          motorista: { select: { id: true, nome: true, telefone: true } },
        },
      },
      veiculoReboque: { select: { id: true, placa: true } },
      veiculoReboque2: { select: { id: true, placa: true } },
      veiculoReboque3: { select: { id: true, placa: true } },
      // Contagem em vez das listas inteiras.
      _count: { select: { documentosTransportados: true, documentosVinculados: true } },
    },
    // Paginado: número maior primeiro, como a tela sempre ordenou — a nota
    // recém-emitida é a que se procura, e o rascunho (sem número) fica no
    // topo, onde precisa estar para virar nota.
    // O CT-e deixa ordenar pelo número clicando no cabeçalho ("ordem"):
    // crescente com o rascunho primeiro, decrescente com o rascunho por último.
    orderBy: !paginado
      ? { dataEmissao: "desc" }
      : req.query.ordem === "numeroAsc"
        ? [{ numero: { sort: "asc", nulls: "first" } }, { id: "asc" }]
        : req.query.ordem === "numeroDesc"
          ? [{ numero: { sort: "desc", nulls: "last" } }, { id: "desc" }]
          : [{ numero: { sort: "desc", nulls: "first" } }, { id: "desc" }],
    ...(paginado ? { skip: (pagina - 1) * porPagina, take: porPagina } : { take: limite }),
  });

  if (!paginado) return res.json(documentos);

  const total = await prisma.documentoFiscal.count({ where });
  res.json({ documentos, total, pagina, porPagina, paginas: Math.max(Math.ceil(total / porPagina), 1) });
}));

// Entrega o XML como arquivo para download. O link direto do provedor abre
// o XML na tela do navegador (e o atributo "download" é ignorado em outro
// domínio), então o servidor busca o arquivo e manda com
// Content-Disposition: attachment.
router.get("/:id/xml", asyncHandler(async (req, res) => {
  const documento = await prisma.documentoFiscal.findUnique({
    where: { id: Number(req.params.id) },
    select: { tipo: true, numero: true, chaveAcesso: true, xmlUrl: true },
  });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (!documento.xmlUrl) return res.status(404).json({ erro: "Este documento ainda não tem XML. Use \"Buscar XML\"." });

  let resposta;
  try {
    resposta = await fetch(documento.xmlUrl);
  } catch (erro) {
    return res.status(502).json({ erro: `Não foi possível buscar o XML no provedor: ${erro.message}` });
  }
  if (!resposta.ok) {
    return res.status(502).json({ erro: `O provedor não entregou o XML (HTTP ${resposta.status})` });
  }
  const xml = Buffer.from(await resposta.arrayBuffer());

  // Mesmo padrão de nome do pacote mensal: o contador acha pelo número.
  const nome = `${documento.tipo}-${String(documento.numero || "s-n").padStart(6, "0")}-${documento.chaveAcesso || ""}.xml`;
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${nome}"`);
  res.send(xml);
}));

// Produtos com NCM para escolher o predominante do MDF-e. Vem por aqui, e
// não por /produtos, porque quem emite manifesto não precisa ter o menu de
// cadastro de produtos.
// Inclui os produtos das outras empresas do grupo, como a busca automática:
// a Transportes leva o produto que a Comércio cadastrou. Mesmo produto com
// o mesmo NCM aparece uma vez só.
router.get("/produtos-ncm", asyncHandler(async (req, res) => {
  const produtos = await prisma.produto.findMany({
    where: { ativo: true, ncm: { not: "" } },
    select: { id: true, descricao: true, ncm: true, unidade: true, empresaId: true },
    orderBy: { descricao: "asc" },
  });
  const daEmpresa = (p) => (p.empresaId === req.usuario.empresaId ? 0 : 1);
  const vistos = new Set();
  res.json(produtos
    .sort((a, b) => a.descricao.localeCompare(b.descricao, "pt-BR") || daEmpresa(a) - daEmpresa(b))
    .filter((p) => {
      const chave = `${normalizarDescricao(p.descricao)}|${String(p.ncm).replace(/\D/g, "")}`;
      return !vistos.has(chave) && vistos.add(chave);
    })
    // A unidade vai junto: é ela que diz ao CT-e se o produto é vendido por
    // peso ou por volume.
    .map(({ id, descricao, ncm, unidade }) => ({ id, descricao, ncm: String(ncm).replace(/\D/g, ""), unidade })));
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const documento = await prisma.documentoFiscal.findUnique({
    where: { id: Number(req.params.id) },
    // Documento completo: é daqui que a tela de edição se abastece, já que
    // a listagem passou a trazer só o resumo.
    include: {
      destinatario: { include: { endereco: true } }, remetente: true, expedidor: true, recebedor: true, outroTomador: true, transportadora: true,
      veiculo: { include: { motorista: true } },
      veiculoReboque: true, veiculoReboque2: true, veiculoReboque3: true,
      colaboradorResponsavel: true, itens: { include: { produto: true } },
      documentosTransportados: { include: { notaFiscal: true } }, documentosVinculados: true,
      localRetirada: { include: { endereco: true } },
    },
  });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  res.json(documento);
}));

// Passo 1: monta o rascunho da NFe a partir dos cadastros — é aqui que os
// cadastros de clientes e produtos "viram" um documento fiscal. Número e
// série vêm automaticamente da numeração configurada em Configurações
// para a empresa da sessão atual (e o contador já sai incrementado, pra
// nunca repetir número mesmo com duas pessoas emitindo ao mesmo tempo).
// Cavalo mecânico sempre puxa reboque. Sem reboque, o MDF-e da viagem é
// recusado (rejeição 523) e a NF-e/CT-e sai com a composição incompleta —
// então a regra vale já no cadastro da NF-e e do CT-e, não só na emissão.
const ehCavalo = (tipoRodado) =>
  String(tipoRodado || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().startsWith("cavalo");

// Tomador do frete: quem paga o CT-e. Nunca tem valor padrão — nem no CT-e
// novo, nem no clonado, nem no gerado da NF-e. Já houve CT-e indo com o
// destinatário como tomador só porque ninguém mexeu no campo, e o tomador
// errado vai para a SEFAZ e para a cobrança. Por isso a escolha é sempre de
// quem lança, e sem ela o CT-e não grava nem emite. Remetente pode ficar sem
// cadastro (é a própria empresa); expedidor e recebedor, não: a Focus monta
// o tomador com os dados desse bloco, e sem a pessoa não há dados.
// "Outros" é quem paga sem ser nenhum dos quatro (a empresa do grupo que
// contratou o frete, por exemplo): vai com os dados próprios (toma4).
const PAPEIS_TOMADOR = ["Remetente", "Expedidor", "Recebedor", "Destinatário", "Outros"];
function problemaDeTomador({ definicaoTomador, expedidorId, recebedorId, outroTomadorId }) {
  if (!definicaoTomador) {
    return "Escolha quem é o tomador do frete (remetente, expedidor, recebedor, destinatário ou outro).";
  }
  if (!PAPEIS_TOMADOR.includes(definicaoTomador)) {
    return `Tomador do frete inválido: ${definicaoTomador}.`;
  }
  if (definicaoTomador === "Expedidor" && !expedidorId) {
    return "O tomador marcado é o expedidor, mas nenhum expedidor foi escolhido.";
  }
  if (definicaoTomador === "Recebedor" && !recebedorId) {
    return "O tomador marcado é o recebedor, mas nenhum recebedor foi escolhido.";
  }
  if (definicaoTomador === "Outros" && !outroTomadorId) {
    return "O tomador marcado é \"Outro tomador\", mas ninguém foi escolhido nessa linha.";
  }
  return null;
}

async function problemaDeReboque(veiculoId, reboquesIds) {
  if (!veiculoId) return null;
  const veiculo = await prisma.veiculo.findUnique({ where: { id: Number(veiculoId) }, select: { placa: true, tipoRodado: true } });
  if (!veiculo || !ehCavalo(veiculo.tipoRodado)) return null;
  if ((reboquesIds || []).some(Boolean)) return null;
  return `O veículo ${veiculo.placa} é cavalo mecânico: informe pelo menos uma placa de reboque.`;
}

router.post("/nfe/rascunho", asyncHandler(async (req, res) => {
  const { empresaId } = req.usuario;
  const {
    destinatarioId, transportadoraId, veiculoId, veiculoReboqueId, veiculoReboque2Id, veiculoReboque3Id,
    naturezaOperacao, modalidadeFrete, dataSaida, horaSaida, informacoesComplementares, itens,
    finalidadeOperacao, chaveNfeReferenciada, consumidorFinal, indicadorPresenca, formaPagamento,
    valorFrete, valorSeguro, valorDesconto, quantidadeVolumes, especieVolumes, pesoBrutoTotal, pesoLiquidoTotal,
    dataEmissao, colaboradorResponsavelId, localRetiradaId,
    baseCalculoIcms, valorIcms, baseCalculoIcmsSt, valorIcmsSt, outrasDespesas, valorIpi,
  } = req.body;

  if (!empresaId) {
    return res.status(400).json({ erro: "Escolha uma empresa (na tela de login) antes de emitir notas fiscais" });
  }
  if (!destinatarioId || !itens?.length) {
    return res.status(400).json({ erro: "destinatarioId e itens são obrigatórios" });
  }
  const semReboqueNfe = await problemaDeReboque(veiculoId, [veiculoReboqueId, veiculoReboque2Id, veiculoReboque3Id]);
  if (semReboqueNfe) return res.status(400).json({ erro: semReboqueNfe });

  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
  if (!empresa) return res.status(400).json({ erro: "Empresa inválida" });

  const produtos = await prisma.produto.findMany({
    where: { id: { in: itens.map((i) => i.produtoId) } },
  });

  const itensCalculados = itens.map((item) => {
    const produto = produtos.find((p) => p.id === item.produtoId);
    if (!produto) throw new Error(`Produto ${item.produtoId} não encontrado`);
    const valorUnitario = item.valorUnitario ?? produto.valorUnitario ?? 0;
    return {
      produtoId: produto.id,
      quantidade: item.quantidade,
      valorUnitario,
      valorTotal: valorUnitario * item.quantidade,
      cfopUtilizado: item.cfopUtilizado || produto.cfopPadrao,
      ncmUtilizado: item.ncmUtilizado || produto.ncm,
      cstUtilizado: item.cstUtilizado || produto.cstIcms,
    };
  });

  // Total da nota = soma dos itens + frete + seguro - desconto (mesma
  // conta que a SEFAZ usa pro vNF da NFe).
  const totalItens = itensCalculados.reduce((soma, i) => soma + i.valorTotal, 0);
  const valorTotal = totalItens + (valorFrete || 0) + (valorSeguro || 0) - (valorDesconto || 0) + (valorIpi || 0) + (outrasDespesas || 0);

  // Incrementa o contador da empresa antes de usar o número — assim duas
  // notas nunca saem com o mesmo número, mesmo se forem criadas ao mesmo
  // tempo por pessoas diferentes.
  const empresaAtualizada = await prisma.empresa.update({
    where: { id: empresaId },
    data: { nfeProximoNumero: { increment: 1 } },
  });
  const numero = empresaAtualizada.nfeProximoNumero - 1;
  const serie = Number.parseInt(empresa.nfeSerie, 10);

  const documento = await prisma.documentoFiscal.create({
    data: {
      tipo: "NFe",
      status: "rascunho",
      empresaId,
      destinatarioId,
      transportadoraId: transportadoraId || undefined,
      veiculoId: veiculoId || undefined,
      veiculoReboqueId: veiculoReboqueId || undefined,
      veiculoReboque2Id: veiculoReboque2Id || undefined,
      veiculoReboque3Id: veiculoReboque3Id || undefined,
      colaboradorResponsavelId: colaboradorResponsavelId || undefined,
      localRetiradaId: localRetiradaId ? Number(localRetiradaId) : undefined,
      numero,
      serie: Number.isNaN(serie) ? undefined : serie,
      dataEmissao: dataNoFusoComHoraAtual(dataEmissao),
      naturezaOperacao: naturezaOperacao || undefined,
      modalidadeFrete: modalidadeFrete || undefined,
      dataSaida: dataHoraNoFuso(dataSaida, horaSaida),
      informacoesComplementares: informacoesComplementares || undefined,
      finalidadeOperacao: finalidadeOperacao || undefined,
      chaveNfeReferenciada: chaveNfeReferenciada ? String(chaveNfeReferenciada).replace(/\D/g, "") : undefined,
      consumidorFinal: typeof consumidorFinal === "boolean" ? consumidorFinal : undefined,
      indicadorPresenca: indicadorPresenca || undefined,
      formaPagamento: formaPagamento || undefined,
      valorFrete: valorFrete || undefined,
      valorSeguro: valorSeguro || undefined,
      valorDesconto: valorDesconto || undefined,
      quantidadeVolumes: quantidadeVolumes || undefined,
      especieVolumes: especieVolumes || undefined,
      pesoBrutoTotal: pesoBrutoTotal || undefined,
      pesoLiquidoTotal: pesoLiquidoTotal || undefined,
      baseCalculoIcms: baseCalculoIcms || undefined,
      valorIcms: valorIcms || undefined,
      baseCalculoIcmsSt: baseCalculoIcmsSt || undefined,
      valorIcmsSt: valorIcmsSt || undefined,
      outrasDespesas: outrasDespesas || undefined,
      valorIpi: valorIpi || undefined,
      valorTotal,
      itens: { create: itensCalculados },
    },
    include: { itens: { include: { produto: true } }, destinatario: true, remetente: true, expedidor: true, recebedor: true, outroTomador: true, transportadora: true, veiculo: { include: { motorista: true } }, veiculoReboque: true, colaboradorResponsavel: true },
  });

  res.status(201).json(documento);
}));

// Rascunho de CTe — o tomador do serviço normalmente é o destinatário da
// mercadoria (quem recebe e paga o frete). transportadoraId aqui é
// informativo, caso o frete seja subcontratado de terceiros.
// Rascunho de CTe — o tomador do serviço normalmente é o destinatário da
// mercadoria (quem recebe e paga o frete). Número e série vêm da
// numeração de CTe configurada em Configurações, igual a NFe.
router.post("/cte/rascunho", asyncHandler(async (req, res) => {
  const { empresaId } = req.usuario;
  const {
    tomadorId, transportadoraId, veiculoId, veiculoReboqueId, veiculoReboque2Id, veiculoReboque3Id,
    nomeMotorista, cpfMotorista, produtoPredominante, valorTotalCarga,
    unidadeMedidaCarga, volumeM3Total,
    origemPercurso, destinoPercurso, distanciaKm, ufInicio, ufFim, naturezaOperacao, informacoesComplementares, valorTotal,
    remetenteId, expedidorId, recebedorId, outroTomadorId, definicaoTomador, formaPagamento,
    cfopPrestacao, cstIcmsPrestacao, baseCalculoIcmsPrestacao, aliquotaIcmsPrestacao,
    percentualReducaoBaseIcms, valorIcmsNaoTributado, valorIcmsOutras, valorCreditoPresumidoIcms, valorFcp,
    dataEmissao, colaboradorResponsavelId, documentosTransportados, cstIbsCbsPrestacao, classificacaoTributariaIbsCbsPrestacao,
    tipoServico, dataTransporte, horaTransporte, cteGlobalizado, tipoCte,
  } = req.body;

  if (!empresaId) {
    return res.status(400).json({ erro: "Escolha uma empresa (na tela de login) antes de emitir CTe" });
  }
  if (!tomadorId || !valorTotal) {
    return res.status(400).json({ erro: "tomadorId e valorTotal são obrigatórios" });
  }
  const semTomador = problemaDeTomador({ definicaoTomador, expedidorId, recebedorId, outroTomadorId });
  if (semTomador) return res.status(400).json({ erro: semTomador });
  const semReboqueCte = await problemaDeReboque(veiculoId, [veiculoReboqueId, veiculoReboque2Id, veiculoReboque3Id]);
  if (semReboqueCte) return res.status(400).json({ erro: semReboqueCte });

  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
  if (!empresa) return res.status(400).json({ erro: "Empresa inválida" });

  const empresaAtualizada = await prisma.empresa.update({
    where: { id: empresaId },
    data: { cteProximoNumero: { increment: 1 } },
  });
  const numero = empresaAtualizada.cteProximoNumero - 1;
  const serie = Number.parseInt(empresa.cteSerie, 10);

  const documento = await prisma.documentoFiscal.create({
    data: {
      tipo: "CTe",
      status: "rascunho",
      empresaId,
      destinatarioId: tomadorId,
      remetenteId: remetenteId || undefined,
      expedidorId: expedidorId || undefined,
      recebedorId: recebedorId || undefined,
      // Só guarda o "outro tomador" quando é ele que paga: escolhido e
      // depois trocado por outro papel, não fica pessoa sobrando no CT-e.
      outroTomadorId: definicaoTomador === "Outros" ? outroTomadorId || undefined : undefined,
      definicaoTomador,
      transportadoraId: transportadoraId || undefined,
      veiculoId: veiculoId || undefined,
      veiculoReboqueId: veiculoReboqueId || undefined,
      veiculoReboque2Id: veiculoReboque2Id || undefined,
      veiculoReboque3Id: veiculoReboque3Id || undefined,
      produtoPredominante: produtoPredominante || undefined,
      valorTotalCarga: valorTotalCarga ? Number(valorTotalCarga) : undefined,
      unidadeMedidaCarga: unidadeMedidaCarga || undefined,
      volumeM3Total: volumeM3Total ? Number(volumeM3Total) : undefined,
      nomeMotorista: nomeMotorista || undefined,
      cpfMotorista: cpfMotorista || undefined,
      origemPercurso: origemPercurso || undefined,
      destinoPercurso: destinoPercurso || undefined,
      distanciaKm: distanciaKm || undefined,
      ufInicio: ufInicio || undefined,
      ufFim: ufFim || undefined,
      cstIbsCbsPrestacao: cstIbsCbsPrestacao || undefined,
      classificacaoTributariaIbsCbsPrestacao: classificacaoTributariaIbsCbsPrestacao || undefined,
      tipoServico: tipoServico || undefined,
      // Um dia, ao meio-dia de Cuiabá. Gravado à meia-noite UTC, aparecia no
      // DACTe ("SAIDA: ...") com um dia a menos. A hora fica em horaTransporte.
      dataTransporte: dataTransporte ? dataHoraNoFuso(dataTransporte, "12:00") : undefined,
      horaTransporte: horaTransporte || undefined,
      cteGlobalizado: typeof cteGlobalizado === "boolean" ? cteGlobalizado : undefined,
      tipoCte: tipoCte || undefined,
      naturezaOperacao: naturezaOperacao || undefined,
      informacoesComplementares: informacoesComplementares || undefined,
      formaPagamento: formaPagamento || undefined,
      cfopPrestacao: cfopPrestacao || undefined,
      cstIcmsPrestacao: cstIcmsPrestacao || undefined,
      baseCalculoIcmsPrestacao: baseCalculoIcmsPrestacao || undefined,
      aliquotaIcmsPrestacao: aliquotaIcmsPrestacao || undefined,
      percentualReducaoBaseIcms: percentualReducaoBaseIcms || undefined,
      valorIcmsNaoTributado: valorIcmsNaoTributado || undefined,
      valorIcmsOutras: valorIcmsOutras || undefined,
      valorCreditoPresumidoIcms: valorCreditoPresumidoIcms || undefined,
      valorFcp: valorFcp || undefined,
      dataEmissao: dataNoFusoComHoraAtual(dataEmissao),
      colaboradorResponsavelId: colaboradorResponsavelId || undefined,
      numero,
      serie: Number.isNaN(serie) ? undefined : serie,
      valorTotal,
      documentosTransportados: documentosTransportados?.length
        ? { create: documentosTransportados.map(mapCteDocumento) }
        : undefined,
    },
    include: {
      destinatario: true, remetente: true, expedidor: true, recebedor: true, outroTomador: true,
      transportadora: true, veiculo: { include: { motorista: true } }, veiculoReboque: true,
      documentosTransportados: { include: { notaFiscal: true } },
    },
  });

  res.status(201).json(documento);
}));

// Rascunho de MDFe — reúne o veículo, o motorista e as NFe/CTe (já
// autorizadas) que vão ser transportadas nessa viagem.
router.post("/mdfe/rascunho", asyncHandler(async (req, res) => {
  const { empresaId, transportadoraId, veiculoId, nomeMotorista, cpfMotorista, ufPercurso, documentosVinculadosIds } = req.body;

  if (!empresaId || !transportadoraId || !veiculoId || !documentosVinculadosIds?.length) {
    return res.status(400).json({
      erro: "empresaId, transportadoraId, veiculoId e documentosVinculadosIds são obrigatórios",
    });
  }

  const documentosVinculados = await prisma.documentoFiscal.findMany({
    where: { id: { in: documentosVinculadosIds }, status: "autorizado" },
  });

  if (documentosVinculados.length !== documentosVinculadosIds.length) {
    return res.status(400).json({
      erro: "Todos os documentos vinculados precisam existir e estar autorizados",
    });
  }

  const documento = await prisma.documentoFiscal.create({
    data: {
      tipo: "MDFe",
      status: "rascunho",
      empresaId,
      transportadoraId,
      veiculoId,
      nomeMotorista,
      cpfMotorista,
      ufPercurso,
      documentosVinculados: { connect: documentosVinculadosIds.map((id) => ({ id })) },
    },
    include: { veiculo: true, transportadora: true, documentosVinculados: true },
  });

  res.status(201).json(documento);
}));

// O MDF-e de carga lotação exige o NCM do produto predominante, e essa
// informação vive no cadastro de produtos. Procura pela descrição, que é o
// que foi escolhido no CT-e. A comparação ignora maiúsculas, acentos e
// espaços repetidos: "Cavaco  de madeira" no CT-e e "CAVACO DE MADEIRA" no
// cadastro são o mesmo produto, e a busca exata recusava o manifesto com o
// produto cadastrado. Primeiro o cadastro da empresa emitente; sem ele, o
// das outras empresas do grupo (NCM é do produto, não de quem o cadastrou).
const normalizarDescricao = (t) => String(t || "")
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/\s+/g, " ").trim().toUpperCase();

async function ncmDoProduto(descricao, empresaId) {
  const alvo = normalizarDescricao(descricao);
  if (!alvo) return null;
  const produtos = await prisma.produto.findMany({
    where: { ncm: { not: "" } },
    select: { descricao: true, ncm: true, empresaId: true, ativo: true },
  });
  const iguais = produtos.filter((p) => normalizarDescricao(p.descricao) === alvo && String(p.ncm).replace(/\D/g, ""));
  const prioridade = (p) => (p.empresaId === empresaId ? 0 : p.empresaId == null ? 1 : 2) + (p.ativo ? 0 : 3);
  const escolhido = iguais.sort((a, b) => prioridade(a) - prioridade(b))[0];
  return escolhido ? String(escolhido.ncm).replace(/\D/g, "") : null;
}

// Produto predominante e NCM do MDF-e. O cadastro de produtos é por empresa:
// a NF-e da Comércio traz um produto que a Transportes pode não ter, e o
// CT-e às vezes traz no lugar do produto a natureza da operação ("Venda de
// mercadoria"), que não é produto nenhum — sem NCM, o manifesto de carga
// lotação não passa. Sem achar pelo nome no cadastro, vale o item da própria
// NF-e transportada pelos CT-es: descrição e NCM de documento autorizado,
// nada inventado. Entre vários itens, o de maior valor é o predominante.
async function produtoDoManifesto(descricao, empresaId, cteIds) {
  const ncm = await ncmDoProduto(descricao, empresaId);
  if (ncm || !cteIds?.length) return { descricao, ncm };

  const docs = await prisma.cteDocumento.findMany({
    where: { cteId: { in: cteIds } },
    select: { notaFiscalId: true, chaveAcesso: true },
  });
  const ids = docs.map((d) => d.notaFiscalId).filter(Boolean);
  const chaves = docs.filter((d) => !d.notaFiscalId && d.chaveAcesso)
    .map((d) => String(d.chaveAcesso).replace(/\D/g, ""));
  if (!ids.length && !chaves.length) return { descricao, ncm: null };

  const itens = await prisma.documentoItem.findMany({
    where: { documento: { tipo: "NFe", OR: [{ id: { in: ids } }, { chaveAcesso: { in: chaves } }] } },
    include: { produto: { select: { descricao: true, ncm: true } } },
    orderBy: { valorTotal: "desc" },
  });
  const ncmDe = (i) => String(i.ncmUtilizado || i.produto?.ncm || "").replace(/\D/g, "") || null;
  const alvo = String(descricao || "").trim().toLowerCase();
  const mesmo = itens.find((i) => ncmDe(i) && String(i.produto?.descricao || "").trim().toLowerCase() === alvo);
  if (mesmo) return { descricao, ncm: ncmDe(mesmo) };
  const predominante = itens.find(ncmDe);
  if (predominante) return { descricao: predominante.produto.descricao, ncm: ncmDe(predominante) };
  return { descricao, ncm: null };
}

// Data escolhida na tela + hora atual, no fuso da operação.
//
// A tela manda só "2026-10-01". Gravar isso direto vira meia-noite em UTC,
// que é 20h do dia ANTERIOR em Mato Grosso — e o documento aparece com a
// data errada na listagem e no XML. Combinando com a hora atual, o dia fica
// correto e o horário de emissão fica verossímil.
function dataNoFusoComHoraAtual(data) {
  if (!data) return undefined;
  const zona = process.env.TZ_FISCAL || "America/Cuiaba";
  const agora = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: zona, hour: "2-digit", minute: "2-digit", hour12: false })
      .formatToParts(new Date()).map((p) => [p.type, p.value])
  );
  return dataHoraNoFuso(String(data).slice(0, 10), `${agora.hour}:${agora.minute}`);
}

// Junta data e hora no fuso da operação. Sem isso, "2026-09-25" vira
// meia-noite em UTC e a hora de saída sai zerada (ou no dia anterior) no
// DANFE.
//
// 20:00 em Cuiabá é exatamente meia-noite UTC — o mesmo formato das datas
// antigas gravadas "só com o dia", que o envio à SEFAZ reconhece e completa
// com a hora atual (focusNfe.normalizarDataEmissao). Uma saída às 20:00 era
// confundida com isso e ia para o dia seguinte. Um milissegundo a mais
// desfaz a confusão sem mudar nada no que aparece (a SEFAZ usa segundos).
function dataHoraNoFuso(data, hora) {
  if (!data) return undefined;
  const instante = fuso.dataHoraNoFuso(String(data).slice(0, 10), hora || "00:00");
  return instante.getTime() % 86400000 === 0 ? new Date(instante.getTime() + 1) : instante;
}

// Gera um rascunho de CT-e a partir de uma NF-e autorizada.
//
// A nota já tem quase tudo que o conhecimento precisa: quem manda, quem
// recebe, o que vai, quanto pesa e quanto vale. O que sobra para preencher
// à mão é o valor do frete e o CFOP da prestação — que dependem da
// negociação, não da nota.
router.post("/:id/gerar-cte", asyncHandler(async (req, res) => {
  const nota = await prisma.documentoFiscal.findUnique({
    where: { id: Number(req.params.id) },
    include: {
      destinatario: { include: { endereco: true } },
      remetente: { include: { endereco: true } },
      empresa: { include: { endereco: true } },
      veiculo: { include: { motorista: true } },
      itens: { include: { produto: true } },
    },
  });

  if (!nota) return res.status(404).json({ erro: "Nota não encontrada" });
  if (nota.tipo !== "NFe") return res.status(400).json({ erro: "Esse documento não é uma NF-e" });
  if (nota.status !== "autorizado") {
    return res.status(400).json({
      erro: "A nota precisa estar autorizada",
      detalhe: "O CT-e transporta a nota pela chave de acesso, que só existe depois da autorização.",
    });
  }

  const empresaId = req.usuario.empresaId;
  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
  if (!empresa) return res.status(400).json({ erro: "Empresa inválida" });

  const empresaAtualizada = await prisma.empresa.update({
    where: { id: empresaId },
    data: { cteProximoNumero: { increment: 1 } },
  });
  const numero = empresaAtualizada.cteProximoNumero - 1;
  const serie = Number.parseInt(empresa.cteSerie, 10);

  // Quem despacha é quem emitiu a nota; o trajeto sai dos endereços.
  const origem = nota.empresa?.endereco;
  const destino = nota.destinatario?.endereco;

  const somar = (campo) => nota.itens.reduce((t, i) => t + (Number(i[campo]) || 0), 0);
  const produtoPredominante = nota.itens[0]?.produto?.descricao || null;
  const unidade = String(nota.itens[0]?.produto?.unidade || "").toUpperCase();

  const cte = await prisma.documentoFiscal.create({
    data: {
      tipo: "CTe",
      status: "rascunho",
      empresaId,
      numero,
      serie: Number.isNaN(serie) ? undefined : serie,
      dataEmissao: new Date(),

      // Remetente fica em branco de propósito: quem despacha é a própria
      // empresa emitente, e o campo espera um cadastro de pessoa. O CT-e
      // resolve isso na emissão, usando os dados da empresa.
      destinatarioId: nota.destinatarioId,
      // Tomador em branco de propósito: quem paga o frete é escolha de quem
      // confere o CT-e (ver problemaDeTomador).
      definicaoTomador: null,

      origemPercurso: origem?.cidade || undefined,
      ufInicio: origem?.uf || undefined,
      destinoPercurso: destino?.cidade || undefined,
      ufFim: destino?.uf || undefined,

      veiculoId: nota.veiculoId || undefined,
      // Reboques: os da nota; sem eles, os atrelados ao cavalo no cadastro.
      // Cavalo sem reboque não passa na regra do CT-e.
      ...(() => {
        const daNota = [nota.veiculoReboqueId, nota.veiculoReboque2Id, nota.veiculoReboque3Id];
        const ids = daNota.some(Boolean)
          ? daNota
          : [nota.veiculo?.reboque1Id, nota.veiculo?.reboque2Id, nota.veiculo?.reboque3Id];
        return { veiculoReboqueId: ids[0] || undefined, veiculoReboque2Id: ids[1] || undefined, veiculoReboque3Id: ids[2] || undefined };
      })(),
      nomeMotorista: nota.veiculo?.motorista?.nome || undefined,
      cpfMotorista: nota.veiculo?.motorista?.cpf || undefined,

      produtoPredominante: produtoPredominante || undefined,
      unidadeMedidaCarga: ["M3", "TON", "KG"].includes(unidade) ? unidade : "KG",
      valorTotalCarga: Number(nota.valorTotal) || undefined,

      dataTransporte: nota.dataSaida || new Date(),
      colaboradorResponsavelId: nota.colaboradorResponsavelId || undefined,

      // CFOP, CST e informações complementares padrão de Configurações; sem
      // eles, ficam para preencher.
      cfopPrestacao: empresa.cfopPadraoCte || undefined,
      cstIcmsPrestacao: empresa.cstPadraoCte || undefined,
      informacoesComplementares: empresa.observacaoPadraoCte || undefined,

      // Reforma Tributária: mesma combinação fixa usada nos demais CT-es.
      cstIbsCbsPrestacao: "000",
      classificacaoTributariaIbsCbsPrestacao: "000001",

      // A nota entra como documento transportado, que é o vínculo que a
      // SEFAZ confere.
      documentosTransportados: {
        create: [{
          tipo: "Fiscal",
          notaFiscalId: nota.id,
          chaveAcesso: nota.chaveAcesso,
          numeroDocumento: nota.numero ? String(nota.numero) : undefined,
          modelo: "55",
          serie: nota.serie ? String(nota.serie) : undefined,
          dataEmissao: nota.dataEmissao,
          cfopPredominante: nota.itens[0]?.cfopUtilizado || undefined,
          naturezaMercadoria: produtoPredominante || undefined,
          valorTotalProdutos: somar("valorTotal") || undefined,
          valorTotalNota: Number(nota.valorTotal) || undefined,
          pesoBruto: nota.pesoBrutoTotal || undefined,
          pesoLiquido: nota.pesoLiquidoTotal || undefined,
        }],
      },
    },
    include: { documentosTransportados: true },
  });

  res.status(201).json({
    ...cte,
    aviso: "Rascunho de CT-e criado. Falta informar o valor do frete e o CFOP da prestação.",
  });
}));

// Gera um rascunho de MDFe já preenchido a partir de CT-e(s) autorizados.
// É o caminho prático: quase tudo que a SEFAZ exige no manifesto já está
// no CT-e — trajeto, veículo, motorista, carga. O usuário só confere.
router.post("/mdfe/gerar-do-cte", asyncHandler(async (req, res) => {
  const { cteIds, tipoCarga, seguro } = req.body;
  const ciot = String(req.body.ciot || "").replace(/\D/g, "");
  if (ciot && ciot.length !== 12) {
    return res.status(400).json({ erro: "O CIOT tem 12 números" });
  }

  if (!cteIds?.length) {
    return res.status(400).json({ erro: "Informe ao menos um CT-e (cteIds)" });
  }

  const ctes = await prisma.documentoFiscal.findMany({
    where: { id: { in: cteIds }, tipo: "CTe", empresaId: req.usuario.empresaId },
    include: {
      veiculo: { include: { motorista: true } }, veiculoReboque: true, veiculoReboque2: true, veiculoReboque3: true,
      documentosTransportados: true, empresa: { include: { endereco: true } },
    },
  });

  if (ctes.length !== cteIds.length) {
    return res.status(400).json({ erro: "Algum CT-e não foi encontrado nessa empresa" });
  }

  // Seguradora, CNPJ e apólice: o que veio da tela vale; sem nada, usa o
  // cadastro da empresa. Os três andam juntos — misturar o nome de uma fonte
  // com o CNPJ de outra mandaria à SEFAZ um seguro que não existe.
  const empresaEmitente = ctes[0].empresa;
  const seguroDoManifesto = seguro?.nomeSeguradora
    ? seguro
    : {
        nomeSeguradora: empresaEmitente.seguroNomeSeguradora,
        cnpjSeguradora: empresaEmitente.seguroCnpjSeguradora,
        numeroApolice: empresaEmitente.seguroNumeroApolice,
      };
  // Um CT-e só pode estar em um manifesto: como o vínculo é uma FK no
  // próprio CT-e, gerar um segundo MDFe com ele o tiraria do primeiro sem
  // ninguém perceber.
  const jaManifestado = ctes.filter((c) => c.mdfeId);
  if (jaManifestado.length) {
    const outros = await prisma.documentoFiscal.findMany({
      where: { id: { in: jaManifestado.map((c) => c.mdfeId) }, status: { not: "cancelado" } },
      select: { id: true, numero: true, status: true },
    });
    if (outros.length) {
      return res.status(409).json({
        erro: "CT-e já vinculado a outro MDF-e",
        detalhe: `Manifesto(s): ${outros.map((m) => `nº ${m.numero || m.id} (${m.status})`).join(", ")}.`,
      });
    }
  }

  const naoAutorizado = ctes.find((c) => c.status !== "autorizado" || !c.chaveAcesso);
  if (naoAutorizado) {
    return res.status(400).json({
      erro: "Só é possível manifestar CT-e autorizado",
      detalhe: `O CT-e ${naoAutorizado.id} está em "${naoAutorizado.status}" e sem chave de acesso.`,
    });
  }

  const primeiro = ctes[0];

  // Reboques: os do CT-e, quando ele traz; senão, os atrelados ao cavalo no
  // cadastro de veículos (mesma regra da NF-e). Cavalo mecânico sem reboque
  // é rejeição 523 — e o CT-e autorizado, que já não pode ser editado, muitas
  // vezes saiu sem eles.
  const reboquesDoCte = [primeiro.veiculoReboqueId, primeiro.veiculoReboque2Id, primeiro.veiculoReboque3Id];
  const reboquesDoManifesto = reboquesDoCte.some(Boolean)
    ? reboquesDoCte
    : [primeiro.veiculo?.reboque1Id, primeiro.veiculo?.reboque2Id, primeiro.veiculo?.reboque3Id];
  const ultimo = ctes[ctes.length - 1];

  // O MDFe exige município COM código IBGE nos dois extremos; o CTe guarda
  // só o nome, então resolvemos pela tabela de municípios.
  // O nome vem do endereço do cadastro, digitado à mão, e muitas vezes sem
  // acento ("Querencia" para Querência). Sem achar pelo nome exato, compara
  // sem acento dentro da UF — e só aceita se sobrar um município só.
  const semAcento = (t) =>
    String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const buscarMunicipio = async (nome, uf) => {
    if (!nome || !uf) return null;
    const exato = await prisma.municipio.findFirst({
      where: { nome: { equals: nome.trim(), mode: "insensitive" }, uf: uf.toUpperCase() },
    });
    if (exato) return exato;
    const daUf = await prisma.municipio.findMany({ where: { uf: uf.toUpperCase() } });
    const iguais = daUf.filter((m) => semAcento(m.nome) === semAcento(nome));
    return iguais.length === 1 ? iguais[0] : null;
  };

  const [carregamento, descarregamento] = await Promise.all([
    buscarMunicipio(primeiro.origemPercurso, primeiro.ufInicio),
    buscarMunicipio(ultimo.destinoPercurso, ultimo.ufFim),
  ]);

  const naoResolvidos = [];
  if (!carregamento) naoResolvidos.push(`${primeiro.origemPercurso || "?"}/${primeiro.ufInicio || "?"} (carregamento)`);
  if (!descarregamento) naoResolvidos.push(`${ultimo.destinoPercurso || "?"}/${ultimo.ufFim || "?"} (descarregamento)`);
  if (naoResolvidos.length) {
    return res.status(422).json({
      erro: "Não consegui achar o código IBGE dos municípios do trajeto.",
      detalhe: `Confira a grafia em: ${naoResolvidos.join(", ")}.`,
    });
  }

  // Dentro do mesmo município o manifesto não é exigido — avisa, mas deixa
  // o usuário decidir (pode haver exigência específica da operação dele).
  const avisos = [];
  if (carregamento.codigoIbge === descarregamento.codigoIbge) {
    avisos.push(
      "Carregamento e descarregamento no mesmo município: o MDF-e normalmente não é exigido nesse caso."
    );
  }

  // Peso e valor da carga vêm da soma dos documentos transportados pelos
  // CT-es; o valor do frete não entra aqui — o que a SEFAZ quer é o valor
  // da mercadoria.
  const somar = (campo) =>
    ctes.reduce(
      (total, cte) => total + (cte.documentosTransportados || []).reduce((t, d) => t + (d[campo] || 0), 0),
      0
    );
  const pesoBruto = somar("pesoBruto");
  const valorCarga = somar("valorTotalNota") || somar("valorTotalProdutos");

  const ufsTrajeto = [...new Set(ctes.flatMap((c) => [c.ufInicio, c.ufFim]).filter(Boolean))];
  const produtoDoCte = primeiro.produtoPredominante
    || primeiro.documentosTransportados?.[0]?.naturezaMercadoria
    || primeiro.especieVolumes
    || null;
  const { descricao: produtoPredominanteMdfe, ncm: ncmPredominanteMdfe } =
    await produtoDoManifesto(produtoDoCte, req.usuario.empresaId, ctes.map((c) => c.id));

  const documento = await prisma.documentoFiscal.create({
    data: {
      tipo: "MDFe",
      status: "rascunho",
      empresaId: req.usuario.empresaId,
      transportadoraId: primeiro.transportadoraId,
      veiculoId: primeiro.veiculoId,
      veiculoReboqueId: reboquesDoManifesto[0],
      veiculoReboque2Id: reboquesDoManifesto[1],
      veiculoReboque3Id: reboquesDoManifesto[2],
      nomeMotorista: primeiro.nomeMotorista,
      cpfMotorista: primeiro.cpfMotorista,
      // Estados que não fazem divisa (MG → MT) precisam do estado do meio,
      // senão rejeição 663. Com um caminho só, ele entra aqui; com mais de
      // um, a conferência do envio pede para escolher em "Percurso".
      ufPercurso: completarPercurso(ufsTrajeto).join(","),
      ufInicio: primeiro.ufInicio,
      ufFim: ultimo.ufFim,

      municipioCarregamento: carregamento.nome,
      codigoMunicipioCarregamento: carregamento.codigoIbge,
      municipioDescarregamento: descarregamento.nome,
      codigoMunicipioDescarregamento: descarregamento.codigoIbge,

      tipoEmitenteMdfe: "1", // prestador de serviço de transporte
      ciot: ciot || undefined,
      tipoCarga: tipoCarga || undefined,
      produtoPredominante: produtoPredominanteMdfe || undefined,
      ncmProdutoPredominante: ncmPredominanteMdfe || undefined,
      unidadeMedidaPeso: "01", // KG
      pesoBrutoCarga: pesoBruto || undefined,
      valorTotalCarga: valorCarga || undefined,

      seguroResponsavel: seguro?.responsavel || "1",
      seguroNomeSeguradora: seguroDoManifesto.nomeSeguradora || undefined,
      seguroCnpjSeguradora: seguroDoManifesto.cnpjSeguradora || undefined,
      seguroNumeroApolice: seguroDoManifesto.numeroApolice || undefined,
      // Averbação: a digitada vale; sem ela, a que a AT&M devolveu para o
      // CT-e (a mesma viagem).
      seguroNumeroAverbacao: seguro?.numeroAverbacao
        || ctes.find((c) => c.averbacaoSituacao === "averbado" && c.averbacaoNumero)?.averbacaoNumero
        || undefined,

      documentosVinculados: { connect: ctes.map((c) => ({ id: c.id })) },
    },
    include: { veiculo: true, transportadora: true, documentosVinculados: true },
  });

  res.status(201).json({ ...documento, avisos });
}));

// Encerramento do MDFe — obrigatório quando a viagem termina. Sem isso a
// SEFAZ recusa o próximo manifesto da mesma placa.
// Averbação do CT-e na AT&M pelo menu: repete a que falhou na autorização
// ou, no CT-e cancelado, cancela a averbação.
router.post("/:id/averbar", asyncHandler(async (req, res) => {
  const documento = await prisma.documentoFiscal.findUnique({ where: { id: Number(req.params.id) } });
  if (!documento || documento.tipo !== "CTe") return res.status(404).json({ erro: "CT-e não encontrado" });
  if (documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (!averbacaoAtm.configurada(await cnpjDoEmitente(documento.empresaId))) {
    return res.status(400).json({
      erro: "A averbação AT&M não está configurada para esta empresa",
      detalhe: "Cadastre ATM_USUARIO, ATM_SENHA e ATM_CODIGO no Render (serviço erp-biomassa-backend).",
    });
  }
  let atualizado;
  if (documento.status === "autorizado") {
    if (documento.averbacaoSituacao === "averbado") return res.json(documento);
    atualizado = await averbarCte(documento, { forcar: true });
  } else if (documento.status === "cancelado" && ["averbado", "erro_cancelamento"].includes(documento.averbacaoSituacao)) {
    atualizado = await averbarCte(documento, { cancelamento: true });
  } else {
    return res.status(409).json({ erro: "Só CT-e autorizado (ou cancelado já averbado) passa pela averbação" });
  }
  if (atualizado.averbacaoSituacao === "erro" || atualizado.averbacaoSituacao === "erro_cancelamento") {
    return res.status(502).json({ erro: "A AT&M não confirmou", detalhe: atualizado.averbacaoMensagem });
  }
  res.json(atualizado);
}));

router.post("/:id/encerrar", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });

  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.tipo !== "MDFe") {
    return res.status(400).json({ erro: "Encerramento só existe para MDF-e" });
  }
  if (documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.status !== "autorizado") {
    return res.status(409).json({ erro: `Só é possível encerrar um MDF-e autorizado (atual: "${documento.status}")` });
  }
  if (documento.dataEncerramento) {
    return res.status(409).json({ erro: "Esse MDF-e já foi encerrado" });
  }

  // Por padrão encerra no município de descarregamento, que é o caso
  // comum — mas a viagem pode ter terminado em outro lugar.
  const codigoMunicipio = req.body.codigoMunicipio || documento.codigoMunicipioDescarregamento;
  const uf = req.body.uf || documento.ufFim;
  // Hoje de Cuiabá: pelo UTC, depois das 20h ia para a SEFAZ a data de amanhã.
  const dataEncerramento = String(req.body.dataEncerramento || fuso.hojeNoFuso()).slice(0, 10);

  // O encerramento é pelo NOME do município, não pelo código IBGE.
  const nomeMunicipio = req.body.municipio || documento.municipioDescarregamento;

  if (!nomeMunicipio || !uf) {
    return res.status(400).json({
      erro: "Informe o município e a UF de encerramento",
      detalhe: "O manifesto não tem município de descarregamento salvo para usar como padrão.",
    });
  }

  try {
    const resultado = await focusNfe.encerrarMdfe({
      ref: refDocumento(documento),
      data: dataEncerramento,
      sigla_uf: uf,
      nome_municipio: nomeMunicipio,
      cnpj: await cnpjDoEmitente(documento.empresaId),
    });

    const atualizado = await prisma.documentoFiscal.update({
      where: { id },
      data: {
        dataEncerramento: new Date(`${dataEncerramento}T12:00:00Z`),
        codigoMunicipioEncerramento: codigoMunicipio ? String(codigoMunicipio) : undefined,
        municipioEncerramento: nomeMunicipio,
      },
    });
    res.json({ ...atualizado, retornoProvedor: resultado });
  } catch (erro) {
    const detalheProvedor = erro.response?.data ? JSON.stringify(erro.response.data) : erro.message;
    res.status(502).json({ erro: "Não foi possível encerrar o MDF-e na SEFAZ", detalhe: detalheProvedor });
  }
}));

// Clonar: cria um rascunho novo com os mesmos dados de um documento já
// emitido. A mesma rota se repete muito — mesmo cliente, mesmo trajeto,
// mesmo veículo —, e redigitar tudo é onde o erro entra.
router.post("/:id/clonar", asyncHandler(async (req, res) => {
  const origem = await prisma.documentoFiscal.findUnique({
    where: { id: Number(req.params.id) },
    include: { documentosTransportados: true, itens: true },
  });

  if (!origem) return res.status(404).json({ erro: "Documento não encontrado" });
  if (origem.empresaId && origem.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }

  // Tudo que identifica o documento original fica de fora: numeração,
  // chave, protocolo, status e o vínculo com um MDFe. A Guia Florestal
  // também: cada nota tem a sua, e a copiada fazia a nota nova parecer já
  // ter guia — com o número e os prazos da outra. O resto é o que vale a
  // pena aproveitar.
  const {
    id, numero, serie, chaveAcesso, status, protocoloAutorizacao, dataEmissao, dataAutorizacao,
    xmlUrl, pdfUrl, motivoRejeicao, tentativaEnvio, justificativaCancelamento, mdfeId,
    gfNumero, gfDataEmissao, gfValidade, gfDataRecebimento, gfObservacao,
    documentosTransportados, itens, ...dados
  } = origem;

  // Por padrão as notas transportadas NÃO vêm junto: cada viagem carrega
  // notas diferentes, e repetir chave de NF-e num CT-e novo é erro caro.
  const copiarNotas = req.body?.copiarNotas === true;

  // Na NF-e os itens vêm por padrão: quem repete uma venda repete o
  // produto. No CT-e é o contrário — cada viagem carrega notas diferentes.
  const copiarItens = req.body?.copiarItens !== false;

  // Responsável é quem está clonando, não quem fez a nota original: é ele
  // que vai conferir e emitir. O vínculo vem do cadastro do usuário (o do
  // token é o do login). Usuário sem colaborador vinculado deixa o campo em
  // branco, para não atribuir a nota a outra pessoa.
  const usuario = await prisma.usuario.findUnique({ where: { id: Number(req.usuario.id) }, select: { colaboradorId: true } });
  const colaboradorResponsavelId = usuario?.colaboradorId ?? null;

  const clone = await prisma.documentoFiscal.create({
    data: {
      ...dados,
      colaboradorResponsavelId,
      // CT-e clonado sai sem tomador: quem paga o frete muda de viagem para
      // viagem e precisa ser escolhido de novo (ver problemaDeTomador).
      ...(origem.tipo === "CTe" ? { definicaoTomador: null } : {}),
      status: "rascunho",
      // Só as datas mudam: o documento novo é de hoje, não do dia do
      // original. O resto vem inteiro do documento clonado.
      dataEmissao: new Date(),
      dataSaida: origem.dataSaida ? new Date() : undefined,
      documentosTransportados: copiarNotas && documentosTransportados.length ? {
        create: documentosTransportados.map(({ id: _id, cteId, notaFiscalId, ...doc }) => doc),
      } : undefined,
      itens: copiarItens && itens?.length ? {
        create: itens.map(({ id: _id, documentoId, ...item }) => item),
      } : undefined,
    },
    include: { documentosTransportados: true, itens: true },
  });

  const aviso = origem.tipo === "NFe"
    ? (copiarItens
        ? "Rascunho criado com os mesmos itens — confira quantidades e valores antes de emitir."
        : "Rascunho criado sem itens. Acrescente os produtos desta venda.")
    : (copiarNotas
        ? "Rascunho criado com as mesmas notas transportadas — confira antes de emitir."
        : "Rascunho criado. Vincule as notas fiscais desta viagem antes de emitir.");

  res.status(201).json({ ...clone, aviso });
}));

// CIOT do manifesto ainda não autorizado. É o código da operação de frete
// gerado na contratação do caminhoneiro autônomo (TAC) ou equiparado, por uma
// administradora de pagamento de frete. A SEFAZ confere o RNTRC do dono do
// veículo na ANTT e, sendo TAC, exige o CIOT (rejeição 684). O número só
// existe lá fora: o sistema guarda o que foi digitado, nunca inventa.
router.put("/:id/ciot", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo !== "MDFe") return res.status(400).json({ erro: "CIOT só existe no MDF-e" });
  if (documento.status !== "rascunho" && documento.status !== "rejeitado") {
    return res.status(409).json({ erro: "Só dá para informar o CIOT de MDF-e em rascunho ou rejeitado" });
  }
  const ciot = String(req.body.ciot || "").replace(/\D/g, "");
  if (ciot && ciot.length !== 12) return res.status(400).json({ erro: "O CIOT tem 12 números" });

  const atualizado = await prisma.documentoFiscal.update({ where: { id }, data: { ciot: ciot || null } });
  res.json(atualizado);
}));

// Estados por onde o caminhão passa entre a UF de início e a de fim do
// MDF-e. A SEFAZ confere se cada estado faz divisa com o seguinte (rejeição
// 663). Quando há mais de um caminho (MG → MT por GO ou por MS), só quem
// emite sabe por onde a carga vai: o sistema não escolhe.
router.put("/:id/percurso", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo !== "MDFe") return res.status(400).json({ erro: "Percurso só existe no MDF-e" });
  if (documento.status !== "rascunho" && documento.status !== "rejeitado") {
    return res.status(409).json({ erro: "Só dá para alterar o percurso de MDF-e em rascunho ou rejeitado" });
  }
  const atuais = String(documento.ufPercurso || "").split(",").map((u) => u.trim().toUpperCase()).filter(Boolean);
  const inicio = atuais[0] || documento.ufInicio;
  const fim = atuais[atuais.length - 1] || documento.ufFim;
  if (!inicio || !fim) return res.status(409).json({ erro: "O manifesto não tem UF de início e de fim" });

  const meio = String(req.body.percurso || "").toUpperCase().split(/[^A-Z]+/).filter(Boolean);
  const invalida = meio.find((uf) => !ehUf(uf));
  if (invalida) return res.status(400).json({ erro: `"${invalida}" não é uma UF` });
  if (meio.includes(inicio) || meio.includes(fim)) {
    return res.status(400).json({ erro: `Informe só os estados do meio, sem ${inicio} e ${fim}` });
  }
  const sequencia = [inicio, ...meio, fim].filter((uf, i, l) => uf !== l[i - 1]);
  const problema = problemaDePercurso(sequencia);
  if (problema) {
    return res.status(400).json({
      erro: `${problema.de} e ${problema.para} não fazem divisa`,
      detalhe: problema.opcoes.length ? `Entre eles o caminhão passa por ${problema.opcoes.join(" ou ")}.` : undefined,
    });
  }
  const atualizado = await prisma.documentoFiscal.update({ where: { id }, data: { ufPercurso: sequencia.join(",") } });
  res.json(atualizado);
}));

// Produto predominante e NCM de um MDF-e ainda não autorizado, escolhidos à
// mão quando a busca automática não acha (descrição do CT-e diferente da do
// cadastro). O NCM vem do cadastro ou digitado por quem emite: o sistema não
// adivinha.
router.put("/:id/produto-predominante", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo !== "MDFe") return res.status(400).json({ erro: "Produto predominante só existe no MDF-e" });
  if (documento.status !== "rascunho" && documento.status !== "rejeitado") {
    return res.status(409).json({ erro: "Só dá para alterar o produto de MDF-e em rascunho ou rejeitado" });
  }
  const descricao = String(req.body.produtoPredominante || "").replace(/\s+/g, " ").trim();
  const ncm = String(req.body.ncm || "").replace(/\D/g, "");
  if (!descricao) return res.status(400).json({ erro: "Informe a descrição do produto" });
  if (ncm.length !== 8) return res.status(400).json({ erro: "O NCM tem 8 números" });
  const atualizado = await prisma.documentoFiscal.update({
    where: { id },
    data: { produtoPredominante: descricao, ncmProdutoPredominante: ncm },
  });
  res.json(atualizado);
}));

// Corrige o seguro da carga de um MDF-e ainda não autorizado. O manifesto
// não tem tela de edição completa (quase tudo vem do CT-e), e um seguro
// errado — nome com espaço sobrando, CNPJ em branco — deixava o MDF-e preso
// na rejeição de schema, sem como consertar sem excluir e gerar de novo.
router.put("/:id/seguro", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo !== "MDFe") return res.status(400).json({ erro: "Só o MDF-e tem seguro da carga" });
  if (documento.status !== "rascunho" && documento.status !== "rejeitado") {
    return res.status(409).json({ erro: "Só dá para corrigir o seguro de MDF-e em rascunho ou rejeitado" });
  }

  const texto = (v) => String(v ?? "").replace(/\s+/g, " ").trim() || null;
  const nome = texto(req.body.nomeSeguradora);
  const cnpj = String(req.body.cnpjSeguradora || "").replace(/\D/g, "");
  if (!nome) return res.status(400).json({ erro: "Informe o nome da seguradora" });
  if (cnpj.length !== 14) return res.status(400).json({ erro: "O CNPJ da seguradora precisa ter 14 números" });
  if (!texto(req.body.numeroApolice)) return res.status(400).json({ erro: "Informe o número da apólice" });

  const atualizado = await prisma.documentoFiscal.update({
    where: { id },
    data: {
      seguroResponsavel: req.body.responsavel === "2" ? "2" : "1",
      seguroNomeSeguradora: nome,
      seguroCnpjSeguradora: cnpj,
      seguroNumeroApolice: texto(req.body.numeroApolice),
      seguroNumeroAverbacao: texto(req.body.numeroAverbacao),
    },
  });
  res.json(atualizado);
}));

// Guia Florestal: emitida no SISFLORA, registrada aqui. O sistema não emite
// a guia — o órgão não abre integração para isso —, mas controlar número e
// prazo evita a restrição por guia não recebida.
router.put("/:id/guia-florestal", asyncHandler(async (req, res) => {
  const { gfNumero, gfDataEmissao, gfValidade, gfDataRecebimento, gfObservacao } = req.body;
  const id = Number(req.params.id);

  const documento = await prisma.documentoFiscal.findUnique({ where: { id }, select: { id: true, empresaId: true } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }

  const data = (v) => (v === null || v === "" ? null : v ? new Date(v) : undefined);

  const atualizado = await prisma.documentoFiscal.update({
    where: { id },
    data: {
      gfNumero: gfNumero === "" ? null : gfNumero ?? undefined,
      gfDataEmissao: data(gfDataEmissao),
      gfValidade: data(gfValidade),
      gfDataRecebimento: data(gfDataRecebimento),
      gfObservacao: gfObservacao === "" ? null : gfObservacao ?? undefined,
    },
  });
  res.json(atualizado);
}));

// Passo 2: envia o rascunho para o provedor de emissão. Fica separado do
// passo 1 de propósito — permite revisar o rascunho antes de emitir de
// verdade, já que a emissão é irreversível (exige evento de cancelamento).
router.post("/:id/emitir", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const documento = await prisma.documentoFiscal.findUnique({
    where: { id },
    include: {
      empresa: { include: { endereco: true } },
      destinatario: { include: { endereco: true } },
      remetente: { include: { endereco: true } },
      expedidor: { include: { endereco: true } },
      recebedor: { include: { endereco: true } },
      outroTomador: { include: { endereco: true } },
      itens: { include: { produto: true } },
      transportadora: true,
      veiculo: true,
      veiculoReboque: true,
      veiculoReboque2: true,
      veiculoReboque3: true,
      localRetirada: { include: { endereco: true } },
      documentosTransportados: { include: { notaFiscal: true } },
      // Os contratantes do MDF-e saem do tomador de cada CT-e vinculado, e
      // os CEPs de carga lotação saem dos endereços dessas pessoas.
      documentosVinculados: {
        include: {
          destinatario: { include: { endereco: true } },
          remetente: { include: { endereco: true } },
          expedidor: { include: { endereco: true } },
          recebedor: { include: { endereco: true } },
          outroTomador: { include: { endereco: true } },
        },
      },
    },
  });

  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }

  // Reenvio de um documento travado em "enviado": o provedor engasgou e o
  // status nunca resolveu. Exige confirmação explícita porque, se o envio
  // antigo ainda estiver vivo na fila, os dois podem ser autorizados e aí
  // sobra documento duplicado na SEFAZ. Consulte o status antes.
  const forcarNovoEnvio = Boolean(req.body?.forcarNovoEnvio);
  const travadoEmEnvio = documento.status === "enviado" && forcarNovoEnvio;

  if (documento.status !== "rascunho" && documento.status !== "rejeitado" && !travadoEmEnvio) {
    return res.status(409).json({
      erro: `Documento já está em status "${documento.status}"`,
      ...(documento.status === "enviado"
        ? { detalhe: "Consulte o status primeiro. Se o provedor continuar sem resposta, reenvie com nova referência." }
        : {}),
    });
  }

  // Rascunhos de antes da regra do reboque também passam pela conferência.
  if (documento.tipo === "NFe" || documento.tipo === "CTe") {
    const semReboque = await problemaDeReboque(documento.veiculoId, [
      documento.veiculoReboqueId, documento.veiculoReboque2Id, documento.veiculoReboque3Id,
    ]);
    if (semReboque) return res.status(422).json({ erro: semReboque, detalhe: "Edite o documento e escolha o reboque antes de emitir." });
  }

  // Local de retirada incompleto não vai para a SEFAZ: completar o
  // cadastro é melhor do que inventar endereço.
  if (documento.tipo === "NFe" && documento.localRetirada) {
    const falta = focusNfe.faltaNoLocalRetirada(documento.localRetirada);
    if (falta.length) {
      return res.status(400).json({
        erro: `O local de retirada (${documento.localRetirada.nomeRazaoSocial}) está sem ${falta.join(", ")}`,
        detalhe: "Complete o cadastro dele antes de emitir, ou deixe a nota sem local de retirada se a mercadoria sai do endereço da empresa.",
      });
    }
  }

  // Cada tipo de documento tem um payload diferente — NFe leva itens de
  // produto, CTe leva o tomador do frete, MDFe leva veículo/motorista e as
  // chaves de acesso dos documentos que está transportando.
  const payload =
    documento.tipo === "NFe"
      ? focusNfe.montarPayloadNfe({
          empresa: documento.empresa,
          destinatario: documento.destinatario,
          itens: documento.itens,
          documento,
          transportadora: documento.transportadora,
          veiculo: documento.veiculo,
          localRetirada: documento.localRetirada,
        })
      : documento.tipo === "CTe"
      ? focusNfe.montarPayloadCte({
          empresa: documento.empresa,
          destinatario: documento.destinatario,
          remetente: documento.remetente,
          expedidor: documento.expedidor,
          recebedor: documento.recebedor,
          outroTomador: documento.outroTomador,
          veiculo: documento.veiculo,
          veiculoReboque: documento.veiculoReboque,
          documento,
        })
      : focusNfe.montarPayloadMdfe({
          empresa: documento.empresa,
          veiculo: documento.veiculo,
          reboques: [documento.veiculoReboque, documento.veiculoReboque2, documento.veiculoReboque3].filter(Boolean),
          nomeMotorista: documento.nomeMotorista,
          cpfMotorista: documento.cpfMotorista,
          ufPercurso: documento.ufPercurso,
          documentosVinculados: documento.documentosVinculados,
          documento,
        });

  // A partir da segunda ida ao provedor (documento rejeitado ou travado em
  // envio), sobe o contador: assim a ref é nova e não esbarra na anterior,
  // que pode estar ocupada ou presa em processamento.
  const primeiraTentativa = documento.status === "rascunho";
  const tentativa = primeiraTentativa
    ? documento.tentativaEnvio || 1
    : (documento.tentativaEnvio || 1) + 1;
  const ref = refDocumento({ ...documento, tentativaEnvio: tentativa });

  // Validação local do CT-e: evita mandar pra SEFAZ algo que já dá pra ver
  // que vai voltar rejeitado, e explica o motivo em português na hora.
  if (documento.tipo === "MDFe" && !documento.ncmProdutoPredominante) {
    // Rascunhos de antes deste campo, ou com o produto que não está no
    // cadastro da empresa: busca de novo, agora também na NF-e transportada.
    const achado = await produtoDoManifesto(
      documento.produtoPredominante, documento.empresaId, (documento.documentosVinculados || []).map((c) => c.id)
    );
    if (achado.ncm) {
      documento.produtoPredominante = achado.descricao;
      documento.ncmProdutoPredominante = achado.ncm;
      await prisma.documentoFiscal.update({
        where: { id },
        data: { produtoPredominante: achado.descricao, ncmProdutoPredominante: achado.ncm },
      });
      payload.descricao_produto = focusNfe.produtoDoMdfe(achado.descricao);
      payload.codigo_ncm_produto = achado.ncm;
    }
  }

  // Antes das conferências: campo só com espaços conta como vazio, e o que
  // vai para a SEFAZ sai sem espaço nas pontas (ver focusNfe.aparaTextos).
  focusNfe.aparaTextos(payload);

  if (documento.tipo === "MDFe") {
    const problemas = [
      ...focusNfe.validarPayloadMdfe(payload),
      ...focusNfe.conferirProprietarios([
        documento.veiculo, documento.veiculoReboque, documento.veiculoReboque2, documento.veiculoReboque3,
      ]),
    ];
    if (problemas.length) {
      return res.status(422).json({
        erro: "O MDF-e não passou na conferência antes do envio.",
        detalhe: problemas.join(" | "),
        problemas,
      });
    }
  }

  if (documento.tipo === "CTe") {
    const semTomador = problemaDeTomador(documento);
    // Com o motivo detalhado do tomador, o aviso genérico do payload sobra.
    const problemas = semTomador
      ? [semTomador, ...focusNfe.validarPayloadCte(payload).filter((p) => !p.startsWith("Tomador do frete"))]
      : focusNfe.validarPayloadCte(payload);
    if (problemas.length) {
      return res.status(422).json({
        erro: "O CT-e não passou na conferência antes do envio.",
        detalhe: problemas.join(" | "),
        problemas,
      });
    }
  }

  try {
    await focusNfe.emitir({ tipo: documento.tipo, ref, payload, cnpj: await cnpjDoEmitente(documento.empresaId) });
    const atualizado = await prisma.documentoFiscal.update({
      where: { id },
      // Limpa o motivo da tentativa anterior — senão a tela mostra
      // "Enviado" com a rejeição velha ao lado e parece que o documento
      // continua rejeitado.
      data: { status: "enviado", motivoRejeicao: null, tentativaEnvio: tentativa },
    });
    res.json(atualizado);
  } catch (erro) {
    // Axios só coloca "Request failed with status code 400" em erro.message
    // — a explicação de verdade que a Focus NFe manda (campo inválido,
    // certificado não encontrado, etc.) vem no corpo da resposta de erro.
    let detalheProvedor = erro.response?.data
      ? JSON.stringify(erro.response.data)
      : erro.message;

    // "CNPJ do emitente não autorizado" quer dizer token de outra empresa: a
    // Focus emite só pelo CNPJ dono do token. Diz onde acertar, em vez de
    // deixar só o código do provedor.
    if (erro.response?.data?.codigo === "permissao_negada") {
      const cnpj = String((await cnpjDoEmitente(documento.empresaId)) || "").replace(/\D/g, "");
      const ambiente = focusNfe.ambienteDoTipo(documento.tipo) === "producao" ? "PRODUCAO" : "HOMOLOGACAO";
      detalheProvedor += ` | O token usado não pertence a esta empresa. No Render, cadastre FOCUS_NFE_TOKEN_${ambiente}_${cnpj} com o token dela na Focus.`;
    }

    await prisma.documentoFiscal.update({
      where: { id },
      // Guarda a tentativa mesmo no erro: se a requisição chegou a sair e
      // o provedor ficou com essa ref, a próxima já usa outra.
      data: { status: "rejeitado", motivoRejeicao: detalheProvedor, tentativaEnvio: tentativa },
    });
    res.status(502).json({ erro: "Falha ao enviar para o provedor", detalhe: detalheProvedor });
  }
}));

// Manda o DANFE por e-mail — só funciona depois de autorizada (a Focus
// exige a nota já emitida). Sem e-mail no corpo, usa o e-mail cadastrado
// no destinatário.
router.post("/:id/enviar-email", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({
    where: { id },
    include: { destinatario: true },
  });

  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo === "MDFe") {
    return res.status(400).json({ erro: "Envio por e-mail não está disponível para MDFe" });
  }
  if (documento.status !== "autorizado") {
    return res.status(409).json({ erro: "Só é possível enviar por e-mail um documento já autorizado" });
  }

  const emails = req.body.emails?.length ? req.body.emails : [documento.destinatario?.email].filter(Boolean);
  if (!emails.length) {
    return res.status(400).json({ erro: "Nenhum e-mail informado e o destinatário não tem e-mail cadastrado" });
  }

  const ref = refDocumento(documento);
  await focusNfe.enviarPorEmail({ tipo: documento.tipo, ref, emails, cnpj: await cnpjDoEmitente(documento.empresaId) });
  res.json({ enviado: true, emails });
}));

// Passo 3: consulta o status na Focus NFe e atualiza o registro local —
// chame periodicamente (ou via webhook do provedor) até sair de "enviado".
router.get("/:id/status", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }

  const ref = refDocumento(documento);
  const resultado = await focusNfe.consultar({ tipo: documento.tipo, ref, cnpj: await cnpjDoEmitente(documento.empresaId) });

  if (resultado.status === "autorizado") {
    // A Focus NFe nomeia os campos de retorno de forma diferente por tipo
    // de documento (chave_nfe / chave_cte / chave_mdfe e o mesmo padrão
    // para o XML e o PDF — DANFE, DACTE ou DAMDFE). Alguns retornos vêm
    // com o nome genérico ("chave", "caminho_xml"), então tentamos os
    // candidatos em ordem em vez de depender de um nome só — era por isso
    // que a coluna Chave ficava vazia mesmo com o documento autorizado.
    const CAMPOS_POR_TIPO = {
      NFe: {
        chave: ["chave_nfe", "chave"],
        xml: ["caminho_xml_nota_fiscal", "caminho_xml", "caminho_xml_nfe"],
        pdf: ["caminho_danfe", "caminho_pdf"],
      },
      CTe: {
        chave: ["chave_cte", "chave"],
        xml: ["caminho_xml_cte", "caminho_xml"],
        pdf: ["caminho_dacte", "caminho_pdf"],
      },
      MDFe: {
        chave: ["chave_mdfe", "chave"],
        xml: ["caminho_xml_mdfe", "caminho_xml"],
        pdf: ["caminho_damdfe", "caminho_pdf"],
      },
    };
    const campos = CAMPOS_POR_TIPO[documento.tipo];
    const primeiroPreenchido = (nomes) => nomes.map((n) => resultado[n]).find(Boolean);

    // A Focus devolve a chave do CT-e com o prefixo "CTe" na frente. Guardar
    // assim quebrava o MDFe, que espera 44 dígitos limpos — e a chave com
    // prefixo também não serve para consulta em portal nenhum.
    const soDigitos = (v) => (v ? String(v).replace(/\D/g, "") || null : null);

    // Quem numera de verdade é o provedor, com a sequência cadastrada lá —
    // o número que geramos ao criar o rascunho é só uma previsão. Se os
    // dois divergirem, o do documento autorizado é o que vale: é ele que
    // está no XML, no DANFE e na SEFAZ.
    const chaveAutorizada = soDigitos(primeiroPreenchido(campos.chave));
    // Na chave de acesso, o número ocupa as posições 26 a 34.
    const numeroDaChave = chaveAutorizada?.length === 44 ? Number(chaveAutorizada.slice(25, 34)) : null;
    const serieDaChave = chaveAutorizada?.length === 44 ? Number(chaveAutorizada.slice(22, 25)) : null;

    const numeroAutorizado = Number(resultado.numero) || numeroDaChave || null;
    const serieAutorizada = Number(resultado.serie) || serieDaChave || null;

    const atualizado = await prisma.documentoFiscal.update({
      where: { id },
      data: {
        status: "autorizado",
        chaveAcesso: chaveAutorizada,
        numero: numeroAutorizado || undefined,
        serie: serieAutorizada || undefined,
        protocoloAutorizacao: resultado.numero_protocolo || resultado.protocolo,
        dataAutorizacao: new Date(),
        xmlUrl: focusNfe.urlCompleta(primeiroPreenchido(campos.xml), documento.tipo),
        pdfUrl: focusNfe.urlCompleta(primeiroPreenchido(campos.pdf), documento.tipo),
      },
    });

    // CT-e acabou de ser autorizado: averba o seguro na AT&M, sem segurar
    // a resposta. O resultado aparece na lista do CT-e.
    if (documento.tipo === "CTe" && documento.status !== "autorizado") {
      averbarCte(atualizado).catch((e) => console.error("[averbacao]", e.message));
    }

    // Recoloca o contador à frente do último número autorizado, para o
    // próximo rascunho já nascer com a previsão certa.
    if (numeroAutorizado && documento.empresaId) {
      const campoContador = {
        NFe: "nfeProximoNumero", CTe: "cteProximoNumero", MDFe: "mdfeProximoNumero",
      }[documento.tipo];
      const empresaAtual = await prisma.empresa.findUnique({
        where: { id: documento.empresaId },
        select: { [campoContador]: true },
      });
      if (empresaAtual && empresaAtual[campoContador] <= numeroAutorizado) {
        await prisma.empresa.update({
          where: { id: documento.empresaId },
          data: { [campoContador]: numeroAutorizado + 1 },
        });
      }
    }

    return res.json(atualizado);
  }

  if (resultado.status === "erro_autorizacao") {
    // Guarda o código junto da mensagem: é por ele que se procura a regra
    // de validação da SEFAZ (ex.: "360 - Total do DFe de preenchimento
    // obrigatório").
    const motivo = [resultado.status_sefaz, resultado.mensagem_sefaz].filter(Boolean).join(" - ");
    const atualizado = await prisma.documentoFiscal.update({
      where: { id },
      data: { status: "rejeitado", motivoRejeicao: motivo || "Rejeitado pela SEFAZ" },
    });
    return res.json(atualizado);
  }

  res.json({ ...documento, statusProvedor: resultado.status });
}));

// Edita um rascunho (ainda não emitido) — recalcula os itens e o total
// se uma lista nova de itens for enviada.
router.put("/:id", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const existente = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!existente) return res.status(404).json({ erro: "Documento não encontrado" });
  if (existente.empresaId && existente.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (existente.status !== "rascunho" && existente.status !== "rejeitado") {
    return res.status(409).json({ erro: "Só é possível editar documentos em rascunho ou rejeitados" });
  }

  // Vale o que vier na edição; o que não vier continua como estava (null
  // limpa). É essa combinação que precisa ter reboque se o veículo é cavalo.
  if (existente.tipo === "NFe" || existente.tipo === "CTe") {
    const efetivo = (campo) => (req.body[campo] !== undefined ? req.body[campo] : existente[campo]);
    const semReboque = await problemaDeReboque(efetivo("veiculoId"), [
      efetivo("veiculoReboqueId"), efetivo("veiculoReboque2Id"), efetivo("veiculoReboque3Id"),
    ]);
    if (semReboque) return res.status(400).json({ erro: semReboque });
  }
  // Edição pelo formulário sempre manda o tomador; quem não manda (ajuste de
  // um campo só) não é barrado aqui — a emissão confere de novo.
  if (existente.tipo === "CTe" && req.body.definicaoTomador !== undefined) {
    const efetivo = (campo) => (req.body[campo] !== undefined ? req.body[campo] : existente[campo]);
    const semTomador = problemaDeTomador({
      definicaoTomador: efetivo("definicaoTomador"),
      expedidorId: efetivo("expedidorId"),
      recebedorId: efetivo("recebedorId"),
      outroTomadorId: efetivo("outroTomadorId"),
    });
    if (semTomador) return res.status(400).json({ erro: semTomador });
  }

  const {
    destinatarioId, transportadoraId,
    naturezaOperacao, modalidadeFrete, dataSaida, horaSaida, informacoesComplementares, itens,
    veiculoId, nomeMotorista, cpfMotorista, origemPercurso, destinoPercurso, valorTotal: valorTotalManual,
    finalidadeOperacao, chaveNfeReferenciada, consumidorFinal, indicadorPresenca, formaPagamento,
    valorFrete, valorSeguro, valorDesconto, quantidadeVolumes, especieVolumes, pesoBrutoTotal, pesoLiquidoTotal,
    dataEmissao, colaboradorResponsavelId, localRetiradaId,
    baseCalculoIcms, valorIcms, baseCalculoIcmsSt, valorIcmsSt, outrasDespesas, valorIpi,
    veiculoReboqueId, veiculoReboque2Id, veiculoReboque3Id,
    produtoPredominante, valorTotalCarga, unidadeMedidaCarga, volumeM3Total,
    distanciaKm, ufInicio, ufFim, remetenteId, expedidorId, recebedorId, outroTomadorId, definicaoTomador,
    cstIbsCbsPrestacao, classificacaoTributariaIbsCbsPrestacao,
    tipoServico, dataTransporte, horaTransporte, cteGlobalizado, tipoCte,
    cfopPrestacao, cstIcmsPrestacao, baseCalculoIcmsPrestacao, aliquotaIcmsPrestacao,
    percentualReducaoBaseIcms, valorIcmsNaoTributado, valorIcmsOutras, valorCreditoPresumidoIcms, valorFcp,
    documentosTransportados,
  } = req.body;

  let dadosItens = {};
  let valorTotal = existente.valorTotal;
  // Frete/seguro/desconto/IPI/outras despesas podem vir atualizados mesmo
  // sem mexer nos itens — se não vierem no corpo, mantém o que já estava
  // salvo.
  const freteAtual = valorFrete ?? existente.valorFrete ?? 0;
  const seguroAtual = valorSeguro ?? existente.valorSeguro ?? 0;
  const descontoAtual = valorDesconto ?? existente.valorDesconto ?? 0;
  const ipiAtual = valorIpi ?? existente.valorIpi ?? 0;
  const outrasDespesasAtual = outrasDespesas ?? existente.outrasDespesas ?? 0;

  if (itens?.length) {
    const produtos = await prisma.produto.findMany({ where: { id: { in: itens.map((i) => i.produtoId) } } });
    const itensCalculados = itens.map((item) => {
      const produto = produtos.find((p) => p.id === item.produtoId);
      if (!produto) throw new Error(`Produto ${item.produtoId} não encontrado`);
      const valorUnitario = item.valorUnitario ?? produto.valorUnitario ?? 0;
      return {
        produtoId: produto.id,
        quantidade: item.quantidade,
        valorUnitario,
        valorTotal: valorUnitario * item.quantidade,
        cfopUtilizado: item.cfopUtilizado || produto.cfopPadrao,
        ncmUtilizado: item.ncmUtilizado || produto.ncm,
        cstUtilizado: item.cstUtilizado || produto.cstIcms,
      };
    });
    const totalItens = itensCalculados.reduce((soma, i) => soma + i.valorTotal, 0);
    valorTotal = totalItens + freteAtual + seguroAtual - descontoAtual + ipiAtual + outrasDespesasAtual;
    // Troca os itens antigos pelos novos — mais simples do que tentar
    // casar item a item, e o documento ainda é só um rascunho.
    await prisma.documentoItem.deleteMany({ where: { documentoId: id } });
    dadosItens = { itens: { create: itensCalculados } };
  } else if (valorTotalManual != null) {
    // CTe não tem itens de produto — o valor da prestação é digitado
    // direto (não é calculado a partir de uma lista).
    valorTotal = valorTotalManual;
  } else if (valorFrete != null || valorSeguro != null || valorDesconto != null || valorIpi != null || outrasDespesas != null) {
    // Só mexeram no frete/seguro/desconto/impostos, sem reenviar os
    // itens — recalcula o total em cima dos itens que já existiam.
    const totalItensExistente = valorTotal
      - (existente.valorFrete || 0) - (existente.valorSeguro || 0) + (existente.valorDesconto || 0)
      - (existente.valorIpi || 0) - (existente.outrasDespesas || 0);
    valorTotal = totalItensExistente + freteAtual + seguroAtual - descontoAtual + ipiAtual + outrasDespesasAtual;
  }

  const documento = await prisma.documentoFiscal.update({
    where: { id },
    data: {
      destinatarioId: destinatarioId || undefined,
      transportadoraId: transportadoraId === null ? null : transportadoraId || undefined,
      veiculoId: veiculoId === null ? null : veiculoId || undefined,
      veiculoReboqueId: veiculoReboqueId === null ? null : veiculoReboqueId || undefined,
      veiculoReboque2Id: veiculoReboque2Id === null ? null : veiculoReboque2Id || undefined,
      veiculoReboque3Id: veiculoReboque3Id === null ? null : veiculoReboque3Id || undefined,
      produtoPredominante: produtoPredominante ?? undefined,
      valorTotalCarga: valorTotalCarga === null ? null : (valorTotalCarga ? Number(valorTotalCarga) : undefined),
      unidadeMedidaCarga: unidadeMedidaCarga ?? undefined,
      volumeM3Total: volumeM3Total === null ? null : (volumeM3Total ? Number(volumeM3Total) : undefined),
      remetenteId: remetenteId === null ? null : remetenteId || undefined,
      expedidorId: expedidorId === null ? null : expedidorId || undefined,
      recebedorId: recebedorId === null ? null : recebedorId || undefined,
      // Trocar o tomador para outro papel solta o "outro tomador".
      outroTomadorId: definicaoTomador !== undefined && definicaoTomador !== "Outros"
        ? null
        : outroTomadorId === null ? null : outroTomadorId || undefined,
      definicaoTomador: definicaoTomador ?? undefined,
      distanciaKm: distanciaKm ?? undefined,
      ufInicio: ufInicio ?? undefined,
      ufFim: ufFim ?? undefined,
      cstIbsCbsPrestacao: cstIbsCbsPrestacao ?? undefined,
      classificacaoTributariaIbsCbsPrestacao: classificacaoTributariaIbsCbsPrestacao ?? undefined,
      tipoServico: tipoServico ?? undefined,
      // Um dia, ao meio-dia de Cuiabá. Gravado à meia-noite UTC, aparecia no
      // DACTe ("SAIDA: ...") com um dia a menos. A hora fica em horaTransporte.
      dataTransporte: dataTransporte ? dataHoraNoFuso(dataTransporte, "12:00") : undefined,
      horaTransporte: horaTransporte ?? undefined,
      cteGlobalizado: typeof cteGlobalizado === "boolean" ? cteGlobalizado : undefined,
      tipoCte: tipoCte ?? undefined,
      cfopPrestacao: cfopPrestacao ?? undefined,
      cstIcmsPrestacao: cstIcmsPrestacao ?? undefined,
      baseCalculoIcmsPrestacao: baseCalculoIcmsPrestacao ?? undefined,
      aliquotaIcmsPrestacao: aliquotaIcmsPrestacao ?? undefined,
      percentualReducaoBaseIcms: percentualReducaoBaseIcms ?? undefined,
      valorIcmsNaoTributado: valorIcmsNaoTributado ?? undefined,
      valorIcmsOutras: valorIcmsOutras ?? undefined,
      valorCreditoPresumidoIcms: valorCreditoPresumidoIcms ?? undefined,
      valorFcp: valorFcp ?? undefined,
      documentosTransportados: documentosTransportados
        ? { deleteMany: {}, create: documentosTransportados.map(mapCteDocumento) }
        : undefined,
      nomeMotorista: nomeMotorista ?? undefined,
      cpfMotorista: cpfMotorista ?? undefined,
      origemPercurso: origemPercurso ?? undefined,
      destinoPercurso: destinoPercurso ?? undefined,
      naturezaOperacao: naturezaOperacao ?? undefined,
      modalidadeFrete: modalidadeFrete ?? undefined,
      dataSaida: dataHoraNoFuso(dataSaida, horaSaida),
      informacoesComplementares: informacoesComplementares ?? undefined,
      finalidadeOperacao: finalidadeOperacao ?? undefined,
      // A chave referenciada vinha no corpo mas não era gravada aqui: por
      // isso o campo aparecia vazio ao reabrir a nota.
      chaveNfeReferenciada: chaveNfeReferenciada === null || chaveNfeReferenciada === ""
        ? null
        : (chaveNfeReferenciada ? String(chaveNfeReferenciada).replace(/\D/g, "") : undefined),
      consumidorFinal: typeof consumidorFinal === "boolean" ? consumidorFinal : undefined,
      indicadorPresenca: indicadorPresenca ?? undefined,
      formaPagamento: formaPagamento ?? undefined,
      valorFrete: valorFrete ?? undefined,
      valorSeguro: valorSeguro ?? undefined,
      valorDesconto: valorDesconto ?? undefined,
      quantidadeVolumes: quantidadeVolumes ?? undefined,
      especieVolumes: especieVolumes ?? undefined,
      pesoBrutoTotal: pesoBrutoTotal ?? undefined,
      pesoLiquidoTotal: pesoLiquidoTotal ?? undefined,
      baseCalculoIcms: baseCalculoIcms ?? undefined,
      valorIcms: valorIcms ?? undefined,
      baseCalculoIcmsSt: baseCalculoIcmsSt ?? undefined,
      valorIcmsSt: valorIcmsSt ?? undefined,
      outrasDespesas: outrasDespesas ?? undefined,
      valorIpi: valorIpi ?? undefined,
      dataEmissao: dataNoFusoComHoraAtual(dataEmissao),
      colaboradorResponsavelId: colaboradorResponsavelId === null ? null : colaboradorResponsavelId || undefined,
      // null tira o local de retirada; ausente (CT-e, MDF-e) não mexe.
      localRetiradaId: localRetiradaId === null || localRetiradaId === "" ? null : (localRetiradaId ? Number(localRetiradaId) : undefined),
      valorTotal,
      ...dadosItens,
    },
    include: { itens: { include: { produto: true } }, destinatario: true, remetente: true, expedidor: true, recebedor: true, outroTomador: true, transportadora: true, veiculo: { include: { motorista: true } }, veiculoReboque: true, colaboradorResponsavel: true, documentosTransportados: { include: { notaFiscal: true } } },
  });

  res.json(documento);
}));

// Cancela um rascunho (documento já emitido precisa de um evento de
// cancelamento de verdade, não simplesmente apagar — mas um rascunho
// pode ser descartado direto).
// Para apagar de vez um documento rejeitado: confere na Focus cada ref já
// usada (uma por tentativa de envio). Só libera se todas estão com erro de
// autorização ou não existem lá (envio recusado antes de virar documento,
// como erro de schema ou de token). Qualquer outro status — autorizado,
// processando, denegado — segura.
async function rejeitadoSemValorNaFocus(documento) {
  const cnpj = await cnpjDoEmitente(documento.empresaId);
  const tentativas = Math.max(documento.tentativaEnvio || 1, 1);
  for (let t = 1; t <= tentativas; t++) {
    const ref = refDocumento({ ...documento, tentativaEnvio: t });
    try {
      const resultado = await focusNfe.consultar({ tipo: documento.tipo, ref, cnpj });
      if (resultado.status !== "erro_autorizacao") {
        return { pode: false, motivo: `Na Focus a tentativa ${t} está como "${resultado.status}". Consulte o status antes.` };
      }
    } catch (erro) {
      if (erro.response?.status === 404) continue;
      const detalhe = erro.response?.data ? JSON.stringify(erro.response.data) : erro.message;
      return { pode: false, motivo: `Não consegui consultar a Focus agora (${detalhe}). Tente de novo em instantes.` };
    }
  }
  return { pode: true };
}

// Apaga o documento e o que pendura nele. Só para o que nunca teve valor
// fiscal: rascunho, rejeitado conferido na Focus, ou descartado.
function apagarDocumentoDeVez(id) {
  return prisma.$transaction([
    prisma.cteDocumento.deleteMany({ where: { cteId: id } }),
    prisma.documentoItem.deleteMany({ where: { documentoId: id } }),
    prisma.documentoEvento.deleteMany({ where: { documentoId: id } }),
    prisma.cartaCorrecao.deleteMany({ where: { documentoId: id } }),
    // Solta os documentos que este manifesto carregava, se for um MDFe.
    prisma.documentoFiscal.updateMany({ where: { mdfeId: id }, data: { mdfeId: null } }),
    prisma.documentoFiscal.delete({ where: { id } }),
  ]);
}

// Limpeza dos "cancelados" que nunca valeram: antes da 1.088, excluir um
// rascunho ou rejeitado o deixava na lista como cancelado. Só entra quem
// não tem chave, protocolo nem data de autorização — cancelado de verdade na
// SEFAZ tem os três e nunca é tocado. Cada um ainda é conferido na Focus,
// como na exclusão do rejeitado. Sem "aplicar", só conta.
router.post("/limpar-descartados", asyncHandler(async (req, res) => {
  const tipo = ["NFe", "CTe", "MDFe"].includes(req.body?.tipo) ? req.body.tipo : null;
  if (!tipo) return res.status(400).json({ erro: "Informe o tipo de documento" });

  const candidatos = await prisma.documentoFiscal.findMany({
    where: {
      tipo,
      empresaId: req.usuario.empresaId,
      status: "cancelado",
      chaveAcesso: null,
      protocoloAutorizacao: null,
      dataAutorizacao: null,
    },
    orderBy: { id: "asc" },
  });

  if (req.body?.aplicar !== true) return res.json({ encontrados: candidatos.length });

  let apagados = 0;
  const mantidos = [];
  for (const documento of candidatos) {
    const conferencia = await rejeitadoSemValorNaFocus(documento);
    if (!conferencia.pode) {
      mantidos.push(`nº ${documento.numero || documento.id}: ${conferencia.motivo}`);
      continue;
    }
    await apagarDocumentoDeVez(documento.id);
    apagados++;
  }
  console.log(`[limpar-descartados] ${req.usuario.id} ${tipo}: ${apagados} apagado(s), ${mantidos.length} mantido(s)`);
  res.json({ encontrados: candidatos.length, apagados, mantidos });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);

  const existente = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!existente) return res.status(404).json({ erro: "Documento não encontrado" });
  if (existente.empresaId && existente.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }

  // Rascunho nunca saiu daqui: não tem número na SEFAZ, não tem valor
  // fiscal e não precisa deixar rastro. Com ?definitivo=1 ele é apagado de
  // vez, em vez de ficar sujando a lista como cancelado.
  //
  // Rejeitado também, mas só depois de confirmar na Focus que nenhuma das
  // tentativas ficou valendo: o envio que falha por tempo esgotado também é
  // gravado como rejeitado, e um documento autorizado sem registro aqui
  // seria perda fiscal. Na dúvida (Focus fora do ar, status diferente de
  // erro), não apaga.
  const definitivo = req.query.definitivo === "1";
  if (definitivo && existente.status === "rejeitado") {
    const conferencia = await rejeitadoSemValorNaFocus(existente);
    if (!conferencia.pode) {
      return res.status(409).json({
        erro: "Não apaguei: não deu para confirmar que esse documento não ficou valendo.",
        detalhe: conferencia.motivo,
      });
    }
  }
  if (definitivo && (existente.status === "rascunho" || existente.status === "rejeitado")) {
    await apagarDocumentoDeVez(id);
    return res.status(204).send();
  }

  // Rejeitado já foi à SEFAZ e tem retorno registrado no provedor: some da
  // operação como cancelado, mas o histórico do que foi tentado fica.
  if (existente.status === "rascunho" || existente.status === "rejeitado") {
    await prisma.$transaction([
      prisma.documentoFiscal.update({ where: { id }, data: { status: "cancelado" } }),
      // Manifesto descartado solta os CT-es: o vínculo preso deixava o CT-e
      // com "MDF-e já gerado" e sem como emitir outro manifesto para ele.
      prisma.documentoFiscal.updateMany({ where: { mdfeId: id }, data: { mdfeId: null } }),
    ]);
    return res.status(204).send();
  }

  // Autorizado: precisa mandar um evento de cancelamento de verdade pra
  // SEFAZ, com justificativa (entre 15 e 255 caracteres).
  if (existente.status === "autorizado") {
    // MDF-e encerrado não pode mais ser cancelado — a viagem já foi
    // registrada como concluída.
    if (existente.tipo === "MDFe" && existente.dataEncerramento) {
      return res.status(409).json({
        erro: "Esse MDF-e já foi encerrado e não pode mais ser cancelado.",
      });
    }

    const { justificativa } = req.body;
    if (!justificativa || justificativa.trim().length < 15) {
      return res.status(400).json({ erro: "A justificativa precisa ter pelo menos 15 caracteres" });
    }

    const ref = refDocumento(existente);
    try {
      const resultado = await focusNfe.cancelar({ tipo: existente.tipo, ref, justificativa: justificativa.trim(), cnpj: await cnpjDoEmitente(existente.empresaId) });
      if (resultado.status !== "cancelado") {
        // O motivo da recusa vem em status_sefaz/mensagem_sefaz (ou em
        // mensagem, quando a própria Focus recusa). Mandar o objeto inteiro
        // fazia a tela mostrar "[object Object]" e esconder o motivo.
        const motivo = [resultado.status_sefaz, resultado.mensagem_sefaz].filter(Boolean).join(" - ")
          || resultado.mensagem || JSON.stringify(resultado);
        console.error(`[cancelamento] ${existente.tipo} ${id}: ${JSON.stringify(resultado)}`);
        return res.status(409).json({ erro: `A SEFAZ recusou o cancelamento (status: ${resultado.status})`, detalhe: motivo });
      }
      const atualizado = await prisma.documentoFiscal.update({
        where: { id },
        data: {
          status: "cancelado",
          justificativaCancelamento: justificativa.trim(),
          xmlCancelamentoUrl: focusNfe.urlCompleta(resultado.caminho_xml_cancelamento, existente.tipo) || undefined,
        },
      });
      // CT-e averbado: cancelar na SEFAZ não cancela a averbação. Manda o
      // XML do cancelamento para a AT&M, sem segurar a resposta.
      if (existente.tipo === "CTe" && existente.averbacaoSituacao === "averbado") {
        averbarCte(atualizado, { cancelamento: true }).catch((e) => console.error("[averbacao]", e.message));
      }
      // MDF-e cancelado na SEFAZ libera o CT-e para um manifesto novo. O XML do
      // cancelado continua guardando quais CT-es ele levava.
      if (existente.tipo === "MDFe") {
        await prisma.documentoFiscal.updateMany({ where: { mdfeId: id }, data: { mdfeId: null } });
      }
      return res.json(atualizado);
    } catch (erro) {
      const detalheProvedor = erro.response?.data ? JSON.stringify(erro.response.data) : erro.message;
      return res.status(502).json({ erro: "Falha ao cancelar junto ao provedor", detalhe: detalheProvedor });
    }
  }

  return res.status(409).json({ erro: `Documento em status "${existente.status}" não pode ser cancelado` });
}));

// Carta de Correção Eletrônica, de NF-e ou CT-e autorizado; até 20 por
// documento. Na NF-e o texto é a correção, entre 15 e 1000 caracteres. No
// CT-e o texto é a observação geral inteira já corrigida: o evento troca o
// campo todo, e o que ficar de fora some do documento (ver
// focusNfe.emitirCartaCorrecao). O valor corrigido do evento do CT-e aceita
// até 500 caracteres.
const LIMITE_CORRECAO = { NFe: { min: 15, max: 1000 }, CTe: { min: 1, max: 500 } };
router.post("/:id/carta-correcao", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { texto: textoDigitado } = req.body;

  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo === "MDFe") {
    return res.status(400).json({ erro: "Carta de correção não está disponível para MDFe" });
  }
  if (documento.status !== "autorizado") {
    return res.status(409).json({ erro: "Só é possível corrigir um documento já autorizado" });
  }
  // No CT-e o valor vai direto para um campo do XML, e o padrão de texto da
  // SEFAZ não aceita quebra de linha: cada linha digitada vira " | ", o
  // mesmo separador que a observação usa na emissão.
  const texto = documento.tipo === "CTe"
    ? String(textoDigitado || "").split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ")
    : String(textoDigitado || "").trim();
  const limite = LIMITE_CORRECAO[documento.tipo] || LIMITE_CORRECAO.NFe;
  const tamanho = texto.length;
  if (tamanho < limite.min || tamanho > limite.max) {
    return res.status(400).json({
      erro: documento.tipo === "CTe"
        ? `A observação corrigida precisa ter até ${limite.max} caracteres (tem ${tamanho})`
        : `O texto da correção precisa ter entre ${limite.min} e ${limite.max} caracteres`,
    });
  }

  // Tentativa que a Focus ou a SEFAZ recusou não é carta: não conta no
  // limite de 20 nem ocupa número de sequência.
  const totalExistentes = await prisma.cartaCorrecao.count({ where: { documentoId: id, status: { not: "erro" } } });
  if (totalExistentes >= 20) {
    return res.status(409).json({ erro: "Essa nota já tem 20 cartas de correção, o máximo permitido pela SEFAZ" });
  }

  const ref = refDocumento(documento);
  try {
    const resultado = await focusNfe.emitirCartaCorrecao({ tipo: documento.tipo, ref, texto, cnpj: await cnpjDoEmitente(documento.empresaId) });
    const carta = await prisma.cartaCorrecao.create({
      data: {
        documentoId: id,
        texto,
        // NF-e devolve numero_sequencial_evento; CT-e, numero_carta_correcao.
        numeroSequencial: resultado.numero_sequencial_evento || resultado.numero_carta_correcao || totalExistentes + 1,
        status: resultado.status === "erro_autorizacao" ? "erro" : "registrada",
        motivoErro: resultado.status === "erro_autorizacao" ? resultado.mensagem_sefaz : undefined,
        pdfUrl: focusNfe.urlCompleta(resultado.caminho_pdf_carta_correcao || resultado.caminho_pdf, documento.tipo),
        // CT-e: caminho_xml é o XML do evento (a Focus não gera PDF da carta).
        xmlUrl: focusNfe.urlCompleta(resultado.caminho_xml_carta_correcao || resultado.caminho_xml, documento.tipo),
      },
    });
    res.status(201).json(carta);
  } catch (erro) {
    const detalheProvedor = erro.response?.data ? JSON.stringify(erro.response.data) : erro.message;
    const carta = await prisma.cartaCorrecao.create({
      data: { documentoId: id, texto, numeroSequencial: totalExistentes + 1, status: "erro", motivoErro: detalheProvedor },
    });
    res.status(502).json({ erro: "Falha ao enviar a correção para o provedor", detalhe: detalheProvedor, carta });
  }
}));

// Observação geral que vale hoje no CT-e, para a tela abrir a correção já
// com ela: a carta troca o campo inteiro, então quem corrige parte do texto
// autorizado e muda só o que está errado. Vale a última carta registrada;
// sem carta, a do XML autorizado.
router.get("/:id/carta-correcao/texto-atual", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  if (documento.tipo !== "CTe") return res.json({ texto: null, origem: null });

  const ultima = await prisma.cartaCorrecao.findFirst({
    where: { documentoId: id, status: "registrada" },
    orderBy: [{ numeroSequencial: "desc" }, { id: "desc" }],
  });
  if (ultima) return res.json({ texto: ultima.texto, origem: "carta" });

  if (!documento.xmlUrl) return res.json({ texto: null, origem: null });
  try {
    const baixado = await fetch(documento.xmlUrl, { signal: AbortSignal.timeout(20000) });
    if (!baixado.ok) throw new Error(`HTTP ${baixado.status}`);
    return res.json({ texto: focusNfe.observacaoDoXmlCte(await baixado.text()), origem: "xml" });
  } catch {
    // Sem o XML a tela abre em branco e avisa; não inventa o texto.
    return res.json({ texto: null, origem: null });
  }
}));

// Dados para imprimir a carta de correção do CT-e. A Focus só devolve o XML
// do evento, sem PDF; a impressão é montada na tela com o que está aqui. O
// protocolo e a hora do registro vêm do XML do evento; sem o XML (carta
// registrada antes de o sistema guardar o endereço dele), ficam em branco.
router.get("/:id/carta-correcao/:cartaId/impressao", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const cartaId = Number(req.params.cartaId);
  const documento = await prisma.documentoFiscal.findUnique({
    where: { id },
    include: { empresa: { include: { endereco: true } } },
  });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  const carta = await prisma.cartaCorrecao.findUnique({ where: { id: cartaId } });
  if (!carta || carta.documentoId !== id) return res.status(404).json({ erro: "Carta de correção não encontrada" });
  if (carta.status !== "registrada") {
    return res.status(409).json({ erro: "Só a carta registrada na SEFAZ pode ser impressa" });
  }

  let registro = { protocolo: null, registradoEm: null, condicoesUso: null };
  if (carta.xmlUrl) {
    try {
      const baixado = await fetch(carta.xmlUrl, { signal: AbortSignal.timeout(20000) });
      if (baixado.ok) registro = focusNfe.registroDoXmlEvento(await baixado.text());
    } catch { /* sem o XML, imprime sem protocolo */ }
  }

  const { empresa } = documento;
  res.json({
    carta: { numeroSequencial: carta.numeroSequencial, texto: carta.texto, criadoEm: carta.criadoEm, ...registro },
    documento: {
      tipo: documento.tipo, numero: documento.numero, serie: documento.serie,
      chaveAcesso: documento.chaveAcesso, dataEmissao: documento.dataEmissao,
      protocoloAutorizacao: documento.protocoloAutorizacao,
    },
    emitente: empresa && {
      razaoSocial: empresa.razaoSocial, cnpj: empresa.cnpj, ie: empresa.ie, logoUrl: empresa.logoUrl,
      endereco: empresa.endereco,
    },
  });
}));

router.get("/:id/carta-correcao", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }
  const cartas = await prisma.cartaCorrecao.findMany({
    where: { documentoId: id },
    orderBy: { numeroSequencial: "asc" },
  });
  res.json(cartas);
}));

// A Focus NFe não tem uma consulta separada por carta de correção — o
// link do PDF/XML da carta mais recente vem junto da consulta normal da
// nota (mesma que já usamos pra buscar o DANFE).
router.get("/:id/carta-correcao/:cartaId/status", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const cartaId = Number(req.params.cartaId);

  const documento = await prisma.documentoFiscal.findUnique({ where: { id } });
  if (!documento) return res.status(404).json({ erro: "Documento não encontrado" });
  if (documento.empresaId && documento.empresaId !== req.usuario.empresaId) {
    return res.status(403).json({ erro: "Esse documento pertence a outra empresa" });
  }

  const carta = await prisma.cartaCorrecao.findUnique({ where: { id: cartaId } });
  if (!carta || carta.documentoId !== id) return res.status(404).json({ erro: "Carta de correção não encontrada" });

  const ref = refDocumento(documento);
  try {
    const resultado = await focusNfe.consultar({ tipo: documento.tipo, ref, cnpj: await cnpjDoEmitente(documento.empresaId) });
    // A Focus só expõe o PDF/XML da carta de correção mais recente por
    // aqui — se essa não for a mais recente, avisa em vez de inventar
    // um link.
    if (Number(resultado.numero_carta_correcao) !== carta.numeroSequencial) {
      return res.status(409).json({
        erro: "A Focus só disponibiliza o PDF da carta de correção mais recente — essa já foi substituída por outra mais nova.",
      });
    }
    const atualizada = await prisma.cartaCorrecao.update({
      where: { id: cartaId },
      data: {
        status: "registrada",
        pdfUrl: focusNfe.urlCompleta(resultado.caminho_pdf_carta_correcao, documento.tipo),
      },
    });
    res.json(atualizada);
  } catch (erro) {
    const detalheProvedor = erro.response?.data ? JSON.stringify(erro.response.data) : erro.message;
    res.status(502).json({ erro: "Falha ao consultar junto ao provedor", detalhe: detalheProvedor });
  }
}));

module.exports = router;
