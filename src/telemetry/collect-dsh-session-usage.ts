/**
 * Best-effort DeepSeek Harness (DSH) session token scrape for ACP driver runs.
 *
 * DSH persists every session as a JSONL log under
 * `<DSH_HOME>/sessions/<encoded-cwd>/<sessionId>/session.<version>.jsonl[.zstd]`.
 * Every committed `assistant/message` event carries that model call's `usage`
 * (`inputTokens` / `outputTokens` / optional `cacheReadTokens` / `cacheWriteTokens`).
 * The counts are **disjoint**: billed input = input + cache read + cache write,
 * so they map 1:1 onto the ledger's Claude-style fields without re-deriving totals.
 *
 * Two properties of these logs drive the implementation:
 *
 * 1. The default compression is zstd **in multiple frames** — a header frame plus
 *    event frames. Node's `zstdDecompressSync` and its zstd stream stop after the
 *    first frame, so a naive whole-file decode returns only the header and silently
 *    loses every usage record. The log is therefore decoded frame by frame, using
 *    `bytesWritten` to learn how much of the buffer each frame consumed.
 * 2. Usage is per model call, not cumulative, so the log is summed. Selection is
 *    strict: by the run's known session ids first, otherwise by the header's `cwd`
 *    matching the run worktree — the same contract as the Claude/Codex scrapers.
 *
 * This is observation-only: every failure returns an empty summary instead of
 * throwing, because it runs on the terminal-summary write path.
 */
import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createZstdDecompress } from 'node:zlib';

import {
  emptyTokenUsageSummary,
  toRunTokenUsageSummary,
  type LlmUsageEntry,
  type RunTokenUsageSummary,
  type SessionBilledUsage,
} from './llm-usage-ledger';

/** 单个会话日志超过该大小就跳过：采集是 best-effort，不能拖慢 run 收尾。 */
const MAX_LOG_BYTES = 32 * 1024 * 1024;

/** 读头只需要第一帧；DSH 的 header 帧很小，1 MiB 足够，不必把整份日志读进内存。 */
const HEADER_SCAN_BYTES = 1024 * 1024;

/**
 * 没有 session id 时要读头匹配 cwd，最多看最近这么多份会话。
 *
 * 与 Claude 采集器「没有 id 就看最近三份」同一个理由：`~/.dsh` 里可能积了几百个历史会话，
 * 逐个解头会把收尾拖慢；本次 run 的会话必然是最近写入的。
 */
const MAX_HEADER_CANDIDATES = 20;

interface DshSessionLog {
  session_id: string;
  log_path: string;
  mtime_ms: number;
}

/** `DSH_HOME` 本身就是 DSH home；只有从用户主目录推时才是 `<home>/.dsh`。 */
function dshHomeCandidates(): string[] {
  const explicit = process.env.DSH_HOME;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return [path.resolve(explicit)];
  }

  const roots: string[] = [];
  for (const home of [process.env.USERPROFILE, process.env.HOME]) {
    if (typeof home === 'string' && home.trim().length > 0) {
      roots.push(path.join(path.resolve(home), '.dsh'));
    }
  }
  if (roots.length === 0) roots.push(path.join(homedir(), '.dsh'));
  return [...new Set(roots)];
}

/** 解一个 zstd 帧；`consumed` 是该帧在缓冲区里占的字节数（可能小于缓冲区）。 */
function decodeOneFrame(buffer: Buffer): Promise<{ text: string; consumed: number }> {
  return new Promise((resolve, reject) => {
    const decoder = createZstdDecompress();
    const chunks: Buffer[] = [];
    decoder.on('data', (chunk: Buffer) => chunks.push(chunk));
    decoder.on('end', () =>
      resolve({ text: Buffer.concat(chunks).toString('utf8'), consumed: decoder.bytesWritten }),
    );
    decoder.on('error', reject);
    decoder.end(buffer);
  });
}

/** 逐帧解码整份日志；遇到截断/损坏的尾部保留已解出的部分。 */
async function readZstdLog(filePath: string): Promise<string> {
  const buffer = await fs.readFile(filePath);
  const parts: string[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    let frame: { text: string; consumed: number };
    try {
      frame = await decodeOneFrame(buffer.subarray(offset));
    } catch {
      // 尾部是半帧（进程被杀/正在写）：已解出的部分仍然有效。
      break;
    }
    if (frame.consumed <= 0) break;
    if (frame.text.length > 0) parts.push(frame.text);
    offset += frame.consumed;
  }
  return parts.join('');
}

async function readLog(filePath: string): Promise<string> {
  return filePath.endsWith('.zstd') ? readZstdLog(filePath) : fs.readFile(filePath, 'utf8');
}

/** 会话目录里的日志文件；同一会话多代日志时取最新的一份。 */
async function newestSessionLog(
  dir: string,
): Promise<{ path: string; mtimeMs: number } | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return undefined;
  }

  let best: { path: string; mtimeMs: number } | undefined;
  for (const name of names) {
    if (!name.startsWith('session.')) continue;
    if (!name.endsWith('.jsonl') && !name.endsWith('.jsonl.zstd')) continue;
    const full = path.join(dir, name);
    const stat = await fs.stat(full).catch(() => undefined);
    if (!stat?.isFile() || stat.size > MAX_LOG_BYTES) continue;
    if (best === undefined || stat.mtimeMs > best.mtimeMs) {
      best = { path: full, mtimeMs: stat.mtimeMs };
    }
  }
  return best;
}

/** `<root>/sessions/<encoded-cwd>/<sessionId>/session.*.jsonl[.zstd]`。 */
async function listSessionLogs(root: string): Promise<DshSessionLog[]> {
  const sessionsRoot = path.join(root, 'sessions');
  let encodedDirs: Dirent[];
  try {
    encodedDirs = await fs.readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const logs: DshSessionLog[] = [];
  for (const encoded of encodedDirs) {
    if (!encoded.isDirectory()) continue;
    const encodedPath = path.join(sessionsRoot, encoded.name);
    let sessionDirs: Dirent[];
    try {
      sessionDirs = await fs.readdir(encodedPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue;
      const log = await newestSessionLog(path.join(encodedPath, sessionDir.name));
      if (log !== undefined) {
        logs.push({
          session_id: sessionDir.name,
          log_path: log.path,
          mtime_ms: log.mtimeMs,
        });
      }
    }
  }
  return logs;
}

/** 日志首行是会话头（`{"type":"session","id":…,"cwd":…}`），用于没有 id 时按工作目录匹配。 */
function parseSessionHeader(line: string | undefined): { id?: string; cwd?: string } {
  if (line === undefined) return {};
  try {
    const parsed = JSON.parse(line) as { type?: unknown; id?: unknown; cwd?: unknown };
    if (parsed.type !== 'session') return {};
    return {
      ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
      ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
    };
  } catch {
    return {};
  }
}

async function readSessionHeader(logPath: string): Promise<{ id?: string; cwd?: string }> {
  return parseSessionHeader(await readFirstLine(logPath));
}

/** 只读首行：没有会话 id 时按 cwd 匹配，没必要为每个候选解压整份日志。 */
async function readFirstLine(logPath: string): Promise<string | undefined> {
  const prefix = await readPrefix(logPath, HEADER_SCAN_BYTES);
  if (prefix === undefined) return undefined;

  if (!logPath.endsWith('.zstd')) {
    return prefix.toString('utf8').split(/\r?\n/, 1)[0];
  }

  try {
    const frame = await decodeOneFrame(prefix);
    return frame.text.split(/\r?\n/, 1)[0];
  } catch {
    return undefined;
  }
}

async function readPrefix(filePath: string, maxBytes: number): Promise<Buffer | undefined> {
  const handle = await fs.open(filePath, 'r').catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function finiteAmount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * 每条带 usage 的 `assistant/message` 生成一条计费记录。
 *
 * 刻意**不按会话聚合**：DSH 给的是逐次模型调用的事实，按调用记录才能让
 * `call_count` 如实表达调用数（与 Claude 采集器同口径）；Codex 只能拿到累计值，
 * 所以那边是每会话一条。
 */
function usageEntriesFromLog(text: string): LlmUsageEntry[] {
  const entries: LlmUsageEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: { type?: unknown; data?: { usage?: Record<string, unknown> } };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.type !== 'assistant/message') continue;
    const usage = event.data?.usage;
    if (!usage || typeof usage !== 'object') continue;

    entries.push({
      input_tokens: finiteAmount(usage.inputTokens),
      output_tokens: finiteAmount(usage.outputTokens),
      cache_creation_input_tokens: finiteAmount(usage.cacheWriteTokens),
      cache_read_input_tokens: finiteAmount(usage.cacheReadTokens),
      source: 'dsh_session_jsonl',
      recorded_at: new Date().toISOString(),
    });
  }
  return entries;
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function addSessionBilledUsage(
  previous: SessionBilledUsage | undefined,
  sessionId: string,
  entry: LlmUsageEntry,
): SessionBilledUsage {
  const next: SessionBilledUsage = previous ?? {
    session_id: sessionId,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    total_input_tokens: 0,
    total_tokens: 0,
    call_count: 0,
  };
  next.input_tokens += entry.input_tokens;
  next.output_tokens += entry.output_tokens;
  next.cache_creation_input_tokens += entry.cache_creation_input_tokens ?? 0;
  next.cache_read_input_tokens += entry.cache_read_input_tokens ?? 0;
  next.call_count += 1;
  next.total_input_tokens =
    next.input_tokens + next.cache_creation_input_tokens + next.cache_read_input_tokens;
  next.total_tokens = next.total_input_tokens + next.output_tokens;
  return next;
}

export async function collectDshSessionUsage(input: {
  sessionId?: string;
  sessionIds?: readonly string[];
  worktreePath: string;
}): Promise<RunTokenUsageSummary> {
  const wantedIds = [
    ...new Set(
      [input.sessionId, ...(input.sessionIds ?? [])].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      ),
    ),
  ];

  const logs = (await Promise.all(dshHomeCandidates().map((root) => listSessionLogs(root)))).flat();
  if (logs.length === 0) {
    return emptyTokenUsageSummary(input.sessionId ? { session_id: input.sessionId } : {});
  }

  // 有 id 时按 id 过滤，不需要读头；没有 id 时只读最近若干份的头去匹配 cwd。
  // 注意：没有 id 时同一工作区的最近会话都会被算进来（与 Claude 采集器「项目目录最近三份」
  // 同口径）；调用方能从 summary 拿到 session id 时应优先给 id。
  const candidates =
    wantedIds.length > 0
      ? logs
      : [...logs]
          .sort((left, right) => right.mtime_ms - left.mtime_ms)
          .slice(0, MAX_HEADER_CANDIDATES);

  const entries: LlmUsageEntry[] = [];
  const contributingPaths: string[] = [];
  const contributingSessionIds = new Set<string>();
  const bySession = new Map<string, SessionBilledUsage>();

  for (const log of candidates) {
    // 有明确 id 时先按目录名过滤：目录名就是 session id，避免为别的 run 解压整份日志。
    if (wantedIds.length > 0 && !wantedIds.includes(log.session_id)) continue;

    let header: { id?: string; cwd?: string } | undefined;
    if (wantedIds.length === 0) {
      // 没有 id 时才读头：头里的 cwd 是唯一能把这个会话归到某个 run 的可靠事实。
      header = await readSessionHeader(log.log_path);
      if (header.cwd === undefined || !samePath(header.cwd, input.worktreePath)) continue;
    }

    let text: string;
    try {
      text = await readLog(log.log_path);
    } catch {
      continue;
    }
    const logEntries = usageEntriesFromLog(text);
    if (logEntries.length === 0) continue;

    header ??= parseSessionHeader(text.split(/\r?\n/, 1)[0]);
    const sessionId = header.id ?? log.session_id;
    entries.push(...logEntries);
    contributingPaths.push(log.log_path);
    contributingSessionIds.add(sessionId);
    for (const entry of logEntries) {
      bySession.set(sessionId, addSessionBilledUsage(bySession.get(sessionId), sessionId, entry));
    }
  }

  if (entries.length === 0) {
    return emptyTokenUsageSummary(input.sessionId ? { session_id: input.sessionId } : {});
  }

  return {
    ...toRunTokenUsageSummary(entries, {
      ...(contributingPaths.length === 1 ? { session_path: contributingPaths[0] } : {}),
      ...(contributingSessionIds.size === 1
        ? { session_id: [...contributingSessionIds][0] }
        : {}),
    }),
    ...(bySession.size > 0
      ? {
          by_session: Object.fromEntries(
            [...bySession.entries()].sort(([left], [right]) => left.localeCompare(right)),
          ),
        }
      : {}),
  };
}

export type CollectDshSessionUsage = typeof collectDshSessionUsage;
