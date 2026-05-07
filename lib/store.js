import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CONFIG = {
  version: 1,
  staleAfterMinutes: 60,
  maxMessageBytes: 20_000,
  heartbeatIntervalMinutes: 5,
  privateState: true,
  paths: {
    registry: "registry",
    inbox: "inbox",
    locks: "locks",
    broadcast: "broadcast.jsonl",
    events: "events.jsonl"
  }
};

export class AgentCoordError extends Error {
  constructor(message, code = "AGENT_COORD_ERROR") {
    super(message);
    this.name = "AgentCoordError";
    this.code = code;
  }
}

export function resolveHome(startDir = process.cwd(), env = process.env) {
  if (env.AGENT_COORD_HOME) {
    return path.resolve(env.AGENT_COORD_HOME);
  }

  const found = findUp(".agents", startDir);
  return found ?? path.join(path.resolve(startDir), ".agents");
}

export function createStore(options = {}) {
  const home = options.home ? path.resolve(options.home) : resolveHome(options.cwd, options.env);
  return new AgentStore(home);
}

export class AgentStore {
  constructor(home) {
    this.home = home;
  }

  init(overrides = {}) {
    ensureDir(this.home);
    const config = mergeConfig(DEFAULT_CONFIG, overrides);
    if (config.privateState) {
      chmodIfPossible(this.home, 0o700);
    }
    this.writeJson("config.json", config);
    ensureDir(this.rel(config.paths.registry));
    ensureDir(this.rel(config.paths.inbox));
    ensureDir(this.rel(config.paths.locks));
    ensureFile(this.rel(config.paths.broadcast));
    ensureFile(this.rel(config.paths.events));
    return config;
  }

  config() {
    const file = this.rel("config.json");
    if (!fs.existsSync(file)) {
      return DEFAULT_CONFIG;
    }
    return mergeConfig(DEFAULT_CONFIG, readJson(file));
  }

  register({ id, role = "agent", task = "", status = "active" }) {
    this.ensureInitialized();
    const now = timestamp();
    const cleanRole = sanitizeId(role);
    const agentId = sanitizeId(id || `${cleanRole}-${compactDate(now)}-${crypto.randomBytes(3).toString("hex")}`);
    const current = this.readAgent(agentId);
    const agent = {
      id: agentId,
      role: cleanRole,
      task,
      status,
      workspace: process.cwd(),
      pid: process.pid,
      host: os.hostname(),
      createdAt: current?.createdAt ?? now,
      lastSeen: now
    };

    this.writeJson(path.join(this.config().paths.registry, `${agentId}.json`), agent);
    this.event("agent.register", { agent: agentId, role: cleanRole, task, status });
    return agent;
  }

  heartbeat(id, patch = {}) {
    this.ensureInitialized();
    const agent = this.requireAgent(id);
    const updated = { ...agent, ...patch, lastSeen: timestamp() };
    this.writeJson(path.join(this.config().paths.registry, `${agent.id}.json`), updated);
    this.event("agent.heartbeat", { agent: agent.id, status: updated.status });
    return updated;
  }

  listAgents({ includeStale = true } = {}) {
    this.ensureInitialized();
    const cfg = this.config();
    const dir = this.rel(cfg.paths.registry);
    const agents = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => readJson(path.join(dir, name)))
      .map((agent) => ({ ...agent, stale: isStale(agent.lastSeen, cfg.staleAfterMinutes) }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return includeStale ? agents : agents.filter((agent) => !agent.stale);
  }

  send({ to, from = null, body }) {
    this.ensureInitialized();
    const recipient = sanitizeId(to);
    const message = this.buildMessage({ from, to: recipient, body, kind: "direct" });
    appendJsonLine(this.rel(path.join(this.config().paths.inbox, `${recipient}.jsonl`)), message);
    this.event("message.send", { from, to: recipient, bytes: Buffer.byteLength(body) });
    return message;
  }

  inbox(agentId) {
    this.ensureInitialized();
    const id = sanitizeId(agentId);
    return readJsonLines(this.rel(path.join(this.config().paths.inbox, `${id}.jsonl`)));
  }

  broadcast({ from = null, body }) {
    this.ensureInitialized();
    const message = this.buildMessage({ from, to: "*", body, kind: "broadcast" });
    appendJsonLine(this.rel(this.config().paths.broadcast), message);
    this.event("message.broadcast", { from, bytes: Buffer.byteLength(body) });
    return message;
  }

  broadcasts() {
    this.ensureInitialized();
    return readJsonLines(this.rel(this.config().paths.broadcast));
  }

  claim({ targetPath, owner, reason = "", ttlMinutes = null, force = false }) {
    this.ensureInitialized();
    const cleanPath = normalizeClaimPath(targetPath);
    const current = this.readLock(cleanPath);
    const cleanOwner = sanitizeId(owner);
    const canTakeOver = current && current.owner !== cleanOwner && (this.lockExpired(current) || this.lockOwnerStale(current));
    if (current && current.owner !== cleanOwner && !force && !canTakeOver) {
      throw new AgentCoordError(`Path already locked by ${current.owner}: ${cleanPath}`, "LOCK_HELD");
    }

    const now = timestamp();
    const lock = {
      path: cleanPath,
      owner: cleanOwner,
      reason,
      createdAt: canTakeOver ? now : current?.createdAt ?? now,
      updatedAt: now,
      expiresAt: ttlMinutes ? new Date(Date.now() + Number(ttlMinutes) * 60_000).toISOString() : null
    };
    this.writeJson(path.join(this.config().paths.locks, `${lockName(cleanPath)}.json`), lock);
    this.event(canTakeOver ? "lock.takeover" : "lock.claim", {
      previousOwner: canTakeOver ? current.owner : null,
      owner: lock.owner,
      path: cleanPath,
      reason
    });
    return lock;
  }

  release({ targetPath, owner = null, force = false }) {
    this.ensureInitialized();
    const cleanPath = normalizeClaimPath(targetPath);
    const lock = this.readLock(cleanPath);
    if (!lock) {
      return false;
    }
    if (owner && lock.owner !== owner && !force) {
      throw new AgentCoordError(`Lock owned by ${lock.owner}, not ${owner}`, "LOCK_OWNER_MISMATCH");
    }
    fs.unlinkSync(this.rel(path.join(this.config().paths.locks, `${lockName(cleanPath)}.json`)));
    this.event("lock.release", { owner: owner ?? lock.owner, path: cleanPath });
    return true;
  }

  locks() {
    this.ensureInitialized();
    const dir = this.rel(this.config().paths.locks);
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => readJson(path.join(dir, name)))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  events() {
    this.ensureInitialized();
    return readJsonLines(this.rel(this.config().paths.events));
  }

  readAgent(id) {
    const file = this.rel(path.join(this.config().paths.registry, `${sanitizeId(id)}.json`));
    return fs.existsSync(file) ? readJson(file) : null;
  }

  requireAgent(id) {
    const agent = this.readAgent(id);
    if (!agent) {
      throw new AgentCoordError(`Unknown agent: ${id}`, "UNKNOWN_AGENT");
    }
    return agent;
  }

  readLock(targetPath) {
    const cleanPath = normalizeClaimPath(targetPath);
    const file = this.rel(path.join(this.config().paths.locks, `${lockName(cleanPath)}.json`));
    return fs.existsSync(file) ? readJson(file) : null;
  }

  lockExpired(lock) {
    return Boolean(lock.expiresAt && Date.parse(lock.expiresAt) <= Date.now());
  }

  lockOwnerStale(lock) {
    const owner = this.readAgent(lock.owner);
    return Boolean(owner && isStale(owner.lastSeen, this.config().staleAfterMinutes));
  }

  buildMessage({ from, to, body, kind }) {
    const text = String(body ?? "");
    const maxBytes = this.config().maxMessageBytes;
    if (!text.trim()) {
      throw new AgentCoordError("Message body is required", "EMPTY_MESSAGE");
    }
    if (Buffer.byteLength(text) > maxBytes) {
      throw new AgentCoordError(`Message exceeds maxMessageBytes (${maxBytes})`, "MESSAGE_TOO_LARGE");
    }
    return {
      id: crypto.randomUUID(),
      kind,
      from: from ? sanitizeId(from) : null,
      to,
      body: text,
      createdAt: timestamp()
    };
  }

  ensureInitialized() {
    if (!fs.existsSync(this.rel("config.json"))) {
      this.init();
    }
  }

  event(type, payload) {
    const event = {
      id: crypto.randomUUID(),
      type,
      payload,
      createdAt: timestamp()
    };
    appendJsonLine(this.rel(this.config().paths.events), event);
    return event;
  }

  writeJson(relativePath, value) {
    writeJsonAtomic(this.rel(relativePath), value);
  }

  rel(relativePath) {
    return path.join(this.home, relativePath);
  }
}

function findUp(name, startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const next = path.dirname(current);
    if (next === current) {
      return null;
    }
    current = next;
  }
}

function mergeConfig(base, overrides) {
  return {
    ...base,
    ...overrides,
    paths: {
      ...base.paths,
      ...(overrides.paths ?? {})
    }
  };
}

function sanitizeId(id) {
  const value = String(id ?? "").trim();
  if (!/^[a-zA-Z0-9._:-]+$/.test(value)) {
    throw new AgentCoordError(`Invalid id: ${id}`, "INVALID_ID");
  }
  return value;
}

function normalizeClaimPath(targetPath) {
  const value = String(targetPath ?? "").trim();
  if (!value || value.includes("\0") || path.isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    throw new AgentCoordError(`Invalid claim path: ${targetPath}`, "INVALID_PATH");
  }
  return value.replaceAll("\\", "/").replace(/^\/+/, "");
}

function lockName(targetPath) {
  return crypto.createHash("sha256").update(targetPath).digest("hex").slice(0, 24);
}

function compactDate(iso) {
  return iso.replaceAll(/[-:]/g, "").slice(0, 15).replace("T", "-");
}

function isStale(lastSeen, staleAfterMinutes) {
  return Date.now() - Date.parse(lastSeen) > staleAfterMinutes * 60_000;
}

function timestamp() {
  return new Date().toISOString();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function ensureFile(file) {
  ensureDir(path.dirname(file));
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, "", { mode: 0o600 });
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  chmodIfPossible(file, 0o600);
}

function appendJsonLine(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodIfPossible(file, 0o600);
}

function chmodIfPossible(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Some filesystems ignore POSIX modes.
  }
}
