// Divisas entre as UFs, para o percurso do MDF-e. A SEFAZ confere se cada
// estado da sequência início → percurso → fim faz divisa com o seguinte e,
// se não faz, recusa com a rejeição 663 ("Percurso informado inválido").
// Foi assim que caiu um manifesto de Montes Claros/MG para Tesouro/MT: MG e
// MT não fazem divisa, e o percurso foi vazio.
const DIVISAS = {
  AC: ["AM", "RO"],
  AL: ["BA", "PE", "SE"],
  AM: ["AC", "MT", "PA", "RO", "RR"],
  AP: ["PA"],
  BA: ["AL", "ES", "GO", "MG", "PE", "PI", "SE", "TO"],
  CE: ["PB", "PE", "PI", "RN"],
  DF: ["GO", "MG"],
  ES: ["BA", "MG", "RJ"],
  GO: ["BA", "DF", "MG", "MS", "MT", "TO"],
  MA: ["PA", "PI", "TO"],
  MG: ["BA", "DF", "ES", "GO", "MS", "RJ", "SP"],
  MS: ["GO", "MG", "MT", "PR", "SP"],
  MT: ["AM", "GO", "MS", "PA", "RO", "TO"],
  PA: ["AM", "AP", "MA", "MT", "RR", "TO"],
  PB: ["CE", "PE", "RN"],
  PE: ["AL", "BA", "CE", "PB", "PI"],
  PI: ["BA", "CE", "MA", "PE", "TO"],
  PR: ["MS", "SC", "SP"],
  RJ: ["ES", "MG", "SP"],
  RN: ["CE", "PB"],
  RO: ["AC", "AM", "MT"],
  RR: ["AM", "PA"],
  RS: ["SC"],
  SC: ["PR", "RS"],
  SE: ["AL", "BA"],
  SP: ["MG", "MS", "PR", "RJ"],
  TO: ["BA", "GO", "MA", "MT", "PA", "PI"],
};

const ehUf = (uf) => Object.prototype.hasOwnProperty.call(DIVISAS, uf);
const fazDivisa = (a, b) => a === b || (ehUf(a) && DIVISAS[a].includes(b));

// Estados intermediários de todos os caminhos mais curtos entre duas UFs
// (sem a de início e a de fim). Mais de um caminho quer dizer que o sistema
// não sabe por onde o caminhão vai: quem emite escolhe.
function caminhosMaisCurtos(origem, destino) {
  if (!ehUf(origem) || !ehUf(destino)) return [];
  if (fazDivisa(origem, destino)) return [[]];
  let camadas = [[origem]];
  const visitadas = new Set([origem]);
  for (let passo = 0; passo < 27; passo++) {
    const proximas = [];
    const chegaram = [];
    for (const caminho of camadas) {
      for (const vizinha of DIVISAS[caminho[caminho.length - 1]]) {
        if (vizinha === destino) chegaram.push(caminho.slice(1));
        else if (!visitadas.has(vizinha)) proximas.push([...caminho, vizinha]);
      }
    }
    if (chegaram.length) return chegaram;
    proximas.forEach((c) => visitadas.add(c[c.length - 1]));
    camadas = proximas;
  }
  return [];
}

// Completa uma sequência de UFs (paradas do trajeto) com o estado do meio
// quando duas seguidas não fazem divisa e só existe um caminho mais curto
// entre elas. Havendo mais de um, deixa como está: a conferência antes do
// envio pede para escolher. Nunca chuta um caminho entre opções.
function completarPercurso(ufs) {
  const resultado = [];
  for (const uf of ufs) {
    const anterior = resultado[resultado.length - 1];
    if (anterior && anterior !== uf && !fazDivisa(anterior, uf)) {
      const caminhos = caminhosMaisCurtos(anterior, uf);
      if (caminhos.length === 1) resultado.push(...caminhos[0]);
    }
    if (uf !== anterior) resultado.push(uf);
  }
  return resultado;
}

// Primeiro par seguido que não faz divisa, com as opções de caminho, ou null.
function problemaDePercurso(ufs) {
  for (let i = 1; i < ufs.length; i++) {
    const [a, b] = [ufs[i - 1], ufs[i]];
    if (!fazDivisa(a, b)) {
      const opcoes = caminhosMaisCurtos(a, b).map((c) => c.join(", ")).filter(Boolean);
      return { de: a, para: b, opcoes };
    }
  }
  return null;
}

module.exports = { DIVISAS, ehUf, fazDivisa, caminhosMaisCurtos, completarPercurso, problemaDePercurso };
