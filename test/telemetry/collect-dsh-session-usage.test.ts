import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectDshSessionUsage } from '../../src/telemetry/collect-dsh-session-usage';

interface StepUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

interface SessionSpec {
  sessionId: string;
  cwd: string;
  steps: StepUsage[];
  compressed?: boolean;
  extraEvents?: Array<Record<string, unknown>>;
}

const tempDirs: string[] = [];
const previousHome = process.env.DSH_HOME;

let home = '';

/** DSH 的目录名是 cwd 的可读编码；采集器不解码它，测试只需要唯一。 */
function encodeCwd(cwd: string): string {
  return `--${cwd.replace(/[\\/:]/g, '-')}--`;
}

async function writeSession(spec: SessionSpec): Promise<string> {
  const dir = path.join(home, 'sessions', encodeCwd(spec.cwd), spec.sessionId);
  await mkdir(dir, { recursive: true });

  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: spec.sessionId, cwd: spec.cwd, createdAt: 1 }),
    ...spec.steps.map((usage, index) =>
      JSON.stringify({
        type: 'assistant/message',
        seq: index + 1,
        time: 1,
        data: { usage },
      }),
    ),
    ...(spec.extraEvents ?? []).map((event) => JSON.stringify(event)),
  ];

  const name = `session.v4.jsonl${spec.compressed === false ? '' : '.zstd'}`;
  const body =
    spec.compressed === false
      ? lines.join('\n') + '\n'
      : // DSH 写的是多帧 zstd：header 一帧、事件若干帧。整份文件一把解只会得到第一帧。
        Buffer.concat(lines.map((line) => zstdCompressSync(Buffer.from(`${line}\n`))));

  const logPath = path.join(dir, name);
  await writeFile(logPath, body);
  return logPath;
}

describe('collectDshSessionUsage', () => {
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'dsh-usage-'));
    tempDirs.push(home);
    process.env.DSH_HOME = home;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('sums per-call usage from multi-frame zstd logs', async () => {
    await writeSession({
      sessionId: 'session_dsh_a',
      cwd: 'D:\\work\\repo',
      steps: [
        { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50 },
        { inputTokens: 20, outputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 3 },
      ],
      extraEvents: [
        // 非 assistant/message 的事件不参与计费。
        { type: 'tool/call', data: { name: 'bash' } },
        { type: 'assistant/message', data: {} },
      ],
    });

    const summary = await collectDshSessionUsage({
      worktreePath: 'D:\\work\\repo',
      sessionId: 'session_dsh_a',
    });

    expect(summary.sources).toEqual(['dsh_session_jsonl']);
    expect(summary.input_tokens).toBe(120);
    expect(summary.output_tokens).toBe(15);
    expect(summary.cache_creation_input_tokens).toBe(3);
    expect(summary.cache_read_input_tokens).toBe(57);
    // billed input = input + cache creation + cache read；total = billed input + output。
    expect(summary.total_input_tokens).toBe(180);
    expect(summary.total_tokens).toBe(195);
    expect(summary.call_count).toBe(2);
    expect(summary.session_id).toBe('session_dsh_a');
    expect(summary.by_session?.session_dsh_a).toMatchObject({
      input_tokens: 120,
      output_tokens: 15,
      total_tokens: 195,
      call_count: 2,
    });
  });

  it('selects by session id and ignores other sessions in the same workspace', async () => {
    await writeSession({
      sessionId: 'session_wanted',
      cwd: 'D:\\work\\repo',
      steps: [{ inputTokens: 10, outputTokens: 1 }],
    });
    await writeSession({
      sessionId: 'session_other',
      cwd: 'D:\\work\\repo',
      steps: [{ inputTokens: 999, outputTokens: 999 }],
    });

    const summary = await collectDshSessionUsage({
      worktreePath: 'D:\\work\\repo',
      sessionIds: ['session_wanted'],
    });

    expect(summary.total_tokens).toBe(11);
    expect(summary.by_session?.session_wanted).toBeDefined();
    expect(summary.by_session?.session_other).toBeUndefined();
  });

  it('falls back to the header cwd when no session id is known', async () => {
    await writeSession({
      sessionId: 'session_in_worktree',
      cwd: 'D:\\work\\repo',
      steps: [{ inputTokens: 40, outputTokens: 4 }],
    });
    await writeSession({
      sessionId: 'session_elsewhere',
      cwd: 'D:\\work\\other',
      steps: [{ inputTokens: 500, outputTokens: 50 }],
    });

    const summary = await collectDshSessionUsage({ worktreePath: 'D:\\work\\repo' });

    expect(summary.total_tokens).toBe(44);
    expect(summary.session_id).toBe('session_in_worktree');
  });

  it('reads uncompressed jsonl logs too', async () => {
    await writeSession({
      sessionId: 'session_plain',
      cwd: 'D:\\work\\repo',
      steps: [{ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 }],
      compressed: false,
    });

    const summary = await collectDshSessionUsage({
      worktreePath: 'D:\\work\\repo',
      sessionId: 'session_plain',
    });

    expect(summary.total_tokens).toBe(12);
    expect(summary.call_count).toBe(1);
  });

  it('keeps what it could decode when the log tail is torn', async () => {
    const logPath = await writeSession({
      sessionId: 'session_torn',
      cwd: 'D:\\work\\repo',
      steps: [{ inputTokens: 10, outputTokens: 2 }],
    });
    const { appendFile } = await import('node:fs/promises');
    await appendFile(logPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));

    const summary = await collectDshSessionUsage({
      worktreePath: 'D:\\work\\repo',
      sessionId: 'session_torn',
    });

    expect(summary.total_tokens).toBe(12);
  });

  it('returns an empty summary when DSH has no sessions', async () => {
    const summary = await collectDshSessionUsage({
      worktreePath: 'D:\\work\\repo',
      sessionId: 'session_missing',
    });

    expect(summary.total_tokens).toBe(0);
    expect(summary.call_count).toBe(0);
    expect(summary.source).toBe('unavailable');
    expect(summary.session_id).toBe('session_missing');
  });
});
