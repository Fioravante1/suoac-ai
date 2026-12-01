import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  analyzeAgent,
  analyzeSession,
  costOf,
  countRepeatedReads,
  findColdRestarts,
  median,
  normalizeUsage,
  parseTranscript,
  priceFor,
  summarizeByFunction,
} from "./custo-do-fluxo.mjs";

const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";

function line({ id, model = SONNET, timestamp = "2026-12-01T10:00:00Z", usage = {}, content = [], agent }) {
  return JSON.stringify({
    type: "assistant",
    timestamp,
    attributionAgent: agent,
    message: { id, role: "assistant", model, usage, content },
  });
}

const toolUse = (id, name, input = {}) => ({ type: "tool_use", id, name, input });

function turn({ write5m = 0, write1h = 0, read = 0, input = 0, output = 0, model = SONNET, timestamp, tools = [] }) {
  return {
    model,
    timestamp,
    tools,
    usage: { input, output, write5m, write1h, read },
  };
}

describe("normalizeUsage", () => {
  it("separa a escrita de cache de 5 minutos da de 1 hora", () => {
    const usage = normalizeUsage({
      input_tokens: 2,
      output_tokens: 3,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
      cache_read_input_tokens: 40,
    });

    assert.deepEqual(usage, { input: 2, output: 3, write5m: 100, write1h: 200, read: 40 });
  });

  it("conta a escrita inteira como de 5 minutos quando a transcrição não separa", () => {
    const usage = normalizeUsage({ cache_creation_input_tokens: 500 });

    assert.equal(usage.write5m, 500);
    assert.equal(usage.write1h, 0);
  });
});

describe("costOf", () => {
  it("aplica o preço de cada tipo de token do Sonnet, por milhão", () => {
    const usage = { input: 1e6, output: 1e6, write5m: 1e6, write1h: 1e6, read: 1e6 };

    assert.equal(costOf(usage, SONNET), 2 + 10 + 2.5 + 4 + 0.1);
  });

  it("cobra o Opus pelo dobro do Sonnet em cada tipo", () => {
    const usage = { input: 1e6, output: 1e6, write5m: 1e6, write1h: 1e6, read: 1e6 };

    assert.equal(costOf(usage, OPUS), 2 * costOf(usage, SONNET));
  });

  it("devolve zero para modelo sem preço na tabela", () => {
    assert.equal(priceFor("modelo-desconhecido"), undefined);
    assert.equal(costOf({ input: 1e6, output: 0, write5m: 0, write1h: 0, read: 0 }, "modelo-desconhecido"), 0);
  });
});

describe("parseTranscript", () => {
  it("conta uma resposta só uma vez, com o maior usage, e reúne os blocos de ferramenta", () => {
    const text = [
      line({ id: "a", usage: { output_tokens: 10 }, content: [toolUse("t1", "Read", { file_path: "/x" })] }),
      line({ id: "a", usage: { output_tokens: 50, input_tokens: 5 }, content: [toolUse("t2", "Bash")] }),
      line({ id: "b", usage: { output_tokens: 7 } }),
    ].join("\n");

    const { turns } = parseTranscript(text);

    assert.equal(turns.length, 2);
    assert.equal(turns[0].usage.output, 50);
    assert.deepEqual(turns[0].tools.map((tool) => tool.name).sort(), ["Bash", "Read"]);
  });

  it("não duplica o mesmo bloco de ferramenta repetido em duas linhas", () => {
    const block = toolUse("t1", "Read", { file_path: "/x" });
    const text = [
      line({ id: "a", usage: { output_tokens: 1 }, content: [block] }),
      line({ id: "a", usage: { output_tokens: 1 }, content: [block] }),
    ].join("\n");

    assert.equal(parseTranscript(text).turns[0].tools.length, 1);
  });

  it("corta as respostas depois do instante dado em `until`", () => {
    const text = [
      line({ id: "a", timestamp: "2026-12-01T10:00:00Z", usage: { output_tokens: 1 } }),
      line({ id: "b", timestamp: "2026-12-01T12:00:00Z", usage: { output_tokens: 1 } }),
    ].join("\n");

    const { turns } = parseTranscript(text, { until: "2026-12-01T11:00:00Z" });

    assert.deepEqual(
      turns.map((item) => item.id),
      ["a"],
    );
  });

  it("ignora linha que não é JSON e linha sem resposta do assistente", () => {
    const text = ["não é json", JSON.stringify({ type: "user", message: { role: "user" } })].join("\n");

    assert.deepEqual(parseTranscript(text).turns, []);
  });

  it("guarda o nome do agente atribuído na transcrição", () => {
    const text = line({ id: "a", usage: { output_tokens: 1 }, agent: "revisor" });

    assert.equal(parseTranscript(text).agent, "revisor");
  });
});

describe("findColdRestarts", () => {
  const warm = turn({ write5m: 5_000, read: 200_000 });

  it("marca a escrita grande com quase nada lido depois do primeiro turno", () => {
    const first = turn({ write5m: 30_000 });
    const cold = turn({ write5m: 265_000, read: 0 });

    assert.deepEqual(findColdRestarts([first, warm, cold]), [cold]);
  });

  it("não marca o primeiro turno, que sempre escreve o contexto inicial", () => {
    assert.deepEqual(findColdRestarts([turn({ write5m: 90_000 }), warm]), []);
  });

  it("não marca escrita grande quando o cache ainda estava quente", () => {
    const bigButWarm = turn({ write5m: 80_000, read: 300_000 });

    assert.deepEqual(findColdRestarts([warm, bigButWarm]), []);
  });
});

describe("countRepeatedReads", () => {
  it("desconta a primeira leitura de cada arquivo", () => {
    const read = (file) => ({ name: "Read", input: { file_path: file } });
    const turns = [turn({ tools: [read("/a"), read("/b")] }), turn({ tools: [read("/a"), read("/a")] })];

    assert.equal(countRepeatedReads(turns), 2);
  });
});

describe("analyzeAgent e summarizeByFunction", () => {
  const implementer = analyzeAgent({
    id: "impl",
    agent: "implementador",
    turns: [
      turn({ write5m: 30_000, timestamp: "1" }),
      turn({ write5m: 265_000, read: 0, timestamp: "2" }),
    ],
  });
  const reviewer = analyzeAgent({
    id: "rev",
    agent: "revisor",
    turns: [turn({ model: OPUS, write5m: 10_000, output: 2_000, timestamp: "1" })],
  });

  it("separa o custo das retomadas frias da função do agente sem mudar o total", () => {
    const functions = summarizeByFunction([implementer, reviewer]);
    const sum = functions.reduce((total, item) => total + item.cost, 0);

    assert.ok(functions.some((item) => item.name === "retomadas frias"));
    assert.ok(Math.abs(sum - (implementer.cost + reviewer.cost)) < 1e-9);
  });

  it("faz as partes somarem 100%", () => {
    const shares = summarizeByFunction([implementer, reviewer]).reduce((total, item) => total + item.share, 0);

    assert.ok(Math.abs(shares - 1) < 1e-9);
  });

  it("classifica agente desconhecido em `outros`", () => {
    const other = analyzeAgent({ id: "x", agent: "web-fetch", turns: [turn({ output: 1_000 })] });

    assert.equal(other.function, "outros");
  });

  it("lista o modelo sem preço", () => {
    const unknown = analyzeAgent({ id: "y", agent: "revisor", turns: [turn({ model: "modelo-novo", output: 1_000 })] });

    assert.deepEqual(unknown.unpricedModels, ["modelo-novo"]);
  });
});

describe("median", () => {
  it("devolve o do meio quando a quantidade é ímpar", () => {
    assert.equal(median([9, 1, 5]), 5);
  });

  it("devolve a média dos dois do meio quando a quantidade é par", () => {
    assert.equal(median([1, 3, 5, 9]), 4);
  });

  it("devolve zero para lista vazia", () => {
    assert.equal(median([]), 0);
  });
});

describe("analyzeSession", () => {
  const root = mkdtemp(join(tmpdir(), "custo-do-fluxo-"));

  after(async () => rm(await root, { recursive: true, force: true }));

  it("soma a sessão principal e os subagentes ao lado dela", async () => {
    const dir = await root;
    const project = join(dir, "projeto");
    const subagents = join(project, "sessao-1", "subagents");
    await mkdir(subagents, { recursive: true });

    await writeFile(join(project, "sessao-1.jsonl"), line({ id: "m1", usage: { output_tokens: 1_000_000 } }));
    await writeFile(
      join(subagents, "agent-abc123.jsonl"),
      line({ id: "s1", model: OPUS, usage: { output_tokens: 1_000_000 }, agent: "revisor" }),
    );

    const report = await analyzeSession("sessao-1", { projectsDir: dir });

    assert.equal(report.total, 10 + 20);
    assert.deepEqual(
      report.functions.map((item) => item.name).sort(),
      ["orquestração", "revisão"],
    );
  });

  it("falha com mensagem clara quando a sessão não existe", async () => {
    await assert.rejects(analyzeSession("nao-existe", { projectsDir: await root }), /Sessão não encontrada/);
  });
});
