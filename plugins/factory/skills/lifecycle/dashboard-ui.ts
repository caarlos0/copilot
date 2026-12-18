import { marked } from "marked";
import DOMPurify from "dompurify";
import { states, outcomes, transitions, artifactName, briefName, githubURL, advisoryURL, validate, countByState, entered, byRecency, cardSummary, rankTasks, compareFactories, factorySection, factorySections, fitProjectLabel, groupStops, sortReferences, cyclesOf, operatorStates, operatorOutcomes, unblockState, unblockChoice, stripRecommended, blockerClasses, blockerMeta, nextRun, nextDue, leverSpends, leverAutonomyCaps, maxParallelWorkers, maxRoleLimit, modelRoles, maxModelLength, reasoningEfforts, digitIndex, maxTaskRequestLength, maxAttachmentBytes, maxTaskAttachments, attachmentMimeTypes } from "./factory-data.ts";
import type { BlockerClass, Factory, FactorySummary, HistoryItem, LeverAutonomyCap, LeverSpend, Outcome, Rule, State, StopGroup, Task, Worker, WorkerRole } from "./factory-data.ts";

type Point = [number, number];
type Box = { x: number; y: number; w: number; h: number };
type Layout = {
  width: number;
  height: number;
  source: Box;
  sourceRoute: Point[];
  routes: Record<string, Point[]>;
  box: (state: State) => Box;
  labels: (box: Box) => { name: Point; count: Point; sub: Point };
  outcome: (index: number) => Box;
  blockerClass: (index: number) => Box;
};
type BlockerKey = BlockerClass | "none";
type FlowNodeKey = State | "source";
type ModelRole = (typeof modelRoles)[number];
type ReasoningEffort = (typeof reasoningEfforts)[number];
type UsageBucket = {
  usd: number;
  credits: number | null;
  input_tokens: number;
  output_tokens: number;
  models: string[];
  active_minutes: number;
};
type TaskUsage = {
  started_at: string;
  ended_at?: string | null;
  total?: UsageBucket | null;
  workers: Partial<Record<WorkerRole, UsageBucket | null>>;
};
type TaskBriefs = Partial<Record<WorkerRole | "task", string | null>>;
type AttentionItem = {
  id?: string;
  session: string;
  kind: string;
  at: string;
  text: string;
  options?: string[];
  task?: string | null;
  title?: string | null;
  role?: string | null;
  worker?: string | null;
  pane?: string | null;
};
type ProposalItem = {
  id: string;
  kind: string;
  title: string;
  at: string;
  evidence?: string | null;
  recommended?: string | null;
};
type StopItem = {
  stop_id: string;
  cause: string;
  class?: string | null;
  at: string;
  task?: string | null;
  role?: string | null;
  cause_task?: string | null;
  cause_state?: State | null;
  detail?: string | null;
};
type FactorySnapshot = Factory & {
  attention: AttentionItem[];
  proposals?: ProposalItem[];
  stops?: StopItem[];
  usage?: Record<string, TaskUsage | undefined>;
  briefs?: Record<string, TaskBriefs | undefined>;
};
type FactoryListItem = FactorySummary & { updated_at: string };
type FactoriesListing = {
  factories: FactoryListItem[];
  errors: Array<{ file: string; error: string }>;
};
type SettingsFormElement = HTMLFormElement & { dirty: () => boolean; focusActive: () => void };
type CreateFormElement = HTMLFormElement & { cleanup: () => void };
type GlyphKind = keyof typeof GLYPHS;

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const SVG = "http://www.w3.org/2000/svg";
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const sentence = (key: string) => key[0].toUpperCase() + key.slice(1).replaceAll("-", " ");
const outcomeTitles = Object.fromEntries(outcomes.map((outcome) => [outcome, sentence(outcome)])) as Record<Outcome, string>;
// "none" matches old blockers without a class.
const blockerKeys: readonly BlockerKey[] = [...blockerClasses, "none"];
const classTitles = {
  ...Object.fromEntries(blockerClasses.map((key) => [key, sentence(key)])),
  "ci-infra": "CI infra",
  none: "No class",
} as Record<BlockerKey, string>;
const sublists: Partial<Record<State, readonly string[]>> = { resolved: outcomes, blocked: blockerKeys };
const titles: Record<State, string> = {
  initial: "Initial",
  investigation: "Investigation",
  implementation: "Implementation",
  review: "Review",
  resolved: "Resolved",
  blocked: "Blocked",
};
// Routes are lists of points joined by straight segments, so every corner is square.
const pathOf = (points: Point[]) => `M${points.map(([x, y]) => `${x},${y}`).join(" L")}`;
// Moves out of each box, as the page draws them: the table plus Initial to Review (only with a PR),
// and the "Find work" box, which feeds Initial.
const flowMoves: Record<FlowNodeKey, readonly State[]> = { ...transitions, source: ["initial"], initial: [...transitions.initial, "review"] };
// The states with a line to Blocked, in column order.
const blockedFrom: readonly State[] = ["initial", "investigation", "implementation", "review"];

// The horizontal chart has five columns of boxes. It is drawn at its natural size when the page has room. In less
// room the gaps shrink first and then the boxes, so the text keeps its size. Below the compact size the page scales it.
const NATURAL = { node: 160, gap: 80 };
const COMPACT = { node: 128, gap: 32 };
const chartWidth = ({ node, gap }: { node: number; gap: number }) => 40 + 5 * node + 4 * gap;
function horizontalLayout(width: number): Layout {
  const fit = Math.min(Math.max(width, chartWidth(COMPACT)), chartWidth(NATURAL));
  const gap = Math.max(COMPACT.gap, Math.floor((fit - chartWidth({ node: NATURAL.node, gap: 0 })) / 4));
  const node = Math.min(NATURAL.node, Math.floor((fit - chartWidth({ node: 0, gap })) / 5));
  const H = 110;
  const column: Record<State, number> = { initial: 0, investigation: 1, implementation: 2, review: 3, resolved: 4, blocked: 2 };
  const box = (state: State): Box => ({ x: 20 + column[state] * (node + gap), y: state === "blocked" ? 430 : 210, w: node, h: H });
  const centreX = (state: State) => box(state).x + node / 2;
  const source: Box = { x: 20, y: 20, w: node, h: H };
  const rowTop = box("initial").y;
  const row = rowTop + H / 2;
  const bottom = rowTop + H;
  const across = (from: State, to: State): Point[] => [[box(from).x + node, row], [box(to).x, row]];
  // Each state with a direct move to Resolved gets its own line over the top. Lines nest: the one that
  // starts farthest left takes the highest lane and lands farthest right, so they never cross.
  const overTheTop = (startX: number, lane: number, endX: number): Point[] => [
    [startX, rowTop], [startX, rowTop - lane], [endX, rowTop - lane], [endX, rowTop],
  ];
  const resolvedX = centreX("resolved");
  const routes: Record<string, Point[]> = {
    "initial>investigation": across("initial", "investigation"),
    "initial>review": [
      [box("initial").x + node - 30, rowTop], [box("initial").x + node - 30, rowTop - 60],
      [centreX("review"), rowTop - 60], [centreX("review"), rowTop],
    ],
    "investigation>implementation": across("investigation", "implementation"),
    "implementation>review": across("implementation", "review"),
    "review>resolved": across("review", "resolved"),
    "initial>resolved": overTheTop(box("initial").x + node - 50, 70, resolvedX + 20),
    "investigation>resolved": overTheTop(centreX("investigation"), 40, resolvedX),
    "implementation>resolved": overTheTop(centreX("implementation"), 20, resolvedX - 20),
  };
  // One line joins each state to Blocked. Slots on Blocked are 20 apart in the same order as
  // the states, and the farther a state is from Blocked, the lower its bus, so no line crosses another.
  const blockedLanes: Record<string, { bus?: number; slot: number }> = {
    initial: { bus: bottom + 70, slot: -40 },
    investigation: { bus: bottom + 40, slot: -20 },
    implementation: { slot: 0 },
    review: { bus: bottom + 40, slot: 20 },
  };
  for (const state of blockedFrom) {
    const { bus, slot } = blockedLanes[state];
    const x = centreX(state);
    const top = box("blocked").y;
    routes[`${state}>blocked`] = bus === undefined
      ? [[x, bottom], [x, top]]
      : [[x, bottom], [x, bus], [centreX("blocked") + slot, bus], [centreX("blocked") + slot, top]];
  }
  return {
    width: chartWidth({ node, gap }),
    height: 720,
    source,
    sourceRoute: [[centreX("initial"), source.y + H], [centreX("initial"), rowTop]],
    routes,
    box,
    labels: ({ x, y, w }) => ({ name: [x + w / 2, y + 28], count: [x + w / 2, y + 76], sub: [x + w / 2, y + 98] }),
    outcome: (index) => ({ x: box("resolved").x, y: bottom + index * 28, w: node, h: 28 }),
    blockerClass: (index) => ({ x: box("blocked").x, y: box("blocked").y + H + index * 28, w: node, h: 28 }),
  };
}

// Phones: the states stack in flow order, full width, at scale 1 so the text keeps its real size. The edge
// set matches the horizontal chart. Neighbours join with short connectors. The skips go down the sides: the
// lines to Resolved and from Initial to Review on the right, the lines to Blocked on the left. Lanes nest, so a
// line crosses another only where Initial to Review lands on Review.
function verticalLayout(width: number): Layout {
  const GUTTER = 36, LANE = 7, H = 64, GAP = 28, ROW = 32, TOP = 4;
  const w = width - 2 * GUTTER;
  const stack: FlowNodeKey[] = ["source", ...states.filter((state) => state !== "blocked")];
  const boxes = Object.fromEntries(stack.map((key, index) => [key, { x: GUTTER, y: TOP + index * (H + GAP), w, h: H }])) as Record<FlowNodeKey, Box>;
  boxes.blocked = { x: GUTTER, y: boxes.resolved.y + H + outcomes.length * ROW + GAP, w, h: H };
  const right = GUTTER + w;
  const join = (from: FlowNodeKey, to: FlowNodeKey): Point[] => [[GUTTER + w / 2, boxes[from].y + H], [GUTTER + w / 2, boxes[to].y]];
  const detour = (edgeX: number, laneX: number, from: FlowNodeKey, fromDy: number, to: FlowNodeKey, toDy: number): Point[] => [
    [edgeX, boxes[from].y + fromDy], [laneX, boxes[from].y + fromDy], [laneX, boxes[to].y + toDy], [edgeX, boxes[to].y + toDy],
  ];
  const east = (lane: number) => right + LANE * lane;
  const routes: Record<string, Point[]> = {
    "initial>investigation": join("initial", "investigation"),
    "investigation>implementation": join("investigation", "implementation"),
    "implementation>review": join("implementation", "review"),
    "review>resolved": join("review", "resolved"),
    "initial>review": detour(right, east(3), "initial", 30, "review", 34),
    "initial>resolved": detour(right, east(4), "initial", 16, "resolved", 44),
    "investigation>resolved": detour(right, east(2), "investigation", 34, "resolved", 30),
    "implementation>resolved": detour(right, east(1), "implementation", 34, "resolved", 16),
  };
  // The upper the state, the farther left its lane and the lower it lands on Blocked, so these lines never cross.
  blockedFrom.forEach((state, index) => {
    routes[`${state}>blocked`] = detour(GUTTER, 5 + LANE * index, state, H / 2, "blocked", 14 + 12 * (blockedFrom.length - 1 - index));
  });
  return {
    width,
    height: boxes.blocked.y + H + blockerKeys.length * ROW + TOP,
    source: boxes.source,
    sourceRoute: join("source", "initial"),
    routes,
    box: (state) => boxes[state],
    labels: ({ x, y, w: boxWidth }) => ({ name: [x + 16, y + 26], count: [x + boxWidth - 16, y + 46], sub: [x + 16, y + 46] }),
    outcome: (index) => ({ x: GUTTER, y: boxes.resolved.y + H + index * ROW, w, h: ROW }),
    blockerClass: (index) => ({ x: GUTTER, y: boxes.blocked.y + H + index * ROW, w, h: ROW }),
  };
}

const phone = matchMedia("(max-width: 700px)");
const flowWrap = document.getElementById("flow-wrap")!;
// Phones get the vertical chart at the screen width. Other screens get the horizontal chart fitted to its space.
const flowLayout = (width = Math.round(flowWrap.clientWidth), vertical = phone.matches) =>
  ({ vertical, layout: vertical ? verticalLayout(width) : horizontalLayout(width) });
let flowBuiltFor = "";

let selection = new URLSearchParams(location.search).get("file") ?? "";
let snapshot: FactorySnapshot | null = null;
let lastSource: string | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;
let pendingRefresh = false;
let listedChoices = "";
let sidebar: string[] = [];
let listed: FactoryListItem[] = [];
const seen: Record<string, string> = {};
let mutation = 0;

const flow = document.getElementById("flow") as unknown as SVGSVGElement;
const panel = document.getElementById("detail")!;
const moveDialog = document.getElementById("move-dialog") as HTMLDialogElement;
const settingsDialog = document.getElementById("settings-dialog") as HTMLDialogElement;
const createDialog = document.getElementById("create-dialog") as HTMLDialogElement;
const resultDialog = document.getElementById("result-dialog") as HTMLDialogElement;
const paletteDialog = document.getElementById("palette-dialog") as HTMLDialogElement;
const shortcutsDialog = document.getElementById("shortcuts-dialog") as HTMLDialogElement;
const modalDialogs = [moveDialog, settingsDialog, createDialog, resultDialog, shortcutsDialog];
const anyDialogOpen = () => paletteDialog.open || modalDialogs.some((dialog) => dialog.open);
const projectToggle = document.getElementById("project-toggle") as HTMLButtonElement;
const projectMenu = document.getElementById("project-menu")!;
function setProjectMenu(open: boolean) {
  projectMenu.hidden = !open;
  projectToggle.setAttribute("aria-expanded", String(open));
}
// Shortens each project name to the width its row gives it; the full name stays in `data-full`.
const measuring = document.createElement("canvas").getContext("2d");
function fitNames() {
  if (!measuring) return;
  for (const name of document.querySelectorAll<HTMLElement>(".factory-item .name[data-full]")) {
    const { width } = name.getBoundingClientRect();
    if (!width) continue;
    measuring.font = getComputedStyle(name).font;
    const text = fitProjectLabel(name.dataset.full ?? "", width, (value) => measuring.measureText(value).width);
    if (name.textContent !== text) name.textContent = text;
  }
}
function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  value?: string | number | null,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (value != null) node.textContent = String(value);
  if (className) node.className = className;
  return node;
}

// Backticked text wins; otherwise a UUID, a block:/window:/pane: ID, a hex SHA with a digit and a letter, a path or a file name.
const CODE = /`([^`\n]+)`|\b(?:(?:block|window|session|pane):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:block|window|pane):[\w-]+|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b|(?<![\w/.:~<-])(?:~|\.{1,2})?(?:\/[\w@.+-]*[\w@+-])+\/?|\b[\w.-]+\.(?:mjs|cjs|js|json|jsonl|md|html|yml|yaml|sh)\b/g;

// A GitHub URL, `owner/repo#N`, `#N`, or a GHSA advisory ID; plain `#N` and hashes need a GitHub `owner/repo` project.
const REFS = /https:\/\/github\.com\/[^\s<>()`]*[^\s<>()`.,;:!?'"]|(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)\b|(?<![\w#&])#(\d+)\b|(?<![\w-])GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}(?![\w-])/gi;
const SHA = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/;

function githubLink(label: string, href: string) {
  const node = link(label, href);
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  node.addEventListener("click", (event) => event.stopPropagation());
  return node;
}

const projectRepo = () => (snapshot && /^[\w.-]+\/[\w.-]+$/.test(snapshot.project) ? snapshot.project : null);
const projectRepoURL = () => {
  const repo = projectRepo();
  return repo ? `https://github.com/${repo}` : null;
};

function linkify(text: string): (string | HTMLAnchorElement)[] {
  const repo = projectRepo();
  const parts: (string | HTMLAnchorElement)[] = [];
  let last = 0;
  for (const match of text.matchAll(REFS)) {
    const target = match[1] ?? repo;
    const href = /^ghsa-/i.test(match[0]) ? advisoryURL(`https://github.com/advisories/${match[0]}`)
      : advisoryURL(match[0]) ?? (match[0].startsWith("https:") ? match[0] : target && `https://github.com/${target}/issues/${match[2] ?? match[3]}`);
    if (!href) continue;
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    parts.push(githubLink(match[0], href));
    last = index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function chip(text: string) {
  const node = element("code");
  const repo = SHA.test(text) ? projectRepo() : null;
  const linked = repo ? [githubLink(text, `https://github.com/${repo}/commit/${text}`)] : linkify(text);
  if (linked.length === 1 && typeof linked[0] !== "string") node.append(linked[0]);
  else node.textContent = text;
  return node;
}

function codeParts(text: string): (string | HTMLElement)[] {
  const value = String(text);
  const parts: (string | HTMLElement)[] = [];
  let last = 0;
  for (const match of value.matchAll(CODE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(...linkify(value.slice(last, index)));
    parts.push(chip(match[1] ?? match[0]));
    last = index + match[0].length;
  }
  if (last < value.length) parts.push(...linkify(value.slice(last)));
  return parts;
}

function rich<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className?: string): HTMLElementTagNameMap[K] {
  const node = element(tag, null, className);
  node.append(...codeParts(text));
  return node;
}

function link(label: string, href: string) {
  const node = element("a", label);
  node.href = href;
  return node;
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number> = {},
  text?: string | null,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  if (text != null) node.textContent = text;
  return node;
}

const isState = (value: string): value is State => (states as readonly string[]).includes(value);
const isOutcome = (value: string): value is Outcome => (outcomes as readonly string[]).includes(value);
const isBlockerKey = (value: string): value is BlockerKey => (blockerKeys as readonly string[]).includes(value);

function openState(): State | null {
  const [state, sub] = location.hash.slice(1).split("/");
  if (!isState(state)) return null;
  if (sub && !sublists[state]?.includes(sub)) return null;
  return state;
}

function openOutcome(): Outcome | null {
  const outcome = location.hash.split("/")[1] ?? "";
  return openState() === "resolved" && isOutcome(outcome) ? outcome : null;
}

function openClass(): BlockerKey | null {
  const key = location.hash.split("/")[1] ?? "";
  return openState() === "blocked" && isBlockerKey(key) ? key : null;
}

function setHash(hash: string) {
  history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
  draw();
}

function choose(state: State | null, sub: string | null = null) {
  const same = openState() === state && (openOutcome() ?? openClass()) === sub;
  setHash(!state || same ? "" : `#${state}${sub ? `/${sub}` : ""}`);
}

const producersOpen = () => location.hash === "#producers";
const attentionOpen = () => location.hash === "#attention";
const isFinder = (rule: Rule) => rule.kind !== "improve";
const chooseProducers = () => setHash(producersOpen() ? "" : "#producers");
const chooseAttention = () => setHash(attentionOpen() ? "" : "#attention");
const stopsOpen = () => location.hash === "#stops";
const chooseStops = () => setHash(stopsOpen() ? "" : "#stops");
// A stop is open while it has no cause task, or its cause task is not resolved.
const openStops = () => (snapshot?.stops ?? []).filter((stop) => stop.cause_state !== "resolved");

function activateOnKey(node: Element, action: () => void) {
  node.addEventListener("click", action);
  node.addEventListener("keydown", (event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === "Enter" || keyEvent.key === " ") {
      keyEvent.preventDefault();
      action();
    }
  });
}

const flowKey = ({ vertical, layout }: ReturnType<typeof flowLayout>) => `${vertical} ${layout.width} ${layout.height}`;

function buildFlow(chart = flowLayout()) {
  const { vertical, layout } = chart;
  flowBuiltFor = flowKey(chart);
  flow.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
  // The chart never grows past its natural size.
  flow.style.maxWidth = `${layout.width}px`;
  flow.classList.toggle("vertical", vertical);
  const edges = svg("g", { id: "edges" });
  const ports = svg("g", { id: "ports" });
  const edge = (key: string, route: Point[]) => {
    const node = svg("path", { d: pathOf(route), class: "edge link" });
    node.dataset.edge = key;
    edges.append(node);
    for (const point of [route[0], route.at(-1)]) {
      if (!point) continue;
      const [x, y] = point;
      const port = svg("circle", { cx: x, cy: y, r: 3, class: "port link" });
      port.dataset.edge = key;
      ports.append(port);
    }
  };
  for (const [key, route] of Object.entries(layout.routes)) edge(key, route);
  edge("source>initial", layout.sourceRoute);
  const nodes = svg("g", { id: "nodes" });
  const nodeParts = (box: Box, title: string) => {
    const { name, count, sub } = layout.labels(box);
    return [
      svg("rect", { class: "box", x: box.x, y: box.y, width: box.w, height: box.h }),
      svg("rect", { class: "bar", x: box.x, y: box.y, width: box.w, height: 4 }),
      svg("text", { class: "name", x: name[0], y: name[1] }, title),
      svg("text", { class: "count", x: count[0], y: count[1] }, "0"),
      svg("text", { class: "sub", x: sub[0], y: sub[1] }, ""),
    ];
  };
  const source = svg("g", {
    class: "node source", tabindex: 0, role: "button", style: "--c: var(--accent)",
  });
  source.dataset.source = "producers";
  source.append(...nodeParts(layout.source, "Find work"));
  activateOnKey(source, chooseProducers);
  lightOnHover(source, "source");
  nodes.append(source);
  for (const state of states) {
    const group = svg("g", {
      class: "node", tabindex: 0, role: "button", style: `--c: var(--${state})`,
    });
    group.dataset.state = state;
    group.append(...nodeParts(layout.box(state), titles[state]));
    activateOnKey(group, () => choose(state));
    lightOnHover(group, state);
    nodes.append(group);
  }

  const resolutions = svg("g", { role: "group", "aria-label": "Resolved tasks by outcome" });
  outcomes.forEach((outcome, index) => {
    const { x, y, w, h } = layout.outcome(index);
    const group = svg("g", { class: "outcome", tabindex: 0, role: "button" });
    group.dataset.outcome = outcome;
    group.append(
      svg("rect", { x, y, width: w, height: h }),
      svg("text", { x: x + 12, y: y + h / 2 + 5 }, outcomeTitles[outcome]),
      svg("text", { class: "outcome-count", x: x + w - 12, y: y + h / 2 + 5 }, "0"),
    );
    activateOnKey(group, () => choose("resolved", outcome));
    resolutions.append(group);
  });

  const blockers = svg("g", { role: "group", "aria-label": "Blocked tasks by class" });
  blockerKeys.forEach((key, index) => {
    const { x, y, w, h } = layout.blockerClass(index);
    const group = svg("g", { class: "class-row", tabindex: 0, role: "button" });
    group.dataset.class = key;
    group.append(
      svg("rect", { x, y, width: w, height: h }),
      svg("text", { x: x + 12, y: y + h / 2 + 5 }, classTitles[key]),
      svg("text", { class: "outcome-count", x: x + w - 12, y: y + h / 2 + 5 }, "0"),
    );
    activateOnKey(group, () => choose("blocked", key));
    blockers.append(group);
  });

  flow.replaceChildren(edges, nodes, ports, resolutions, blockers);
}

function relayoutFlow() {
  const chart = flowLayout();
  if (flowKey(chart) === flowBuiltFor) return;
  // The rebuild replaces every node. The focus moves to the node in the same place.
  const focused = [...flow.querySelectorAll<SVGElement>("[tabindex]")].indexOf(document.activeElement as SVGElement);
  buildFlow(chart);
  draw();
  if (focused >= 0) flow.querySelectorAll<SVGElement>("[tabindex]")[focused].focus({ preventScroll: true });
}

// Lights the moves out of a state, and the states they reach, while it has the pointer or focus.
// A line drawn between two states also serves the move back when the table allows it.
function lightOnHover(node: Element, state: FlowNodeKey) {
  const moves: readonly string[] = flowMoves[state] ?? [];
  const light = (on: boolean) => {
    for (const link of flow.querySelectorAll<SVGElement>(".link")) {
      const [from, to] = (link.dataset.edge ?? "").split(">");
      const taken = (from === state && moves.includes(to)) || (to === state && moves.includes(from));
      link.classList.toggle("lit", on && taken);
    }
    for (const target of flow.querySelectorAll<SVGElement>(".node")) {
      target.classList.toggle("reach", on && moves.includes(target.dataset.state ?? ""));
    }
  };
  node.addEventListener("mouseenter", () => light(true));
  node.addEventListener("mouseleave", () => light(false));
  node.addEventListener("focus", () => light(true));
  node.addEventListener("blur", () => light(false));
}

function nodeOf(state: State) {
  return flow.querySelector<SVGGElement>(`.node[data-state="${state}"]`)!;
}

function draw() {
  if (!snapshot) return;
  const tasks = snapshot.tasks;
  const chosen = openState();
  const counts = countByState(tasks);
  const idleLabels: Partial<Record<State, string>> = { initial: "queued", blocked: "needs a decision", resolved: "done" };
  for (const state of states) {
    const group = nodeOf(state);
    group.querySelector(".count")!.textContent = String(counts[state]);
    group.classList.toggle("selected", chosen === state);
    const stateTasks = tasks.filter((task) => task.state === state);
    const running = stateTasks.reduce((sum, task) => sum + Object.values(task.workers)
      .filter((worker) => worker?.status === "running").length, 0);
    const live = state === "blocked" ? stateTasks.length > 0 : running > 0;
    group.classList.toggle("active", live);
    const idle = idleLabels[state] ?? "waiting";
    group.querySelector(".sub")!.textContent = stateTasks.length ? idle : "";
    group.setAttribute("aria-label",
      `${titles[state]}: ${stateTasks.length} ${stateTasks.length === 1 ? "task" : "tasks"}`);
  }
  for (const group of flow.querySelectorAll<SVGGElement>(".outcome")) {
    const outcome = group.dataset.outcome as Outcome;
    const count = tasks.filter((task) => task.resolution?.outcome === outcome).length;
    const selected = openOutcome() === outcome;
    group.querySelector(".outcome-count")!.textContent = String(count);
    group.classList.toggle("selected", selected);
    group.setAttribute("aria-pressed", String(selected));
    group.setAttribute("aria-label",
      `Resolved: ${outcomeTitles[outcome]}, ${count} ${count === 1 ? "task" : "tasks"}`);
  }
  for (const group of flow.querySelectorAll<SVGGElement>(".class-row")) {
    const key = group.dataset.class as BlockerKey;
    const count = tasks.filter((task) => task.state === "blocked" && (task.blocker?.class ?? "none") === key).length;
    const selected = openClass() === key;
    group.querySelector(".outcome-count")!.textContent = String(count);
    group.classList.toggle("selected", selected);
    group.setAttribute("aria-pressed", String(selected));
    group.setAttribute("aria-label",
      `Blocked: ${classTitles[key]}, ${count} ${count === 1 ? "task" : "tasks"}`);
  }
  const enabled = snapshot.rules.filter((rule) => rule.enabled && isFinder(rule));
  drawSource(enabled);
  drawAttention();
  drawStops();
  drawGithub();
  renderDetail(chosen);
}

function drawGithub() {
  const url = projectRepoURL();
  const link = document.getElementById("open-github") as HTMLAnchorElement;
  link.hidden = !url;
  if (url) link.href = url;
  else link.removeAttribute("href");
}

function openGithub() {
  const url = projectRepoURL();
  if (url) window.open(url, "_blank", "noopener,noreferrer");
}

// The header badge and the page title count the items that wait for the user.
function drawAttention() {
  const count = (snapshot?.attention.length ?? 0) + (snapshot?.proposals?.length ?? 0);
  const badge = document.getElementById("attention-badge")!;
  badge.hidden = count === 0;
  badge.setAttribute("aria-pressed", String(attentionOpen()));
  const label = `${count} ${count === 1 ? "item waits" : "items wait"} for you`;
  badge.setAttribute("aria-label", label);
  badge.title = label;
  document.getElementById("attention-count")!.textContent = String(count);
  document.title = `${count ? `(${count}) ` : ""}${snapshot ? `${snapshot.project} - ` : ""}Factory`;
}

// The header link counts the open stops.
function drawStops() {
  const count = openStops().length;
  const link = document.getElementById("stops-badge")!;
  link.hidden = count === 0;
  link.setAttribute("aria-pressed", String(stopsOpen()));
  const label = `${count} ${count === 1 ? "stop is" : "stops are"} open`;
  link.setAttribute("aria-label", label);
  link.title = label;
  document.getElementById("stops-count")!.textContent = String(count);
}

function drawSource(enabled: Rule[]) {
  const group = flow.querySelector(".source")!;
  const due = nextDue({ ...snapshot!, rules: snapshot!.rules.filter(isFinder) });
  group.classList.toggle("selected", producersOpen());
  group.querySelector(".count")!.textContent = String(enabled.length);
  group.querySelector(".sub")!.textContent = due === null ? "on request" : dueIn(due);
  group.setAttribute("aria-label", `Find work: ${enabled.length} enabled ${enabled.length === 1 ? "rule" : "rules"}`);
}

function age(time: string) {
  return span(Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 1000)));
}

function elapsedLabel(time: string, suffix = "") {
  const label = element("span", `${age(time)}${suffix}`, "elapsed-age");
  label.dataset.time = time;
  label.dataset.suffix = suffix;
  return label;
}

function refreshElapsedLabels(root: ParentNode) {
  for (const label of root.querySelectorAll<HTMLElement>(".elapsed-age")) {
    label.textContent = `${age(label.dataset.time ?? "")}${label.dataset.suffix ?? ""}`;
  }
}

function span(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

function dueIn(due: number) {
  return due <= Date.now() ? "due now" : `next run in ${span(Math.ceil((due - Date.now()) / 1000))}`;
}

// Octicons (16px): issue-opened and git-pull-request; a plain shield for advisories.
const GLYPHS = {
  issues: ["Issue", ["M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z", "M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"]],
  pull: ["Pull request", ["M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"]],
  advisories: ["Security advisory", ["M8 .5 14 2.7V7.5c0 3.3-2.3 5.7-6 7.5C4.3 13.2 2 10.8 2 7.5V2.7L8 .5Z"]],
} as const;

function glyph(kind: GlyphKind) {
  const [label, paths] = GLYPHS[kind];
  const node = svg("svg", { viewBox: "0 0 16 16", width: 14, height: 14, role: "img", "aria-label": label, title: label });
  node.append(...paths.map((d) => svg("path", { d })));
  return node;
}

function reference(href: string) {
  const url = new URL(advisoryURL(href) ?? githubURL(href));
  const parts = url.pathname.split("/");
  const node = link(parts.pop() ?? "", url.href);
  node.prepend(glyph(parts.pop() as GlyphKind));
  node.className = "ref";
  node.title = url.href;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  return node;
}

function highlightJSON(value: unknown) {
  return highlightText(JSON.stringify(value, null, 2));
}

// Colours JSON text token by token; every piece goes in with textContent, so the text is never markup.
function highlightText(source: string) {
  const pre = element("pre", null, "json");
  const token = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let last = 0;
  for (const match of source.matchAll(token)) {
    const [text, string, colon] = match;
    const index = match.index ?? 0;
    pre.append(source.slice(last, index));
    if (colon) pre.append(element("span", string, "json-key"), colon);
    else pre.append(element("span", text, string ? "json-string" : "json-literal"));
    last = index + text.length;
  }
  pre.append(source.slice(last));
  return pre;
}

function wireDismiss(node: HTMLDialogElement, closeButtonId: string, close: () => void) {
  document.getElementById(closeButtonId)!.addEventListener("click", close);
  node.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  let pressed = false;
  const outside = (event: MouseEvent) => {
    if (event.target !== node) return false;
    const box = node.getBoundingClientRect();
    return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
  };
  node.addEventListener("pointerdown", (event) => { pressed = outside(event); });
  node.addEventListener("click", (event) => {
    if (pressed && outside(event)) close();
    pressed = false;
  });
}

function closeMove() {
  const comment = moveDialog.querySelector("textarea")?.value;
  if (comment && !window.confirm("Do you want to discard your unsaved comment?")) return;
  moveDialog.close();
}

function openMove(task: Task) {
  const title = document.getElementById("move-title")!;
  title.replaceChildren(...codeParts(`${task.state === "blocked" ? "Unblock" : "Move"}: ${task.title}`));
  document.getElementById("move-body")!.replaceChildren(moveForm(task));
  moveDialog.showModal();
  moveDialog.querySelector("select")!.focus();
}

let resultLoad = 0;
let resultOpener: HTMLElement | null = null;

function closeResult() {
  resultLoad += 1;
  resultDialog.close();
  resultOpener?.focus();
  resultOpener = null;
}

const escapeHTML = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

// A brief is data: raw HTML and images show as text and a link, never as elements.
marked.use({ renderer: {
  html: ({ text }) => escapeHTML(text),
  image: ({ href, text }) => `<a href="${escapeHTML(href)}">${escapeHTML(text)}</a>`,
} });

// Links and the checkboxes of task lists survive; every other URL scheme and all active content do not.
const SANITIZE = { RETURN_DOM_FRAGMENT: true as const, ALLOWED_URI_REGEXP: /^https?:\/\//i, ADD_ATTR: ["align"] };
const NOT_LINKIFIED = new Set(["A", "CODE", "PRE"]);

function linkifyText(node: Node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 3) {
      const textNode = child as Text;
      const parts = linkify(textNode.data);
      if (parts.some((part) => typeof part !== "string")) textNode.replaceWith(...parts);
    } else if (!NOT_LINKIFIED.has((child as Element).tagName)) {
      linkifyText(child);
    }
  }
}

// GitHub-flavoured Markdown through marked, then DOMPurify; GitHub references become links.
function renderMarkdown(source: string) {
  const root = DOMPurify.sanitize(marked.parse(source, { async: false }), SANITIZE);
  linkifyText(root);
  for (const anchor of root.querySelectorAll("a")) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  }
  for (const box of root.querySelectorAll("input")) box.type = "checkbox"; // DOMPurify drops the type; the only inputs are task-list boxes
  for (const code of root.querySelectorAll("code")) {
    const language = /(?:^| )language-(\S+)/.exec(code.className)?.[1];
    if (language && code.parentNode && (code.parentNode as Element).tagName === "PRE") {
      (code.parentNode as HTMLElement).dataset.lang = language;
    }
  }
  return root;
}

// Shows one document in the popup: a file loaded through the artifact route (href), parsed as
// JSON (pretty-printed and highlighted) or, with markdown, rendered as Markdown; or a value the
// page already holds (data).
async function openResult({ title, href, data, markdown = false, trigger }: {
  title: string;
  name?: string;
  href?: string;
  data?: unknown;
  markdown?: boolean;
  trigger: HTMLElement | null;
}) {
  const load = ++resultLoad;
  resultOpener = trigger;
  const body = document.getElementById("result-body")!;
  const error = document.getElementById("result-error")!;
  document.getElementById("result-title")!.textContent = title;
  error.hidden = true;
  body.classList.toggle("markdown", markdown);
  body.replaceChildren(element("p", "Loading…", "muted"));
  resultDialog.showModal();
  resultDialog.focus();
  if (!href) {
    body.replaceChildren(highlightJSON(data));
    return;
  }
  let message: string | null = null;
  let text = "";
  let parsed: unknown;
  try {
    const response = await fetch(href);
    text = await response.text();
    if (!response.ok) {
      try { message = (JSON.parse(text) as { error?: string }).error ?? null; } catch {}
      message ??= `The server returned status ${response.status}.`;
    } else if (markdown) {
      parsed = text;
    } else {
      try { parsed = JSON.parse(text); } catch (cause) { message = `The file is not valid JSON: ${errorMessage(cause)}`; }
    }
  } catch (cause) {
    message = `The page cannot load the file: ${errorMessage(cause)}`;
  }
  if (load !== resultLoad) return;
  if (message) {
    error.textContent = message;
    error.hidden = false;
    body.replaceChildren(element("pre", text));
  } else {
    body.replaceChildren(markdown ? renderMarkdown(String(parsed)) : highlightJSON(parsed));
  }
}

function closeSettings() {
  const form = settingsDialog.querySelector<SettingsFormElement>("form");
  if (form?.dirty() && !window.confirm("Do you want to discard your unsaved settings?")) return;
  settingsDialog.close();
}

function openSettings() {
  const form = settingsForm();
  document.getElementById("settings-body")!.replaceChildren(form);
  settingsDialog.showModal();
  form.focusActive();
}

function closeCreate() {
  createDialog.querySelector<CreateFormElement>("form")?.cleanup?.();
  createDialog.close();
}

function openCreate() {
  const form = createForm();
  document.getElementById("create-body")!.replaceChildren(form);
  createDialog.showModal();
  form.querySelector("textarea")!.focus();
}

type PaletteActionConfig = {
  title?: string;
  note: string;
  keywords: string;
  available?: () => boolean;
  run?: () => void;
};
type KeybindItem = {
  id: string;
  label: string;
  keys: string[][];
  chord?: [string, string];
  key?: string;
  allowShift?: boolean;
  run?: (trigger?: Element | null) => void;
  palette?: PaletteActionConfig;
};
type KeybindGroup = { title: string; items: KeybindItem[] };
type PaletteAction = {
  id: string;
  title: string;
  shortcut: string;
  note: string;
  keywords: string;
  available?: () => boolean;
  run: () => void;
};
type PaletteEntry = { kind: "task"; task: Task } | { kind: "action"; action: PaletteAction };

const paletteInput = document.getElementById("palette-input") as HTMLInputElement;
const paletteList = document.getElementById("palette-list")!;
let paletteMatches: PaletteEntry[] = [];
let paletteActive = 0;
let paletteOpener: Element | null = null;
let shortcutsOpener: HTMLElement | null = null;

function closeShortcuts() {
  shortcutsDialog.close();
  shortcutsOpener?.focus?.();
  shortcutsOpener = null;
}

// Single source of truth for global keybinds, Cmd+K actions, and the `?` shortcuts popup.
const keybindGroups: KeybindGroup[] = [
  {
    title: "Global",
    items: [
      {
        id: "open-palette",
        label: "Open task",
        keys: [["Cmd+K"], ["Ctrl+K"], ["g", "o"]],
        chord: ["g", "o"],
        run: () => { if (snapshot) openPalette(); },
      },
      {
        id: "create-task",
        label: "Create task",
        keys: [["g", "a"]],
        chord: ["g", "a"],
        run: () => { if (snapshot) openCreate(); },
        palette: {
          title: "Create task",
          note: "Add a new task in the initial state",
          keywords: "create task new add ga",
        },
      },
      {
        id: "open-github",
        label: "Open GitHub repository",
        keys: [["g", "h"]],
        chord: ["g", "h"],
        run: () => openGithub(),
        palette: {
          title: "Open GitHub repository",
          note: "Open the project repository on GitHub",
          keywords: "github repo repository open gh",
          available: () => Boolean(projectRepoURL()),
        },
      },
      {
        id: "open-settings",
        label: "Settings",
        keys: [["g", "s"]],
        chord: ["g", "s"],
        run: () => { if (snapshot) openSettings(); },
        palette: {
          title: "Settings",
          note: "Edit worker limits, Lever ceilings, and models",
          keywords: "settings config limits lever models efforts budget gs",
        },
      },
      {
        id: "refresh",
        label: "Refresh",
        keys: [["r"]],
        key: "r",
        run: () => { void refreshNow(); },
      },
      {
        id: "select-factory",
        label: "Select factory",
        keys: [["1–9"]],
      },
      {
        id: "keyboard-shortcuts",
        label: "Show keyboard shortcuts",
        keys: [["?"]],
        key: "?",
        allowShift: true,
        run: (trigger) => openShortcuts(trigger),
        palette: {
          title: "Keyboard shortcuts",
          note: "Show all keyboard shortcuts",
          keywords: "keyboard shortcuts keybinds keys help ?",
          run: () => openShortcuts(paletteOpener),
        },
      },
      {
        id: "close-overlay",
        label: "Close dialog, menu, or panel",
        keys: [["Esc"]],
      },
    ],
  },
  {
    title: "Flow and task list",
    items: [
      ...([["implementation", "i"], ["review", "r"], ["resolved", "d"], ["blocked", "b"]] as const).map(([state, key]): KeybindItem => ({
        id: `open-${state}`,
        label: `Open or close ${titles[state]} tasks`,
        keys: [["g", key]],
        chord: ["g", key],
        run: () => { if (snapshot) choose(state); },
      })),
      {
        id: "task-step",
        label: "Focus next or previous task in the list",
        keys: [["j"], ["k"]],
      },
    ],
  },
  {
    title: "Dialogs and lists",
    items: [
      {
        id: "palette-move",
        label: "Move selection in task palette",
        keys: [["↑"], ["↓"]],
      },
      {
        id: "palette-pick",
        label: "Open selected task or action",
        keys: [["Enter"]],
      },
      {
        id: "form-submit",
        label: "Submit task or move form",
        keys: [["Cmd+Enter"], ["Ctrl+Enter"]],
      },
      {
        id: "settings-tabs",
        label: "Switch settings tabs",
        keys: [["←"], ["→"], ["Home"], ["End"]],
      },
      {
        id: "flow-activate",
        label: "Open focused flow state or filter",
        keys: [["Enter"], ["Space"]],
      },
    ],
  },
];

const allKeybinds = keybindGroups.flatMap((group) => group.items);
const chordKeybinds = new Map<string, KeybindItem>(allKeybinds.filter((item): item is KeybindItem & { chord: [string, string] } => Boolean(item.chord)).map((item) => [item.chord.join(" "), item]));
const chordPrefixes = new Set(allKeybinds.filter((item): item is KeybindItem & { chord: [string, string] } => Boolean(item.chord)).map((item) => item.chord[0]));
const singleKeybinds = new Map<string, KeybindItem>(allKeybinds.filter((item): item is KeybindItem & { key: string } => Boolean(item.key)).map((item) => [item.key, item]));
const paletteActions: PaletteAction[] = allKeybinds
  .filter((item): item is KeybindItem & { palette: PaletteActionConfig } => Boolean(item.palette))
  .map((item) => ({
    id: item.id,
    title: item.palette.title ?? item.label,
    shortcut: item.chord ? item.chord.join(" ") : item.key ?? "",
    note: item.palette.note,
    keywords: item.palette.keywords,
    available: item.palette.available,
    run: item.palette.run ?? (() => item.run?.()),
  }));

function renderShortcuts() {
  const body = document.getElementById("shortcuts-body")!;
  body.replaceChildren(...keybindGroups.map((group) => {
    const section = element("section", null, "shortcut-group");
    section.append(element("h3", group.title));
    const list = element("ul", null, "shortcut-list");
    for (const item of group.items) {
      const row = element("li", null, "shortcut-row");
      row.append(element("span", item.label, "shortcut-label"));
      const keys = element("span", null, "shortcut-keys");
      item.keys.forEach((combo, index) => {
        if (index > 0) keys.append(element("span", "or", "shortcut-sep"));
        const wrap = element("span", null, "shortcut-combo");
        for (const cap of combo) wrap.append(element("kbd", cap));
        keys.append(wrap);
      });
      row.append(keys);
      list.append(row);
    }
    section.append(list);
    return section;
  }));
}

function openShortcuts(trigger: Element | null = document.activeElement) {
  shortcutsOpener = trigger && "focus" in trigger && typeof (trigger as HTMLElement).focus === "function" ? (trigger as HTMLElement) : null;
  renderShortcuts();
  shortcutsDialog.showModal();
  shortcutsDialog.focus();
}

function matchPaletteActions(query: string) {
  const available = paletteActions.filter((action) => !action.available || action.available());
  const text = query.trim().toLowerCase();
  if (!text) return available;
  const terms = text.split(/\s+/);
  return available.filter((action) => terms.every((term) => action.keywords.includes(term)));
}

function setPaletteActive(index: number) {
  paletteActive = index;
  [...paletteList.children].forEach((option, position) => {
    option.setAttribute("aria-selected", String(position === index));
    if (position === index) option.scrollIntoView({ block: "nearest" });
  });
  paletteInput.setAttribute("aria-activedescendant", paletteMatches.length ? `palette-option-${index}` : "");
}

function paletteOption(entry: PaletteEntry, index: number) {
  const node = element("li", null, "option");
  node.id = `palette-option-${index}`;
  node.setAttribute("role", "option");
  if (entry.kind === "action") {
    node.dataset.action = entry.action.id;
    const heading = element("div", null, "option-title");
    heading.append(element("span", entry.action.title), element("kbd", entry.action.shortcut));
    const meta = element("p", entry.action.note, "option-meta muted");
    node.append(heading, meta);
    node.addEventListener("click", () => {
      paletteDialog.close();
      entry.action.run();
    });
    return node;
  }
  const task = entry.task;
  node.dataset.taskId = task.id;
  node.style.setProperty("--c", `var(--${task.state})`);
  const heading = element("div", null, "option-title");
  heading.append(element("span", task.title), element("span", task.state, "chip state"));
  const meta = element("p", null, "option-meta muted");
  meta.append(element("code", task.id));
  for (const href of [task.issue, task.pr]) {
    if (!href) continue;
    const parts = githubURL(href).pathname.split("/");
    const number = element("span", parts.pop(), "ref");
    number.prepend(glyph(parts.pop() as GlyphKind));
    meta.append(number);
  }
  node.append(heading, meta);
  node.addEventListener("click", () => openTask(task.id));
  return node;
}

function renderPalette() {
  const tasks = rankTasks(snapshot!.tasks, paletteInput.value);
  const actions = matchPaletteActions(paletteInput.value);
  paletteMatches = [
    ...tasks.map((task): PaletteEntry => ({ kind: "task", task })),
    ...actions.map((action): PaletteEntry => ({ kind: "action", action })),
  ];
  paletteList.replaceChildren(...paletteMatches.map(paletteOption));
  const parts = [];
  if (tasks.length || !actions.length) parts.push(`${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}`);
  if (actions.length) parts.push(`${actions.length} ${actions.length === 1 ? "action" : "actions"}`);
  document.getElementById("palette-status")!.textContent = parts.join(", ");
  setPaletteActive(0);
}

function openPalette() {
  paletteOpener = document.activeElement;
  paletteInput.value = "";
  renderPalette();
  paletteDialog.showModal();
  paletteInput.focus();
}

function openTask(id: string) {
  const task = snapshot?.tasks.find((item) => item.id === id);
  paletteDialog.close();
  if (!task) return;
  const sub = task.state === "resolved" ? task.resolution?.outcome ?? null
    : task.state === "blocked" ? (task.blocker?.class ?? "none") : null;
  const docked = openState() === task.state && (!(openOutcome() ?? openClass()) || (openOutcome() ?? openClass()) === sub);
  setHash(docked ? location.hash : `#${task.state}${task.state === "resolved" && sub ? `/${sub}` : ""}`);
  const row = [...document.getElementById("task-list")!.children]
    .find((item): item is HTMLElement => (item as HTMLElement).dataset.taskId === id);
  if (!row) return;
  row.setAttribute("tabindex", "-1");
  row.classList.add("task-flash");
  row.addEventListener("blur", () => row.classList.remove("task-flash"), { once: true });
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
}

function onPaletteKey(event: KeyboardEvent) {
  const last = paletteMatches.length - 1;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (last < 0) return;
    const step = event.key === "ArrowDown" ? 1 : -1;
    setPaletteActive((paletteActive + step + last + 1) % (last + 1));
  } else if (event.key === "Enter" && last >= 0) {
    event.preventDefault();
    const picked = paletteMatches[paletteActive];
    if (picked.kind === "action") {
      paletteDialog.close();
      picked.action.run();
    } else {
      openTask(picked.task.id);
    }
  }
}

// Fall back to the physical key only when `key` is not a Latin letter (for example "Dead"),
// so Dvorak and other Latin layouts keep their own Cmd+letter shortcuts.
function isKKey(event: KeyboardEvent) {
  const key = String(event.key ?? "");
  return key.toLowerCase() === "k" || (event.code === "KeyK" && !/^[a-z]$/i.test(key));
}

let chordKey = "";
let chordTimer: ReturnType<typeof setTimeout> | undefined;
function clearChord() {
  chordKey = "";
  clearTimeout(chordTimer);
  chordTimer = undefined;
}

// Moves the focus to the next or previous live row of an open task list and scrolls to it. The ends clamp.
function stepTask(step: number) {
  if (panel.hidden || document.getElementById("task-view")!.hidden) return false;
  const rows = [...document.getElementById("task-list")!.children].filter((row): row is HTMLElement => !(row as HTMLElement).inert);
  if (!rows.length) return false;
  const current = rows.findIndex((row) => row.contains(document.activeElement));
  const row = rows[current < 0 ? 0 : Math.min(Math.max(current + step, 0), rows.length - 1)];
  row.setAttribute("tabindex", "-1");
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  return true;
}

function onGlobalKey(event: KeyboardEvent) {
  if (event.key === "Escape" && !projectMenu.hidden) {
    clearChord();
    event.preventDefault();
    setProjectMenu(false);
    projectToggle.focus();
    return;
  }
  const popupOpen = modalDialogs.some((dialog) => dialog.open);
  if ((event.metaKey || event.ctrlKey) && isKKey(event)) {
    clearChord();
    if (event.repeat) {
      event.preventDefault();
    } else if (paletteDialog.open) {
      event.preventDefault();
      paletteDialog.close();
    } else if (snapshot && !popupOpen) {
      event.preventDefault();
      openPalette();
    }
    return;
  }
  const noAccel = !(event.metaKey || event.ctrlKey || event.altKey);
  if (shortcutsDialog.open && !event.repeat && noAccel && event.key === "?") {
    clearChord();
    event.preventDefault();
    closeShortcuts();
    return;
  }
  if (popupOpen || paletteDialog.open) {
    clearChord();
    return;
  }
  if (event.key === "Escape" && !panel.hidden) {
    clearChord();
    closeChoice();
  }
  const target = event.target as { closest?: (selector: string) => Element | null } | null;
  if (event.defaultPrevented || event.repeat || target?.closest?.("input, textarea, select, [contenteditable]")) {
    clearChord();
    return;
  }
  const plain = noAccel && !event.shiftKey;
  if (chordKey) {
    const prefix = chordKey;
    clearChord();
    const match = plain && chordKeybinds.get(`${prefix} ${event.key}`);
    if (match) {
      event.preventDefault();
      match.run?.();
      return;
    }
  }
  if (plain && chordPrefixes.has(event.key)) {
    chordKey = event.key;
    chordTimer = setTimeout(clearChord, 1000);
    return;
  }
  if (plain && (event.key === "j" || event.key === "k") && stepTask(event.key === "j" ? 1 : -1)) {
    event.preventDefault();
    return;
  }
  const index = digitIndex(event, sidebar.length);
  if (index >= 0) {
    event.preventDefault();
    select(sidebar[index]);
    return;
  }
  const single = singleKeybinds.get(event.key);
  if (single && noAccel && (single.allowShift || !event.shiftKey)) {
    event.preventDefault();
    single.run?.();
  }
}

// One section per stored object. Each field is saved only when its value changed.
// The text of each level follows docs/autonomy.md and docs/spend.md of Lever.
type SettingTabId = (typeof settingTabs)[number]["id"];
type SettingSection = "budget" | "limits" | "lever" | "models" | "efforts";
type SettingField = {
  tab: SettingTabId;
  section: SettingSection;
  key?: string;
  role?: ModelRole;
  label: string;
  blank?: string;
  min?: number;
  max?: number;
  choices?: readonly string[];
  levels?: Record<string, readonly [string, string]>;
  none?: string;
  empty?: string;
  text?: boolean;
};
type SeenSettings = {
  budget: number | null;
  limits: Record<string, number | null>;
  lever: Record<string, LeverSpend | LeverAutonomyCap | null>;
  models: Record<string, string | null>;
  efforts: Record<string, ReasoningEffort | null>;
};

const autonomyLevels: Record<LeverAutonomyCap, readonly [string, string]> = {
  L0: ["Propose", "Agents write comments, issues and reports. They do not push."],
  L1: ["Draft", "Agents push branches and open draft PRs."],
  L2: ["Ready, human lands", "Agents mark PRs ready, fix CI and answer review threads. A person merges."],
  L3: ["Merge on grant", "Agents merge only the PRs that a recorded grant covers."],
  L4: ["Self-merge behind gates", "Agents merge or enqueue a PR when all checks and rules pass."],
  L5: ["Land, release, observe", "Agents also release and watch the health signals. They roll back on a failure."],
};
const spendTiers: Record<LeverSpend, readonly [string, string]> = {
  standard: ["Standard", "Standard models. Review only on request."],
  high: ["High", "A premium model only for judgment. One reviewer for each PR."],
  max: ["Max", "Premium models by default. A review panel for risky diffs."],
};
const roleNames: Record<ModelRole, string> = {
  investigation: "Investigation", implementation: "Implementation", review: "Review", backlog: "Backlog", improve: "Improve",
};
const modelSuggestions = ["claude-sonnet-5.5", "claude-opus-5.5", "claude-haiku-5.5", "gpt-6.2-sol", "gemini-4-neon"];
const settingTabs = [
  { id: "workers", label: "Workers",
    note: "The factory reads these values at its next check. The factory does not start a worker above a limit. A lower limit does not stop a running worker." },
  { id: "lever", label: "Lever",
    note: "These values are limits only. They can lower the level that Lever selects. They cannot raise it. They give no permission." },
  { id: "models", label: "Models",
    note: "Set a model (--model) and reasoning effort (--reasoning-effort) for each worker role. Leave a field empty to use your default. A new value applies to the next launch only." },
] as const;
let settingsTab: SettingTabId = settingTabs[0].id;
const settingFields: SettingField[] = [
  { tab: "workers", section: "budget", label: "Maximum workers that run at the same time", blank: "No limit", min: 1, max: maxParallelWorkers },
  { tab: "workers", section: "limits", key: "investigation", label: "Investigation workers", min: 1, max: maxRoleLimit },
  { tab: "workers", section: "limits", key: "implementation", label: "Implementation workers", min: 1, max: maxRoleLimit },
  { tab: "lever", section: "lever", key: "spend", label: "Spend limit", choices: leverSpends, levels: spendTiers,
    none: "No limit. Lever selects the tier." },
  { tab: "lever", section: "lever", key: "autonomy_cap", label: "Autonomy limit", choices: leverAutonomyCaps, levels: autonomyLevels,
    none: "No limit. Lever selects the level." },
  ...modelRoles.map((role): SettingField => ({
    tab: "models", role, section: "models", key: role, label: `${roleNames[role]} model`, text: true,
  })),
  ...modelRoles.map((role): SettingField => ({
    tab: "models", role, section: "efforts", key: role, label: `${roleNames[role]} reasoning effort`,
    choices: reasoningEfforts, empty: "Default effort",
  })),
];

function seenSettings(data: Factory): SeenSettings {
  const perRole = <T,>(values: Partial<Record<ModelRole, T>> | undefined) =>
    Object.fromEntries(modelRoles.map((role) => [role, values?.[role] ?? null])) as Record<string, T | null>;
  return {
    budget: data.budget?.max_parallel_workers ?? null,
    limits: { investigation: data.limits.investigation ?? null, implementation: data.limits.implementation ?? null },
    lever: { spend: data.lever?.spend ?? null, autonomy_cap: data.lever?.autonomy_cap ?? null },
    models: perRole(data.models),
    efforts: perRole(data.efforts),
  };
}

const settingValue = (seen: SeenSettings, field: SettingField): string | number | null => {
  if (field.section === "budget") return seen.budget;
  return field.key ? seen[field.section][field.key] ?? null : null;
};

const levelHint = (field: SettingField, value: string) =>
  (value && field.levels?.[value] ? `${value}: ${field.levels[value][1]}` : field.none ?? "");

function taskLeverLevel(task: Task): LeverAutonomyCap | null {
  const lever = task.details?.lever;
  if (!lever || typeof lever !== "object") return null;
  const level = (lever as { effective_level?: unknown }).effective_level;
  return typeof level === "string" && (leverAutonomyCaps as readonly string[]).includes(level)
    ? (level as LeverAutonomyCap)
    : null;
}

function leverNow(data: Factory) {
  const recorded = data.tasks.filter((task) => taskLeverLevel(task) !== null)
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
  if (!recorded) return "No task has an autonomy level yet.";
  const level = taskLeverLevel(recorded)!;
  const cap = data.lever?.autonomy_cap;
  const text = `Latest recorded autonomy level: ${level} (${recorded.id}). You cannot change it here.`;
  return cap && leverAutonomyCaps.indexOf(level) > leverAutonomyCaps.indexOf(cap)
    ? `${text} It is above the limit ${cap}. A limit does not change a recorded level. The factory applies the limit when it resolves the next dispatch.`
    : text;
}

function settingsForm(): SettingsFormElement {
  const file = selection;
  let expected = seenSettings(snapshot!);
  const form = element("form", null, "settings-form move-form") as SettingsFormElement;
  form.noValidate = true;
  const tablist = element("div", null, "settings-tabs");
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "Settings");
  const tabButtons = new Map<SettingTabId, HTMLButtonElement>();
  const panels = new Map<SettingTabId, HTMLDivElement>();
  const selectTab = (id: SettingTabId, { focus = false } = {}) => {
    settingsTab = panels.has(id) ? id : settingTabs[0].id;
    for (const tab of settingTabs) {
      const active = tab.id === settingsTab;
      const button = tabButtons.get(tab.id)!;
      button.setAttribute("aria-selected", String(active));
      button.setAttribute("tabindex", active ? "0" : "-1");
      panels.get(tab.id)!.hidden = !active;
      if (active && focus) button.focus();
    }
  };
  for (const [index, tab] of settingTabs.entries()) {
    const button = element("button", tab.label, "settings-tab");
    button.type = "button";
    button.id = `settings-tab-${tab.id}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", `settings-panel-${tab.id}`);
    button.addEventListener("click", () => selectTab(tab.id));
    button.addEventListener("keydown", (event) => {
      const next = ({
        ArrowRight: (index + 1) % settingTabs.length,
        ArrowLeft: (index - 1 + settingTabs.length) % settingTabs.length,
        Home: 0,
        End: settingTabs.length - 1,
      } as Record<string, number>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      selectTab(settingTabs[next].id, { focus: true });
    });
    tablist.append(button);
    tabButtons.set(tab.id, button);
    const tabpanel = element("div", null, "settings-panel");
    tabpanel.id = `settings-panel-${tab.id}`;
    tabpanel.setAttribute("role", "tabpanel");
    tabpanel.setAttribute("aria-labelledby", button.id);
    tabpanel.append(element("p", tab.note, "field-hint"));
    if (tab.id === "lever") tabpanel.append(element("p", leverNow(snapshot!), "field-hint"));
    panels.set(tab.id, tabpanel);
  }
  const suggestions = element("datalist");
  suggestions.id = "model-suggestions";
  suggestions.append(...modelSuggestions.map((name) => {
    const option = element("option");
    option.value = name;
    return option;
  }));
  const fields = element("fieldset");
  fields.append(suggestions, ...panels.values());
  const controls = new Map<SettingField, HTMLInputElement | HTMLSelectElement>();
  const initial = new Map<SettingField, string>();
  const roleRows = new Map<ModelRole, HTMLDivElement>();
  for (const field of settingFields) {
    const tabpanel = panels.get(field.tab)!;
    let control: HTMLInputElement | HTMLSelectElement;
    if (field.choices) {
      const selectControl = element("select");
      selectControl.name = field.key ?? field.section;
      selectControl.append(...["", ...field.choices].map((value) => {
        const name = field.levels?.[value]?.[0];
        const option = element("option", value ? (field.key === "autonomy_cap" ? `${value} - ${name}` : name ?? value) : field.empty ?? "No limit");
        option.value = value;
        return option;
      }));
      control = selectControl;
    } else if (field.text) {
      const inputControl = element("input");
      inputControl.name = field.key ?? field.section;
      inputControl.type = "text";
      inputControl.maxLength = maxModelLength;
      inputControl.placeholder = "Default model";
      inputControl.setAttribute("list", "model-suggestions");
      inputControl.autocomplete = "off";
      control = inputControl;
    } else {
      const inputControl = element("input");
      inputControl.name = field.key ?? field.section;
      inputControl.type = "number";
      inputControl.min = String(field.min);
      inputControl.max = String(field.max);
      inputControl.step = "1";
      if (field.blank) inputControl.placeholder = field.blank;
      control = inputControl;
    }
    control.value = String(settingValue(expected, field) ?? "");
    controls.set(field, control);
    initial.set(field, control.value);
    if (field.role) {
      control.setAttribute("aria-label", field.label);
      let row = roleRows.get(field.role);
      if (!row) {
        const group = element("div", null, "form-field role-setting");
        const heading = element("h3", roleNames[field.role], "role-heading");
        row = element("div", null, "role-row");
        group.append(heading, row);
        tabpanel.append(group);
        roleRows.set(field.role, row);
      }
      row.append(control);
      continue;
    }
    const group = element("div", null, "form-field");
    const label = element("label", field.label);
    label.append(control);
    group.append(label);
    if (field.levels) {
      const hint = element("p", levelHint(field, control.value), "field-hint level-hint");
      hint.id = `settings-hint-${control.name}`;
      control.setAttribute("aria-describedby", hint.id);
      control.addEventListener("change", () => { hint.textContent = levelHint(field, control.value); });
      group.append(hint);
    }
    tabpanel.append(group);
  }
  const error = element("p", null, "save-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const status = element("p", null, "field-hint settings-status");
  status.setAttribute("role", "status");
  const reload = element("button", "Reload settings");
  reload.type = "button";
  reload.hidden = true;
  const save = element("button", "Save", "action-primary");
  save.type = "submit";
  save.setAttribute("aria-label", "Save settings");
  const actions = element("div", null, "controls");
  actions.append(reload, save);
  fields.append(status, error, actions);
  form.append(tablist, fields);
  selectTab(settingsTab);
  form.focusActive = () => {
    const active = panels.get(settingsTab)!;
    (active.querySelector<HTMLElement>("input") ?? active.querySelector<HTMLElement>("select") ?? tabButtons.get(settingsTab)!).focus();
  };
  const changed = () => settingFields.filter((field) => controls.get(field)!.value !== initial.get(field));
  form.dirty = () => changed().length > 0;
  const failed = (cause: unknown, canReload = true) => {
    error.textContent = errorMessage(cause);
    error.hidden = false;
    reload.hidden = !canReload;
  };
  reload.addEventListener("click", async () => {
    fields.disabled = true;
    try {
      const data = await requestJSON<FactorySnapshot>(`/api/factory?${new URLSearchParams({ file })}`);
      validate(data);
      expected = seenSettings(data);
      for (const field of settingFields) {
        const control = controls.get(field)!;
        const value = String(settingValue(expected, field) ?? "");
        if (control.value === initial.get(field)) control.value = value;
        initial.set(field, value);
      }
      status.textContent = "The page reloaded the settings. It kept your changes. Check your changes. Then save again.";
      error.hidden = true;
      reload.hidden = true;
      if (selection === file) load(data, file);
    } catch (cause) {
      failed(cause);
    } finally {
      fields.disabled = false;
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (fields.disabled) return;
    const set: Record<string, unknown> = {};
    const saw: Record<string, unknown> = {};
    for (const field of changed()) {
      const raw = controls.get(field)!.value;
      let value: string | number | null = raw || null;
      if (field.text) {
        value = raw.trim() || null;
        if (value && (/\s/.test(value) || value.length > maxModelLength)) {
          selectTab(field.tab);
          controls.get(field)!.focus();
          return failed(new Error(`${field.label} must be a model name without spaces, at most ${maxModelLength} characters.`), false);
        }
      } else if (!field.choices) {
        const num = raw === "" ? null : Number(raw);
        if (num === null || !Number.isInteger(num) || num < (field.min ?? 1) || num > (field.max ?? Infinity)) {
          selectTab(field.tab);
          controls.get(field)!.focus();
          return failed(new Error(`${field.label} must be a whole number from ${field.min} to ${field.max}.`), false);
        }
        value = num;
      }
      if (field.key) {
        const setSection = (set[field.section] ??= {}) as Record<string, unknown>;
        const sawSection = (saw[field.section] ??= {}) as Record<string, unknown>;
        setSection[field.key] = value;
        sawSection[field.key] = settingValue(expected, field);
      } else {
        set[field.section] = value;
        saw[field.section] = settingValue(expected, field);
      }
    }
    if (!Object.keys(set).length) {
      settingsDialog.close();
      return;
    }
    fields.disabled = true;
    error.hidden = true;
    mutation += 1;
    try {
      const data = await postJSON<FactorySnapshot>("/api/settings", { set, expected: saw }, file);
      validate(data);
      if (settingsDialog.querySelector("form") === form) settingsDialog.close();
      if (selection === file) load(data, file);
    } catch (cause) {
      failed(new Error(`The factory did not save the settings: ${errorMessage(cause)}`));
    } finally {
      mutation += 1;
      fields.disabled = false;
    }
  });
  return form;
}

function blockContext(task: Task) {
  const { from, reason, since } = task.blocker!;
  const heading = element("p", `Blocked in ${from}. It started `, "muted");
  heading.append(elapsedLabel(since, " ago"));
  const body = rich("p", reason, "unblock-reason");
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", "Blocker reason");
  const nodes: HTMLElement[] = [heading];
  const meta = blockerMeta(task.blocker!);
  if (meta) nodes.push(element("p", meta, "muted"));
  nodes.push(body);
  const notes = task.history.filter((item) => item.note && item.note !== reason).slice(-3).reverse();
  if (notes.length) {
    const list = element("ul", null, "unblock-notes");
    list.append(...notes.map((item) => rich("li", `${item.state} ${shortTime(item.at)}: ${item.note}`)));
    nodes.push(list);
  }
  return nodes;
}

type PendingAttachment = { name: string | null; url: string | null; chip: HTMLSpanElement; removed: boolean };

function createForm(): CreateFormElement {
  const file = selection;
  const form = element("form", null, "move-form") as CreateFormElement;
  const fields = element("fieldset");
  const group = element("div", null, "form-field");
  const label = element("label", "Task");
  const text = element("textarea");
  text.name = "text";
  text.rows = 6;
  text.required = true;
  text.maxLength = maxTaskRequestLength;
  text.placeholder = "Describe the task. You can paste links or images.";
  const hint = element("p", "Press Enter for a new line. Press Cmd+Enter or Ctrl+Enter to submit. Paste or drop PNG, JPEG, GIF, or WebP images.", "field-hint");
  hint.id = "create-text-hint";
  text.setAttribute("aria-describedby", hint.id);
  label.append(text);
  group.append(label, hint);
  const list = element("div", null, "attachment-list");
  list.setAttribute("aria-label", "Attached images");
  list.hidden = true;
  const error = element("p", null, "save-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const save = element("button", "Create task", "action-primary");
  save.type = "submit";
  save.title = "Create task (Cmd+Enter or Ctrl+Enter)";
  const actions = element("div", null, "controls");
  actions.append(save);
  fields.append(group, list, error, actions);
  form.append(fields);

  const attachments: PendingAttachment[] = [];
  let uploading = 0;
  let submitted = false;
  const allowedTypes = new Set<string>(attachmentMimeTypes);
  const formatBytes = (bytes: number) => (bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`);
  const typeLabel = (mime: string) => mime.replace(/^image\//, "").toUpperCase();
  const revoke = (item: PendingAttachment) => {
    if (item.url && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(item.url);
    item.url = null;
  };
  const deleteRemote = (name: string) => {
    fetch(`/api/attachments/delete?${new URLSearchParams({ file })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).catch(() => {});
  };
  const syncState = () => {
    list.hidden = attachments.length === 0;
    save.disabled = uploading > 0;
  };
  const removeItem = (item: PendingAttachment) => {
    item.removed = true;
    const index = attachments.indexOf(item);
    if (index !== -1) attachments.splice(index, 1);
    revoke(item);
    item.chip.remove();
    if (item.name && !submitted) deleteRemote(item.name);
    syncState();
  };
  const addImages = (files: Blob[]) => {
    for (const blob of files) {
      const mime = (blob.type || "").toLowerCase();
      if (!allowedTypes.has(mime)) {
        error.textContent = "Only PNG, JPEG, GIF, and WebP images are supported.";
        error.hidden = false;
        continue;
      }
      if (blob.size > maxAttachmentBytes) {
        error.textContent = `Each image must be at most ${Math.round(maxAttachmentBytes / (1024 * 1024))} MiB.`;
        error.hidden = false;
        continue;
      }
      if (attachments.length >= maxTaskAttachments) {
        error.textContent = `You can attach at most ${maxTaskAttachments} images.`;
        error.hidden = false;
        break;
      }
      error.hidden = true;
      const chip = element("span", null, "attachment-chip");
      const item: PendingAttachment = { name: null, url: null, chip, removed: false };
      if (typeof URL.createObjectURL === "function") {
        item.url = URL.createObjectURL(blob);
        const img = element("img", null, "attachment-thumb");
        img.src = item.url;
        img.alt = `${typeLabel(mime)} preview`;
        chip.append(img);
      }
      const caption = element("span", "Uploading...", "attachment-label");
      const remove = element("button", "×", "attachment-remove");
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove image");
      remove.title = "Remove image";
      remove.addEventListener("click", () => removeItem(item));
      chip.append(caption, remove);
      list.append(chip);
      attachments.push(item);
      uploading += 1;
      syncState();
      requestJSON<{ name: string; size?: number }>(`/api/attachments?${new URLSearchParams({ file })}`, {
        method: "POST",
        headers: { "Content-Type": mime },
        body: blob,
      }).then((result) => {
        if (item.removed || submitted) {
          if (result?.name) deleteRemote(result.name);
          return;
        }
        item.name = result.name;
        caption.textContent = `${typeLabel(mime)} · ${formatBytes(result.size ?? blob.size)}`;
      }).catch((cause: unknown) => {
        if (item.removed) return;
        removeItem(item);
        error.textContent = `The image did not upload: ${errorMessage(cause)}`;
        error.hidden = false;
      }).finally(() => {
        uploading = Math.max(0, uploading - 1);
        syncState();
      });
    }
  };

  form.cleanup = () => {
    for (const item of [...attachments]) {
      item.removed = true;
      revoke(item);
      if (item.name && !submitted) deleteRemote(item.name);
    }
    attachments.length = 0;
  };

  text.addEventListener("paste", (event) => {
    const items = [...(event.clipboardData?.items ?? [])];
    const images = items
      .filter((entry) => entry.kind === "file" && entry.type?.startsWith("image/"))
      .map((entry) => entry.getAsFile())
      .filter((entry): entry is File => Boolean(entry));
    if (!images.length && event.clipboardData?.files?.length) {
      images.push(...[...event.clipboardData.files].filter((entry) => entry.type?.startsWith("image/")));
    }
    if (!images.length) return;
    event.preventDefault();
    addImages(images);
  });
  text.addEventListener("dragover", (event) => {
    event.preventDefault();
    text.classList.add("drop-active");
  });
  text.addEventListener("dragleave", () => {
    text.classList.remove("drop-active");
  });
  text.addEventListener("drop", (event) => {
    event.preventDefault();
    text.classList.remove("drop-active");
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length) addImages(files);
  });
  form.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (!save.disabled) form.requestSubmit();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (fields.disabled || uploading > 0) return;
    if (!text.value.trim()) {
      error.textContent = "Enter a task description.";
      error.hidden = false;
      text.focus();
      return;
    }
    fields.disabled = true;
    error.hidden = true;
    mutation += 1;
    try {
      const payload: { text: string; attachments?: string[] } = { text: text.value };
      const names = attachments.map((item) => item.name).filter((name): name is string => Boolean(name));
      if (names.length) payload.attachments = names;
      const data = await postJSON<FactorySnapshot>("/api/tasks", payload, file);
      validate(data);
      submitted = true;
      for (const item of attachments) revoke(item);
      attachments.length = 0;
      if (createDialog.querySelector("form") === form) createDialog.close();
      if (selection === file) load(data, file);
    } catch (cause) {
      error.textContent = `The factory did not create the task: ${errorMessage(cause)}`;
      error.hidden = false;
    } finally {
      mutation += 1;
      fields.disabled = false;
      syncState();
    }
  });
  return form;
}

function moveForm(task: Task) {
  const file = selection;
  let current = task;
  const form = element("form", null, "move-form");
  const fields = element("fieldset");
  const unblock = task.state === "blocked";
  const context = element("section", null, "unblock-context");
  context.setAttribute("aria-label", "Why this task is blocked");
  const stateField = element("div", null, "form-field");
  const stateLabel = element("label", "Move to");
  const state = element("select");
  state.name = "state";
  state.autofocus = true;
  const resolutionField = element("div", null, "form-field");
  const resolutionLabel = element("label", "Resolution outcome");
  const resolution = element("select");
  resolution.name = "resolution";
  resolution.required = true;
  for (const value of operatorOutcomes) {
    const option = element("option", outcomeTitles[value]);
    option.value = value;
    resolution.append(option);
  }
  resolution.value = "completed";
  resolutionLabel.append(resolution);
  resolutionField.append(resolutionLabel);
  const showResolution = () => {
    resolutionField.hidden = state.value !== "resolved";
    resolution.disabled = resolutionField.hidden;
  };
  state.addEventListener("change", showResolution);
  const setChoices = () => {
    const previous = state.value;
    const choices = operatorStates(current);
    state.replaceChildren(...choices.map((value) => {
      const option = element("option", titles[value]);
      option.value = value;
      return option;
    }));
    if (isState(previous) && choices.includes(previous)) state.value = previous;
    else if (unblock && choices.length) state.value = unblockState(current);
    showResolution();
    renderOptions();
  };
  const options = element("div", null, "unblock-options");
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", "Suggested answers");
  const renderOptions = () => {
    const blocked = unblock && current.state === "blocked" && current.blocker;
    context.hidden = !blocked;
    context.replaceChildren(...(blocked ? blockContext(current) : []));
    const suggested = blocked ? current.blocker!.options ?? [] : [];
    options.hidden = !suggested.length;
    options.replaceChildren(...(suggested.length ? [element("p", "Suggested answers. Select one. Then change it or write your own answer below.", "field-hint")] : []),
      ...suggested.map((option) => {
        const choice = rich("button", stripRecommended(option.label), "option");
        choice.type = "button";
        choice.setAttribute("aria-pressed", "false");
        if (option.recommended) choice.append(element("span", "Recommended", "tag"));
        choice.addEventListener("click", () => {
          const picked = unblockChoice(current, option);
          if (picked.state && operatorStates(current).includes(picked.state)) state.value = picked.state;
          comment.value = picked.comment;
          showResolution();
          for (const other of options.querySelectorAll("button")) other.setAttribute("aria-pressed", String(other === choice));
          comment.focus();
        });
        return choice;
      }));
  };
  const comment = element("textarea");
  setChoices();
  stateLabel.append(state);
  stateField.append(stateLabel);
  const commentField = element("div", null, "form-field");
  const commentLabel = element("label", "Comment for the factory");
  comment.name = "comment";
  comment.required = true;
  comment.maxLength = 4000;
  comment.rows = 3;
  comment.placeholder = "Example: The blocker is gone.";
  commentLabel.append(comment);
  const notice = element("p",
    "The factory must read the saved comment and reconcile the workers. This action does not stop a running worker. It does not merge a PR.",
    "field-hint");
  notice.id = "move-comment-hint";
  comment.setAttribute("aria-describedby", notice.id);
  commentField.append(commentLabel, notice);
  const error = element("p", null, "save-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const save = element("button", "Move", "action-primary");
  save.type = "submit";
  save.title = "Move (⌘/Ctrl+Enter)";
  const reload = element("button", "Reload task");
  reload.type = "button";
  reload.hidden = true;
  const actions = element("div", null, "controls");
  actions.append(reload, save);
  fields.append(...(unblock ? [context] : []), stateField, resolutionField, options, commentField, error, actions);
  form.append(fields);
  const failed = (cause: unknown) => {
    error.textContent = errorMessage(cause);
    error.hidden = false;
    reload.hidden = false;
  };
  reload.addEventListener("click", async () => {
    fields.disabled = true;
    try {
      const data = await requestJSON<FactorySnapshot>(`/api/factory?${new URLSearchParams({ file })}`);
      validate(data);
      const latest = data.tasks.find((item) => item.id === task.id);
      if (!latest) {
        save.disabled = true;
        throw new Error("This task does not exist now. The page kept your comment.");
      }
      current = latest;
      setChoices();
      save.disabled = !state.options.length;
      notice.textContent = `Current state: ${titles[current.state]}. The page kept your comment. Check the destination. Then save again.`;
      error.hidden = true;
      if (selection === file) load(data, file);
    } catch (cause) {
      failed(cause);
    } finally {
      fields.disabled = false;
    }
  });
  form.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (!save.disabled) form.requestSubmit();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (fields.disabled) return;
    fields.disabled = true;
    error.hidden = true;
    mutation += 1;
    try {
      const destination = state.value;
      const data = await postJSON<FactorySnapshot>("/api/move", {
        task: task.id, state: destination, comment: comment.value, revision: current.revision ?? 0,
        ...(destination === "resolved" ? { resolution: resolution.value } : {}),
      }, file);
      validate(data);
      const ownsDialog = moveDialog.querySelector("form") === form;
      if (ownsDialog) moveDialog.close();
      if (selection === file) {
        load(data, file);
        if (ownsDialog) panel.focus();
      }
    } catch (cause) {
      failed(new Error(`The factory did not confirm the move: ${errorMessage(cause)} Reload the task. Then try again.`));
    } finally {
      mutation += 1;
      fields.disabled = false;
    }
  });
  return form;
}

type ArtifactField = "brief" | "result";
type ArtifactRecord = { brief?: string | null; result?: string | null };
type ArtifactContext = { task: string; role: string };

// A plain click opens the popup; the href keeps new tab, copy link and middle-click working.
// A brief renders as Markdown, a result as JSON.
function artifactLink(label: string, field: ArtifactField, worker: ArtifactRecord, context: ArtifactContext) {
  const name = field === "brief" ? briefName(worker[field], field) : artifactName(worker[field], field);
  const href = `/api/artifact?${new URLSearchParams({ file: selection, name })}`;
  const node = link(label, href);
  node.addEventListener("click", (event) => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    return openResult({ title: `${context.task}: ${context.role} ${field}`, href, markdown: field === "brief", trigger: node });
  });
  return node;
}

function appendArtifacts(parent: HTMLElement, worker: ArtifactRecord, context: ArtifactContext) {
  for (const field of ["brief", "result"] as const) {
    if (worker[field]) parent.append(artifactLink(field, field, worker, context), " ");
  }
}

function shortTime(at: string) {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at
    : time.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

type HistoryStep = {
  state: State;
  at: string;
  time: string;
  note: string | null;
  operator: boolean;
  gap: string | null;
  back: string | null;
};

function historySteps(history: HistoryItem[]): HistoryStep[] {
  return history.map((item, index) => {
    const previous = history[index - 1];
    const seconds = previous ? Math.round((Date.parse(item.at) - Date.parse(previous.at)) / 1000) : NaN;
    return {
      state: item.state,
      at: item.at,
      time: shortTime(item.at),
      note: item.note ?? null,
      operator: item.source === "dashboard",
      gap: Number.isFinite(seconds) ? `+${span(Math.max(0, seconds))}` : null,
      back: previous?.state === "review" && item.state === "implementation" ? "rework"
        : previous?.state === "blocked" ? "unblocked" : null,
    };
  });
}

function historyItem(step: HistoryStep, index: number, extras: HTMLElement[] = []) {
  const entry = element("li");
  if (index > 0) {
    const gap = element("div", null, "history-gap");
    if (step.gap) gap.append(element("span", step.gap));
    if (step.back) gap.append(element("span", `↩ ${step.back}`));
    entry.append(gap);
  }
  const box = element("div", null, `history-node${step.operator ? " operator" : ""}`);
  box.style.setProperty("--c", `var(--${step.state})`);
  box.title = [`${step.state} at ${step.at}`, step.operator ? "move by the operator in the dashboard" : null, step.note]
    .filter(Boolean).join("\n");
  const head = element("div");
  head.append(element("span", step.state, "history-state"), " ", element("span", step.time, "history-time"));
  if (step.operator) head.append(element("span", "operator", "history-badge"));
  box.append(head);
  if (step.note) box.append(rich("p", step.note, "history-note"));
  box.append(...extras);
  entry.append(box);
  return entry;
}

// Long histories fold the older steps into a details element; every step stays in the DOM.
const HISTORY_RECENT = 8;
function historyFlow(task: Task, expanded: Set<string>, extras: HTMLElement[][] = []) {
  const steps = historySteps(task.history);
  const earlier = Math.max(0, steps.length - HISTORY_RECENT);
  const list = (from: number, to: number) => {
    const items = element("ol", null, "history");
    items.setAttribute("role", "list");
    items.start = from + 1;
    items.append(...steps.slice(from, to).map((step, index) => historyItem(step, from + index, extras[from + index])));
    return items;
  };
  if (!earlier) return [list(0, steps.length)];
  const folded = element("details", null, "history-earlier");
  folded.dataset.taskId = `${task.id}:history`;
  folded.open = expanded.has(folded.dataset.taskId);
  folded.append(element("summary", `Earlier steps (${earlier})`), list(0, earlier));
  return [folded, list(earlier, steps.length)];
}

// Task cards whose summary the reader expanded; it survives list rebuilds.
const summaryOpen = new Set<string>();
const SUMMARY_FOLD = 240;

function summaryBlock(task: Task) {
  const summary = cardSummary(task);
  if (!summary?.text) return null;
  const block = element("div", null, "summary");
  const body = rich("p", summary.text, "summary-text");
  block.append(element("h4", `${summary.role} summary`), body);
  if (summary.text.length > SUMMARY_FOLD || summary.text.includes("\n")) {
    const toggle = element("button", null, "summary-toggle");
    toggle.type = "button";
    const show = () => {
      const open = summaryOpen.has(task.id);
      body.classList.toggle("clamped", !open);
      toggle.textContent = open ? "Show less" : "Show more";
      toggle.setAttribute("aria-expanded", String(open));
    };
    toggle.addEventListener("click", () => {
      if (!summaryOpen.delete(task.id)) summaryOpen.add(task.id);
      show();
    });
    show();
    block.append(toggle);
  }
  return block;
}

function tokenLabel(count: number) {
  if (count < 1000) return String(count);
  return count < 1e6 ? `${(count / 1e3).toFixed(1)}k` : `${(count / 1e6).toFixed(1)}M`;
}

// Cost in USD when the log has credits, else tokens; all values come from the server as numbers and model names.
const usdLabel = (item: UsageBucket) => `$${item.usd.toFixed(2)}`;
const hasUsage = (item: UsageBucket) => item.credits !== null || item.input_tokens > 0 || item.output_tokens > 0;

const usageCost = (item: UsageBucket) => item.credits === null
  ? (hasUsage(item) ? `${tokenLabel(item.input_tokens)} in / ${tokenLabel(item.output_tokens)} out tokens` : "no usage")
  : `${usdLabel(item)} (${item.credits} AIC)`;

const usageDetail = (item: UsageBucket) =>
  `${item.models.join(", ") || "no model"}; ${usageCost(item)}; active ${span(Math.round(item.active_minutes * 60))}`;

// The model and cost chips of one worker, on its history step. The cost chip's tooltip has the AIC value.
function stepChips(item: UsageBucket) {
  const chips = item.models.map((text) => element("span", text, "chip"));
  if (!hasUsage(item)) return chips;
  const cost = element("span", item.credits === null
    ? `${tokenLabel(item.input_tokens)} in / ${tokenLabel(item.output_tokens)} out`
    : usdLabel(item), "chip");
  if (item.credits !== null) cost.title = `${item.credits} AIC`;
  return [...chips, cost];
}

// Usage chips for the card header row; values that are unknown give no chip.
// The cost chip's tooltip holds the per-role breakdown.
function usageChips(task: Task) {
  const usage = snapshot?.usage?.[task.id];
  if (!usage) return [];
  const elapsed = element("span", "Elapsed: ", "chip");
  elapsed.append(usage.ended_at
    ? span(Math.max(0, Math.floor((Date.parse(usage.ended_at) - Date.parse(usage.started_at)) / 1000)))
    : elapsedLabel(usage.started_at));
  const chips = [elapsed];
  const total = usage.total;
  if (!total) return chips;
  if (hasUsage(total)) {
    const cost = element("span", total.credits === null
      ? `Tokens: ${tokenLabel(total.input_tokens)} in / ${tokenLabel(total.output_tokens)} out`
      : `Cost: ${usdLabel(total)}`, "chip");
    cost.title = [
      ...(total.credits === null ? [] : [`${total.credits} AIC`]),
      ...Object.entries(usage.workers)
        .filter((entry): entry is [string, UsageBucket] => Boolean(entry[1]))
        .map(([role, item]) => `${role}: ${usageDetail(item)}`),
    ].join("\n");
    chips.push(cost);
  }
  chips.push(...total.models.map((model) => element("span", model, "chip")));
  chips.push(element("span", `Active: ${span(Math.round(total.active_minutes * 60))}`, "chip"));
  return chips;
}

// The server lists the briefs whose file exists (recorded or by naming convention); without that list, use the record.
const listedBrief = (task: Task, role: WorkerRole, worker: Worker) =>
  snapshot?.briefs ? snapshot.briefs[task.id]?.[role] : worker.brief;

// The worker, merge decision and worktree link of a task, as lines for its history steps: a
// worker goes on the latest step of its role's state (else the last step), the merge decision on
// the latest review step, the worktree on the latest implementation step.
function stepExtras(task: Task): HTMLElement[][] {
  const extras: HTMLElement[][] = task.history.map(() => []);
  const stepOf = (state: string) => {
    const index = task.history.findLastIndex((item) => item.state === state);
    return index === -1 ? task.history.length - 1 : index;
  };
  const open = task.state !== "resolved";
  const usage = snapshot?.usage?.[task.id];
  const taskBrief = snapshot?.briefs?.[task.id]?.task;
  if (taskBrief && extras.length) {
    const line = element("div", null, "step-extra");
    line.append(element("strong", "task"), " ");
    appendArtifacts(line, { brief: taskBrief }, { task: task.id, role: "task" });
    extras[0].push(line);
  }
  for (const [role, worker] of (Object.entries(task.workers) as [WorkerRole, Worker | null | undefined][]).filter((entry): entry is [WorkerRole, Worker] => Boolean(entry[1]))) {
    const line = element("div", null, "step-extra");
    line.append(element("span", null, `dot ${worker.status}`));
    if (task.history[stepOf(role)]?.state !== role) line.append(element("strong", role));
    line.append(element("span", worker.status, "muted"));
    if (worker.name) line.append(...codeParts(worker.name));
    const roleUsage = usage?.workers[role];
    if (roleUsage) line.append(...stepChips(roleUsage));
    appendArtifacts(line, { ...worker, brief: listedBrief(task, role, worker) }, { task: task.id, role });
    extras[stepOf(role)]?.push(line);
  }
  if (task.pr && open) {
    const merge = element("div", null, "step-extra muted");
    if (task.merge) {
      merge.append(`Merge decision recorded for ${task.merge.authorized_by} (${task.merge.source}) `,
        elapsedLabel(task.merge.authorized_at, " ago"),
        task.merge.requested_at ? ". Landing requested." : "");
    } else {
      merge.textContent = "Merge: no decision for the current head";
    }
    extras[stepOf("review")]?.push(merge);
  }
  if (task.worktree && open) {
    const worktree = element("div", null, "step-extra");
    worktree.append(copyLink("Copy worktree path", task.worktree.path));
    extras[stepOf("implementation")]?.push(worktree);
  }
  return extras;
}

function taskRow(task: Task, expanded: Set<string>) {
  const node = element("li", null, "task-row");
  node.dataset.taskId = task.id;
  node.style.setProperty("--c", `var(--${task.state})`);
  const cycles = cyclesOf(task);
  const heading = element("div", null, "row-head");
  heading.append(rich("h3", task.title));
  if (operatorStates(task).length) {
    const move = element("button", task.state === "blocked" ? "Unblock" : "Move", "move");
    move.type = "button";
    move.addEventListener("click", () => openMove(task));
    heading.append(move);
  }
  node.append(heading);
  const references = new Set([...(task.issue ? [task.issue] : []), ...(task.pr ? [task.pr] : []), ...task.links]);
  if (references.size) {
    const links = element("p", null, "links");
    for (const href of sortReferences(references)) links.append(reference(href));
    node.append(links);
  }
  const chips = element("p", null, "chips");
  const stateAge = element("span", task.state === "resolved" ? "resolved " : "started ", "chip state");
  stateAge.append(elapsedLabel(entered(task), " ago"));
  chips.append(stateAge);
  if (cycles) chips.append(element("span", `${cycles} review ${cycles === 1 ? "cycle" : "cycles"}`, "chip"));
  for (const [label, sha] of [["head", task.head], ["reviewed", task.reviewed_head]] as const) {
    if (!sha) continue;
    const chip = element("span", `${label} `, "chip");
    chip.append(element("code", sha.slice(0, 7)));
    chips.append(chip);
  }
  chips.append(...usageChips(task));
  node.append(chips);
  const summary = summaryBlock(task);
  if (summary) node.append(summary);
  if (task.blocker) {
    node.append(rich("p", `Blocked in ${task.blocker.from}: ${task.blocker.reason}`));
    const meta = blockerMeta(task.blocker);
    if (meta) node.append(element("p", meta, "muted"));
    if (task.blocker.options) {
      const choices = element("ul", null, "blocker-options");
      for (const option of task.blocker.options) {
        choices.append(rich("li", `${stripRecommended(option.label)}${option.recommended ? " (recommended)" : ""}`));
      }
      node.append(choices);
    }
  }
  if (task.resolution) {
    node.append(rich("p", `Resolved: ${task.resolution.outcome}${task.resolution.note ? `. ${task.resolution.note}` : ""}`));
  }
  if (task.feedback) {
    const feedback = task.history.find((item) => item.feedback_id === task.feedback!.id);
    if (feedback?.note) node.append(rich("p", feedback.note, "feedback-note"));
    node.append(element("p", task.feedback.acknowledged_id === task.feedback.id
      ? "The factory acknowledged this comment." : "The factory did not acknowledge this comment yet.", "muted"));
  }
  node.append(element("h4", `History (${task.history.length})`), ...historyFlow(task, expanded, stepExtras(task)));
  if (task.details && Object.keys(task.details).length) {
    const evidence = element("button", "Evidence and task details", "details-link");
    evidence.type = "button";
    evidence.addEventListener("click", () => openResult({
      title: `${task.id}: evidence and task details`, name: `${task.id} details`, data: task.details, trigger: evidence,
    }));
    node.append(evidence);
  }
  return node;
}

function renderDetail(state: State | null) {
  const list = document.getElementById("task-list")!;
  const finder = !state && producersOpen();
  const waiting = !state && attentionOpen();
  const stopped = !state && stopsOpen();
  document.getElementById("task-view")!.hidden = finder || waiting || stopped;
  document.getElementById("producers-view")!.hidden = !finder;
  document.getElementById("attention-view")!.hidden = !waiting;
  document.getElementById("stops-view")!.hidden = !stopped;
  if (!state) {
    moveDialog.close();
    panel.dataset.state = "";
    panel.dataset.outcome = "";
    list.replaceChildren();
    list.dataset.signature = "";
    if (finder) {
      renderProducers();
      showPanel();
    } else if (waiting) {
      renderAttention();
      showPanel();
    } else if (stopped) {
      renderStops();
      showPanel();
    } else {
      panel.hidden = true;
    }
    return;
  }
  setCloseLabel("Close task list");
  const outcome = openOutcome();
  const sameList = panel.dataset.state === state && panel.dataset.outcome === (outcome ?? openClass() ?? "");
  const expanded = new Set([...list.querySelectorAll<HTMLDetailsElement>("details[open]")].map((node) => node.dataset.taskId ?? ""));
  const byClass = openClass();
  const inList = (task: Task) => task.state === state && (!outcome || task.resolution?.outcome === outcome)
    && (!byClass || (task.blocker?.class ?? "none") === byClass);
  const tasks = byRecency(snapshot!.tasks.filter(inList));
  const title = document.getElementById("detail-title")!;
  title.textContent = outcome ? `Resolved: ${outcomeTitles[outcome]}`
    : byClass ? `Blocked: ${classTitles[byClass]}` : titles[state];
  title.append(element("span", String(tasks.length), "counter"));
  const signature = JSON.stringify([selection, state, outcome, byClass,
    tasks.map((task) => [task.id, task.revision, task.updated_at, task.history.length, snapshot!.usage?.[task.id], snapshot!.briefs?.[task.id]])]);
  if (list.dataset.signature !== signature) {
    const rows: HTMLElement[] = tasks.map((task) => taskRow(task, expanded));
    if (!reduced && sameList) {
      [...list.children].forEach((child, index) => {
        const row = child as HTMLElement;
        if (tasks.some((task) => task.id === row.dataset.taskId)) return;
        rows.splice(index, 0, row);
        if (row.inert) return;
        row.inert = true;
        row.animate({ opacity: [1, 0] }, {
          duration: 300, easing: "ease-out", fill: "forwards",
        }).onfinish = () => {
          row.remove();
          document.getElementById("detail-empty")!.hidden = list.children.length > 0;
        };
      });
    }
    list.replaceChildren(...rows);
    list.dataset.signature = signature;
  }
  refreshElapsedLabels(list);
  document.getElementById("detail-empty")!.hidden = list.children.length > 0;
  let emptyMessage = "No tasks in this state.";
  if (outcome) emptyMessage = "No tasks with this outcome.";
  if (byClass) emptyMessage = "No tasks with this class.";
  document.getElementById("detail-empty")!.textContent = emptyMessage;
  panel.dataset.state = state;
  panel.dataset.outcome = outcome ?? byClass ?? "";
  showPanel();
}

function showPanel() {
  if (!panel.hidden) return;
  panel.hidden = false;
  panel.focus();
}

function setCloseLabel(label: string) {
  const button = document.getElementById("close-detail")!;
  button.setAttribute("aria-label", label);
  button.title = label;
}

const attentionKinds: Record<string, string> = { permission: "Permission", "sandbox-bypass": "Sandbox bypass", "ask-user": "Question", other: "Other" };
const attentionLimit = 20;
const attentionHelp = "Select an option to send it to the pane. For any other choice, answer in the pane.";

// The async clipboard API needs a secure context; the LAN mode is plain HTTP.
async function writeClipboard(value: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(value);
  const area = element("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  try {
    area.select();
    if (!document.execCommand("copy")) throw new Error("The browser did not copy the text");
  } finally {
    area.remove();
  }
}

// A plain text link that copies a value and shows "Copied" for a moment.
function copyLink(label: string, value: string) {
  const button = element("button", label, "link-button");
  button.type = "button";
  button.addEventListener("click", async () => {
    let result = "Copied";
    try { await writeClipboard(value); } catch { result = "Copy failed"; }
    button.textContent = result;
    setTimeout(() => { button.textContent = label; }, 1500);
  });
  return button;
}

function optionList(options: string[]) {
  const list = element("ul", null, "attention-options");
  list.append(...options.map((option) => element("li", option)));
  return list;
}

// One button per option. The server types the pick into the pane; the item leaves the list
// when the prompt is answered, so a sent answer only shows a note until the next refresh.
function answerButtons(item: AttentionItem) {
  const box = element("div", null, "attention-answers");
  const options = item.options ?? [];
  const buttons = options.map((option, index) => {
    const button = element("button", option, "attention-answer");
    button.type = "button";
    button.title = option;
    button.addEventListener("click", () => runRowAction({
      endpoint: "/api/attention/answer",
      body: { id: item.id, index },
      box, buttons, status,
      okText: () => `The page sent "${options[index]}". Wait for the prompt to close.`,
      failPrefix: "The page did not send the answer",
    }));
    return button;
  });
  const status = element("p", null, "muted");
  status.hidden = true;
  status.setAttribute("role", "status");
  box.append(...buttons, status);
  return box;
}

async function runRowAction<T = Record<string, unknown>>({ endpoint, body, box, buttons, status, okText, failPrefix }: {
  endpoint: string;
  body: Record<string, unknown>;
  box: HTMLElement;
  buttons: HTMLButtonElement[];
  status: HTMLElement;
  okText: (result: T) => string;
  failPrefix: string;
}) {
  const file = selection;
  for (const button of buttons) button.disabled = true;
  box.setAttribute("aria-busy", "true");
  status.hidden = true;
  try {
    const result = await postJSON<T>(endpoint, body, file);
    status.textContent = okText(result);
    status.hidden = false;
    if (selection === file) refresh();
  } catch (cause) {
    status.textContent = `${failPrefix}: ${errorMessage(cause)}`;
    status.hidden = false;
    for (const button of buttons) button.disabled = false;
  } finally {
    box.setAttribute("aria-busy", "false");
  }
}

function attentionRow(item: AttentionItem) {
  const node = element("li", null, "task-row");
  node.dataset.session = item.session;
  const heading = element("div", null, "row-head");
  const chips = element("span", null, "chips");
  const waited = element("span", null, "chip");
  waited.append(elapsedLabel(item.at));
  chips.append(waited);
  heading.append(element("h3", attentionKinds[item.kind] ?? item.kind), chips);
  node.append(heading, element("p", item.text, "attention-text"));
  if (item.options?.length) {
    node.append(item.id && (item.kind === "ask-user" || item.kind === "sandbox-bypass") ? answerButtons(item) : optionList(item.options));
  }
  node.append(element("p", attentionLabel(item), "muted"));
  return node;
}

// Which session asks: the task, the role, the worker (its name, else the session ID) and the pane.
function attentionLabel(item: AttentionItem) {
  return [
    item.task && `Task ${item.task}${item.title ? `: ${item.title}` : ""}`,
    item.role && `Role ${item.role}`,
    `Worker ${item.worker ?? item.session}`,
    item.pane && `Pane ${item.pane}`,
  ].filter(Boolean).join(" · ");
}

// One proposed change of an improve rule. The server records the click as improve.decided; the
// row leaves the list on the next refresh, so a sent decision only shows a note until then.
function proposalRow(item: ProposalItem) {
  const node = element("li", null, "task-row");
  node.dataset.proposal = item.id;
  const heading = element("div", null, "row-head");
  const chips = element("span", null, "chips");
  const waited = element("span", null, "chip");
  waited.append(elapsedLabel(item.at));
  chips.append(element("span", item.kind, "chip"), waited);
  heading.append(element("h3", `Proposal: ${item.title}`), chips);
  node.append(heading);
  if (item.evidence) node.append(element("p", item.evidence, "attention-text"));
  const box = element("div", null, "attention-answers");
  const status = element("p", null, "muted");
  status.hidden = true;
  status.setAttribute("role", "status");
  const buttons = ([["accepted", "Accept", "accept"], ["declined", "Decline", "decline"]] as const).map(([decision, label, answer]) => {
    const button = element("button", item.recommended === answer ? `${label} (recommended)` : label, "attention-answer");
    button.type = "button";
    button.dataset.decision = decision;
    button.addEventListener("click", () => runRowAction<{ decision: string }>({
      endpoint: "/api/improve/decide",
      body: { proposal_id: item.id, decision },
      box, buttons, status,
      okText: (result) => `Recorded: ${result.decision}.`,
      failPrefix: "The factory did not record the decision",
    }));
    return button;
  });
  box.append(...buttons, status);
  node.append(box);
  return node;
}

function renderAttention() {
  const proposals = snapshot!.proposals ?? [];
  const items: (ProposalItem | AttentionItem)[] = [...proposals, ...snapshot!.attention];
  const title = document.getElementById("detail-title")!;
  title.textContent = "Waiting for you";
  title.append(element("span", String(items.length), "counter"));
  setCloseLabel("Close waiting list");
  const list = document.getElementById("attention-list")!;
  const signature = JSON.stringify(items);
  if (list.dataset.signature !== signature) {
    const proposalSet = new Set<ProposalItem | AttentionItem>(proposals);
    list.replaceChildren(...items.slice(0, attentionLimit).map((item) =>
      (proposalSet.has(item) ? proposalRow(item as ProposalItem) : attentionRow(item as AttentionItem))));
    list.dataset.signature = signature;
  }
  refreshElapsedLabels(list);
  const help = proposals.length ? `${attentionHelp} Use the buttons to accept or decline a proposed change.` : attentionHelp;
  const note = document.getElementById("attention-note")!;
  note.textContent = items.length > attentionLimit
    ? `${help} The list shows the oldest ${attentionLimit} of ${items.length} items.`
    : help;
  document.getElementById("attention-empty")!.hidden = items.length > 0;
}

const STOP_TOKEN = /(`[^`\n]+`)|(https?:\/\/[^\s<>()`]*[^\s<>()`.,;:!?'"])/gi;

function stopDetail(text: string) {
  const node = element("p", null, "stop-detail");
  const value = String(text);
  let last = 0;
  for (const match of value.matchAll(STOP_TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) node.append(...codeParts(value.slice(last, index)));
    if (match[1]) node.append(...codeParts(match[1]));
    else if (/^https:\/\/github\.com\//i.test(match[2])) node.append(...linkify(match[2]));
    else node.append(githubLink(match[2], match[2]));
    last = index + match[0].length;
  }
  if (last < value.length) node.append(...codeParts(value.slice(last)));
  return node;
}

function stopCard(stop: StopItem) {
  const node = element("li", null, "task-row stop-card");
  node.dataset.stopId = stop.stop_id;
  const heading = element("div", null, "row-head");
  const badges = element("span", null, "chips");
  const cause = element("span", stop.cause, "chip state");
  cause.style.setProperty("--c", "var(--blocked)");
  badges.append(cause);
  if (stop.class && stop.class !== "none") badges.append(element("span", stop.class, "chip"));
  const age = element("span", null, "chip");
  age.append(elapsedLabel(stop.at));
  heading.append(badges, age);
  node.append(heading);

  const task = stop.task ? snapshot!.tasks.find((item) => item.id === stop.task) ?? null : null;
  const taskLink = (id: string) => {
    const open = element("button", id, "link-button");
    open.type = "button";
    open.addEventListener("click", () => openTask(id));
    return open;
  };
  const meta: HTMLElement[] = [];
  if (stop.task) {
    const item = element("span");
    item.append("Task ");
    if (task) {
      item.append(taskLink(stop.task));
      if (task.title) item.append(`: ${task.title}`);
    } else {
      item.append(stop.task);
    }
    meta.push(item);
  }
  if (stop.role) meta.push(element("span", `Role ${stop.role}`));
  if (stop.cause_task) {
    const item = element("span");
    item.append("Cause task ", taskLink(stop.cause_task));
    meta.push(item);
  }
  if (meta.length) {
    const line = element("p", null, "stop-meta muted");
    line.append(...meta);
    node.append(line);
  }
  if (stop.detail) node.append(stopDetail(stop.detail));

  const box = element("div", null, "stop-actions");
  const status = element("p", null, "muted");
  status.hidden = true;
  status.setAttribute("role", "status");
  const buttons: HTMLButtonElement[] = [];
  const addAction = (label: string, action: string, title: string, onClick: () => void) => {
    const button = element("button", label, "stop-action");
    button.type = "button";
    button.title = title;
    button.dataset.action = action;
    button.addEventListener("click", onClick);
    buttons.push(button);
    return button;
  };
  if (task && stop.task) {
    const taskId = stop.task;
    addAction("Open", "open-task", "Open the task linked to this stop.", () => openTask(taskId));
  }
  if (stop.class === "user-decision") {
    if (task?.state === "blocked") {
      addAction("Unblock", "unblock-task", "Open the Unblock dialog for this task.", () => openMove(task));
    } else if (stop.cause_task) {
      const causeTask = stop.cause_task;
      addAction("Open cause", "open-cause", "Open the task tracking the cause of this stop.", () => openTask(causeTask));
    }
  } else {
    if (stop.cause === "blocked" && task?.state === "blocked") {
      addAction("Unblock", "unblock-task", "Open the Unblock dialog for this task.", () => openMove(task));
    }
    if (stop.cause_task) {
      const causeTask = stop.cause_task;
      addAction("Open cause", "open-cause", "Open the task tracking the cause of this stop.", () => openTask(causeTask));
    } else {
      addAction("Create cause", "create-cause", "Create a task to track the cause of this stop.", () => runRowAction<{ created?: boolean; task: string }>({
        endpoint: "/api/stops/cause-task",
        body: { stop_id: stop.stop_id },
        box, buttons, status,
        okText: (result) => (result.created ? `Created cause task ${result.task}.` : `Cause task ${result.task} already exists.`),
        failPrefix: "The factory did not create the cause task",
      }));
    }
  }
  addAction("Dismiss", "dismiss", "Hide this stop without changing its task.", () => runRowAction({
    endpoint: "/api/stops/dismiss",
    body: { stop_id: stop.stop_id },
    box, buttons, status,
    okText: () => "Dismissed.",
    failPrefix: "The factory did not dismiss the stop",
  }));
  box.append(...buttons, status);
  node.append(box);
  return node;
}

async function dismissStopGroup(group: StopGroup<StopItem>, section: HTMLElement, head: HTMLElement, status: HTMLElement) {
  const file = selection;
  const buttons = section.querySelectorAll<HTMLButtonElement>(".stop-action");
  for (const button of buttons) button.disabled = true;
  head.setAttribute("aria-busy", "true");
  status.hidden = true;
  let failed = 0;
  let lastError = "";
  for (const stop of group.stops) {
    try {
      await postJSON("/api/stops/dismiss", { stop_id: stop.stop_id }, file);
    } catch (cause) {
      failed += 1;
      lastError = errorMessage(cause);
    }
  }
  head.setAttribute("aria-busy", "false");
  const total = group.stops.length;
  if (failed === 0) {
    status.textContent = total === 1 ? "Dismissed 1 stop." : `Dismissed ${total} stops.`;
    status.hidden = false;
    if (selection === file) refresh();
    return;
  }
  status.textContent = `The factory did not dismiss ${failed} of ${total} ${total === 1 ? "stop" : "stops"}: ${lastError}`;
  status.hidden = false;
  for (const button of buttons) button.disabled = false;
  if (failed < total && selection === file) refresh();
}

function stopGroup(group: StopGroup<StopItem>) {
  const section = element("section", null, "stop-group");
  section.dataset.group = group.key;
  section.dataset.cause = group.cause;
  if (group.class) section.dataset.class = group.class;

  const head = element("div", null, "stop-group-head");
  const title = element("h3", null, "stop-group-title");
  const cause = element("span", group.cause, "chip state");
  cause.style.setProperty("--c", "var(--blocked)");
  title.append(cause);
  if (group.class) {
    title.append(element("span", group.class === "none" ? "No class" : group.class, "chip"));
  }
  title.append(element("span", String(group.stops.length), "counter"));

  const dismissAll = element("button", "Dismiss all", "stop-action");
  dismissAll.type = "button";
  dismissAll.title = "Hide all stops in this group without changing their tasks.";
  dismissAll.dataset.action = "dismiss-group";
  const status = element("p", null, "muted");
  status.hidden = true;
  status.setAttribute("role", "status");
  const cards = element("ul", null, "stop-group-list");
  cards.append(...group.stops.map(stopCard));

  dismissAll.addEventListener("click", () => dismissStopGroup(group, section, head, status));
  head.append(title, dismissAll, status);
  section.append(head, cards);
  return section;
}

function renderStops() {
  const stops = openStops();
  const title = document.getElementById("detail-title")!;
  title.textContent = "Stops";
  title.append(element("span", String(stops.length), "counter"));
  setCloseLabel("Close stops");
  const list = document.getElementById("stops-list")!;
  const linked = stops.map((stop) => {
    const task = stop.task ? snapshot!.tasks.find((item) => item.id === stop.task) : null;
    return task ? [task.id, task.state, task.title] : null;
  });
  const signature = JSON.stringify([stops, linked]);
  if (list.dataset.signature !== signature) {
    list.replaceChildren(...groupStops(stops).map(stopGroup));
    list.dataset.signature = signature;
  }
  refreshElapsedLabels(list);
  list.hidden = stops.length === 0;
  document.getElementById("stops-empty")!.hidden = stops.length > 0;
}

function ruleRow(rule: Rule) {
  const node = element("li", null, "task-row");
  node.dataset.ruleId = rule.id;
  const heading = element("div", null, "row-head");
  const chips = element("span", null, "chips");
  chips.append(element("span", rule.kind ?? "rule", "chip"),
    element("span", rule.enabled ? "enabled" : "disabled", "chip"));
  heading.append(element("h3", rule.id), chips);
  node.append(heading, rich("p", rule.description));
  if (rule.query) {
    const query = element("p", "Search: ");
    query.append(element("code", rule.query));
    node.append(query);
  }
  if (rule.prompt) node.append(rich("p", `Prompt: ${rule.prompt}`));
  const due = nextRun(rule);
  const when = !rule.every ? "No schedule: the rule runs at start or on request."
    : [`Every ${rule.every}`, rule.last_run_at ? `last run ${age(rule.last_run_at)} ago` : "never run",
      ...(due === null ? ["disabled"] : [dueIn(due)])].join(", ");
  node.append(element("p", when, "muted"));
  if (rule.worker) {
    const item = element("p");
    const worker = rule.worker;
    item.append(element("span", null, `dot ${worker.status}`),
      `Worker: ${[worker.status, worker.mode].filter(Boolean).join(", ")} `);
    appendArtifacts(item, worker, { task: rule.id, role: "rule worker" });
    node.append(item);
  }
  return node;
}

function renderProducers() {
  document.getElementById("detail-title")!.textContent = "Find work";
  setCloseLabel("Close Find work");
  const manual = element("li", null, "task-row");
  manual.append(element("h3", "User links"),
    element("p", "Send an issue link or a PR link to the factory session. The factory does not use the rules or the skipped list for these links.", "muted"));
  document.getElementById("rule-list")!.replaceChildren(...snapshot!.rules.filter(isFinder).map(ruleRow), manual);
  const improve = snapshot!.rules.filter((rule) => !isFinder(rule));
  document.getElementById("improve-list")!.replaceChildren(...improve.map(ruleRow));
  document.getElementById("improve-heading")!.hidden = improve.length === 0;
  document.getElementById("producers-note")!.textContent = snapshot!.status === "active" ? ""
    : `Scheduled rules do not run while the factory is ${snapshot!.status}.`;
  const ignored = snapshot!.ignored ?? [];
  document.getElementById("ignored-list")!.replaceChildren(...ignored.map((item) => {
    const entry = element("li");
    entry.append(reference(item.url), ...codeParts(` ${item.at.slice(0, 10)}: ${item.reason}`));
    return entry;
  }));
  document.getElementById("ignored-empty")!.hidden = ignored.length > 0;
}

// With `conditional`, the server's tag for this URL is kept and sent back; an
// unchanged answer (304) returns `notModified`. The caller drops the tag with
// `etags.delete(path)` when it does not apply the data it got.
const notModified = Symbol("not modified");
const etags = new Map<string, string>();
type RequestJSONOptions = RequestInit & { conditional?: boolean };
async function requestJSON<T = unknown>(path: string, options: RequestJSONOptions & { conditional: true }): Promise<T | typeof notModified>;
async function requestJSON<T = unknown>(path: string, options?: RequestJSONOptions): Promise<T>;
async function requestJSON<T = unknown>(path: string, { conditional, ...options }: RequestJSONOptions = {}): Promise<T | typeof notModified> {
  const etag = conditional ? etags.get(path) : undefined;
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
    ...(etag ? { "If-None-Match": etag } : {}),
  };
  const response = await fetch(path, { ...options, headers, cache: "no-store" });
  if (conditional && response.status === 304) return notModified;
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  const responseEtag = response.headers.get("ETag");
  if (conditional && responseEtag) etags.set(path, responseEtag);
  return data;
}

const postJSON = <T = Record<string, unknown>>(endpoint: string, body: unknown, file = selection) =>
  requestJSON<T>(`${endpoint}?${new URLSearchParams({ file })}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

type SidebarFactoryItem = {
  file: string;
  label: string;
  count: number | null;
  section: string | null;
  updated: boolean;
};

function renderFactories() {
  const items: SidebarFactoryItem[] = listed.map((item) => ({
    file: item.file, label: item.project, count: item.task_count, section: factorySection(item),
    updated: item.file !== selection && seen[item.file] !== item.updated_at,
  }));
  if (selection && !listed.some((item) => item.file === selection)) {
    items.unshift({ file: selection, label: `Unavailable: ${selection}`, count: null, section: null, updated: false });
  }
  const signature = JSON.stringify([selection, items]);
  if (signature === listedChoices) return;
  listedChoices = signature;
  sidebar = items.map((item) => item.file);
  const factoryButton = (item: SidebarFactoryItem, shortcut: number | false) => {
    const button = element("button", null, "factory-item");
    button.type = "button";
    button.setAttribute("aria-current", String(item.file === selection));
    if (item.section === "finished") button.classList.add("finished");
    if (shortcut) {
      button.setAttribute("aria-keyshortcuts", String(shortcut));
      button.append(element("kbd", shortcut));
    }
    const name = element("span", item.label, "name");
    name.dataset.full = item.label;
    button.title = item.label;
    button.setAttribute("aria-label", [item.label, item.count !== null && `${item.count} tasks`, item.updated && "updated"]
      .filter(Boolean).join(", "));
    button.append(name);
    if (item.count !== null) button.append(element("span", item.count, "count"));
    if (item.updated) {
      const dot = element("span", null, "update-dot");
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", "Updated");
      button.append(dot);
    }
    return button;
  };
  const empty = () => element("p", "The dashboard found no valid factories", "muted");
  // Items arrive sorted, so each section is one run; an empty section has no header.
  const sections = (build: (item: SidebarFactoryItem, index: number) => HTMLButtonElement): HTMLElement[] => [
    ...items.flatMap((item, index) => (item.section === null ? [build(item, index)] : [])),
    ...factorySections.flatMap(([section, title]) => {
      const members = items.flatMap((item, index) => (item.section === section ? [build(item, index)] : []));
      if (!members.length) return [];
      const group = element("div", null, "factory-section");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", title);
      const heading = element("div", title, "section-title");
      heading.setAttribute("aria-hidden", "true");
      group.append(heading, ...members);
      return [group];
    }),
  ];
  document.getElementById("factories")!.replaceChildren(...(items.length
    ? sections((item, index) => {
      const button = factoryButton(item, index < 9 && index + 1);
      button.addEventListener("click", () => select(item.file));
      return button;
    })
    : [empty()]));
  const current = items.find((item) => item.file === selection)?.label ?? "Projects";
  document.getElementById("project-name")!.textContent = current;
  projectToggle.setAttribute("aria-label", `Change project, current: ${current}`);
  document.getElementById("project-dot")!.hidden = !items.some((item) => item.updated);
  projectMenu.replaceChildren(...(items.length
    ? sections((item) => {
      const button = factoryButton(item, 0);
      button.addEventListener("click", () => {
        setProjectMenu(false);
        projectToggle.focus();
        return select(item.file);
      });
      return button;
    })
    : [empty()]));
  fitNames();
}

let listing: FactoriesListing | null = null;
async function discover() {
  const fetched = await requestJSON<FactoriesListing>("/api/factories", { conditional: true });
  if (fetched === notModified) {
    document.getElementById("discovery-error")!.hidden = true;
    return listing;
  }
  const data = listing = fetched;
  listed = [...data.factories].sort(compareFactories);
  // The first sighting is the baseline: only later changes count as updates.
  for (const item of listed) {
    if (item.file === selection || !(item.file in seen)) seen[item.file] = item.updated_at;
  }
  renderFactories();
  document.getElementById("skipped")!.hidden = !data.errors.length;
  document.getElementById("skipped-files")!.replaceChildren(
    ...data.errors.map((error) => rich("li", `${error.file}: ${error.error}`)),
  );
  document.getElementById("discovery-error")!.hidden = true;
  return data;
}

function showError(cause: unknown) {
  const error = document.getElementById("error")!;
  error.textContent = `The page cannot read the factory: ${errorMessage(cause)} ${lastSource
    ? `The page shows the last good data of ${lastSource}. The data can be old.`
    : "The page has no data."}`;
  error.hidden = false;
}

function load(data: FactorySnapshot, file: string) {
  // A move or settings answer carries no attention or proposal list; keep the ones on screen until the next refresh.
  snapshot = {
    ...data,
    attention: data.attention ?? snapshot?.attention ?? [],
    proposals: data.proposals ?? snapshot?.proposals ?? [],
    stops: data.stops ?? snapshot?.stops ?? [],
    usage: data.usage ?? snapshot?.usage ?? {},
    briefs: data.briefs ?? snapshot?.briefs,
  };
  lastSource = file;
  document.getElementById("error")!.hidden = true;
  draw();
}

let running: Promise<void> | null = null;
function refresh(): Promise<void> {
  if (refreshing) {
    pendingRefresh = true;
    return running!;
  }
  refreshing = true;
  running = runRefresh();
  return running;
}

// The button and the r key; the 30 second timer must not disable the button under a focused keyboard user.
async function refreshNow() {
  const button = document.getElementById("refresh") as HTMLButtonElement;
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    await refresh();
  } finally {
    button.disabled = false;
    button.setAttribute("aria-busy", "false");
  }
}

async function runRefresh(): Promise<void> {
  clearTimeout(refreshTimer);
  try {
    let found: FactoriesListing | null = null;
    try {
      found = await discover();
    } catch (cause) {
      const error = document.getElementById("discovery-error")!;
      error.textContent = `The page cannot list the factories: ${errorMessage(cause)}`;
      error.hidden = false;
    }
    if (!selection && found?.factories.length) {
      selection = found.factories[0].file;
      const url = new URL(location.href);
      url.searchParams.set("file", selection);
      history.replaceState(null, "", url);
      await discover();
    }
    const current = selection;
    if (current) {
      const path = `/api/factory?${new URLSearchParams({ file: current })}`;
      try {
        const version = mutation;
        const data = await requestJSON<FactorySnapshot>(path, { conditional: true });
        if (data === notModified) {
          if (current === selection && version === mutation && lastSource === current) {
            document.getElementById("error")!.hidden = true;
            refreshElapsedLabels(document.getElementById("task-list")!);
            refreshElapsedLabels(document.getElementById("attention-list")!);
            refreshElapsedLabels(document.getElementById("stops-list")!);
            drawSource(snapshot!.rules.filter((rule) => rule.enabled && isFinder(rule)));
            if (producersOpen()) renderProducers();
          } else {
            etags.delete(path);
          }
        } else {
          validate(data);
          if (current === selection && version === mutation) {
            load(data, current);
          } else {
            etags.delete(path);
          }
        }
      } catch (cause) {
        etags.delete(path);
        if (current === selection) showError(cause);
      }
    }
  } finally {
    refreshing = false;
    if (pendingRefresh) {
      pendingRefresh = false;
      return refresh();
    }
    refreshTimer = setTimeout(tick, 30000);
  }
}

// A hidden tab stops polling; visibilitychange restarts it with one refresh.
function tick() {
  if (!document.hidden) refresh();
}

function select(file: string) {
  if (file === selection) return;
  selection = file;
  const item = listed.find((entry) => entry.file === file);
  if (item) seen[file] = item.updated_at;
  renderFactories();
  const url = new URL(location.href);
  url.searchParams.set("file", selection);
  url.hash = "";
  history.replaceState(null, "", url);
  renderDetail(null);
  snapshot = lastSource = null;
  drawAttention();
  drawGithub();
  etags.clear();
  return refresh();
}
document.getElementById("refresh")!.addEventListener("click", refreshNow);
document.addEventListener("visibilitychange", tick);
document.getElementById("create-task")!.addEventListener("click", () => {
  if (snapshot && !anyDialogOpen()) openCreate();
});
document.getElementById("open-palette")!.addEventListener("click", () => {
  if (snapshot && !anyDialogOpen()) openPalette();
});
document.getElementById("open-settings")!.addEventListener("click", openSettings);
document.getElementById("attention-badge")!.addEventListener("click", chooseAttention);
document.getElementById("stops-badge")!.addEventListener("click", chooseStops);
projectToggle.addEventListener("click", () => setProjectMenu(Boolean(projectMenu.hidden)));
document.addEventListener("click", (event) => {
  const target = event.target as { closest?: (selector: string) => Element | null } | null;
  if (!projectMenu.hidden && !target?.closest?.("#project-switch")) setProjectMenu(false);
});
window.addEventListener("hashchange", draw);
const closeChoice = () => choose(null);
document.getElementById("close-detail")!.addEventListener("click", closeChoice);
document.addEventListener("keydown", onGlobalKey);
paletteInput.addEventListener("keydown", onPaletteKey);
paletteInput.addEventListener("input", renderPalette);
wireDismiss(moveDialog, "close-move", closeMove);
wireDismiss(settingsDialog, "close-settings", closeSettings);
wireDismiss(createDialog, "close-create", closeCreate);
wireDismiss(resultDialog, "close-result", closeResult);
wireDismiss(paletteDialog, "close-palette", () => paletteDialog.close());
wireDismiss(shortcutsDialog, "close-shortcuts", closeShortcuts);

(document.getElementById("logo") as HTMLImageElement).src = (document.getElementById("icon") as HTMLLinkElement).href;
// The flow space changes with the window and when the task list opens or closes.
new ResizeObserver(relayoutFlow).observe(flowWrap);
const namesObserver = new ResizeObserver(fitNames);
namesObserver.observe(document.getElementById("factories")!);
namesObserver.observe(projectMenu);
buildFlow();
refresh();
