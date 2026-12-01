#!/usr/bin/env node
//
// Mede o custo de um card pelas transcrições do Claude Code: tokens e preço de lista da API por
// agente, por modelo e por função (construção, revisão, orquestração e retomadas frias).
//
//   node scripts/custo-do-fluxo.mjs <sessão|caminho.jsonl> [--ate 2026-12-01T13:43:29Z] [--json]
//   node scripts/custo-do-fluxo.mjs --resumo <sessão> <sessão> ...
//
// A sessão é o id da sessão principal (procurado em ~/.claude/projects/*/<id>.jsonl) ou o caminho
// da transcrição. Os subagentes vêm de <sessão>/subagents/agent-*.jsonl, ao lado dela.
//
// O valor é preço de lista da API, usado como proporção entre as etapas. A cota real do plano não
// é publicada: para ela, use o /usage do Claude Code.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * US$ por milhão de tokens. Fonte: https://platform.claude.com/docs/en/about-claude/pricing,
 * conferida em 01/12/2026. É o único lugar a atualizar quando o preço ou o modelo mudar.
 */
export const PRICES = {
  sonnet: { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 },
  opus: { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 },
};

/** Escrita de cache grande, logo depois do começo, com quase nada lido: o cache expirou. */
export const COLD_RESTART_MIN_WRITE_TOKENS = 60_000;
export const COLD_RESTART_MAX_READ_SHARE = 0.2;

const PER_MILLION = 1_000_000;

const FUNCTION_BY_AGENT = {
  principal: "orquestração",
  implementador: "construção",
  revisor: "revisão",
};

const COLD_RESTART_FUNCTION = "retomadas frias";
const OTHER_FUNCTION = "outros";

export function priceFor(model) {
  const name = String(model ?? "").toLowerCase();
  const key = Object.keys(PRICES).find((candidate) => name.includes(candidate));

  return key ? PRICES[key] : undefined;
}

export function totalTokens(usage) {
  return usage.input + usage.output + usage.write5m + usage.write1h + usage.read;
}

/** Custo em US$ de um conjunto de tokens, ou 0 quando o modelo não tem preço na tabela. */
export function costOf(usage, model) {
  const price = priceFor(model);
  if (!price) return 0;

  const dollars =
    usage.input * price.input +
    usage.output * price.output +
    usage.write5m * price.write5m +
    usage.write1h * price.write1h +
    usage.read * price.read;

  return dollars / PER_MILLION;
}

/** Normaliza o campo `usage` de uma resposta, separando a escrita de cache de 5 min da de 1 h. */
export function normalizeUsage(raw = {}) {
  const split = raw.cache_creation ?? {};
  const write5m = split.ephemeral_5m_input_tokens ?? 0;
  const write1h = split.ephemeral_1h_input_tokens ?? 0;
  const writeTotal = raw.cache_creation_input_tokens ?? 0;
  const hasSplit = write5m + write1h > 0;

  return {
    input: raw.input_tokens ?? 0,
    output: raw.output_tokens ?? 0,
    write5m: hasSplit ? write5m : writeTotal,
    write1h: hasSplit ? write1h : 0,
    read: raw.cache_read_input_tokens ?? 0,
  };
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/**
 * Lê uma transcrição e devolve um item por resposta do assistente.
 *
 * A mesma resposta aparece em várias linhas (uma por bloco de conteúdo, com o `usage` crescendo
 * durante o streaming): conta-se uma vez, com o maior `usage`, e reúnem-se os blocos de ferramenta.
 */
export function parseTranscript(text, { until } = {}) {
  const responses = new Map();
  let attributedAgent;

  text
    .split("\n")
    .map(parseJsonLine)
    .filter((entry) => entry?.message?.role === "assistant")
    .forEach((entry) => {
      attributedAgent ??= entry.attributionAgent;

      const { message } = entry;
      const id = message.id ?? entry.uuid;
      const usage = normalizeUsage(message.usage);
      const current = responses.get(id) ?? { id, tools: new Map() };

      const keepsLargerUsage = !current.usage || totalTokens(usage) >= totalTokens(current.usage);
      if (keepsLargerUsage) current.usage = usage;

      current.model ??= message.model;
      current.timestamp ??= entry.timestamp;

      (Array.isArray(message.content) ? message.content : [])
        .filter((block) => block?.type === "tool_use")
        .forEach((block) => current.tools.set(block.id, { name: block.name, input: block.input ?? {} }));

      responses.set(id, current);
    });

  const turns = [...responses.values()]
    .filter((turn) => totalTokens(turn.usage) > 0)
    .filter((turn) => !until || !turn.timestamp || turn.timestamp <= until)
    .map((turn) => ({ ...turn, tools: [...turn.tools.values()] }))
    .sort((first, second) => String(first.timestamp).localeCompare(String(second.timestamp)));

  return { agent: attributedAgent, turns };
}

function contextOf(usage) {
  return usage.input + usage.write5m + usage.write1h + usage.read;
}

/** Retomadas com cache frio: escrita grande depois do primeiro turno, com pouca leitura. */
export function findColdRestarts(turns) {
  return turns.filter((turn, index) => {
    if (index === 0) return false;

    const written = turn.usage.write5m + turn.usage.write1h;
    if (written < COLD_RESTART_MIN_WRITE_TOKENS) return false;

    return turn.usage.read < COLD_RESTART_MAX_READ_SHARE * contextOf(turn.usage);
  });
}

/** Leituras repetidas do mesmo arquivo, descontando a primeira de cada um. */
export function countRepeatedReads(turns) {
  const readsByFile = turns
    .flatMap((turn) => turn.tools)
    .filter((tool) => tool.name === "Read" && tool.input.file_path)
    .reduce((counts, tool) => counts.set(tool.input.file_path, (counts.get(tool.input.file_path) ?? 0) + 1), new Map());

  return [...readsByFile.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
}

function sumUsage(items) {
  return items.reduce(
    (sum, item) => ({
      input: sum.input + item.input,
      output: sum.output + item.output,
      write5m: sum.write5m + item.write5m,
      write1h: sum.write1h + item.write1h,
      read: sum.read + item.read,
    }),
    { input: 0, output: 0, write5m: 0, write1h: 0, read: 0 },
  );
}

/** Estatísticas e custo de um agente, já separando as retomadas frias da função dele. */
export function analyzeAgent({ id, agent, turns }) {
  const functionName = FUNCTION_BY_AGENT[agent] ?? OTHER_FUNCTION;
  const restarts = findColdRestarts(turns);

  const costByTurn = turns.map((turn) => costOf(turn.usage, turn.model));
  const restartCost = restarts.reduce((sum, turn) => {
    const writeOnly = { ...turn.usage, input: 0, output: 0, read: 0 };
    return sum + costOf(writeOnly, turn.model);
  }, 0);
  const totalCost = costByTurn.reduce((sum, cost) => sum + cost, 0);

  const models = [...new Set(turns.map((turn) => turn.model).filter(Boolean))];
  const contexts = turns.map((turn) => contextOf(turn.usage));

  return {
    id,
    agent,
    function: functionName,
    models,
    turns: turns.length,
    averageContext: turns.length ? Math.round(contexts.reduce((sum, value) => sum + value, 0) / turns.length) : 0,
    repeatedReads: countRepeatedReads(turns),
    coldRestarts: restarts.length,
    coldRestartWriteTokens: restarts.reduce((sum, turn) => sum + turn.usage.write5m + turn.usage.write1h, 0),
    usage: sumUsage(turns.map((turn) => turn.usage)),
    cost: totalCost,
    coldRestartCost: restartCost,
    unpricedModels: models.filter((model) => !priceFor(model)),
  };
}

/** Soma o custo por função, tirando as retomadas frias da função de cada agente. */
export function summarizeByFunction(agents) {
  const totals = agents.reduce((sums, agent) => {
    const base = sums.get(agent.function) ?? 0;
    const cold = sums.get(COLD_RESTART_FUNCTION) ?? 0;

    sums.set(agent.function, base + agent.cost - agent.coldRestartCost);
    sums.set(COLD_RESTART_FUNCTION, cold + agent.coldRestartCost);

    return sums;
  }, new Map());

  const total = [...totals.values()].reduce((sum, value) => sum + value, 0);

  return [...totals.entries()]
    .filter(([, cost]) => cost > 0)
    .map(([name, cost]) => ({ name, cost, share: total ? cost / total : 0 }))
    .sort((first, second) => second.cost - first.cost);
}

export function median(values) {
  if (!values.length) return 0;

  const sorted = [...values].sort((first, second) => first - second);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function projectsDirectory() {
  return process.env.CLAUDE_PROJECTS_DIR ?? join(homedir(), ".claude", "projects");
}

/** Acha a transcrição principal: caminho direto ou id da sessão em qualquer projeto. */
export async function resolveSession(reference, projectsDir = projectsDirectory()) {
  if (reference.endsWith(".jsonl") && existsSync(reference)) return reference;

  const projects = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const candidates = projects
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(projectsDir, entry.name, `${reference}.jsonl`))
    .filter((candidate) => existsSync(candidate));

  if (!candidates.length) throw new Error(`Sessão não encontrada: ${reference}`);

  return candidates[0];
}

/** Analisa a sessão principal e todos os subagentes que ficam ao lado dela. */
export async function analyzeSession(reference, { until, projectsDir } = {}) {
  const mainPath = await resolveSession(reference, projectsDir);
  const subagentsDir = join(dirname(mainPath), basename(mainPath, ".jsonl"), "subagents");
  const subagentFiles = existsSync(subagentsDir)
    ? (await readdir(subagentsDir)).filter((name) => name.startsWith("agent-") && name.endsWith(".jsonl"))
    : [];

  const sources = [
    { id: "principal", agent: "principal", path: mainPath },
    ...subagentFiles.map((name) => ({ id: basename(name, ".jsonl").replace("agent-", ""), path: join(subagentsDir, name) })),
  ];

  const agents = (
    await Promise.all(
      sources.map(async (source) => {
        const parsed = parseTranscript(await readFile(source.path, "utf8"), { until });
        return analyzeAgent({ id: source.id, agent: source.agent ?? parsed.agent, turns: parsed.turns });
      }),
    )
  ).filter((agent) => agent.turns > 0);

  const total = agents.reduce((sum, agent) => sum + agent.cost, 0);
  const unpricedModels = [...new Set(agents.flatMap((agent) => agent.unpricedModels))];

  return { session: basename(mainPath, ".jsonl"), total, agents, functions: summarizeByFunction(agents), unpricedModels };
}

const dollars = (value) => `US$ ${value.toFixed(2).replace(".", ",")}`;
const percent = (value) => `${Math.round(value * 100)}%`;
const tokens = (value) => `${Math.round(value / 1000)}k`;

export function formatReport(report) {
  const agentLines = report.agents
    .sort((first, second) => second.cost - first.cost)
    .map(
      (agent) =>
        `  ${(agent.agent ?? "?").padEnd(14)} ${agent.id.slice(0, 8)}  ${String(agent.turns).padStart(4)} turnos  ctx médio ${tokens(agent.averageContext).padStart(5)}  leituras repetidas ${String(agent.repeatedReads).padStart(3)}  retomadas frias ${agent.coldRestarts}  ${dollars(agent.cost).padStart(11)}`,
    );

  const functionLines = report.functions.map(
    (item) => `  ${item.name.padEnd(16)} ${dollars(item.cost).padStart(11)}  ${percent(item.share).padStart(4)}`,
  );

  const warnings = report.unpricedModels.length
    ? [``, `Sem preço na tabela (custo contado como zero): ${report.unpricedModels.join(", ")}`]
    : [];

  return [
    `Sessão ${report.session}`,
    ``,
    `Por agente`,
    ...agentLines,
    ``,
    `Por função`,
    ...functionLines,
    ``,
    `Total (preço de lista da API): ${dollars(report.total)}`,
    ...warnings,
  ].join("\n");
}

export function formatSummary(reports) {
  const lines = reports.map((report) => `  ${report.session}  ${dollars(report.total).padStart(11)}`);
  const medianTotal = median(reports.map((report) => report.total));

  return [`Sessões`, ...lines, ``, `Mediana: ${dollars(medianTotal)}`, `Sessões: ${reports.length}`].join("\n");
}

function parseArguments(argv) {
  const options = { json: false, summary: false, until: undefined, sessions: [] };

  argv.forEach((argument, index) => {
    if (argument === "--json") options.json = true;
    if (argument === "--resumo") options.summary = true;
    if (argument === "--ate") options.until = argv[index + 1];
    if (!argument.startsWith("--") && argv[index - 1] !== "--ate") options.sessions.push(argument);
  });

  return options;
}

async function main(argv) {
  const options = parseArguments(argv);

  if (!options.sessions.length) {
    console.error("uso: custo-do-fluxo.mjs [--resumo] [--ate AAAA-MM-DDTHH:MM:SSZ] [--json] <sessão|caminho.jsonl> ...");
    process.exitCode = 1;
    return;
  }

  const reports = await Promise.all(options.sessions.map((session) => analyzeSession(session, { until: options.until })));

  if (options.json) {
    console.log(JSON.stringify(options.summary ? { reports, median: median(reports.map((report) => report.total)) } : reports[0], null, 2));
    return;
  }

  if (options.summary) {
    console.log(formatSummary(reports));
    return;
  }

  console.log(formatReport(reports[0]));
}

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
